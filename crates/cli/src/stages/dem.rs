//! The `dem` stage for one map: Terrain-RGB elevation tiles at zoom 7 from the root ADT heights, then the DEM pyramid.
//!
//! Port of the Python `run_dem` and `run_dem_maps`. Root files are read from CASC on this thread in batches of two
//! jobs per worker. Each batch is baked in parallel on a pool of at most 8 workers, and the parents are composed level
//! by level from zoom 6 down to zoom 0. Every file is written through a `.part` file and renamed into place.
//!
//! The helpers that plan the root files (listfile, WDT and ADT coordinates) are shared with the `liquids` stage and are
//! `pub(crate)`.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};

use bakers::EncodeError;
use bakers::dem::{DEM_MAX_ZOOM, DEM_MIN_ZOOM, DemChild, bake_adt_png, compose_parent_png};
use bakers::tiles::{children_of, parent_of};
use bakers::world::{LAYOUT, Placement, placement_of, validate_layout, world_cell};
use rayon::prelude::*;
use rayon::ThreadPool;
use wowread::WowReadError;
use wowread::adt_heights::{parse_root_heights, parse_root_holes};
use wowread::listfile::Listfile;
use wowread::wdt::{GRID_SIZE, MapFileDataIds, maid_index, parse_maid};

use crate::error::CliError;
use crate::fs_io::{LISTFILE_NAME, ensure_listfile, write_atomic};
use crate::install::{InstallStorage, open_install};
use crate::settings::Settings;
use crate::telemetry::{outgoing_headers, step};

/// Most workers the bake runs on, whatever the number of CPUs.
const MAX_WORKERS: usize = 8;

/// WDT FileDataIDs of maps that may be missing from the community listfile. Mirrors `KNOWN_WDT_FDIDS` in `maps.py`.
const KNOWN_WDT_FDIDS: &[(u32, u32)] = &[(2991, 7_198_644)];

/// One root ADT to read: its position in the map's own numbering and the FileDataID of its root file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct RootAdt {
    /// ADT column in the map's own numbering.
    pub(crate) x: i32,
    /// ADT row in the map's own numbering.
    pub(crate) y: i32,
    /// FileDataID of the root `.adt` file.
    pub(crate) root_fdid: u32,
}

/// Counts of one map DEM bake, logged in `dem.summary`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct DemStats {
    /// Non-empty `MAID` entries of the WDT.
    pub adt_entries: u64,
    /// ADTs skipped because they sit in the placement's exclusion set.
    pub excluded: u64,
    /// ADTs whose `MAID` entry has no root file.
    pub without_root: u64,
    /// Root files read from CASC.
    pub adts_read: u64,
    /// Zoom-7 DEM tiles written, one per ADT.
    pub dem_tiles_written: u64,
    /// ADTs skipped with a warning (missing or encrypted root file).
    pub skipped: u64,
    /// ADTs or pyramid tiles that failed.
    pub errors: u64,
    /// Parent tiles written per zoom level, from 6 down to 0, in the order the Python importer logs them.
    pub dem_pyramid_written: Vec<(u32, u64)>,
    /// Smallest and largest ADT column and row of the written tiles, or `None` before any tile.
    pub bounds: Option<(i32, i32, i32, i32)>,
}

/// Bakes the DEM tiles of several maps in order, stopping at the first failure.
///
/// # Arguments
///
/// * `settings` - Environment settings: install root, product, tile volume, cache folder and database URL.
/// * `map_ids` - Map ids to bake, in order.
/// * `write_db` - When true, each map's `imported_at` is refreshed after its tiles are written.
///
/// # Returns
///
/// One [`DemStats`] per map, in the order of `map_ids`.
///
/// # Errors
///
/// Returns the first error of [`run_dem`]; the maps after it are not run.
pub fn run_dem_maps(settings: &Settings, map_ids: &[u32], write_db: bool) -> Result<Vec<DemStats>, CliError> {
    map_ids.iter().map(|map_id| run_dem(settings, *map_id, write_db)).collect()
}

