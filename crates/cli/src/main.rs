//! `wowmap-import`: reads the local `WoW` client read-only and writes the map tiles.
//!
//! This binary owns all I/O: the install, the listfile, the tile volume, the threads and the logs. The pure parsers
//! live in `wowread` and the pure transforms in `bakers`. Only the `terrain` subcommand is ported to Rust. The other
//! subcommands report that the Python importer must run them. Exit codes: `0` success, `1` runtime failure, `2` usage
//! or configuration error, `3` (only `navmesh`) published with failed ADTs.

mod cli;
mod collision_inputs;
mod collision_probes;
mod error;
mod fs_io;
mod install;
mod obj_export;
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
/// Returns [`CliError::DatabaseNotPorted`] for `terrain` without `--no-db`, [`CliError::NotPorted`] for the stub
/// subcommands, and any error of the stage it runs.
fn dispatch(command: &Command, redactions: &Redactions) -> Result<(), CliError> {
    match command {
        Command::Terrain(scope) => run_terrain(scope, redactions),
        Command::Liquids(_) => Err(CliError::NotPorted("liquids")),
        Command::Dem(_) => Err(CliError::NotPorted("dem")),
        Command::Buildings(_) => Err(CliError::NotPorted("buildings")),
        Command::Foliage(_) => Err(CliError::NotPorted("foliage")),
        Command::FoliageRepack(_) => Err(CliError::NotPorted("foliage-repack")),
        Command::Npcs(_) => Err(CliError::NotPorted("npcs")),
        Command::CollisionCheck(args) => {
            let settings = Settings::from_env(false)?.with_collision_cache_from_env()?;
            register_redactions(&settings, redactions);
            stages::collision_check::run(&settings, args)
        }
        Command::RouteData(args) => {
            let settings = Settings::from_env(false)?;
            register_redactions(&settings, redactions);
            stages::route_data::run(&settings, args).map(|_| ())
        }
        Command::Navmesh(args) => {
            let settings = Settings::from_env(false)?
                .with_collision_cache_from_env()?
                .with_nav_bake_from_env()?;
            register_redactions(&settings, redactions);
            stages::navmesh::run(&settings, args).map(|_| ())
        }
        Command::NavmeshCheck(args) => {
            let settings = Settings::from_env(false)?.with_collision_cache_from_env()?;
            register_redactions(&settings, redactions);
            stages::navmesh_check::run(&settings, args)
        }
    }
}

/// Runs the `terrain` subcommand for one map or for every known map.
///
/// A failing map is logged as `map.failed` and does not stop the others; the run fails at the end if any map failed.
///
/// # Arguments
///
/// * `scope` - The parsed flags: a map id or `--all`, and `--no-db`.
/// * `redactions` - Shared set of values to hide; receives the install and tile paths.
///
/// # Returns
///
/// `Ok(())` when every selected map was imported.
///
/// # Errors
///
/// Returns [`CliError::DatabaseNotPorted`] without `--no-db`, [`CliError::Usage`] when neither or both of `--map-id` and
/// `--all` are given, [`CliError::MissingEnv`] for a missing environment variable, and [`CliError::Import`] when at
/// least one map failed.
fn run_terrain(scope: &MapScope, redactions: &Redactions) -> Result<(), CliError> {
    if !scope.no_db {
        return Err(CliError::DatabaseNotPorted);
    }
    let map_ids: Vec<u32> = match (scope.map_id, scope.all) {
        (Some(map_id), false) => vec![map_id],
        (None, true) => LAYOUT.iter().map(|placement| placement.map_id).collect(),
        (None, false) => return Err(CliError::Usage("pass --map-id <ID> or --all".to_owned())),
        (Some(_), true) => {
            return Err(CliError::Usage(
                "--map-id and --all cannot be combined".to_owned(),
            ));
        }
    };
    let settings = Settings::from_env(false)?;
    register_redactions(&settings, redactions);

    let mut failed = 0usize;
    for map_id in map_ids {
        if let Err(error) = stages::terrain::run_map(&settings, map_id) {
            failed += 1;
            tracing::error!(event = "map.failed", map_id, error_message = %error);
        }
    }
    if failed > 0 {
        return Err(CliError::Import(format!("{failed} map(s) failed")));
    }
    Ok(())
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
        Command::CollisionCheck(_) => "import.collision_check",
        Command::RouteData(_) => "import.route_data",
        Command::Navmesh(_) => "import.navmesh",
        Command::NavmeshCheck(_) => "import.navmesh_check",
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
        Command::CollisionCheck(args) => args.log_file.as_deref(),
        Command::RouteData(args) => args.log_file.as_deref(),
        Command::Navmesh(args) => args.scope.log_file.as_deref(),
        Command::NavmeshCheck(_) => None,
    }
}

/// Maps an error to its process exit code: `2` for usage and configuration errors, `3` for a navmesh run that
/// published with failed ADTs, `1` for everything else.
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
        CliError::MissingEnv(_) | CliError::Usage(_) | CliError::DatabaseNotPorted => 2,
        CliError::NavmeshAdtFailures { .. } => 3,
        _ => 1,
    }
}

#[cfg(test)]
mod tests {
    use super::exit_code;
    use crate::error::CliError;

    #[test]
    fn route_data_errors_map_to_their_exit_codes() {
        assert_eq!(exit_code(&CliError::MissingEnv("ROUTE_CURATED_FILE")), 2);
        assert_eq!(
            exit_code(&CliError::Usage("bad curated file".to_owned())),
            2
        );
        assert_eq!(exit_code(&CliError::Import("lock held".to_owned())), 1);
    }

    #[test]
    fn navmesh_errors_map_to_their_exit_codes() {
        assert_eq!(
            exit_code(&CliError::Navmesh("the lock is held".to_owned())),
            1
        );
        assert_eq!(exit_code(&CliError::NavmeshAdtFailures { failed: 2 }), 3);
        assert_eq!(exit_code(&CliError::Usage("bad --adts".to_owned())), 2);
    }
}
