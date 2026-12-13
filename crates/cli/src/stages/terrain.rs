//! The `terrain` stage for one map: the HD bake of every ADT, cut into 512 px zoom-8 tiles, then the world pyramid above them.
//!
//! Each ADT is baked from its `_tex0.adt` texture layers and its root `.adt` shading at 1024 x 1024 px. When the layers or
//! the shading cannot be read, or the bake fails, the minimap texture is used instead, upscaled to 1024 px. The holes, the
//! minimum altitude and the dark `MCCV` rims are then masked, as the Python importer does. Each batch of ADTs is read from
//! CASC on this thread, its textures are decoded into a shared cache with a byte cap, and the batch is baked and written in
//! parallel. Tiles are written atomically, and every run rebuilds the pyramid from the tiles on disk, so other maps' tiles
//! are kept.
//!
//! Not ported yet: the liquid transparency of the ADT (the `MH2O` chunks, which the Python importer applies to every tile
//! that has liquid data), the liquid counters of `terrain.summary`, and the `maps` rows.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::Path;

use bakers::terrain_hd::{AdtInputs, HdNotice, TextureCache, compose_adt};
use bakers::tiles::{
    MAX_ZOOM, MIN_ZOOM, TILE_SIZE, children_of, compose_parent, parent_of, tile_relative_path,
};
use bakers::webp::{WEBP_QUALITY, decode_rgba, encode_lossy};
use bakers::world::{LAYOUT, Placement, placement_of, validate_layout, world_cell};
use rayon::prelude::*;
use wowread::Key;
use wowread::WowReadError;
use wowread::adt::extract_mdid;
use wowread::listfile::Listfile;
use wowread::wdt::{GRID_SIZE, MapFileDataIds, maid_index, parse_maid};

use crate::error::CliError;
use crate::fs_io::{LISTFILE_NAME, ensure_listfile, write_atomic};
use crate::install::{InstallStorage, open_install};
use crate::progress::Progress;
use crate::settings::Settings;
use crate::telemetry::{outgoing_headers, step};

/// Stage name used in logs and progress events.
const STAGE: &str = "terrain";

/// ADTs read from CASC before their tiles are baked in parallel. Bounds the memory of one batch.
const CHUNK_ADTS: usize = 64;

/// Cap on the decoded diffuse textures kept between batches, in bytes. Each texture is 64 x 64 RGB, 12 KiB.
const TEXTURE_CACHE_BYTES: usize = 256 * 1024 * 1024;

/// WDT `FileDataIDs` for maps that may be missing from the community listfile.
const KNOWN_WDT_FDIDS: &[(u32, u32)] = &[(2991, 7_198_644)];

/// One ADT to import: its position in the map's own numbering, its `FileDataIDs` and the minimap's encoding key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct AdtPlan {
    x: i32,
    y: i32,
    minimap_fdid: u32,
    root_fdid: u32,
    tex0_fdid: u32,
    ekey: Key,
}

/// Outcome of baking and encoding one planned ADT: the plan and either its world cell or the error.
type AdtOutcome = (AdtPlan, Result<(i32, i32), CliError>);

/// The inputs read from CASC for one ADT, ready to bake.
#[derive(Debug)]
struct AdtJob {
    /// The planned ADT.
    plan: AdtPlan,
    /// The root `.adt` bytes, or `None` when absent or unreadable.
    root: Option<Vec<u8>>,
    /// The `_tex0.adt` bytes, or `None` when absent, unreadable or with an invalid `MDID`.
    tex0: Option<Vec<u8>>,
    /// The minimap BLP bytes, or `None` when they could not be read.
    minimap: Option<Vec<u8>>,
    /// The diffuse `FileDataIDs` of the `MDID` table, which the cache must keep for this batch.
    textures: Vec<u32>,
}

/// Counters of one map run, logged in `terrain.summary`.
#[derive(Debug, Default)]
struct Counts {
    adt_entries: u64,
    excluded: u64,
    without_minimap: u64,
    tiles_read: u64,
    tiles_written: u64,
    skipped: u64,
    errors: u64,
}

