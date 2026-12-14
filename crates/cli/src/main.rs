//! `wowmap-import`: reads the local `WoW` client read-only and writes the map tiles.
//!
//! This binary owns all I/O: the install, the listfile, the tile volume, the Postgres rows, the threads and the logs.
//! The pure parsers live in `wowread`, the pure transforms in `bakers` and the headless GPU impostor bake in `impostor`
//! and `basis`. Every subcommand of the Python importer is ported. Exit codes: `0` success, `1` runtime failure, `2`
//! usage or configuration error (including a missing `DATABASE_URL` when rows are written).

#![allow(
    clippy::doc_markdown,
    clippy::too_many_lines,
    clippy::type_complexity,
    clippy::needless_pass_by_value,
    clippy::items_after_statements,
    clippy::unnecessary_wraps,
    clippy::struct_excessive_bools,
    clippy::too_many_arguments,
    clippy::manual_let_else,
    clippy::single_match_else,
    clippy::similar_names,
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    clippy::case_sensitive_file_extension_comparisons,
    clippy::map_entry,
    clippy::redundant_closure_for_method_calls
)]

mod addons;
mod cli;
mod db;
mod error;
mod fs_io;
mod install;
mod progress;
mod settings;
mod stages;
mod telemetry;

use std::path::Path;
use std::process::ExitCode;
use std::time::Instant;

use bakers::world::LAYOUT;
use clap::Parser;

use crate::cli::{Cli, Command, FoliageScope, MapScope, RepackScope};
use crate::error::CliError;
use crate::settings::Settings;
use crate::stages::buildings::validate_map_ids;
use crate::stages::buildings_chunks::run_buildings_chunks;
use crate::stages::foliage::{FoliageOptions, run_foliage};
use crate::stages::foliage_repack::{parse_pages_arg, run_foliage_repack};
use crate::stages::npcs::{NpcsArgs, run_npcs_import};
use crate::stages::npcs3d::{Npcs3dArgs, run_npcs3d};
use crate::telemetry::{Redactions, elapsed_ms, step};

/// Runs the command given on the command line and returns its exit code.
///
/// Every run is wrapped in a `step` span named after the subcommand, so its start, end, duration and any error are
/// logged with the trace context.
fn main() -> ExitCode {
    let cli = Cli::parse();
    let redactions = Redactions::new();
    let telemetry = match telemetry::init(log_file_of(&cli.command), redactions.clone()) {
        Ok(telemetry) => telemetry,
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::from(1);
        }
    };

    let started = Instant::now();
    let outcome = step(step_name(&cli.command), || {
        dispatch(&cli.command, &redactions)
    });
    let code = match &outcome {
        Ok(()) => 0,
        Err(error) => exit_code(error),
    };
    tracing::info!(
        event = "run.end",
        exit_code = code,
        duration_ms = elapsed_ms(started)
    );
    telemetry.shutdown();
    ExitCode::from(code)
}

/// Runs one subcommand.
///
/// # Arguments
///
/// * `command` - The parsed subcommand.
/// * `redactions` - Shared set of values to hide from the logs; the install and tile paths are added here.
///
/// # Returns
///
/// `Ok(())` when the command finished.
///
/// # Errors
///
/// Returns the error of the stage the command runs.
fn dispatch(command: &Command, redactions: &Redactions) -> Result<(), CliError> {
    match command {
        Command::Terrain(scope) => run_map_scope(scope, redactions, stages::terrain::run_map),
        Command::Liquids(scope) => run_map_scope(scope, redactions, run_liquids_map),
        Command::Dem(scope) => run_map_scope(scope, redactions, run_dem_map),
        Command::Buildings(scope) => run_map_scope(scope, redactions, run_buildings_map),
        Command::BuildingsChunks(_) => run_buildings_chunks_command(redactions),
        Command::Foliage(scope) => run_foliage_scope(scope, redactions),
        Command::FoliageRepack(scope) => run_repack(scope),
        Command::Npcs(args) => run_npcs(args),
        Command::Npcs3d(args) => run_npcs3d_command(args),
    }
}