/// Bakes the DEM tiles of one map: zoom 7 from the root heights, then the pyramid above it.
///
/// Holes and sea-level clamping are applied per ADT. Parents at zoom 6 to 0 are composed from the children on disk.
/// Nothing is written to the install.
///
/// # Arguments
///
/// * `settings` - Environment settings.
/// * `map_id` - Client map id, a key of [`LAYOUT`].
/// * `write_db` - When true, `imported_at` of the `maps` row is refreshed. The database is written through
///   [`crate::db::touch_map_imported_at`].
///
/// # Returns
///
/// The counts and bounds of the run.
///
/// # Errors
///
/// Returns [`CliError::Encode`] for a layout error, [`CliError::Read`] when the install or the WDT cannot be read,
/// [`CliError::Import`] when no tile was written, some tile failed or `DATABASE_URL` is missing, and [`CliError::Io`]
/// when a file cannot be written.
pub fn run_dem(settings: &Settings, map_id: u32, write_db: bool) -> Result<DemStats, CliError> {
    validate_layout(LAYOUT)?;
    let placement = placement_of(map_id, LAYOUT)?;
    let name = placement.internal_name;
    let mut stats = DemStats::default();

    step("import.dem", || {
        let (mut storage, build) = step("casc.open", || open_install(&settings.wow_root, &settings.wow_product))?;
        tracing::info!(event = "casc.ready", build = build.as_str(), product = settings.wow_product.as_str());

        let listfile = load_listfile(settings, name)?;
        let records = read_wdt(&mut storage, &listfile, &placement)?;
        let roots = step("dem.plan", || plan_roots(&records, &listfile, &placement, &mut stats))?;
        if roots.is_empty() {
            return Err(CliError::Import(format!("no root ADT found in WDT for map {name}")));
        }

        let (pool, workers) = worker_pool()?;
        let (base, touched) = bake_roots(&mut storage, &pool, workers, &roots, settings, &placement, &mut stats)?;
        if touched.is_empty() {
            return Err(CliError::Import(format!("no DEM tile was written for map {name}")));
        }
        stats.bounds = bounds_of(&base);
        tracing::info!(
            event = "dem_tiles_written",
            map_id,
            dem_tiles_written = stats.dem_tiles_written,
            skipped = stats.skipped,
            errors = stats.errors,
        );

        stats.dem_pyramid_written = step("dem_pyramid.build", || build_pyramid(&settings.tiles_dir, &touched, &pool))?;
        let pyramid_total: u64 = stats.dem_pyramid_written.iter().map(|(_, count)| count).sum();
        let pyramid_json = pyramid_json(&stats.dem_pyramid_written);
        tracing::info!(
            event = "dem_pyramid_written",
            map_id,
            dem_pyramid_written = %pyramid_json,
            total = pyramid_total,
        );

        if stats.errors > 0 {
            return Err(CliError::Import(format!(
                "{} DEM tile(s) failed; the maps row was not updated",
                stats.errors
            )));
        }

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
            event = "dem.summary",
            map_id,
            adt_entries = stats.adt_entries,
            excluded = stats.excluded,
            without_root = stats.without_root,
            adts_read = stats.adts_read,
            dem_tiles_written = stats.dem_tiles_written,
            skipped = stats.skipped,
            errors = stats.errors,
            dem_pyramid_written = %pyramid_json,
            db_written = write_db,
            db_row_updated = db_touched,
        );
        Ok(())
    })?;
    Ok(stats)
}

/// Makes sure the listfile is cached, then loads the entries of one map.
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
/// Returns [`CliError::Http`] when the download fails and [`CliError::Io`] when the cache cannot be read or written.
pub(crate) fn load_listfile(settings: &Settings, name: &str) -> Result<Listfile, CliError> {
    let cache_file = settings.cache_dir.join("listfile").join(LISTFILE_NAME);
    let was_cached = fs::metadata(&cache_file).is_ok_and(|meta| meta.is_file() && meta.len() > 0);
    let prefix = format!("world/maps/{name}/");
    step("listfile.ensure", || {
        let path = ensure_listfile(&cache_file, &outgoing_headers())?;
        tracing::info!(event = "listfile.ready", from_cache = was_cached);
        step("listfile.load", || {
            let bytes = fs::read(&path).map_err(|source| CliError::Io { path: path.display().to_string(), source })?;
            let listfile = Listfile::parse(&bytes, |lowered| lowered.starts_with(&prefix));
            tracing::info!(event = "listfile.loaded", entries = listfile.len() as u64);
            Ok(listfile)
        })
    })
}

