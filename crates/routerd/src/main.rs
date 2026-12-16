//! `routerd`: the route planner daemon.
//!
//! Reads boot settings from environment variables, initializes structured logging and W3C trace context, loads route
//! data and navmesh generations from the read-only tiles volume, and polls for generation updates.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

mod loader;
mod settings;
mod telemetry;
#[cfg(test)]
pub(crate) mod testkit;
mod watch;

use std::process::ExitCode;
use std::sync::Arc;
use std::time::Instant;

use clap::{Parser, Subcommand};
use router::{Clock, Router, RouterConfig};

use crate::loader::FsLoader;
use crate::settings::{DEFAULT_OTEL_SERVICE_NAME, LogFormat, LogLevel, Settings};
use crate::watch::Watcher;

/// Command-line interface of `routerd`.
#[derive(Debug, Parser)]
#[command(name = "routerd", about = "wowmap-router route planner daemon")]
struct Cli {
    /// Subcommand to execute.
    #[command(subcommand)]
    command: Command,
}

/// Supported subcommands of `routerd`.
#[derive(Debug, Subcommand)]
enum Command {
    /// Start the router daemon and watch `NAV_DIR` and `ROUTE_DATA_DIR` for generation updates.
    Serve,
}

/// Monotonic system clock implementing [`router::Clock`] for production runs.
struct SystemClock {
    epoch: Instant,
}

impl SystemClock {
    /// Creates a new monotonic clock anchored at the current instant.
    fn new() -> Self {
        Self {
            epoch: Instant::now(),
        }
    }
}

impl Clock for SystemClock {
    fn now_us(&self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_micros()).unwrap_or(u64::MAX)
    }
}

/// Entry point of `routerd`.
fn main() -> ExitCode {
    let cli = Cli::parse();
    match cli.command {
        Command::Serve => run_serve(),
    }
}

/// Executes `routerd serve`: validates settings, starts telemetry, performs the initial scan, and joins the watcher
/// thread.
fn run_serve() -> ExitCode {
    let settings = match Settings::from_env() {
        Ok(settings) => settings,
        Err(err) => {
            let _ = telemetry::init(
                LogLevel::Error,
                LogFormat::Json,
                DEFAULT_OTEL_SERVICE_NAME.to_owned(),
            );
            let problem_list: Vec<String> = err.problems.iter().map(ToString::to_string).collect();
            tracing::error!(
                event = "router.settings_invalid",
                problems = %problem_list.join("; "),
            );
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };

    let _telemetry = match telemetry::init(
        settings.log_level,
        settings.log_format,
        settings.otel_service_name.clone(),
    ) {
        Ok(guard) => guard,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(1);
        }
    };

    let tile_budget_bytes = settings.tile_budget_bytes();
    tracing::info!(
        event = "router.start",
        port = settings.port,
        http_workers = settings.http_workers,
        prepare_threads = settings.prepare_threads,
        tile_budget_bytes,
    );

    let prepare_threads = usize::try_from(settings.prepare_threads).unwrap_or(1);
    let loader = Arc::new(FsLoader::new(settings.nav_dir.clone(), prepare_threads));
    let clock = Arc::new(SystemClock::new());
    let router = Arc::new(Router::new(
        RouterConfig { tile_budget_bytes },
        loader,
        clock,
    ));

    let mut watcher = Watcher::new(
        Arc::clone(&router),
        settings.nav_dir,
        settings.route_data_dir,
        settings.http_workers,
        tile_budget_bytes,
    );
    watcher.poll_once();

    let handle = match std::thread::Builder::new()
        .name("routerd-watch".to_owned())
        .spawn(move || watcher.run_loop())
    {
        Ok(handle) => handle,
        Err(err) => {
            eprintln!("failed to spawn watcher thread: {err}");
            return ExitCode::from(1);
        }
    };

    if handle.join().is_err() {
        return ExitCode::from(1);
    }
    ExitCode::SUCCESS
}
