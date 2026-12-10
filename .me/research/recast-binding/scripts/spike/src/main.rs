//! Spike harness for `navmesh-rs`: bakes the synthetic scene, runs the
//! correctness checks and the measurements, one subcommand per process.
//!
//! Usage: `spike <command> --scene DIR --work DIR [options]`. Commands: `bake`,
//! `check`, `query`, `long-route`, `cold-load`, `churn`, `stress`, `sweep`,
//! `export-metrics`.

mod adapter;
mod bake_cmd;
mod checks;
mod json;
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
        _ => vec![],
    }
}

fn run(args: &Args) -> Result<(), String> {
    let scene_dir = PathBuf::from(args.get("scene", "scene"));
    let work = PathBuf::from(args.get("work", "work"));
    if args.command == "export-metrics" {
        return Err("export-metrics is not implemented yet".to_string());
    }
    let scene = scene::load(&scene_dir, &worlds_for(&args.command, args))?;
    let ctx = Ctx { scene, work };
    match args.command.as_str() {
        "bake" => bake_cmd::run_bake(&ctx, args),
        "check" => checks::run_check(&ctx, args),
        "dump" => checks::run_dump(&ctx, args),
        "route" => checks::run_route(&ctx, args),
        "stress" => bake_cmd::run_stress(&ctx, args),
        "sweep" => bake_cmd::run_sweep(&ctx, args),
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
