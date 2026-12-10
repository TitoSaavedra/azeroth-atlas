//! Shared helpers: argument parsing, statistics, file layout and fragments.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use crate::adapter::{MapGrid, NavWorld, TileCoord, encode_tile_file, fnv64};
use crate::json::{Value, num, num_usize, obj};
use crate::scene::{Scene, Settings, World};

/// Parsed command line: the subcommand, `--key value` options and flags.
pub struct Args {
    /// The subcommand.
    pub command: String,
    options: HashMap<String, String>,
}

impl Args {
    /// Parses `args` (without the program name).
    ///
    /// # Errors
    /// Returns a message when there is no subcommand or an option has no value.
    pub fn parse(args: &[String]) -> Result<Args, String> {
        let command = args.first().ok_or("missing subcommand")?.clone();
        let mut options = HashMap::new();
        let mut index = 1;
        while index < args.len() {
            let key = args[index]
                .strip_prefix("--")
                .ok_or_else(|| format!("unexpected argument {}", args[index]))?
                .to_string();
            let is_flag = matches!(key.as_str(), "probe" | "no-write");
            if is_flag {
                options.insert(key, "1".to_string());
                index += 1;
            } else {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| format!("option --{key} needs a value"))?;
                options.insert(key, value.clone());
                index += 2;
            }
        }
        Ok(Args { command, options })
    }

    /// Returns the option `key`, or `default`.
    #[must_use]
    pub fn get(&self, key: &str, default: &str) -> String {
        self.options
            .get(key)
            .cloned()
            .unwrap_or_else(|| default.to_string())
    }

    /// Returns the option `key` parsed as a number, or `default`.
    #[must_use]
    pub fn number<T: std::str::FromStr>(&self, key: &str, default: T) -> T {
        self.options
            .get(key)
            .and_then(|text| text.parse().ok())
            .unwrap_or(default)
    }

    /// Returns `true` when the flag `key` is present.
    #[must_use]
    pub fn flag(&self, key: &str) -> bool {
        self.options.contains_key(key)
    }
}

/// Median of a list (average of the two middle values for even lengths).
#[must_use]
pub fn median(values: &[f64]) -> f64 {
    percentile(values, 50.0)
}

/// Percentile with linear interpolation between ranks; `0.0` for an empty list.
#[must_use]
#[allow(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]
pub fn percentile(values: &[f64], percent: f64) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let rank = percent / 100.0 * (sorted.len() - 1) as f64;
    let low = rank.floor() as usize;
    let high = rank.ceil() as usize;
    let weight = rank - rank.floor();
    sorted[low] * (1.0 - weight) + sorted[high] * weight
}

/// Milliseconds of a duration.
#[must_use]
pub fn ms(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1000.0
}

/// Microseconds of a duration.
#[must_use]
pub fn us(duration: Duration) -> f64 {
    duration.as_secs_f64() * 1_000_000.0
}

/// Runs `work` and returns its result with the elapsed time.
pub fn timed<T>(work: impl FnOnce() -> T) -> (T, Duration) {
    let start = Instant::now();
    let result = work();
    (result, start.elapsed())
}

/// Lowercase hex sha256 of bytes.
#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    navmesh_rs::detour::content_hash(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Polygon counts per area as a JSON object keyed by area id (`"7"` holds ids 7 and above).
#[must_use]
pub fn area_counts_json(counts: &[u32; 8]) -> Value {
    Value::Obj(
        counts
            .iter()
            .enumerate()
            .filter(|(_, count)| **count > 0)
            .map(|(area, count)| (area.to_string(), num(*count)))
            .collect(),
    )
}

/// Settings hash used in tile file headers: FNV-1a of the settings JSON.
#[must_use]
pub fn settings_hash(settings: &Settings) -> u64 {
    fnv64(settings.raw.to_json().as_bytes())
}

/// Path of a tile file in `work`.
#[must_use]
pub fn tile_path(work: &Path, world_id: u32, cells: i32, coord: TileCoord) -> PathBuf {
    work.join("tiles").join(format!(
        "w{world_id}_n{cells}_t{}_{}.tile",
        coord.x, coord.y
    ))
}