/// Reads the WDT of a map and parses its `MAID` chunk.
///
/// # Arguments
///
/// * `storage` - Open CASC storage of the install.
/// * `listfile` - The listfile restricted to the map.
/// * `placement` - Placement of the map.
///
/// # Returns
///
/// The 64 x 64 `MAID` records in file order, `None` for empty slots.
///
/// # Errors
///
/// Returns [`CliError::Read`] when the WDT is neither in the listfile nor in the known table, or cannot be read or parsed.
pub(crate) fn read_wdt(
    storage: &mut InstallStorage,
    listfile: &Listfile,
    placement: &Placement,
) -> Result<Vec<Option<MapFileDataIds>>, CliError> {
    let name = placement.internal_name;
    let wdt_path = format!("world/maps/{name}/{name}.wdt");
    let fdid = resolve_wdt_fdid(placement, listfile, &wdt_path)?;
    step("wdt.read", || Ok(parse_maid(&storage.read_fdid(fdid)?)?))
}

/// Returns the WDT FileDataID of a map, from the listfile or from the known table.
///
/// # Arguments
///
/// * `placement` - Placement of the map, which gives its id.
/// * `listfile` - The listfile restricted to the map.
/// * `wdt_path` - The WDT path, for example `world/maps/azeroth/azeroth.wdt`.
///
/// # Returns
///
/// The FileDataID.
///
/// # Errors
///
/// Returns [`CliError::Read`] when the WDT is neither in the listfile nor in the known table.
fn resolve_wdt_fdid(placement: &Placement, listfile: &Listfile, wdt_path: &str) -> Result<u32, CliError> {
    listfile
        .fdid_of(wdt_path)
        .or_else(|| KNOWN_WDT_FDIDS.iter().find(|(map_id, _)| *map_id == placement.map_id).map(|(_, fdid)| *fdid))
        .ok_or_else(|| {
            CliError::Read(WowReadError::MissingFile(format!("{wdt_path} is not in the community listfile")))
        })
}

/// Maps every root file of a map's `MAID` records to its listfile path.
///
/// # Arguments
///
/// * `records` - The `MAID` records of the WDT.
/// * `listfile` - The listfile restricted to the map.
///
/// # Returns
///
/// The listfile path of each root FileDataID that appears in `records`.
pub(crate) fn root_names_of(records: &[Option<MapFileDataIds>], listfile: &Listfile) -> HashMap<u32, String> {
    let ids: HashSet<u32> = records.iter().flatten().map(|record| record.root_adt).filter(|id| *id != 0).collect();
    listfile.paths_of(&ids)
}

/// Returns the ADT `(x, y)` of a `MAID` slot: from the root file's listfile name, or from the slot itself.
///
/// The listfile name is checked against the slot. A mismatch is logged as `adt.maid_order_mismatch` and the name wins.
///
/// # Arguments
///
/// * `index` - Slot index `y * 64 + x` in the `MAID` list.
/// * `root_fdid` - FileDataID of the root file (may be 0).
/// * `root_names` - Listfile paths of the root files, keyed by FileDataID.
/// * `name` - Internal map name.
///
/// # Returns
///
/// The ADT `(x, y)` in the map's own numbering.
///
/// # Errors
///
/// Returns [`CliError::Read`] when the listfile name gives coordinates outside the 64 x 64 grid, which the Python importer
/// reports as a `ValueError`.
pub(crate) fn resolve_adt_coords(
    index: usize,
    root_fdid: u32,
    root_names: &HashMap<u32, String>,
    name: &str,
) -> Result<(i32, i32), CliError> {
    let parsed = if root_fdid == 0 {
        None
    } else {
        root_names.get(&root_fdid).and_then(|path| parse_adt_path(path, name))
    };
    match parsed {
        Some((x, y)) => {
            let slot = maid_index(x, y)?;
            if slot != index {
                tracing::warn!(event = "adt.maid_order_mismatch", maid_index = index as u64, x = x as u64, y = y as u64);
            }
            Ok((to_i32(x), to_i32(y)))
        }
        None => Ok((to_i32(index % GRID_SIZE), to_i32(index / GRID_SIZE))),
    }
}