/// Imports one map into the world pyramid under `TILES_DIR/world`.
///
/// Runs the stages in order: open the install, load the listfile of the map, plan the ADTs from the WDT, bake and write the
/// base tiles, then rebuild the pyramid above them. Nothing is written to the install.
///
/// # Arguments
///
/// * `settings` - Environment settings: install root, product, tile volume and cache folder.
/// * `map_id` - Client map id, a key of [`LAYOUT`].
///
/// # Returns
///
/// `Ok(())` when every planned tile was written.
///
/// # Errors
///
/// Returns [`CliError::Encode`] for a layout error, [`CliError::Read`] when the install or the WDT cannot be read,
/// [`CliError::Io`] for a failed write, and [`CliError::Import`] when no tile was written or some tile failed.
pub fn run_map(settings: &Settings, map_id: u32) -> Result<(), CliError> {
    validate_layout(LAYOUT)?;
    let placement = placement_of(map_id, LAYOUT)?;
    let name = placement.internal_name;
    let mut counts = Counts::default();

    let (mut storage, build) = step("casc.open", || {
        open_install(&settings.wow_root, &settings.wow_product)
    })?;
    tracing::info!(
        event = "casc.ready",
        build = build.as_str(),
        product = settings.wow_product.as_str()
    );

    let listfile = load_listfile(settings, name)?;
    let plans = plan_adts(&mut storage, &listfile, &placement, &mut counts)?;
    let base = write_base_tiles(&mut storage, &plans, settings, &placement, &mut counts);
    if base.is_empty() {
        return Err(CliError::Import(format!(
            "no minimap tile was written for map {name}"
        )));
    }

    let touched = touched_tiles(&base);
    step("pyramid.build", || {
        build_pyramid(&settings.tiles_dir, touched, &mut counts);
        Ok(())
    })?;
    if counts.errors > 0 {
        return Err(CliError::Import(format!(
            "{} tile(s) failed",
            counts.errors
        )));
    }

    tracing::info!(
        event = "terrain.summary",
        map_id,
        adt_entries = counts.adt_entries,
        excluded = counts.excluded,
        without_minimap = counts.without_minimap,
        tiles_read = counts.tiles_read,
        tiles_written = counts.tiles_written,
        skipped = counts.skipped,
        errors = counts.errors,
        adts_written = base.len() as u64,
        db_written = false,
    );
    Ok(())
}

/// Makes sure the listfile is cached and loads the entries of one map.
///
/// # Arguments
///
/// * `settings` - Environment settings; `cache_dir` holds the listfile.
/// * `name` - Internal map name, for example `azeroth`.
///
/// # Returns
///
/// The listfile restricted to the map's paths.
///
/// # Errors
///
/// Returns [`CliError::Http`] when the download fails, and [`CliError::Io`] when the cache cannot be read or written.
pub(crate) fn load_listfile(settings: &Settings, name: &str) -> Result<Listfile, CliError> {
    let cache_file = settings.cache_dir.join("listfile").join(LISTFILE_NAME);
    let path = step("listfile.ensure", || {
        ensure_listfile(&cache_file, &outgoing_headers())
    })?;
    let prefix = format!("world/maps/{name}/");
    step("listfile.load", || {
        let bytes = fs::read(&path).map_err(|source| CliError::Io {
            path: path.display().to_string(),
            source,
        })?;
        let listfile = Listfile::parse(&bytes, |lowered| lowered.starts_with(&prefix));
        tracing::info!(event = "listfile.loaded", entries = listfile.len() as u64);
        Ok(listfile)
    })
}

