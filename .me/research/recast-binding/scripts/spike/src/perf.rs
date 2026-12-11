//! Measurement subcommands: `query`, `long-route`, `cold-load` and `churn`.

use std::time::{Duration, Instant};

use crate::adapter::{NavWorld, Snap, SnapOutcome, SpikeFilter, TileCoord, WorldPoint};
use crate::json::{Value, num, num_or_null, num_usize, obj, text};
use crate::queries::MAX_NODES;
use crate::scene::World;
use crate::util::{
    Args, Ctx, load_all, load_world, median, percentile, probe, read_tile_file, tiles_on_disk,
    timed, us, write_fragment,
};

/// Half extents used by every pair query, matching the C++ leg.
const PAIR_HALF_HORIZONTAL: f32 = 3.0;
/// Vertical half extent used by every pair query, matching the C++ leg.
const PAIR_HALF_VERTICAL: f32 = 1.0;

/// Median, p95, maximum and count of microsecond samples as JSON.
fn stats_json(samples: &[f64]) -> Value {
    let maximum = samples.iter().copied().fold(0.0f64, f64::max);
    obj(vec![
        ("count", num_usize(samples.len())),
        ("median", num(median(samples))),
        ("p95", num(percentile(samples, 95.0))),
        ("max", num(maximum)),
    ])
}

fn snap_pair(
    query: &crate::adapter::NavQuery<'_>,
    pair: &[f32; 6],
    filter: &SpikeFilter,
) -> Result<Option<(Snap, Snap)>, String> {
    let start = query
        .snap(
            WorldPoint::from_array([pair[0], pair[1], pair[2]]),
            PAIR_HALF_HORIZONTAL,
            PAIR_HALF_VERTICAL,
            filter,
        )
        .map_err(|e| e.to_string())?;
    let end = query
        .snap(
            WorldPoint::from_array([pair[3], pair[4], pair[5]]),
            PAIR_HALF_HORIZONTAL,
            PAIR_HALF_VERTICAL,
            filter,
        )
        .map_err(|e| e.to_string())?;
    let found = match (start, end) {
        (SnapOutcome::Found(from), SnapOutcome::Found(to)) => Some((from, to)),
        _ => None,
    };
    Ok(found)
}

/// Timings of one pass over `pairs`: snaps plus search, then the same calls with the
/// plain straight path and with the straight path that reports area crossings.
pub struct PairTimings {
    plain_us: Vec<f64>,
    straight_us: Vec<f64>,
    plain_straight_us: Vec<f64>,
    complete: usize,
    out_of_nodes: usize,
    buffer_too_small: usize,
    snap_failures: usize,
    poly_counts: Vec<f64>,
}

pub fn time_pairs(
    nav: &NavWorld,
    pairs: &[[f32; 6]],
    filter: &SpikeFilter,
    max_nodes: usize,
) -> Result<PairTimings, String> {
    let mut query = nav.query(max_nodes).map_err(|e| e.to_string())?;
    let mut timings = PairTimings {
        plain_us: Vec::new(),
        straight_us: Vec::new(),
        plain_straight_us: Vec::new(),
        complete: 0,
        out_of_nodes: 0,
        buffer_too_small: 0,
        snap_failures: 0,
        poly_counts: Vec::new(),
    };
    for pass in 0..2 {
        for pair in pairs {
            let started = Instant::now();
            let snapped = snap_pair(&query, pair, filter)?;
            let Some((from, to)) = snapped else {
                if pass == 1 {
                    timings.snap_failures += 1;
                }
                continue;
            };
            let corridor = query
                .corridor(&from, &to, filter)
                .map_err(|e| e.to_string())?;
            let plain = started.elapsed();
            let mut plain_straight = Duration::ZERO;
            let mut crossings_straight = Duration::ZERO;
            if !corridor.polys.is_empty() {
                let begin = Instant::now();
                let plain_corners = query
                    .corner_count(&corridor.polys, &from, &to, false)
                    .map_err(|e| e.to_string())?;
                plain_straight = begin.elapsed();
                let begin = Instant::now();
                let crossing_corners = query
                    .corner_count(&corridor.polys, &from, &to, true)
                    .map_err(|e| e.to_string())?;
                crossings_straight = begin.elapsed();
                assert!(plain_corners > 0 && crossing_corners >= plain_corners);
            }
            if pass == 1 {
                timings.plain_us.push(us(plain));
                timings.straight_us.push(us(plain + crossings_straight));
                timings.plain_straight_us.push(us(plain + plain_straight));
                timings.poly_counts.push(corridor.poly_count as f64);
                if corridor.complete {
                    timings.complete += 1;
                }
                if corridor.out_of_nodes {
                    timings.out_of_nodes += 1;
                }
                if corridor.buffer_too_small {
                    timings.buffer_too_small += 1;
                }
            }
        }
    }
    Ok(timings)
}