/// Runs the `liquids` stage for one map, refreshing its `maps` row when `write_db` is set.
///
/// # Arguments
///
/// * `settings` - Environment settings for the run.
/// * `map_id` - Client map id to process.
/// * `write_db` - Whether the `maps` row is touched, which is `!--no-db`.
///
/// # Returns
///
/// `Ok(())` when `world/liquids.png` was updated.
///
/// # Errors
///
/// Returns any error produced by [`stages::liquids::run_liquids`].
fn run_liquids_map(settings: &Settings, map_id: u32, write_db: bool) -> Result<(), CliError> {
    stages::liquids::run_liquids(settings, map_id, write_db).map(|_| ())
}

/// Runs the `dem` stage for one map, refreshing its `maps` row when `write_db` is set.
///
/// # Arguments
///
/// * `settings` - Environment settings for the run.
/// * `map_id` - Client map id to bake.
/// * `write_db` - Whether the `maps` row is touched, which is `!--no-db`.
///
/// # Returns
///
/// `Ok(())` when the DEM tiles and pyramid were written.
///
/// # Errors
///
/// Returns any error produced by [`stages::dem::run_dem`].
fn run_dem_map(settings: &Settings, map_id: u32, write_db: bool) -> Result<(), CliError> {
    stages::dem::run_dem(settings, map_id, write_db).map(|_| ())
}

/// Runs the `buildings` stage for one map, refreshing its `maps` row when `write_db` is set.
///
/// # Arguments
///
/// * `settings` - Environment settings for the run.
/// * `map_id` - Client map id to bake.
/// * `write_db` - Whether the `maps` row is touched, which is `!--no-db`.
///
/// # Returns
///
/// `Ok(())` when the `WMB2` tiles and textures were written.
///
/// # Errors
///
/// Returns any error produced by [`stages::buildings::run_buildings`].
fn run_buildings_map(settings: &Settings, map_id: u32, write_db: bool) -> Result<(), CliError> {
    stages::buildings::run_buildings(settings, map_id, write_db).map(|_| ())
}

/// Runs the `buildings-chunks` subcommand.
///
/// # Arguments
///
/// * `redactions` - Shared set of values to hide; receives the tile path.
///
/// # Returns
///
/// `Ok(())` when every chunk and the index were written.
///
/// # Errors
///
/// Returns [`CliError::MissingEnv`] when `TILES_DIR` is not set and the error of the stage.
fn run_buildings_chunks_command(redactions: &Redactions) -> Result<(), CliError> {
    let settings = Settings::tiles_only_from_env()?;
    register_redactions(&settings, redactions);
    run_buildings_chunks(&settings).map(|_| ())
}

/// Runs the `foliage` subcommand for one map or for every known map.
///
/// # Arguments
///
/// * `scope` - The map selection and the foliage flags.
/// * `redactions` - Shared set of values to hide; receives the install and tile paths.
///
/// # Returns
///
/// `Ok(())` when the instance tiles and the index were written.
///
/// # Errors
///
/// Returns [`CliError::Usage`] for an invalid selection or page configuration, [`CliError::MissingEnv`] for a missing
/// environment variable, and the error of the stage.
fn run_foliage_scope(scope: &FoliageScope, redactions: &Redactions) -> Result<(), CliError> {
    let map_ids = select_maps(&scope.scope)?;
    validate_map_ids(&map_ids)?;
    let write_db = !scope.scope.no_db;
    let settings = Settings::from_env(write_db)?;
    register_redactions(&settings, redactions);
    if let Some(backend) = &scope.atlas_backend {
        tracing::warn!(
            event = "arg.ignored",
            flag = "--atlas-backend",
            value = backend.as_str(),
            message = "the Rust baker always uses the headless wgpu device"
        );
    }
    if let Some(workers) = scope.workers {
        tracing::warn!(
            event = "arg.ignored",
            flag = "--workers",
            value = workers,
            message = "rayon uses the available cores"
        );
    }
    let options = FoliageOptions {
        limit: scope.limit,
        views: scope.views,
        tile_size: scope.tile_size,
        max_layers: scope.max_layers,
        atlas: scope.atlas && !scope.no_atlas,
        meshes: scope.meshes || scope.meshes_only,
        meshes_only: scope.meshes_only,
        write_bin: !scope.no_atlas_bin,
    };
    run_foliage(&settings, &map_ids, write_db, &options).map(|_| ())
}

