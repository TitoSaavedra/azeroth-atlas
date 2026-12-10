//! The `liquids` stage for one map: rebuilds `world/liquids.png` from the root ADT `MH2O` chunks only.
//!
//! Port of the Python `run_liquids`. The WDT and the root files are read on this thread. The `MH2O` chunks of each batch
//! are parsed in parallel. The patches are written over the existing map, so the other maps keep their pixels. The
//! tile volume, the pyramid and the textures are not touched.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use bakers::coast::encode_coast_from_liquids_png;
use bakers::liquids::{build_map_liquid_patches, update_world_liquid_map};
use bakers::world::{LAYOUT, Placement, WORLD_SIZE_ADT, placement_of, validate_layout, world_cell};
use rayon::ThreadPool;
use rayon::prelude::*;
use wowread::WowReadError;
use wowread::adt_liquid::{ChunkLiquid, read_mh2o_chunks};
use wowread::listfile::Listfile;
use wowread::wdt::MapFileDataIds;

use crate::error::CliError;
use crate::fs_io::write_atomic;
use crate::install::InstallStorage;
use crate::settings::Settings;
use crate::stages::dem::{
    RootAdt, load_listfile, maps_row_id, read_error_type, read_wdt, resolve_adt_coords, root_names_of, worker_pool,
};
use crate::telemetry::step;

/// Liquid summaries of one ADT: 256 entries, `None` for a chunk without liquid.
type AdtChunks = Vec<Option<ChunkLiquid>>;

/// Result of reading the `MH2O` chunks of every planned root file.
#[derive(Debug, Default)]
struct MH2OReads {
    /// The 256 liquid summaries of each ADT that was read, keyed by its map-local `(x, y)`.
    chunks: BTreeMap<(i32, i32), AdtChunks>,
    /// ADTs whose root file has an `MH2O` chunk.
    with_mh2o: u64,
    /// ADTs whose liquid could not be read, logged as `liquid.unreadable`.
    errors: u64,
}

/// Rebuilds the liquid map of several maps in order, stopping at the first failure.
///
/// # Arguments
///
/// * `settings` - Environment settings.
/// * `map_ids` - Map ids to process, in order.
/// * `write_db` - When true, each map's `imported_at` is refreshed after its patches are written.
///
/// # Returns
///
/// The path of `world/liquids.png` after each map, in the order of `map_ids`.
///
/// # Errors
///
/// Returns the first error of [`run_liquids`]; the maps after it are not run.
pub fn run_liquids_maps(settings: &Settings, map_ids: &[u32], write_db: bool) -> Result<Vec<PathBuf>, CliError> {
    map_ids.iter().map(|map_id| run_liquids(settings, *map_id, write_db)).collect()
}

/// Rebuilds the liquid patches of one map and writes them into `world/liquids.png`.
///
/// # Arguments
///
/// * `settings` - Environment settings.
/// * `map_id` - Client map id, a key of [`LAYOUT`].
/// * `write_db` - When true, `imported_at` of the `maps` row is refreshed through [`crate::db::touch_map_imported_at`].
///
/// # Returns
///
/// The path of the updated `world/liquids.png`.
///
/// # Errors
///
/// Returns [`CliError::Encode`] for a layout error, [`CliError::Read`] when the install or the WDT cannot be read,
/// [`CliError::Import`] when no root file is planned or `DATABASE_URL` is missing, and [`CliError::Io`] when the map cannot
/// be written.
pub fn run_liquids(settings: &Settings, map_id: u32, write_db: bool) -> Result<PathBuf, CliError> {
    validate_layout(LAYOUT)?;
    let placement = placement_of(map_id, LAYOUT)?;
    let name = placement.internal_name;

    step("import.liquids", || {
        let (mut storage, build) = step("casc.open", || {
            crate::install::open_install(&settings.wow_root, &settings.wow_product)
        })?;
        tracing::info!(event = "casc.ready", build = build.as_str(), product = settings.wow_product.as_str());

        let listfile = load_listfile(settings, name)?;
        let records = read_wdt(&mut storage, &listfile, &placement)?;
        let (roots, excluded) = plan_roots(&records, &listfile, &placement)?;
        if excluded > 0 {
            tracing::info!(event = "adt.excluded", map_id, count = excluded);
        }
        if roots.is_empty() {
            return Err(CliError::Import(format!("no root ADT found in WDT for map {name}")));
        }

        let (pool, workers) = worker_pool()?;
        let reads = step("liquids.read_mh2o", || read_chunks(&mut storage, &pool, workers, &roots))?;
        let patches = step("liquid_map.build", || Ok(build_map_liquid_patches(&reads.chunks, &placement)?))?;

        let path = settings.tiles_dir.join("world").join("liquids.png");
        let coast_path = settings.tiles_dir.join("world").join("coast.bin");
        step("liquid_map.write", || {
            let existing = if path.is_file() {
                Some(fs::read(&path).map_err(|source| CliError::Io { path: path.display().to_string(), source })?)
            } else {
                None
            };
            let png = update_world_liquid_map(existing.as_deref(), WORLD_SIZE_ADT, &patches)?;
            write_atomic(&path, &png)?;
            let coast = encode_coast_from_liquids_png(&png)?;
            write_atomic(&coast_path, &coast)
        })?;

        let mut db_touched = false;
        if write_db {
            let url = settings
                .database_url
                .as_deref()
                .ok_or_else(|| CliError::Import("DATABASE_URL is not set".to_owned()))?;
            let row_id = maps_row_id(map_id)?;
            db_touched = step("db.touch_imported_at", || Ok(crate::db::maps::touch_map_imported_at(url, row_id)?))?;
        }

        tracing::info!(
            event = "liquids.summary",
            map_id,
            adts_total = reads.chunks.len() as u64,
            adts_with_mh2o = reads.with_mh2o,
            liquid_errors = reads.errors,
            patches = patches.len() as u64,
            path = %path.display(),
            db_written = write_db,
            db_row_updated = db_touched,
        );
        Ok(path)
    })
}