pub fn timings_json(timings: &PairTimings, pairs: usize) -> Value {
    obj(vec![
        ("pairs", num_usize(pairs)),
        ("completeCount", num_usize(timings.complete)),
        ("outOfNodesCount", num_usize(timings.out_of_nodes)),
        ("bufferTooSmallCount", num_usize(timings.buffer_too_small)),
        ("snapFailureCount", num_usize(timings.snap_failures)),
        (
            "incompleteCount",
            num_usize(
                pairs
                    .saturating_sub(timings.complete)
                    .saturating_sub(timings.snap_failures),
            ),
        ),
        ("snapsPlusPathUs", stats_json(&timings.plain_us)),
        (
            "snapsPlusPathPlusStraightUs",
            stats_json(&timings.straight_us),
        ),
        (
            "plainStraightPathUs",
            stats_json(&timings.plain_straight_us),
        ),
        (
            "areaCrossingsStraightPathUs",
            stats_json(&timings.straight_us),
        ),
        ("corridorPolys", stats_json(&timings.poly_counts)),
    ])
}

/// Prepare, commit and total microseconds of tile loads.
type TileLoadSamples = (Vec<f64>, Vec<f64>, Vec<f64>);

/// Loads each listed tile into a fresh navmesh and times `prepare_tile` then `commit`.
fn tile_load_samples(ctx: &Ctx, world: &World, repeats: usize) -> Result<TileLoadSamples, String> {
    let settings = &ctx.scene.settings;
    let known = tiles_on_disk(&ctx.work, world, settings);
    let mut prepare_us = Vec::new();
    let mut commit_us = Vec::new();
    let mut total_us = Vec::new();
    for coord in &known {
        let bytes = read_tile_file(&ctx.work, world.id, settings.cells_per_tile_side, *coord)
            .ok_or("tile file missing")?;
        for _ in 0..repeats {
            let mut nav = load_world(&ctx.work, world, settings, &[], &known)?;
            let started = Instant::now();
            let prepared = nav.prepare_tile(&bytes).map_err(|e| e.to_string())?;
            let prepared_at = started.elapsed();
            nav.commit(prepared).map_err(|e| e.to_string())?;
            let finished = started.elapsed();
            prepare_us.push(us(prepared_at));
            commit_us.push(us(finished) - us(prepared_at));
            total_us.push(us(finished));
        }
    }
    Ok((prepare_us, commit_us, total_us))
}

/// The `query` subcommand: pair queries, query object creation and tile load on world 1.
///
/// # Errors
/// Returns a message when tiles are missing or a call fails.
pub fn run_query(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let world = ctx.scene.world(1);
    let nav = load_all(&ctx.work, world, &ctx.scene.settings)?;
    let filter = SpikeFilter::from_def(ctx.scene.filter("default"), 0.0);
    probe("start", args.flag("probe"));
    let pairs = time_pairs(&nav, &world.pairs, &filter, MAX_NODES)?;
    let mut create_us = Vec::new();
    let mut create_small_us = Vec::new();
    for _ in 0..2000 {
        let (query, elapsed) = timed(|| nav.query(MAX_NODES));
        query.map_err(|e| e.to_string())?;
        create_us.push(us(elapsed));
        let (query, elapsed) = timed(|| nav.query(4096));
        query.map_err(|e| e.to_string())?;
        create_small_us.push(us(elapsed));
    }
    let (prepare, commit, total) = tile_load_samples(ctx, world, 100)?;
    probe("end", args.flag("probe"));
    let fragment = obj(vec![
        ("pairs", timings_json(&pairs, world.pairs.len())),
        ("maxNodes", num_usize(MAX_NODES)),
        ("queryCreationUs", stats_json(&create_us)),
        ("queryCreationUsMaxNodes4096", stats_json(&create_small_us)),
        ("tileLoadPrepareUs", stats_json(&prepare)),
        ("tileLoadCommitUs", stats_json(&commit)),
        ("tileLoadTotalUs", stats_json(&total)),
    ]);
    write_fragment(&ctx.work, "query", &fragment)
}

