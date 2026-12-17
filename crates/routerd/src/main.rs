//! `routerd`: the route planner daemon.
//!
//! Reads boot settings from environment variables, initializes structured logging and W3C trace context, loads route
//! data and navmesh generations from the read-only tiles volume, polls for generation updates, and serves C5 HTTP
//! endpoints (`POST /v1/route`, `GET /health`) alongside `health` and `bench` subcommands.

#![deny(missing_docs)]
#![forbid(unsafe_code)]

mod bench;
mod handlers;
mod loader;
mod server;
mod settings;
mod telemetry;
#[cfg(test)]
pub(crate) mod testkit;
mod watch;

use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Instant;

use clap::{Parser, Subcommand};
use router::{Clock, Router, RouterConfig};

use crate::bench::{BenchArgs, DEFAULT_BENCH_WORKERS};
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
    /// Start the router daemon, watch `NAV_DIR` and `ROUTE_DATA_DIR`, and serve HTTP requests.
    Serve,
    /// Probe the local `GET /health` endpoint (container healthcheck).
    Health,
    /// Run timing, churn, or in-process memory benchmarks.
    Bench {
        /// Path to the JSON request/generator file.
        #[arg(long)]
        requests: Option<PathBuf>,
        /// Number of cycling requests for churn RSS measurement.
        #[arg(long)]
        churn: Option<usize>,
        /// Run in-process memory measurements instead of HTTP timing.
        #[arg(long)]
        memory: bool,
        /// Number of concurrent HTTP worker threads (default 4).
        #[arg(long, default_value_t = DEFAULT_BENCH_WORKERS)]
        workers: usize,
        /// PID of `routerd serve` for `/proc/<pid>/status` `VmRSS` sampling.
        #[arg(long)]
        pid: Option<u32>,
    },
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
        Command::Health => run_health(),
        Command::Bench {
            requests,
            churn,
            memory,
            workers,
            pid,
        } => run_bench(&BenchArgs {
            requests,
            churn,
            memory,
            workers,
            pid,
        }),
    }
}

/// Executes `routerd serve`: validates settings, starts telemetry, performs the initial scan, spawns the watcher
/// thread, and runs the `tiny_http` worker pool.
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

    let telemetry_guard = match telemetry::init(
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
        settings.nav_dir.clone(),
        settings.route_data_dir.clone(),
        settings.http_workers,
        tile_budget_bytes,
    );
    watcher.poll_once();
    let watcher_handle = watcher.handle();

    if let Err(err) = std::thread::Builder::new()
        .name("routerd-watch".to_owned())
        .spawn(move || watcher.run_loop())
    {
        eprintln!("failed to spawn watcher thread: {err}");
        telemetry_guard.shutdown();
        return ExitCode::from(1);
    }

    let exit_code = match server::serve(&settings, &router, &watcher_handle) {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    };
    telemetry_guard.shutdown();
    exit_code
}

/// Executes `routerd health`: validates only `ROUTER_PORT` and probes `GET http://127.0.0.1:{port}/health`.
fn run_health() -> ExitCode {
    let port = match Settings::router_port_from_env() {
        Ok(port) => port,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::from(2);
        }
    };
    ExitCode::from(server::probe_health(port))
}

/// Executes `routerd bench`.
fn run_bench(args: &BenchArgs) -> ExitCode {
    match bench::run(args) {
        Ok(()) => ExitCode::SUCCESS,
        Err((code, msg)) => {
            eprintln!("{msg}");
            ExitCode::from(code)
        }
    }
}