/// Reads the WDT and plans one tile per ADT that has a resolvable minimap texture.
///
/// The ADT `(x, y)` comes from the listfile name when it is known, and from the `MAID` slot otherwise.
///
/// # Arguments
///
/// * `storage` - Open CASC storage of the install.
/// * `listfile` - The listfile restricted to the map.
/// * `placement` - Placement of the map.
/// * `counts` - Counters of the run; updated in place.
///
/// # Returns
///
/// The planned ADTs whose minimap encoding key resolved.
///
/// # Errors
///
/// Returns [`CliError::Read`] when the WDT is not known or cannot be read or parsed.
fn plan_adts(
    storage: &mut InstallStorage,
    listfile: &Listfile,
    placement: &Placement,
    counts: &mut Counts,
) -> Result<Vec<AdtPlan>, CliError> {
    let name = placement.internal_name;
    let wdt_path = format!("world/maps/{name}/{name}.wdt");
    let wdt_fdid = resolve_wdt(placement, listfile, &wdt_path)?;
    let records = step("wdt.read", || {
        Ok(parse_maid(&storage.read_fdid(wdt_fdid)?)?)
    })?;

    let root_ids: HashSet<u32> = records
        .iter()
        .flatten()
        .map(|record| record.root_adt)
        .filter(|id| *id != 0)
        .collect();
    let root_names = listfile.paths_of(&root_ids);
    let mut planned = Vec::new();
    step("adt.plan", || {
        for (index, record) in records.iter().enumerate() {
            let Some(record) = record else {
                continue;
            };
            counts.adt_entries += 1;
            let (x, y) = resolve_adt_coords(index, record.root_adt, &root_names, name);
            if placement.exclusion.excludes(x, y) {
                counts.excluded += 1;
                continue;
            }
            if record.minimap_texture == 0 {
                counts.without_minimap += 1;
                continue;
            }
            planned.push(planned_adt(record, x, y));
        }
        Ok(())
    })?;
    if counts.excluded > 0 {
        tracing::info!(
            event = "adt.excluded",
            map_id = placement.map_id,
            count = counts.excluded
        );
    }

    let wanted: HashSet<u32> = planned.iter().map(|plan| plan.minimap_fdid).collect();
    let resolved: HashMap<u32, Key> =
        step("minimap.locate", || Ok(storage.locate_fdids(&wanted)?))?;
    let mut resolvable = Vec::with_capacity(planned.len());
    for plan in planned {
        if let Some(ekey) = resolved.get(&plan.minimap_fdid) {
            resolvable.push(AdtPlan {
                ekey: *ekey,
                ..plan
            });
        } else {
            counts.skipped += 1;
            tracing::warn!(
                event = "minimap.unresolved",
                x = plan.x,
                y = plan.y,
                file_data_id = plan.minimap_fdid
            );
        }
    }
    Ok(resolvable)
}

/// Builds an unresolved plan from one `MAID` record. The encoding key is filled in after the lookup.
///
/// # Arguments
///
/// * `record` - The `MAID` record of the ADT.
/// * `x` - ADT column in the map's own numbering.
/// * `y` - ADT row in the map's own numbering.
///
/// # Returns
///
/// The plan, with an all-zero encoding key.
fn planned_adt(record: &MapFileDataIds, x: i32, y: i32) -> AdtPlan {
    AdtPlan {
        x,
        y,
        minimap_fdid: record.minimap_texture,
        root_fdid: record.root_adt,
        tex0_fdid: record.tex0_adt,
        ekey: [0; 16],
    }
}

/// Returns the WDT `FileDataID` of a map: from the listfile, or from the known table.
///
/// # Arguments
///
/// * `placement` - Placement of the map, which gives its id.
/// * `listfile` - The listfile restricted to the map.
/// * `wdt_path` - The WDT path, for example `world/maps/azeroth/azeroth.wdt`.
///
/// # Returns
///
/// The `FileDataID`.
///
/// # Errors
///
/// Returns [`CliError::Read`] when the WDT is neither in the listfile nor in the known table.
pub(crate) fn resolve_wdt(
    placement: &Placement,
    listfile: &Listfile,
    wdt_path: &str,
) -> Result<u32, CliError> {
    listfile
        .fdid_of(wdt_path)
        .or_else(|| {
            KNOWN_WDT_FDIDS
                .iter()
                .find(|(map_id, _)| *map_id == placement.map_id)
                .map(|(_, fdid)| *fdid)
        })
        .ok_or_else(|| {
            CliError::Read(WowReadError::MissingFile(format!(
                "{wdt_path} is not in the community listfile"
            )))
        })
}