/// Smallest `max_nodes` in `1..=MAX_NODES` for which the corridor is complete, or `None`.
fn minimum_nodes(
    nav: &NavWorld,
    from: &Snap,
    to: &Snap,
    filter: &SpikeFilter,
) -> Result<Option<usize>, String> {
    let complete_at = |nodes: usize| -> Result<bool, String> {
        let mut query = nav.query(nodes).map_err(|e| e.to_string())?;
        let result = query
            .corridor(from, to, filter)
            .map_err(|e| e.to_string())?;
        Ok(result.complete)
    };
    if !complete_at(MAX_NODES)? {
        return Ok(None);
    }
    let mut low = 1usize;
    let mut high = MAX_NODES;
    while low < high {
        let middle = usize::midpoint(low, high);
        if complete_at(middle)? {
            high = middle;
        } else {
            low = middle + 1;
        }
    }
    Ok(Some(low))
}

/// The `long-route` subcommand: the 200 long pairs of world 2.
///
/// # Errors
/// Returns a message when tiles are missing or a call fails.
pub fn run_long_route(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let world = ctx.scene.world(2);
    let nav = load_all(&ctx.work, world, &ctx.scene.settings)?;
    let filter = SpikeFilter::from_def(ctx.scene.filter("default"), 0.0);
    probe("start", args.flag("probe"));
    let timings = time_pairs(&nav, &world.pairs, &filter, MAX_NODES)?;
    let query = nav.query(MAX_NODES).map_err(|e| e.to_string())?;
    let mut nodes = Vec::new();
    let mut per_yard = Vec::new();
    let mut undecided = 0usize;
    for pair in &world.pairs {
        let Some((from, to)) = snap_pair(&query, pair, &filter)? else {
            undecided += 1;
            continue;
        };
        match minimum_nodes(&nav, &from, &to, &filter)? {
            Some(count) => {
                let dx = f64::from(pair[3] - pair[0]);
                let dy = f64::from(pair[4] - pair[1]);
                let straight = dx.hypot(dy);
                nodes.push(count as f64);
                per_yard.push(count as f64 / straight.max(1.0));
            }
            None => undecided += 1,
        }
    }
    probe("end", args.flag("probe"));
    let fragment = obj(vec![
        ("timings", timings_json(&timings, world.pairs.len())),
        ("maxNodes", num_usize(MAX_NODES)),
        ("minimumNodes", stats_json(&nodes)),
        ("nodesPerStraightYard", stats_json(&per_yard)),
        ("pairsWithoutCompleteMinimum", num_usize(undecided)),
        (
            "nodesNote",
            text(
                "nodes used = smallest max_nodes for which find_path_report is complete (binary search, 1..=65535); the crate does not export its node count",
            ),
        ),
    ]);
    write_fragment(&ctx.work, "long_route", &fragment)
}