/// Runs the `foliage-repack` subcommand.
///
/// # Arguments
///
/// * `scope` - The repack flags.
///
/// # Returns
///
/// `Ok(())` when the pages (and, on a full run, the index and tiles) were written.
///
/// # Errors
///
/// Returns [`CliError::Usage`] for an invalid page list, [`CliError::MissingEnv`] for a missing environment variable,
/// and the error of the stage.
fn run_repack(scope: &RepackScope) -> Result<(), CliError> {
    let settings = Settings::tiles_only_from_env()?;
    let pages = scope.pages.as_deref().map(parse_pages_arg).transpose()?;
    let layers = scope.layers_per_page.map(i64::from);
    let stats = run_foliage_repack(
        &settings.tiles_dir,
        scope.output.as_deref(),
        layers,
        scope.zstd_level,
        pages.as_deref(),
        scope.dry_run,
    )?;
    tracing::info!(
        event = "foliage.repack_summary",
        dry_run = stats.dry_run,
        index_written = stats.index_written,
        species = stats.species,
        pages = stats.pages_written,
        old_bytes = stats.old_bytes,
        new_bytes = stats.new_bytes,
    );
    Ok(())
}

/// Runs the `npcs` subcommand.
///
/// # Arguments
///
/// * `args` - The parsed flags.
///
/// # Returns
///
/// `Ok(())` when the QuestieDB entries were decoded and, unless `--no-db`, upserted.
///
/// # Errors
///
/// Returns [`CliError::MissingEnv`] for a missing environment variable and the error of the stage.
fn run_npcs(args: &NpcsArgs) -> Result<(), CliError> {
    let write_db = !args.no_db;
    let settings = Settings::from_env(write_db)?;
    run_npcs_import(&settings, write_db, args.include_enemies).map(|_| ())
}

/// Runs the `npcs-3d` subcommand.
///
/// # Arguments
///
/// * `args` - The parsed flags.
///
/// # Returns
///
/// `Ok(())` when the NPC records, tables and models were written.
///
/// # Errors
///
/// Returns [`CliError::MissingEnv`] when `NPCS3D_DIR` is not set and the error of the export.
fn run_npcs3d_command(args: &Npcs3dArgs) -> Result<(), CliError> {
    let settings = Settings::from_env(false)?;
    run_npcs3d(&settings, args).map(|_| ())
}

/// Runs a map-scoped subcommand for one map or for every known map.
///
/// A failing map is logged as `map.failed` and does not stop the others; the run fails at the end if any map failed.
///
/// # Arguments
///
/// * `scope` - The parsed flags: a map id or `--all`, and `--no-db`.
/// * `redactions` - Shared set of values to hide; receives the install and tile paths.
/// * `run_one` - Stage entry point called for each selected map, with the `write_db` flag (`!--no-db`).
///
/// # Returns
///
/// `Ok(())` when every selected map succeeded.
///
/// # Errors
///
/// Returns [`CliError::Usage`] when neither or both of `--map-id` and `--all` are given, [`CliError::MissingEnv`] for a
/// missing environment variable (`DATABASE_URL` included unless `--no-db` is given), and [`CliError::Import`] when at
/// least one map failed.
fn run_map_scope(
    scope: &MapScope,
    redactions: &Redactions,
    run_one: fn(&Settings, u32, bool) -> Result<(), CliError>,
) -> Result<(), CliError> {
    let map_ids = select_maps(scope)?;
    validate_map_ids(&map_ids)?;
    let write_db = !scope.no_db;
    let settings = Settings::from_env(write_db)?;
    register_redactions(&settings, redactions);

    let mut failed = 0usize;
    for map_id in map_ids {
        if let Err(error) = run_one(&settings, map_id, write_db) {
            failed += 1;
            tracing::error!(event = "map.failed", map_id, error_message = %error);
        }
    }
    if failed > 0 {
        return Err(CliError::Import(format!("{failed} map(s) failed")));
    }
    Ok(())
}

