//! Spike harness for `navmesh-rs`: bakes the synthetic scene, runs the
//! correctness checks and the measurements, one subcommand per process.
//!
//! Usage: `spike <command> --scene DIR --work DIR [options]`. Commands: `bake`,
//! `check`, `query`, `long-route`, `cold-load`, `churn`, `stress`, `sweep`,
//! `export-metrics`.

#![allow(
    clippy::too_many_lines,
    reason = "the checks and the metrics export are long straight-line sequences"
)]
#![allow(
    clippy::cast_precision_loss,
    reason = "counts below 2^52 are converted to f64 for statistics"
)]
#![allow(
    clippy::float_cmp,
    reason = "the compared values are small integers stored as f64 in JSON"
)]
#![allow(
    clippy::format_push_string,
    reason = "diagnostic strings are built once per run"
)]
#![allow(
    clippy::needless_pass_by_value,
    reason = "check details are built with format! at the call site"
)]

mod adapter;
mod bake_cmd;
mod checks;
mod export;
mod followup;
mod json;
mod perf;
mod queries;
mod scene;
mod util;

use std::path::PathBuf;
use std::process::ExitCode;

use util::{Args, Ctx};

/// Worlds each subcommand needs.
fn worlds_for(command: &str, args: &Args) -> Vec<u32> {
    match command {
        "bake" => args
            .get("world", "1,2,3")
            .split(',')
            .filter_map(|id| id.trim().parse().ok())
            .collect(),
        "check" => vec![1, 2],
        "dump" | "route" => vec![args.number("world", 1)],
        "query" | "churn" | "sweep" => vec![1],
        "long-route" | "cold-load" => vec![2],
        "stress" => vec![3],
        "followup" => vec![1, 2, 3],
        _ => vec![],
    }
}

fn run(args: &Args) -> Result<(), String> {
    let scene_dir = PathBuf::from(args.get("scene", "scene"));
    let work = PathBuf::from(args.get("work", "work"));
    let scene = scene::load(&scene_dir, &worlds_for(&args.command, args))?;
    let ctx = Ctx { scene, work };
    match args.command.as_str() {
        "bake" => bake_cmd::run_bake(&ctx, args),
        "check" => checks::run_check(&ctx, args),
        "export-metrics" => export::run_export(&ctx, args),
        "query" => perf::run_query(&ctx, args),
        "long-route" => perf::run_long_route(&ctx, args),
        "cold-load" => perf::run_cold_load(&ctx, args),
        "churn" => perf::run_churn(&ctx, args),
        "dump" => checks::run_dump(&ctx, args),
        "route" => checks::run_route(&ctx, args),
        "stress" => bake_cmd::run_stress(&ctx, args),
        "sweep" => bake_cmd::run_sweep(&ctx, args),
        "followup" => followup::run_followup(&ctx, args),
        other => Err(format!("unknown subcommand {other}")),
    }
}

fn main() -> ExitCode {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    let args = match Args::parse(&raw) {
        Ok(args) => args,
        Err(message) => {
            eprintln!("error: {message}");
            return ExitCode::from(2);
        }
    };
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("error: {message}");
            ExitCode::from(1)
        }
    }
}
