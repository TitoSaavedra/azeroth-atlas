//! Command-line definition of `wowmap-import`, mirroring the Python importer's subcommands and flags.

use std::path::PathBuf;

use bakers::foliage::repack::DEFAULT_ZSTD_LEVEL;
use clap::{Args, Parser, Subcommand};

use crate::stages::buildings_chunks::BuildingsChunksArgs;
use crate::stages::npcs::NpcsArgs;
use crate::stages::npcs3d::Npcs3dArgs;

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

/// The subcommands. Every stage of the Python importer is ported to Rust.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Import one map, or every known map, into the world pyramid.
    Terrain(MapScope),
    /// Rebuild `world/liquids.png` from root ADT `MH2O` chunks.
    Liquids(MapScope),
    /// Bake Terrain-RGB elevation tiles (`z7..z0`) from root ADT heights.
    Dem(MapScope),
    /// Bake low-poly building meshes (`WMB2`) and their textures.
    Buildings(MapScope),
    /// Merge the `3d` tiles into one mesh per 4x4 ADT chunk and list them in `3d/index.json`.
    BuildingsChunks(BuildingsChunksArgs),
    /// Write foliage species metadata, `WTI1` instance tiles, near meshes and the impostor atlas.
    Foliage(FoliageScope),
    /// Losslessly Zstd-compress the foliage KTX2 pages into `foliage/pages-z`.
    FoliageRepack(RepackScope),
    /// Decode `QuestieDB` NPCs into Postgres.
    Npcs(NpcsArgs),
    /// Export every NPC with its details, positions and raw 3D assets to `NPCS3D_DIR`.
    Npcs3d(Npcs3dArgs),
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

/// Map selection plus the foliage flags.
#[derive(Debug, Args)]
pub struct FoliageScope {
    /// The map selection and the shared flags.
    #[command(flatten)]
    pub scope: MapScope,
    /// Maximum number of bakeable species, for spikes and tests.
    #[arg(long)]
    pub limit: Option<usize>,
    /// Octahedral views per side.
    #[arg(long, default_value_t = 8, value_parser = clap::value_parser!(u8).range(2..))]
    pub views: u8,
    /// Atlas tile size in pixels.
    #[arg(long, default_value_t = 128, value_parser = clap::value_parser!(u32).range(1..))]
    pub tile_size: u32,
    /// Maximum layers per atlas page (default: one species per page, views squared).
    #[arg(long)]
    pub max_layers: Option<u32>,
    /// Bake the KTX2 page atlases (headless wgpu).
    #[arg(long)]
    pub atlas: bool,
    /// Do not bake the KTX2 pages; kept for compatibility with the Python command line.
    #[arg(long = "no-atlas")]
    pub no_atlas: bool,
    /// Export near 3D meshes (`foliage/species/{index}.wmesh` and `.webp`).
    #[arg(long)]
    pub meshes: bool,
    /// Export only near meshes onto an existing atlas bake (implies `--meshes --no-atlas`).
    #[arg(long)]
    pub meshes_only: bool,
    /// Skip the raw RGBA8 `.bin` fallback pages.
    #[arg(long)]
    pub no_atlas_bin: bool,
    /// Ignored: the Rust baker always uses the headless wgpu device.
    #[arg(long, hide = true)]
    pub atlas_backend: Option<String>,
    /// Ignored: rayon decides the worker count from the available cores.
    #[arg(long, hide = true)]
    pub workers: Option<usize>,
}

/// Flags of the `foliage-repack` subcommand.
#[derive(Debug, Args)]
pub struct RepackScope {
    /// Layers per new page, a multiple of layers per species (default: one species per page).
    #[arg(long)]
    pub layers_per_page: Option<u32>,
    /// Zstandard compression level, 1 to 22.
    #[arg(long, default_value_t = DEFAULT_ZSTD_LEVEL)]
    pub zstd_level: i32,
    /// Repack only these old page indices, for example `0,1`.
    #[arg(long)]
    pub pages: Option<String>,
    /// Foliage directory to write to instead of `TILES_DIR/foliage`.
    #[arg(long)]
    pub output: Option<PathBuf>,
    /// Compress and report the sizes without writing anything.
    #[arg(long)]
    pub dry_run: bool,
    /// Also append the JSON log lines to this file.
    #[arg(long, env = "IMPORT_LOG_FILE", value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}
