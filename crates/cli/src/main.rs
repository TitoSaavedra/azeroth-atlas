//! `wowmap-import`: reads the local `WoW` client read-only and writes the map tiles.
//!
//! This binary owns all I/O: the install, the listfile, the tile volume, the Postgres `maps` rows, the threads and the logs.
//! The pure parsers live in `wowread` and the pure transforms in `bakers`. The `terrain`, `liquids` and `dem` subcommands
//! are ported to Rust and write the `maps` rows as the Python importer does, unless `--no-db` is given; the other
//! subcommands report that the Python importer must run them. Exit codes: `0` success, `1` runtime failure, `2` usage or
//! configuration error (including a missing `DATABASE_URL` when rows are written).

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

use crate::cli::{Cli, Command, MapScope};
use crate::error::CliError;
use crate::settings::Settings;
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
/// Returns [`CliError::NotPorted`] for the stub subcommands, and any error of the stage it runs.
fn dispatch(command: &Command, redactions: &Redactions) -> Result<(), CliError> {
    match command {
        Command::Terrain(scope) => run_map_scope(scope, redactions, stages::terrain::run_map),
        Command::Liquids(scope) => run_map_scope(scope, redactions, run_liquids_map),
        Command::Dem(scope) => run_map_scope(scope, redactions, run_dem_map),
        Command::Buildings(_) => Err(CliError::NotPorted("buildings")),
        Command::Foliage(_) => Err(CliError::NotPorted("foliage")),
        Command::FoliageRepack(_) => Err(CliError::NotPorted("foliage-repack")),
        Command::Npcs(_) => Err(CliError::NotPorted("npcs")),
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
        Command::Foliage(_) => "import.foliage",
        Command::FoliageRepack(_) => "import.foliage_repack",
        Command::Npcs(_) => "import.npcs",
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
        | Command::Foliage(scope) => scope.log_file.as_deref(),
        Command::FoliageRepack(only) | Command::Npcs(only) => only.log_file.as_deref(),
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
}
