//! Command-line definition of `wowmap-import`, mirroring the Python importer's subcommands and flags.

use std::path::PathBuf;

use clap::{Args, Parser, Subcommand};

/// Top-level command line.
#[derive(Debug, Parser)]
#[command(
    name = "wowmap-import",
    version,
    about = "Read the local WoW client (read-only) and build the map tiles."
)]
pub struct Cli {
    /// The subcommand to run.
    #[command(subcommand)]
    pub command: Command,
}

/// The subcommands. Only `terrain` runs in this build; the others are reserved for the Python importer.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Import one map, or every known map, into the world pyramid.
    Terrain(MapScope),
    /// Rebuild `world/liquids.png` from root ADT `MH2O` chunks (not ported yet).
    Liquids(MapScope),
    /// Bake Terrain-RGB elevation tiles from root ADT heights (not ported yet).
    Dem(MapScope),
    /// Bake low-poly building meshes (not ported yet).
    Buildings(MapScope),
    /// Write foliage species metadata and instance tiles (not ported yet).
    Foliage(MapScope),
    /// Losslessly Zstd-compress the foliage KTX2 pages (not ported yet).
    FoliageRepack(LogOnly),
    /// Decode `QuestieDB` NPCs into Postgres (not ported yet).
    Npcs(LogOnly),
    /// Run the collision extraction checks of one map and write `collision-check.json`.
    CollisionCheck(CollisionCheckArgs),
    /// Build the route data files (area grids, transport snapshot, route index) from the client tables and the
    /// curated transport file.
    RouteData(RouteDataArgs),
    /// Bake navmesh tiles (C2) and walkability overlays (C3) of one map or every map.
    Navmesh(NavmeshArgs),
    /// Check live navmesh tiles against probes and the overlay (read-only).
    NavmeshCheck(NavmeshCheckArgs),
}

/// Flags of `navmesh-check`.
#[derive(Debug, Args)]
pub struct NavmeshCheckArgs {
    /// Local probes file (8.6).
    #[arg(long, value_name = "FILE")]
    pub probes: PathBuf,
    /// Overlay samples per run (0 = skip).
    #[arg(long, default_value_t = 0)]
    pub overlay_sample: u32,
}

/// Flags of `navmesh`.
#[derive(Debug, Args)]
pub struct NavmeshArgs {
    /// Map selection (`--map-id ID` or `--all`) and the shared flags; `--no-db` is accepted and ignored.
    #[command(flatten)]
    pub scope: MapScope,
    /// Bake only these ADTs (`AX_AY`, two digits each); others keep their index entries.
    #[arg(long, value_delimiter = ',', value_name = "AX_AY,...")]
    pub adts: Vec<String>,
    /// Ignore stored input hashes and bake every selected ADT.
    #[arg(long)]
    pub force: bool,
    /// Sub-tiles per ADT side for this run (4 or 8; part of the settings hash).
    #[arg(long, default_value_t = 4, value_name = "K")]
    pub subtiles_per_adt: u8,
    /// Bake threads; default from `NAV_BAKE_THREADS`, then the memory formula.
    #[arg(long, value_name = "N")]
    pub threads: Option<usize>,
    /// Print what would bake and why; write nothing; take no lock.
    #[arg(long)]
    pub dry_run: bool,
    /// Remove a stale `nav/v1/{mapId}/.lock` before starting.
    #[arg(long)]
    pub break_lock: bool,
    /// Print the input manifest of one ADT and its diff against the last bake; bake nothing.
    #[arg(long, value_name = "AX_AY")]
    pub explain: Option<String>,
    /// Write per-sub-tile OBJ files of input and output into DIR (game-derived: a `.me/` path).
    #[arg(long, value_name = "DIR")]
    pub debug_dump: Option<PathBuf>,
}

/// Flags of `route-data`.
#[derive(Debug, Args)]
pub struct RouteDataArgs {
    /// Remove a stale `route/v1/.lock` left by a crashed run before starting.
    #[arg(long)]
    pub break_lock: bool,
    /// Also append the JSON log lines to this file.
    #[arg(long, env = "IMPORT_LOG_FILE", value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

/// Flags of `collision-check`.
#[derive(Debug, Args)]
pub struct CollisionCheckArgs {
    /// Map id to check.
    #[arg(long = "map-id", value_name = "ID")]
    pub map_id: u32,
    /// ADT tiles to gather, as `AX_AY` tokens separated by commas (default: every ADT of the map).
    #[arg(long, value_name = "AX_AY,...")]
    pub tiles: Option<String>,
    /// CSV of ground points with the header `id,x,y,z`, in frame F on the map.
    #[arg(long = "ground-points", value_name = "CSV")]
    pub ground_points: Option<PathBuf>,
    /// Also write `collision-<unique_id>.obj` with the collision triangles of this placement.
    #[arg(long = "export-obj", value_name = "UNIQUE_ID")]
    pub export_obj: Option<u32>,
    /// Folder that receives `collision-check.json`; it is created when missing.
    #[arg(long, value_name = "DIR")]
    pub out: PathBuf,
    /// Also append the JSON log lines to this file.
    #[arg(long, env = "IMPORT_LOG_FILE", value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

/// Map selection and shared flags of the map-scoped subcommands.
#[derive(Debug, Args)]
pub struct MapScope {
    /// Map id, for example 0 (Eastern Kingdoms), 1 (Kalimdor) or 2991 (Isla Zephras).
    #[arg(
        long = "map-id",
        visible_alias = "map",
        value_name = "ID",
        conflicts_with = "all"
    )]
    pub map_id: Option<u32>,
    /// Import every known map.
    #[arg(long, conflicts_with = "map_id")]
    pub all: bool,
    /// Write files only; do not update the `maps` rows.
    #[arg(long)]
    pub no_db: bool,
    /// Also append the JSON log lines to this file.
    #[arg(long, env = "IMPORT_LOG_FILE", value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

/// Flags of the subcommands that take no map selection.
#[derive(Debug, Args)]
pub struct LogOnly {
    /// Skip writing rows to Postgres.
    #[arg(long)]
    pub no_db: bool,
    /// Also append the JSON log lines to this file.
    #[arg(long, env = "IMPORT_LOG_FILE", value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}