/// The `cold-load` subcommand: loads the 12 tiles of world 2 in the scene's order.
///
/// # Errors
/// Returns a message when a tile file is missing or does not load.
pub fn run_cold_load(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let world = ctx.scene.world(2);
    let settings = &ctx.scene.settings;
    let known = tiles_on_disk(&ctx.work, world, settings);
    let mut files = Vec::new();
    for (x, y) in &world.cold_load_order {
        let coord = TileCoord { x: *x, y: *y };
        let bytes = read_tile_file(&ctx.work, world.id, settings.cells_per_tile_side, coord)
            .ok_or("tile file missing")?;
        files.push((coord, bytes));
    }
    let mut nav = load_world(&ctx.work, world, settings, &[], &known)?;
    probe("start", args.flag("probe"));
    let started = Instant::now();
    let mut per_tile = Vec::new();
    for (_coord, bytes) in &files {
        let tile_started = Instant::now();
        let prepared = nav.prepare_tile(bytes).map_err(|e| e.to_string())?;
        nav.commit(prepared).map_err(|e| e.to_string())?;
        per_tile.push(us(tile_started.elapsed()));
    }
    let total = us(started.elapsed());
    probe("end", args.flag("probe"));
    let fragment = obj(vec![
        ("tiles", num_usize(files.len())),
        ("totalUs", num(total)),
        ("perTileUs", stats_json(&per_tile)),
        (
            "note",
            text(
                "bytes are read from disk first and kept in memory; the timed part is prepare_tile plus commit; the operating system file cache is not cleared",
            ),
        ),
    ]);
    write_fragment(&ctx.work, "cold_load", &fragment)
}

fn headroom_text(nav: &NavWorld, tiles: &[TileCoord]) -> Vec<Value> {
    tiles
        .iter()
        .map(|coord| {
            obj(vec![
                ("tx", num(coord.x)),
                ("ty", num(coord.y)),
                (
                    "saltHeadroom",
                    num_or_null(nav.salt_headroom(*coord).map_or(f64::NAN, f64::from)),
                ),
            ])
        })
        .collect()
}

/// The `churn` subcommand: 10,000 unload plus commit cycles on world 1.
///
/// # Errors
/// Returns a message when a cycle fails.
pub fn run_churn(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let cycles: usize = args.number("n", 10_000);
    let world = ctx.scene.world(1);
    let settings = &ctx.scene.settings;
    let tiles = tiles_on_disk(&ctx.work, world, settings);
    let mut nav = load_all(&ctx.work, world, settings)?;
    let mut files = Vec::new();
    for coord in &tiles {
        let bytes = read_tile_file(&ctx.work, world.id, settings.cells_per_tile_side, *coord)
            .ok_or("tile file missing")?;
        files.push(bytes);
    }
    let before = headroom_text(&nav, &tiles);
    let resident_before = nav.resident_bytes();
    probe("start", args.flag("probe"));
    let mut errors = 0usize;
    let mut first_error = String::new();
    let mut cycle_us = Vec::new();
    for cycle in 0..cycles {
        let index = cycle % tiles.len();
        let started = Instant::now();
        let step = nav
            .unload(tiles[index])
            .map_err(|e| e.to_string())
            .and_then(|_| nav.prepare_tile(&files[index]).map_err(|e| e.to_string()))
            .and_then(|prepared| nav.commit(prepared).map_err(|e| e.to_string()));
        let elapsed = started.elapsed();
        if let Err(message) = step {
            errors += 1;
            if first_error.is_empty() {
                first_error = message;
            }
        }
        if cycle % 20 == 0 {
            cycle_us.push(us(elapsed));
        }
    }
    probe("end", args.flag("probe"));
    let after = headroom_text(&nav, &tiles);
    let resident_after = nav.resident_bytes();
    let filter = SpikeFilter::from_def(ctx.scene.filter("default"), 0.0);
    let mut query = nav.query(MAX_NODES).map_err(|e| e.to_string())?;
    let still_routes = match snap_pair(&query, &world.pairs[0], &filter)? {
        Some((from, to)) => {
            query
                .corridor(&from, &to, &filter)
                .map_err(|e| e.to_string())?
                .complete
        }
        None => false,
    };
    let fragment = obj(vec![
        ("cycles", num_usize(cycles)),
        ("errors", num_usize(errors)),
        ("firstError", text(&first_error)),
        ("headroomBefore", Value::Arr(before)),
        ("headroomAfter", Value::Arr(after)),
        ("residentBytesBefore", num_usize(resident_before)),
        ("residentBytesAfter", num_usize(resident_after)),
        ("sampledCycleUs", stats_json(&cycle_us)),
        ("routesAfterChurn", Value::Bool(still_routes)),
    ]);
    write_fragment(&ctx.work, &args.get("name", "churn"), &fragment)
}