/// Plans the root files of a map for the liquid pass.
///
/// Unlike the `dem` plan, records without a root file are skipped silently and are not counted.
///
/// # Arguments
///
/// * `records` - The `MAID` records of the WDT.
/// * `listfile` - The listfile restricted to the map.
/// * `placement` - Placement of the map.
///
/// # Returns
///
/// The root files to read, in `MAID` order, and the number of ADTs excluded by the placement.
///
/// # Errors
///
/// Returns [`CliError::Read`] or [`CliError::Import`] for a coordinate outside the grid, and [`CliError::Encode`] for an ADT
/// outside the placement's footprint.
fn plan_roots(
    records: &[Option<MapFileDataIds>],
    listfile: &Listfile,
    placement: &Placement,
) -> Result<(Vec<RootAdt>, u64), CliError> {
    let name = placement.internal_name;
    let root_names = root_names_of(records, listfile);
    let mut roots = Vec::new();
    let mut excluded = 0_u64;
    for (index, record) in records.iter().enumerate() {
        let Some(record) = record else {
            continue;
        };
        if record.root_adt == 0 {
            continue;
        }
        let (x, y) = resolve_adt_coords(index, record.root_adt, &root_names, name)?;
        if placement.exclusion.excludes(x, y) {
            excluded += 1;
            continue;
        }
        world_cell(placement, x, y)?;
        roots.push(RootAdt { x, y, root_fdid: record.root_adt });
    }
    Ok((roots, excluded))
}

/// Reads the root files of every planned ADT and parses their `MH2O` chunks.
///
/// Reads happen on this thread in batches of two jobs per worker. The chunks of each batch are parsed in parallel. An ADT
/// whose liquid cannot be read is counted and logged as `liquid.unreadable`; it is left out of the map.
///
/// # Arguments
///
/// * `storage` - Open CASC storage of the install.
/// * `pool` - The worker pool.
/// * `workers` - Number of workers of the pool; sets the batch size.
/// * `roots` - The planned root files.
///
/// # Returns
///
/// The liquid summaries and the counters of the pass.
///
/// # Errors
///
/// Returns [`CliError::Read`] for a read or parse error that is not a skip-and-log case.
fn read_chunks(
    storage: &mut InstallStorage,
    pool: &ThreadPool,
    workers: usize,
    roots: &[RootAdt],
) -> Result<MH2OReads, CliError> {
    let mut out = MH2OReads::default();
    let span = tracing::Span::current();
    for batch in roots.chunks(workers * 2) {
        let mut raw: Vec<(RootAdt, Vec<u8>)> = Vec::with_capacity(batch.len());
        for root in batch {
            match storage.read_fdid(root.root_fdid) {
                Ok(bytes) => raw.push((*root, bytes)),
                Err(error) if is_liquid_skip(&error) => {
                    out.errors += 1;
                    log_unreadable(root, &error);
                }
                Err(error) => return Err(CliError::Read(error)),
            }
        }

        let parsed: Vec<Result<Option<AdtChunks>, WowReadError>> = pool.install(|| {
            raw.par_iter().map(|(_, bytes)| span.in_scope(|| read_mh2o_chunks(bytes))).collect()
        });
        for ((root, _), outcome) in raw.iter().zip(parsed) {
            match outcome {
                Ok(Some(chunks)) => {
                    out.with_mh2o += 1;
                    out.chunks.insert((root.x, root.y), chunks);
                }
                Ok(None) => {
                    out.chunks.insert((root.x, root.y), vec![None; 256]);
                }
                Err(error) if is_liquid_skip(&error) => {
                    out.errors += 1;
                    log_unreadable(root, &error);
                }
                Err(error) => return Err(CliError::Read(error)),
            }
        }
    }
    Ok(out)
}

/// Tells whether a liquid read error is logged and skipped, as the Python importer does.
///
/// # Arguments
///
/// * `error` - The error of the reader.
///
/// # Returns
///
/// `true` for an encrypted block, a format error, a missing file or an unsupported block.
fn is_liquid_skip(error: &WowReadError) -> bool {
    matches!(
        error,
        WowReadError::EncryptedBlock { .. }
            | WowReadError::Format(_)
            | WowReadError::MissingFile(_)
            | WowReadError::UnsupportedBlock { .. }
    )
}

/// Logs one ADT whose liquid cannot be read, as `liquid.unreadable`.
///
/// # Arguments
///
/// * `root` - The ADT.
/// * `error` - The error that made it unreadable.
fn log_unreadable(root: &RootAdt, error: &WowReadError) {
    tracing::warn!(
        event = "liquid.unreadable",
        x = root.x,
        y = root.y,
        file_data_id = root.root_fdid,
        reason = read_error_type(error),
        message = %error,
    );
}