/// Lists the maps a map-scoped subcommand runs for: the one `--map-id`, or every map of the layout for `--all`.
///
/// # Arguments
///
/// * `scope` - The parsed flags: a map id or `--all`.
///
/// # Returns
///
/// The map ids, in the order the run processes them.
///
/// # Errors
///
/// Returns [`CliError::Usage`] when neither or both of `--map-id` and `--all` are given.
fn select_maps(scope: &MapScope) -> Result<Vec<u32>, CliError> {
    match (scope.map_id, scope.all) {
        (Some(map_id), false) => Ok(vec![map_id]),
        (None, true) => Ok(LAYOUT.iter().map(|placement| placement.map_id).collect()),
        (None, false) => Err(CliError::Usage("pass --map-id <ID> or --all".to_owned())),
        (Some(_), true) => Err(CliError::Usage(
            "--map-id and --all cannot be combined".to_owned(),
        )),
    }
}

/// Hides the install, tile, cache and database values from every later log line.
///
/// # Arguments
///
/// * `settings` - The settings whose paths and connection string are registered.
/// * `redactions` - Shared set of values to hide.
fn register_redactions(settings: &Settings, redactions: &Redactions) {
    redactions.add(&settings.wow_root.display().to_string(), "<WOW_ROOT>");
    redactions.add(&settings.tiles_dir.display().to_string(), "<TILES_DIR>");
    redactions.add(&settings.cache_dir.display().to_string(), "<CACHE_DIR>");
    if let Some(url) = &settings.database_url {
        redactions.add(url, "<DATABASE_URL>");
    }
}

/// The step name of a subcommand, matching the Python importer's root span names.
///
/// # Arguments
///
/// * `command` - The parsed subcommand.
///
/// # Returns
///
/// The name, for example `import.terrain`.
fn step_name(command: &Command) -> &'static str {
    match command {
        Command::Terrain(_) => "import.terrain",
        Command::Liquids(_) => "import.liquids",
        Command::Dem(_) => "import.dem",
        Command::Buildings(_) => "import.buildings",
        Command::BuildingsChunks(_) => "import.buildings_chunks",
        Command::Foliage(_) => "import.foliage",
        Command::FoliageRepack(_) => "import.foliage_repack",
        Command::Npcs(_) => "import.npcs",
        Command::Npcs3d(_) => "import.npcs_3d",
    }
}

/// The `--log-file` of a subcommand, if it was given.
///
/// # Arguments
///
/// * `command` - The parsed subcommand.
///
/// # Returns
///
/// The log file path, or `None`.
fn log_file_of(command: &Command) -> Option<&Path> {
    match command {
        Command::Terrain(scope)
        | Command::Liquids(scope)
        | Command::Dem(scope)
        | Command::Buildings(scope)
        | Command::Foliage(FoliageScope { scope, .. }) => scope.log_file.as_deref(),
        Command::FoliageRepack(scope) => scope.log_file.as_deref(),
        Command::BuildingsChunks(args) => args.log_file.as_deref(),
        Command::Npcs(args) => args.log_file.as_deref(),
        Command::Npcs3d(args) => args.log_file.as_deref(),
    }
}