/// Returns the ADT `(x, y)` of a `MAID` slot: from the root file's listfile name, or from the slot itself.
///
/// # Arguments
///
/// * `index` - Slot index `y * 64 + x` in the `MAID` list.
/// * `root_fdid` - `FileDataID` of the root ADT (may be 0).
/// * `root_names` - Listfile paths of the root files, keyed by `FileDataID`.
/// * `name` - Internal map name.
///
/// # Returns
///
/// The ADT `(x, y)` in the map's own numbering.
fn resolve_adt_coords(
    index: usize,
    root_fdid: u32,
    root_names: &HashMap<u32, String>,
    name: &str,
) -> (i32, i32) {
    let parsed = root_names
        .get(&root_fdid)
        .and_then(|path| parse_adt_path(path, name));
    let fallback = (
        i32::try_from(index % GRID_SIZE).unwrap_or(0),
        i32::try_from(index / GRID_SIZE).unwrap_or(0),
    );
    match parsed {
        Some((x, y)) => {
            let matches_slot = usize::try_from(x)
                .ok()
                .zip(usize::try_from(y).ok())
                .and_then(|(column, row)| maid_index(column, row).ok())
                == Some(index);
            if !matches_slot {
                tracing::warn!(
                    event = "adt.maid_order_mismatch",
                    maid_index = index as u64,
                    x,
                    y
                );
            }
            (x, y)
        }
        None => fallback,
    }
}

/// Parses `world/maps/<name>/<name>_<x>_<y>.adt` into its coordinates.
///
/// # Arguments
///
/// * `path` - The lowercase listfile path.
/// * `name` - Internal map name.
///
/// # Returns
///
/// The coordinates, or `None` when the path does not have that shape.
fn parse_adt_path(path: &str, name: &str) -> Option<(i32, i32)> {
    let stem = path
        .strip_prefix(&format!("world/maps/{name}/{name}_"))?
        .strip_suffix(".adt")?;
    let (x, y) = stem.split_once('_')?;
    Some((x.parse().ok()?, y.parse().ok()?))
}

/// Maps a read error to the name of the Python exception it corresponds to, for the `reason` field of the logs.
///
/// # Arguments
///
/// * `error` - The read error.
///
/// # Returns
///
/// The Python class name: `EncryptedBlockError`, `MissingFileError`, `FormatError`, `UnsupportedBlockError`, `LimitExceededError`, `TableError`, or `OSError`.
fn reason_of(error: &WowReadError) -> &'static str {
    match error {
        WowReadError::EncryptedBlock { .. } => "EncryptedBlockError",
        WowReadError::MissingFile(_) => "MissingFileError",
        WowReadError::Format(_) => "FormatError",
        WowReadError::UnsupportedBlock { .. } => "UnsupportedBlockError",
        WowReadError::LimitExceeded { .. } => "LimitExceededError",
        WowReadError::Table(_) => "TableError",
        WowReadError::Source(_) => "OSError",
    }
}

/// Tells whether a read error is one that the Python reader catches and turns into a skip or a fallback.
///
/// # Arguments
///
/// * `error` - The read error.
///
/// # Returns
///
/// True for encrypted, missing, malformed and unsupported files; false for failures of the byte source.
fn is_file_error(error: &WowReadError) -> bool {
    matches!(
        error,
        WowReadError::EncryptedBlock { .. }
            | WowReadError::MissingFile(_)
            | WowReadError::Format(_)
            | WowReadError::UnsupportedBlock { .. }
    )
}

/// Reads the root `.adt` of one planned ADT.
///
/// An ADT without a root `FileDataID`, or whose root cannot be read, has no root bytes. A read failure is logged as
/// `liquid.unreadable`, as the Python reader does.
///
/// # Arguments
///
/// * `storage` - Open CASC storage of the install.
/// * `plan` - The planned ADT.
///
/// # Returns
///
/// The root bytes, or `None`.
fn read_root(storage: &mut InstallStorage, plan: &AdtPlan) -> Option<Vec<u8>> {
    if plan.root_fdid == 0 {
        return None;
    }
    match storage.read_fdid(plan.root_fdid) {
        Ok(bytes) => Some(bytes),
        Err(error) => {
            tracing::warn!(
                event = "liquid.unreadable",
                x = plan.x,
                y = plan.y,
                file_data_id = plan.root_fdid,
                reason = reason_of(&error),
                message = %error,
            );
            None
        }
    }
}