/// Converts a grid coordinate to `i32`. Grid coordinates are below 64, so the conversion always succeeds.
///
/// # Arguments
///
/// * `value` - The coordinate.
///
/// # Returns
///
/// The coordinate as `i32`, saturated on overflow.
fn to_i32(value: usize) -> i32 {
    i32::try_from(value).unwrap_or(i32::MAX)
}

/// Parses `world/maps/<name>/<name>_<x>_<y>.adt` into its two coordinates.
///
/// # Arguments
///
/// * `path` - The lowercase listfile path.
/// * `name` - Internal map name.
///
/// # Returns
///
/// The coordinates, or `None` when the path does not have that shape. A number too large for `usize` is returned as
/// `usize::MAX`, which the grid check then rejects.
fn parse_adt_path(path: &str, name: &str) -> Option<(usize, usize)> {
    let stem = path.strip_prefix(&format!("world/maps/{name}/{name}_"))?.strip_suffix(".adt")?;
    let (x, y) = stem.split_once('_')?;
    Some((parse_digits(x)?, parse_digits(y)?))
}

/// Parses a run of ASCII digits.
///
/// # Arguments
///
/// * `text` - The text to parse.
///
/// # Returns
///
/// The number, saturated at `usize::MAX`, or `None` when the text is empty or has a non-digit.
fn parse_digits(text: &str) -> Option<usize> {
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    Some(text.parse::<usize>().unwrap_or(usize::MAX))
}

/// Plans the root files of a map, as the `dem.plan` step does.
///
/// # Arguments
///
/// * `records` - The `MAID` records of the WDT.
/// * `listfile` - The listfile restricted to the map.
/// * `placement` - Placement of the map.
/// * `stats` - Counters of the run; updated in place.
///
/// # Returns
///
/// The root files to read, in `MAID` order.
///
/// # Errors
///
/// Returns [`CliError::Read`] or [`CliError::Import`] for a coordinate that is outside the grid, and [`CliError::Encode`]
/// for an ADT outside the placement's footprint.
fn plan_roots(
    records: &[Option<MapFileDataIds>],
    listfile: &Listfile,
    placement: &Placement,
    stats: &mut DemStats,
) -> Result<Vec<RootAdt>, CliError> {
    let name = placement.internal_name;
    let root_names = root_names_of(records, listfile);
    let mut roots = Vec::new();
    for (index, record) in records.iter().enumerate() {
        let Some(record) = record else {
            continue;
        };
        stats.adt_entries += 1;
        let (x, y) = resolve_adt_coords(index, record.root_adt, &root_names, name)?;
        if placement.exclusion.excludes(x, y) {
            stats.excluded += 1;
            continue;
        }
        if record.root_adt == 0 {
            stats.without_root += 1;
            continue;
        }
        world_cell(placement, x, y)?;
        roots.push(RootAdt { x, y, root_fdid: record.root_adt });
    }
    if stats.excluded > 0 {
        tracing::info!(event = "adt.excluded", map_id = placement.map_id, count = stats.excluded);
    }
    Ok(roots)
}

/// Creates the worker pool of a run: one worker per CPU, at most [`MAX_WORKERS`].
///
/// # Returns
///
/// The pool and its number of workers.
///
/// # Errors
///
/// Returns [`CliError::Import`] when the pool cannot be started.
pub(crate) fn worker_pool() -> Result<(ThreadPool, usize), CliError> {
    let cpus = std::thread::available_parallelism().map_or(1, NonZeroUsize::get);
    let workers = cpus.clamp(1, MAX_WORKERS);
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(workers)
        .build()
        .map_err(|error| CliError::Import(format!("cannot start the worker pool: {error}")))?;
    Ok((pool, workers))
}