/// Maps an error to its process exit code: `2` for usage and configuration errors, `1` for everything else.
///
/// # Arguments
///
/// * `error` - The error of the run.
///
/// # Returns
///
/// The exit code.
fn exit_code(error: &CliError) -> u8 {
    match error {
        CliError::MissingEnv(_) | CliError::Usage(_) => 2,
        _ => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Lookup with the three path variables set and `DATABASE_URL` unset, as a run without a database needs.
    fn lookup_without_database(name: &str) -> Option<String> {
        match name {
            "WOW_ROOT" | "TILES_DIR" | "CACHE_DIR" => Some("some/path".to_owned()),
            _ => None,
        }
    }

    #[test]
    fn terrain_without_no_db_is_a_database_write() {
        let cli =
            Cli::try_parse_from(["wowmap-import", "terrain", "--map-id", "0"]).expect("parse cli");
        assert!(matches!(
            cli.command,
            Command::Terrain(MapScope {
                map_id: Some(0),
                no_db: false,
                ..
            })
        ));
    }

    #[test]
    fn database_write_without_database_url_is_a_configuration_error() {
        let err = Settings::from_lookup(true, lookup_without_database)
            .expect_err("DATABASE_URL is required when rows are written");
        assert!(matches!(err, CliError::MissingEnv("DATABASE_URL")));
        assert_eq!(exit_code(&err), 2);
    }

    #[test]
    fn no_db_run_does_not_need_database_url() {
        let settings = Settings::from_lookup(false, lookup_without_database).expect("settings");
        assert_eq!(settings.database_url, None);
    }

    #[test]
    fn select_maps_takes_the_one_map_id() {
        let scope = MapScope {
            map_id: Some(1),
            all: false,
            no_db: false,
            log_file: None,
        };
        assert_eq!(select_maps(&scope).expect("one map"), vec![1]);
    }

    #[test]
    fn select_maps_with_all_takes_every_layout_map() {
        let scope = MapScope {
            map_id: None,
            all: true,
            no_db: false,
            log_file: None,
        };
        assert_eq!(select_maps(&scope).expect("all maps").len(), LAYOUT.len());
    }

    #[test]
    fn select_maps_without_selection_is_a_usage_error() {
        let scope = MapScope {
            map_id: None,
            all: false,
            no_db: false,
            log_file: None,
        };
        let err = select_maps(&scope).expect_err("a selection is required");
        assert!(matches!(err, CliError::Usage(_)));
        assert_eq!(exit_code(&err), 2);
    }

    #[test]
    fn select_maps_with_both_selections_is_a_usage_error() {
        let scope = MapScope {
            map_id: Some(0),
            all: true,
            no_db: false,
            log_file: None,
        };
        let err = select_maps(&scope).expect_err("the selections conflict");
        assert!(matches!(err, CliError::Usage(_)));
    }

    #[test]
    fn liquids_with_no_db_parses_map_scope() {
        let cli = Cli::try_parse_from(["wowmap-import", "liquids", "--map-id", "1", "--no-db"])
            .expect("parse cli");
        assert!(matches!(
            cli.command,
            Command::Liquids(MapScope {
                map_id: Some(1),
                all: false,
                no_db: true,
                ..
            })
        ));
    }

    #[test]
    fn dem_without_no_db_is_a_database_write() {
        let cli =
            Cli::try_parse_from(["wowmap-import", "dem", "--map-id", "0"]).expect("parse cli");
        assert!(matches!(
            cli.command,
            Command::Dem(MapScope {
                map_id: Some(0),
                no_db: false,
                ..
            })
        ));
    }

    #[test]
    fn dem_with_no_db_parses_map_scope() {
        let cli = Cli::try_parse_from(["wowmap-import", "dem", "--map-id", "0", "--no-db"])
            .expect("parse cli");
        assert!(matches!(
            cli.command,
            Command::Dem(MapScope {
                map_id: Some(0),
                all: false,
                no_db: true,
                ..
            })
        ));
    }

    #[test]
    fn foliage_parses_the_atlas_and_mesh_flags() {
        let cli = Cli::try_parse_from([
            "wowmap-import",
            "foliage",
            "--map-id",
            "0",
            "--atlas",
            "--meshes",
            "--limit",
            "5",
            "--views",
            "16",
        ])
        .expect("parse cli");
        let Command::Foliage(scope) = cli.command else {
            panic!("expected foliage");
        };
        assert!(scope.atlas);
        assert!(scope.meshes);
        assert_eq!(scope.limit, Some(5));
        assert_eq!(scope.views, 16);
    }

    #[test]
    fn foliage_repack_parses_the_page_list() {
        let cli = Cli::try_parse_from([
            "wowmap-import",
            "foliage-repack",
            "--pages",
            "0,1",
            "--dry-run",
        ])
        .expect("parse cli");
        let Command::FoliageRepack(scope) = cli.command else {
            panic!("expected foliage-repack");
        };
        assert_eq!(scope.pages.as_deref(), Some("0,1"));
        assert!(scope.dry_run);
    }

    #[test]
    fn npcs_parses_include_enemies() {
        let cli = Cli::try_parse_from(["wowmap-import", "npcs", "--include-enemies", "--no-db"])
            .expect("parse cli");
        let Command::Npcs(args) = cli.command else {
            panic!("expected npcs");
        };
        assert!(args.include_enemies);
        assert!(args.no_db);
    }
}