/// Reads the `_tex0.adt` of one planned ADT and loads its diffuse textures into the cache.
///
/// The textures that the cache does not hold yet are looked up as local files. A missing or unreadable texture is recorded
/// as unavailable, so it is looked up only once per run. The `MDID` table is returned even when the textures are missing.
///
/// # Arguments
///
/// * `storage` - Open CASC storage of the install.
/// * `plan` - The planned ADT.
/// * `cache` - Decoded textures of the run; updated in place.
///
/// # Returns
///
/// The `_tex0.adt` bytes, or `None`, and the `MDID` `FileDataIDs` (empty when the file is absent or invalid).
///
/// # Errors
///
/// Returns [`CliError::Read`] when the local lookup of the textures fails.
fn read_tex0_and_textures(
    storage: &mut InstallStorage,
    plan: &AdtPlan,
    cache: &mut TextureCache,
) -> Result<(Option<Vec<u8>>, Vec<u32>), CliError> {
    if plan.tex0_fdid == 0 {
        return Ok((None, Vec::new()));
    }
    let tex0 = match storage.read_fdid(plan.tex0_fdid) {
        Ok(bytes) => bytes,
        Err(error) => {
            tracing::warn!(
                event = "tex0.unreadable",
                x = plan.x,
                y = plan.y,
                file_data_id = plan.tex0_fdid,
                reason = reason_of(&error),
                message = %error,
            );
            return Ok((None, Vec::new()));
        }
    };
    let mdid = match extract_mdid(&tex0) {
        Ok(mdid) => mdid,
        Err(error) => {
            tracing::warn!(
                event = "tex0.invalid_mdid",
                x = plan.x,
                y = plan.y,
                file_data_id = plan.tex0_fdid,
                reason = reason_of(&error),
                message = %error,
            );
            return Ok((None, Vec::new()));
        }
    };

    let mut seen = HashSet::new();
    let missing: Vec<u32> = mdid
        .iter()
        .copied()
        .filter(|fdid| *fdid != 0 && !cache.contains(*fdid) && seen.insert(*fdid))
        .collect();
    if !missing.is_empty() {
        let wanted: HashSet<u32> = missing.iter().copied().collect();
        let local = storage.locate_local_fdids(&wanted)?;
        for fdid in missing {
            let Some(ekey) = local.get(&fdid) else {
                cache.mark_unavailable(fdid);
                tracing::warn!(event = "hd_texture.missing_local", file_data_id = fdid);
                continue;
            };
            match storage.read_ekey(ekey) {
                Ok(blp) => cache.insert_blp(fdid, &blp),
                Err(error) => {
                    cache.mark_unavailable(fdid);
                    tracing::warn!(
                        event = "hd_texture.unreadable",
                        file_data_id = fdid,
                        reason = reason_of(&error),
                        message = %error,
                    );
                }
            }
        }
    }
    Ok((Some(tex0), mdid))
}