/// Reads and bakes the zoom-7 tile of every planned root file.
///
/// Reads happen on this thread in batches of two jobs per worker. Each batch is baked in parallel. Unreadable files are
/// counted and logged; a failed bake is counted and logged as `dem.encode_failed`.
///
/// # Arguments
///
/// * `storage` - Open CASC storage of the install.
/// * `pool` - The worker pool.
/// * `workers` - Number of workers of the pool; sets the batch size.
/// * `roots` - The planned root files.
/// * `settings` - Environment settings; `tiles_dir` receives the tiles.
/// * `placement` - Placement of the map.
/// * `stats` - Counters of the run; updated in place.
///
/// # Returns
///
/// The map coordinates of the ADTs whose tile was written, and their world cells.
///
/// # Errors
///
/// Returns [`CliError::Read`] for a read error that is not a skip or a format error, and [`CliError::Encode`] when a
/// world cell is invalid.
fn bake_roots(
    storage: &mut InstallStorage,
    pool: &ThreadPool,
    workers: usize,
    roots: &[RootAdt],
    settings: &Settings,
    placement: &Placement,
    stats: &mut DemStats,
) -> Result<(BTreeSet<(i32, i32)>, BTreeSet<(i32, i32)>), CliError> {
    let mut base = BTreeSet::new();
    let mut touched = BTreeSet::new();
    let span = tracing::Span::current();
    step("dem.encode_z7", || {
        for batch in roots.chunks(workers * 2) {
            let mut jobs: Vec<(RootAdt, (i32, i32), Vec<u8>)> = Vec::with_capacity(batch.len());
            for root in batch {
                match storage.read_fdid(root.root_fdid) {
                    Ok(bytes) => {
                        stats.adts_read += 1;
                        let world = world_cell(placement, root.x, root.y)?;
                        jobs.push((*root, world, bytes));
                    }
                    Err(error @ (WowReadError::EncryptedBlock { .. } | WowReadError::MissingFile(_))) => {
                        stats.skipped += 1;
                        tracing::warn!(
                            event = "dem.adt_skipped",
                            x = root.x,
                            y = root.y,
                            file_data_id = root.root_fdid,
                            reason = read_error_type(&error),
                            message = %error,
                        );
                    }
                    Err(error @ (WowReadError::Format(_) | WowReadError::UnsupportedBlock { .. })) => {
                        stats.errors += 1;
                        tracing::error!(
                            event = "dem.read_failed",
                            x = root.x,
                            y = root.y,
                            file_data_id = root.root_fdid,
                            error_type = read_error_type(&error),
                            error_message = %error,
                            stack = "",
                        );
                    }
                    Err(error) => return Err(CliError::Read(error)),
                }
            }

            let outcomes: Vec<Result<(), CliError>> = pool.install(|| {
                jobs.par_iter()
                    .map(|(root, world, bytes)| {
                        span.in_scope(|| encode_root(bytes, &settings.tiles_dir, *world, placement.min_terrain_z))
                    })
                    .collect()
            });
            for ((root, world, _), outcome) in jobs.iter().zip(outcomes) {
                match outcome {
                    Ok(()) => {
                        base.insert((root.x, root.y));
                        touched.insert(*world);
                        stats.dem_tiles_written += 1;
                    }
                    Err(error) => {
                        stats.errors += 1;
                        tracing::error!(
                            event = "dem.encode_failed",
                            x = root.x,
                            y = root.y,
                            error_type = error_type_of(&error),
                            error_message = %error,
                            stack = "",
                        );
                    }
                }
            }
        }
        Ok(())
    })?;
    Ok((base, touched))
}

/// Bakes the zoom-7 tile of one ADT from its root file and writes it.
///
/// # Arguments
///
/// * `bytes` - The raw root `.adt` file.
/// * `tiles_dir` - Root of the tile volume.
/// * `world` - The ADT's world cell, which names the tile.
/// * `min_terrain_z` - Sea-level baseline of the map, or `None`.
///
/// # Returns
///
/// `Ok(())` when the tile was written.
///
/// # Errors
///
/// Returns [`CliError::Read`] when the heights or holes cannot be parsed, [`CliError::Encode`] when the tile cannot be
/// encoded, and [`CliError::Io`] when it cannot be written.
fn encode_root(bytes: &[u8], tiles_dir: &Path, world: (i32, i32), min_terrain_z: Option<f32>) -> Result<(), CliError> {
    let heights = parse_root_heights(bytes)?;
    let holes = parse_root_holes(bytes)?;
    let png = bake_adt_png(heights, &holes, min_terrain_z)?;
    write_atomic(&dem_tile_file(tiles_dir, DEM_MAX_ZOOM, world.0, world.1), &png)
}

