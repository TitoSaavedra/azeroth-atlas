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