/// Reads the inputs of one ADT: its root, its `_tex0.adt` with the textures, and its minimap.
///
/// The order and the fallback rules follow the Python importer. A minimap that cannot be read is skipped with
/// `tile.skipped` when the HD inputs are missing too, and logged as `tile.minimap_fallback_skipped` otherwise. A malformed
/// minimap is `tile.read_failed` or `tile.minimap_fallback_failed` on the same two conditions.
///
/// # Arguments
///
/// * `storage` - Open CASC storage of the install.
/// * `plan` - The planned ADT.
/// * `cache` - Decoded textures of the run; updated in place.
/// * `counts` - Counters of the run; updated in place.
///
/// # Returns
///
/// The job to bake, or `None` when the ADT is skipped or failed.
///
/// # Errors
///
/// Returns [`CliError::Read`] when the local lookup of the textures fails.
fn read_adt(
    storage: &mut InstallStorage,
    plan: &AdtPlan,
    cache: &mut TextureCache,
    counts: &mut Counts,
) -> Result<Option<AdtJob>, CliError> {
    let root = read_root(storage, plan);
    let (tex0, textures) = read_tex0_and_textures(storage, plan, cache)?;
    let hd_available = tex0.is_some() && root.is_some();

    let minimap = match storage.read_ekey(&plan.ekey) {
        Ok(bytes) => {
            counts.tiles_read += 1;
            Some(bytes)
        }
        Err(error)
            if matches!(
                error,
                WowReadError::EncryptedBlock { .. } | WowReadError::MissingFile(_)
            ) =>
        {
            if !hd_available {
                counts.skipped += 1;
                tracing::warn!(
                    event = "tile.skipped",
                    x = plan.x,
                    y = plan.y,
                    file_data_id = plan.minimap_fdid,
                    reason = reason_of(&error),
                    message = %error,
                );
                return Ok(None);
            }
            tracing::warn!(
                event = "tile.minimap_fallback_skipped",
                x = plan.x,
                y = plan.y,
                file_data_id = plan.minimap_fdid,
                reason = reason_of(&error),
                message = %error,
            );
            None
        }
        Err(error) if is_file_error(&error) => {
            if !hd_available {
                counts.errors += 1;
                tracing::error!(
                    event = "tile.read_failed",
                    x = plan.x,
                    y = plan.y,
                    file_data_id = plan.minimap_fdid,
                    error_type = reason_of(&error),
                    error_message = %error,
                );
                return Ok(None);
            }
            tracing::warn!(
                event = "tile.minimap_fallback_failed",
                x = plan.x,
                y = plan.y,
                file_data_id = plan.minimap_fdid,
                reason = reason_of(&error),
                message = %error,
            );
            None
        }
        Err(error) => {
            counts.errors += 1;
            tracing::error!(
                event = "tile.read_failed",
                x = plan.x,
                y = plan.y,
                file_data_id = plan.minimap_fdid,
                error_type = reason_of(&error),
                error_message = %error,
            );
            return Ok(None);
        }
    };

    Ok(Some(AdtJob {
        plan: *plan,
        root,
        tex0,
        minimap,
        textures,
    }))
}

/// Writes the base tiles of every planned ADT: reads from CASC on this thread, bakes and encodes in parallel.
///
/// # Arguments
///
/// * `storage` - Open CASC storage; reads run sequentially because the storage is not shared between threads.
/// * `plans` - The planned ADTs with their encoding keys.
/// * `settings` - Environment settings; `tiles_dir` receives the tiles.
/// * `placement` - Placement of the map, which gives the world cells and the masks.
/// * `counts` - Counters of the run; updated in place.
///
/// # Returns
///
/// The world cells of the ADTs whose tiles were written.
fn write_base_tiles(
    storage: &mut InstallStorage,
    plans: &[AdtPlan],
    settings: &Settings,
    placement: &Placement,
    counts: &mut Counts,
) -> BTreeSet<(i32, i32)> {
    let mut base = BTreeSet::new();
    let mut cache = TextureCache::new(TEXTURE_CACHE_BYTES);
    let mut progress = Progress::new("terrain.progress", STAGE, plans.len());
    let span = tracing::Span::current();
    let mut done = 0usize;
    for chunk in plans.chunks(CHUNK_ADTS) {
        let mut jobs: Vec<AdtJob> = Vec::with_capacity(chunk.len());
        for plan in chunk {
            match read_adt(storage, plan, &mut cache, counts) {
                Ok(Some(job)) => jobs.push(job),
                Ok(None) => {}
                Err(error) => {
                    counts.errors += 1;
                    tracing::error!(
                        event = "tile.read_failed",
                        x = plan.x,
                        y = plan.y,
                        file_data_id = plan.minimap_fdid,
                        error_type = "CliError",
                        error_message = %error,
                    );
                }
            }
        }

        let outcomes: Vec<AdtOutcome> = jobs
            .par_iter()
            .map(|job| {
                let outcome =
                    span.in_scope(|| encode_adt(job, &cache, &settings.tiles_dir, placement));
                (job.plan, outcome)
            })
            .collect();
        for (plan, outcome) in outcomes {
            match outcome {
                Ok(cell) => {
                    base.insert(cell);
                    counts.tiles_written += 4;
                }
                Err(error) => {
                    counts.errors += 1;
                    tracing::error!(
                        event = "tile.encode_failed",
                        x = plan.x,
                        y = plan.y,
                        file_data_id = plan.minimap_fdid,
                        error_type = "CliError",
                        error_message = %error,
                    );
                }
            }
        }

        let keep: HashSet<u32> = jobs
            .iter()
            .flat_map(|job| job.textures.iter().copied())
            .collect();
        cache.trim(&keep);
        done += chunk.len();
        progress.tick(done);
    }
    base
}