/// Rebuilds the DEM pyramid above the touched zoom-7 tiles, from zoom 6 down to zoom 0.
///
/// Each level composes its parents in parallel from the children on disk. A parent without any child is skipped.
///
/// # Arguments
///
/// * `tiles_dir` - Root of the tile volume.
/// * `touched` - The zoom-7 tiles written in this run.
/// * `pool` - The worker pool that composes the parents.
///
/// # Returns
///
/// The number of parents written per zoom level, from 6 down to 0.
///
/// # Errors
///
/// Returns the first error of a parent: [`CliError::Io`] for a file that cannot be read or written, or
/// [`CliError::Encode`] for a child that is not a valid DEM tile.
fn build_pyramid(
    tiles_dir: &Path,
    touched: &BTreeSet<(i32, i32)>,
    pool: &ThreadPool,
) -> Result<Vec<(u32, u64)>, CliError> {
    let span = tracing::Span::current();
    let mut current = touched.clone();
    let mut levels = Vec::new();
    for zoom in (DEM_MIN_ZOOM..DEM_MAX_ZOOM).rev() {
        let child_zoom = zoom + 1;
        let parents: BTreeSet<(i32, i32)> = current.iter().map(|(x, y)| parent_of(*x, *y)).collect();
        if parents.is_empty() {
            levels.push((zoom, 0));
            current.clear();
            continue;
        }

        let mut jobs: Vec<((i32, i32), Vec<(usize, usize, PathBuf)>)> = Vec::new();
        for &(parent_x, parent_y) in &parents {
            let children: Vec<(usize, usize, PathBuf)> = children_of(parent_x, parent_y)
                .into_iter()
                .filter_map(|(quadrant_x, quadrant_y, child_x, child_y)| {
                    let path = dem_tile_file(tiles_dir, child_zoom, child_x, child_y);
                    path.is_file().then_some((quadrant_x, quadrant_y, path))
                })
                .collect();
            if !children.is_empty() {
                jobs.push(((parent_x, parent_y), children));
            }
        }

        let composed: Vec<Result<(i32, i32), CliError>> = pool.install(|| {
            jobs.par_iter()
                .map(|(parent, children)| span.in_scope(|| compose_file(tiles_dir, zoom, *parent, children)))
                .collect()
        });
        let mut next = BTreeSet::new();
        for outcome in composed {
            next.insert(outcome?);
        }
        levels.push((zoom, next.len() as u64));
        current = next;
    }
    Ok(levels)
}

/// Composes one parent DEM tile from its children on disk and writes it.
///
/// # Arguments
///
/// * `tiles_dir` - Root of the tile volume.
/// * `zoom` - Zoom level of the parent.
/// * `parent` - The parent's `(x, y)` at `zoom`.
/// * `children` - The children that exist, as `(quadrant_x, quadrant_y, path)`.
///
/// # Returns
///
/// The parent's `(x, y)`.
///
/// # Errors
///
/// Returns [`CliError::Io`] when a child or the parent cannot be read or written, and [`CliError::Encode`] when a child is
/// not a valid 512 x 512 DEM tile.
fn compose_file(
    tiles_dir: &Path,
    zoom: u32,
    parent: (i32, i32),
    children: &[(usize, usize, PathBuf)],
) -> Result<(i32, i32), CliError> {
    let mut loaded: Vec<(u8, u8, Vec<u8>)> = Vec::with_capacity(children.len());
    for (quadrant_x, quadrant_y, path) in children {
        let bytes = fs::read(path).map_err(|source| CliError::Io { path: path.display().to_string(), source })?;
        loaded.push((quadrant(*quadrant_x), quadrant(*quadrant_y), bytes));
    }
    let inputs: Vec<DemChild<'_>> = loaded
        .iter()
        .map(|(quadrant_x, quadrant_y, png)| DemChild {
            quadrant_x: *quadrant_x,
            quadrant_y: *quadrant_y,
            png: png.as_slice(),
        })
        .collect();
    let png = compose_parent_png(&inputs)?;
    write_atomic(&dem_tile_file(tiles_dir, zoom, parent.0, parent.1), &png)?;
    Ok(parent)
}