/// Writes a tile file with its header.
///
/// # Errors
/// Returns a message when the file cannot be written.
pub fn write_tile_file(
    work: &Path,
    world: &World,
    settings: &Settings,
    coord: TileCoord,
    dnav: &[u8],
) -> Result<(), String> {
    let path = tile_path(work, world.id, settings.cells_per_tile_side, coord);
    fs::create_dir_all(path.parent().unwrap_or(work)).map_err(|e| e.to_string())?;
    let bytes = encode_tile_file(world.id, coord, settings_hash(settings), dnav);
    fs::write(&path, bytes).map_err(|e| format!("write {}: {e}", path.display()))
}

/// Reads the tile file of `coord`, or `None` when the tile has no file.
#[must_use]
pub fn read_tile_file(work: &Path, world_id: u32, cells: i32, coord: TileCoord) -> Option<Vec<u8>> {
    fs::read(tile_path(work, world_id, cells, coord)).ok()
}

/// Lists the tiles of `world` that have a file in `work`.
#[must_use]
pub fn tiles_on_disk(work: &Path, world: &World, settings: &Settings) -> Vec<TileCoord> {
    world
        .tiles
        .iter()
        .map(|tile| TileCoord {
            x: tile.tx,
            y: tile.ty,
        })
        .filter(|coord| tile_path(work, world.id, settings.cells_per_tile_side, *coord).exists())
        .collect()
}

/// Builds a `NavWorld` for `world` and loads every listed tile from disk (prepare then commit).
///
/// # Errors
/// Returns a message when a tile file is missing or does not load.
pub fn load_world(
    work: &Path,
    world: &World,
    settings: &Settings,
    load: &[TileCoord],
    known: &[TileCoord],
) -> Result<NavWorld, String> {
    let grid = MapGrid::of_world(world);
    let mut nav = NavWorld::new(&grid, settings, settings_hash(settings), known)
        .map_err(|e| e.to_string())?;
    for coord in load {
        let bytes = read_tile_file(work, world.id, settings.cells_per_tile_side, *coord)
            .ok_or_else(|| {
                format!(
                    "tile file for ({}, {}) not found; run bake first",
                    coord.x, coord.y
                )
            })?;
        let prepared = nav.prepare_tile(&bytes).map_err(|e| e.to_string())?;
        nav.commit(prepared).map_err(|e| e.to_string())?;
    }
    Ok(nav)
}

/// Loads every tile of `world` that has a file.
///
/// # Errors
/// Returns a message when a tile does not load.
pub fn load_all(work: &Path, world: &World, settings: &Settings) -> Result<NavWorld, String> {
    let on_disk = tiles_on_disk(work, world, settings);
    load_world(work, world, settings, &on_disk, &on_disk)
}

/// Writes a fragment `name.json` into `work/fragments`.
///
/// # Errors
/// Returns a message when the file cannot be written.
pub fn write_fragment(work: &Path, name: &str, value: &Value) -> Result<(), String> {
    let dir = work.join("fragments");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("{name}.json"));
    fs::write(&path, value.to_pretty()).map_err(|e| format!("write {}: {e}", path.display()))
}

/// Reads a fragment, or `None` when it does not exist.
#[must_use]
pub fn read_fragment(work: &Path, name: &str) -> Option<Value> {
    let text = fs::read_to_string(work.join("fragments").join(format!("{name}.json"))).ok()?;
    crate::json::parse(&text).ok()
}

/// A common context for subcommands.
pub struct Ctx {
    /// The scene (only the worlds asked for are loaded).
    pub scene: Scene,
    /// Scratch directory for tiles and fragments.
    pub work: PathBuf,
}

/// Settings for `cells`: the sweep settings for 2000, the base settings otherwise.
#[must_use]
pub fn settings_for(scene: &Scene, cells: i32) -> &Settings {
    if cells == scene.sweep_settings.cells_per_tile_side {
        &scene.sweep_settings
    } else {
        &scene.settings
    }
}

/// JSON object for the tile count summary used by several fragments.
#[must_use]
pub fn count_obj(pairs: &[(&str, usize)]) -> Value {
    obj(pairs
        .iter()
        .map(|(name, count)| (*name, num_usize(*count)))
        .collect())
}

/// The probe handshake: print `PROBE <label>` and wait for one line on stdin.
/// With stdin at end of file the wait returns at once.
pub fn probe(label: &str, enabled: bool) {
    if !enabled {
        return;
    }
    println!("PROBE {label}");
    let mut line = String::new();
    let _ = std::io::stdin().read_line(&mut line);
}