/// Bakes the four zoom-8 tiles of one ADT, logs the fallbacks it used, and writes the tiles.
///
/// # Arguments
///
/// * `job` - The inputs read for the ADT.
/// * `cache` - The decoded textures of the batch.
/// * `tiles_dir` - Root of the tile volume.
/// * `placement` - Placement of the map, which gives the world cell and the masks.
///
/// # Returns
///
/// The world cell of the ADT.
///
/// # Errors
///
/// Returns [`CliError::Encode`] for a layout error or a failed WebP encode, [`CliError::Read`] when neither the HD bake nor
/// the minimap can be produced, and [`CliError::Io`] when a tile cannot be written.
fn encode_adt(
    job: &AdtJob,
    cache: &TextureCache,
    tiles_dir: &Path,
    placement: &Placement,
) -> Result<(i32, i32), CliError> {
    let plan = &job.plan;
    let cell = world_cell(placement, plan.x, plan.y)?;
    let composed = compose_adt(&AdtInputs {
        tex0: job.tex0.as_deref(),
        root: job.root.as_deref(),
        cache,
        fallback_minimap: job.minimap.as_deref(),
        min_terrain_z: placement.min_terrain_z,
        mccv_void_fade: placement.mccv_void_fade,
    })?;
    for notice in &composed.notices {
        log_notice(notice);
    }
    for (index, quadrant) in composed.quadrants.iter().enumerate() {
        let dx = i32::try_from(index % 2).unwrap_or(0);
        let dy = i32::try_from(index / 2).unwrap_or(0);
        let encoded = encode_lossy(quadrant.as_raw(), TILE_SIZE, TILE_SIZE, WEBP_QUALITY)?;
        let path = tiles_dir.join(tile_relative_path(
            MAX_ZOOM,
            cell.0 * 2 + dx,
            cell.1 * 2 + dy,
            "webp",
        ));
        write_atomic(&path, &encoded)?;
    }
    Ok(cell)
}

/// Logs one fallback or skipped mask with the event name of the Python importer.
///
/// # Arguments
///
/// * `notice` - The notice raised while composing an ADT.
fn log_notice(notice: &HdNotice) {
    match notice {
        HdNotice::BakeFallback(message) => {
            tracing::warn!(event = "hd_bake.fallback_to_minimap", error_message = %message);
        }
        HdNotice::HolesMaskSkipped(message) => {
            tracing::warn!(event = "hd_bake.holes_mask_skipped", error_message = %message);
        }
        HdNotice::HeightMaskSkipped(message) => {
            tracing::warn!(event = "hd_bake.height_mask_skipped", error_message = %message);
        }
    }
}

/// Returns the zoom-8 tiles that the base tiles of the given ADTs touch.
///
/// # Arguments
///
/// * `base` - World cells of the ADTs written in this run.
///
/// # Returns
///
/// The four zoom-8 tiles of every ADT, as `(column, row)`.
fn touched_tiles(base: &BTreeSet<(i32, i32)>) -> BTreeSet<(i32, i32)> {
    base.iter()
        .flat_map(|(world_x, world_y)| {
            (0..2).flat_map(move |dy| (0..2).map(move |dx| (world_x * 2 + dx, world_y * 2 + dy)))
        })
        .collect()
}

/// Rebuilds the ancestors of the touched tiles, from zoom 7 down to zoom 0.
///
/// Each level is composed in parallel and logged as `pyramid.level` with the number of tiles written. A failed parent is
/// counted and logged as `tile.compose_failed`; it does not stop the other parents.
///
/// # Arguments
///
/// * `tiles_dir` - Root of the tile volume.
/// * `touched` - The zoom-8 tiles written in this run.
/// * `counts` - Counters of the run; updated in place.
fn build_pyramid(tiles_dir: &Path, touched: BTreeSet<(i32, i32)>, counts: &mut Counts) {
    let span = tracing::Span::current();
    let mut current = touched;
    for zoom in (MIN_ZOOM..MAX_ZOOM).rev() {
        let parents: Vec<(i32, i32)> = current
            .iter()
            .map(|(x, y)| parent_of(*x, *y))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let outcomes: Vec<((i32, i32), Result<bool, CliError>)> = parents
            .par_iter()
            .map(|&(x, y)| {
                let outcome = span.in_scope(|| compose_tile(tiles_dir, zoom, x, y));
                ((x, y), outcome)
            })
            .collect();
        let mut written = BTreeSet::new();
        for ((x, y), outcome) in outcomes {
            match outcome {
                Ok(true) => {
                    written.insert((x, y));
                }
                Ok(false) => {}
                Err(error) => {
                    counts.errors += 1;
                    tracing::error!(event = "tile.compose_failed", zoom, x, y, error_message = %error);
                }
            }
        }
        tracing::info!(
            event = "pyramid.level",
            zoom,
            written = written.len() as u64
        );
        current = written;
    }
}