/// Converts a quadrant index to `u8`. A quadrant is `0` or `1`, so an out-of-range value is kept out of range and the
/// composer rejects it.
///
/// # Arguments
///
/// * `index` - The quadrant index.
///
/// # Returns
///
/// The index as `u8`, or `u8::MAX` when it does not fit.
fn quadrant(index: usize) -> u8 {
    u8::try_from(index).unwrap_or(u8::MAX)
}

/// Returns the file of one DEM tile: `TILES_DIR/dem/<zoom>/<x>/<y>.png`.
///
/// # Arguments
///
/// * `tiles_dir` - Root of the tile volume.
/// * `zoom` - Zoom level of the tile.
/// * `x` - Tile column on the world grid at `zoom`.
/// * `y` - Tile row on the world grid at `zoom`.
///
/// # Returns
///
/// The path of the tile.
pub(crate) fn dem_tile_file(tiles_dir: &Path, zoom: u32, x: i32, y: i32) -> PathBuf {
    tiles_dir.join("dem").join(zoom.to_string()).join(x.to_string()).join(format!("{y}.png"))
}

/// Converts a map id to the `id` column of the `maps` table, which is an `integer`.
///
/// # Arguments
///
/// * `map_id` - The client map id.
///
/// # Returns
///
/// The id as `i32`.
///
/// # Errors
///
/// Returns [`CliError::Import`] when the id does not fit the column.
pub(crate) fn maps_row_id(map_id: u32) -> Result<i32, CliError> {
    i32::try_from(map_id).map_err(|_| CliError::Import(format!("map id {map_id} does not fit the maps table")))
}

/// Returns the bounding box of a set of ADT coordinates.
///
/// # Arguments
///
/// * `tiles` - The ADT coordinates.
///
/// # Returns
///
/// `(min_x, max_x, min_y, max_y)`, or `None` for an empty set.
fn bounds_of(tiles: &BTreeSet<(i32, i32)>) -> Option<(i32, i32, i32, i32)> {
    let min_x = tiles.iter().map(|(x, _)| *x).min()?;
    let max_x = tiles.iter().map(|(x, _)| *x).max()?;
    let min_y = tiles.iter().map(|(_, y)| *y).min()?;
    let max_y = tiles.iter().map(|(_, y)| *y).max()?;
    Some((min_x, max_x, min_y, max_y))
}

/// Formats the pyramid counts as a JSON object, in the order given: `{"6": 3, "5": 1}`.
///
/// # Arguments
///
/// * `levels` - `(zoom, count)` pairs.
///
/// # Returns
///
/// The JSON text, as the Python importer logs the dictionary.
pub(crate) fn pyramid_json(levels: &[(u32, u64)]) -> String {
    let pairs: Vec<String> = levels.iter().map(|(zoom, count)| format!("\"{zoom}\": {count}")).collect();
    format!("{{{}}}", pairs.join(", "))
}

/// Returns the name of a read error as the Python importer logs it.
///
/// # Arguments
///
/// * `error` - The error of the reader.
///
/// # Returns
///
/// The Python exception name, for example `FormatError`.
pub(crate) fn read_error_type(error: &WowReadError) -> &'static str {
    match error {
        WowReadError::Format(_) => "FormatError",
        WowReadError::MissingFile(_) => "MissingFileError",
        WowReadError::EncryptedBlock { .. } => "EncryptedBlockError",
        WowReadError::UnsupportedBlock { .. } => "UnsupportedBlockError",
        WowReadError::Source(_) => "OSError",
    }
}

/// Returns the name of a stage error as the Python importer logs it.
///
/// # Arguments
///
/// * `error` - The error of the stage.
///
/// # Returns
///
/// The Python exception name, or the Rust type name when there is no Python equivalent.
pub(crate) fn error_type_of(error: &CliError) -> &'static str {
    match error {
        CliError::Read(inner) => read_error_type(inner),
        CliError::Encode(EncodeError::Layout(_)) => "LayoutError",
        CliError::Encode(EncodeError::InvalidInput(_)) => "ValueError",
        CliError::Encode(_) => "EncodeError",
        CliError::Io { .. } => "OSError",
        CliError::Import(_) => "ImportFailedError",
        _ => "CliError",
    }
}