/// Composes one parent tile from the children on disk and writes it.
///
/// # Arguments
///
/// * `tiles_dir` - Root of the tile volume.
/// * `zoom` - Zoom level of the parent.
/// * `x` - Parent column.
/// * `y` - Parent row.
///
/// # Returns
///
/// `true` when the parent was written, `false` when none of its children exist.
///
/// # Errors
///
/// Returns [`CliError::Io`] or [`CliError::Read`] when a child cannot be read or decoded, and [`CliError::Io`] or
/// [`CliError::Encode`] when the parent cannot be encoded or written.
fn compose_tile(tiles_dir: &Path, zoom: u32, x: i32, y: i32) -> Result<bool, CliError> {
    let mut children: [Option<image::RgbaImage>; 4] = Default::default();
    for (index, (_, _, child_x, child_y)) in children_of(x, y).into_iter().enumerate() {
        children[index] = load_tile(tiles_dir, zoom + 1, child_x, child_y)?;
    }
    if children.iter().all(Option::is_none) {
        return Ok(false);
    }
    let parent = compose_parent(&children);
    let encoded = encode_lossy(parent.as_raw(), TILE_SIZE, TILE_SIZE, WEBP_QUALITY)?;
    write_atomic(
        &tiles_dir.join(tile_relative_path(zoom, x, y, "webp")),
        &encoded,
    )?;
    Ok(true)
}

/// Reads and decodes one tile from the tile volume.
///
/// # Arguments
///
/// * `tiles_dir` - Root of the tile volume.
/// * `zoom` - Zoom level of the tile.
/// * `x` - Tile column.
/// * `y` - Tile row.
///
/// # Returns
///
/// The decoded tile, or `None` when no file exists at that address.
///
/// # Errors
///
/// Returns [`CliError::Io`] when the file cannot be read, and [`CliError::Encode`] when it is not a readable WebP.
fn load_tile(
    tiles_dir: &Path,
    zoom: u32,
    x: i32,
    y: i32,
) -> Result<Option<image::RgbaImage>, CliError> {
    let path = tiles_dir.join(tile_relative_path(zoom, x, y, "webp"));
    if !path.is_file() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|source| CliError::Io {
        path: path.display().to_string(),
        source,
    })?;
    Ok(Some(decode_rgba(&bytes)?))
}

#[cfg(test)]
mod tests {
    use super::{is_file_error, reason_of};
    use wowread::WowReadError;
    use wowread::wdc5::Wdc5Errors;

    #[test]
    fn a_limit_exceeded_error_reports_the_limit_exceeded_class_name() {
        let error = WowReadError::LimitExceeded {
            what: "wmo groups",
            value: 5000,
            limit: 4096,
        };

        assert_eq!(reason_of(&error), "LimitExceededError");
    }

    #[test]
    fn a_table_error_reports_the_table_error_class_name() {
        let error = WowReadError::Table(Wdc5Errors {
            table: "UiMap",
            errors: Vec::new(),
        });

        assert_eq!(reason_of(&error), "TableError");
    }

    #[test]
    fn a_limit_exceeded_error_is_not_a_file_error_so_it_stays_fatal() {
        let error = WowReadError::LimitExceeded {
            what: "wmo groups",
            value: 5000,
            limit: 4096,
        };

        assert!(!is_file_error(&error));
        assert!(is_file_error(&WowReadError::MissingFile("a".into())));
    }
}
