//! The `export-metrics` subcommand: merges the fragments of one platform run
//! into the metrics object of the results file.

use crate::json::{Value, num, num_or_null, obj, text};
use crate::util::{Args, Ctx, median, read_fragment};

const ONE_MIB: f64 = 1_048_576.0;

fn check(name: &str, pass: bool, detail: String) -> Value {
    obj(vec![
        ("name", text(name)),
        ("pass", Value::Bool(pass)),
        ("detail", text(&detail)),
    ])
}

fn number_or_null(value: &Value) -> Value {
    if value.is_null() {
        Value::Null
    } else {
        num(value.f64())
    }
}

/// Tiles of every world as the schema's `worlds[]`, from the bake fragments.
fn worlds_json(fragments: &[(&str, Value)]) -> Vec<Value> {
    let mut by_world: Vec<(String, u32, Vec<Value>)> = Vec::new();
    for (_, fragment) in fragments {
        let worlds = if fragment.get("worlds").items().is_empty() {
            vec![fragment.get("world").clone()]
        } else {
            fragment.get("worlds").items().to_vec()
        };
        for world in worlds {
            if world.is_null() {
                continue;
            }
            let id = world.get("id").u32();
            let name = world.get("name").str().to_string();
            let tiles = world.get("tiles").items().to_vec();
            match by_world.iter_mut().find(|entry| entry.1 == id) {
                Some(entry) => entry.2.extend(tiles),
                None => by_world.push((name, id, tiles)),
            }
        }
    }
    by_world.sort_by_key(|entry| entry.1);
    by_world
        .into_iter()
        .map(|(name, _, tiles)| obj(vec![("name", text(&name)), ("tiles", Value::Arr(tiles))]))
        .collect()
}

fn tile_values(worlds: &[Value], world_name: &str, key: &str) -> Vec<f64> {
    worlds
        .iter()
        .filter(|world| world.get("name").str() == world_name)
        .flat_map(|world| {
            world
                .get("tiles")
                .items()
                .iter()
                .map(|tile| tile.get(key).f64())
        })
        .collect()
}

/// The `export-metrics` subcommand: `--platform NAME` writes `<work>/metrics.json`.
///
/// # Errors
/// Returns a message when a required fragment is missing or the file cannot be written.
pub fn run_export(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let work = &ctx.work;
    let need = |name: &str| read_fragment(work, name).ok_or(format!("fragment {name} missing"));
    let runner = read_fragment(work, "runner").unwrap_or(Value::Null);
    let check_fragment = need("check")?;
    let query = need("query")?;
    let long_route = need("long_route")?;
    let cold = need("cold_load")?;
    let churn = need("churn")?;
    let stress = need("stress")?;
    let followup = need("followup")?;
    let sweep_small = need("sweep_n1280")?;
    let sweep_large = need("sweep_n2000")?;
    let bake_a = need("bake_w1_t00")?;
    let bake_b = need("bake_w1_t10")?;
    let bake_two = need("bake_w2")?;
    let bake_fragments = [
        ("w1a", bake_a),
        ("w1b", bake_b),
        ("w2", bake_two),
        ("w3", stress.clone()),
    ];
    let worlds = worlds_json(&bake_fragments);
    let settings = bake_fragments[0].1.get("settings").clone();

    let world1_name = "world1".to_string();
    let bake_ms = tile_values(&worlds, &world1_name, "bakeMs");
    let bake_median = median(&bake_ms);
    let bake_max = bake_ms.iter().copied().fold(0.0f64, f64::max);

    let mut checks: Vec<Value> = check_fragment.get("checks").items().to_vec();
    checks.push(check(
        "Bake time",
        bake_max <= 5000.0,
        format!("world 1 per-tile medians of 5 bakes (ms): {bake_ms:?}; limit 5000"),
    ));
    let peak = runner.get("bakePeakBytes");
    let peak_pass = !peak.is_null() && peak.f64() <= 1024.0 * ONE_MIB;
    checks.push(check(
        "Bake memory",
        peak_pass,
        format!(
            "peak working set of the worst single-tile bake process {} bytes (limit 1 GiB); parallel bakes in 12 GB: {}",
            if peak.is_null() { "not measured".to_string() } else { format!("{}", peak.f64()) },
            if runner.get("parallelBakesIn12Gb").is_null() { "not measured".to_string() } else { format!("{}", runner.get("parallelBakesIn12Gb").f64()) }
        ),
    ));
    let mut bytes_detail = Vec::new();
    let mut over_limit = 0usize;
    let mut over_hard = 0usize;
    for world_name in [world1_name.as_str(), "world2"] {
        let sizes = tile_values(&worlds, world_name, "bytes");
        let largest = sizes.iter().copied().fold(0.0f64, f64::max);
        over_limit += sizes.iter().filter(|b| **b > ONE_MIB).count();
        over_hard += sizes.iter().filter(|b| **b > 4.0 * ONE_MIB).count();
        bytes_detail.push(format!(
            "{world_name}: {} tiles, largest {largest} bytes",
            sizes.len()
        ));
    }
    checks.push(check(
        "Tile bytes",
        over_limit == 0,
        format!(
            "{}; tiles above 1 MiB: {over_limit}, above 4 MiB: {over_hard}",
            bytes_detail.join("; ")
        ),
    ));
    let pair_p95 = query
        .get("pairs")
        .get("snapsPlusPathPlusStraightUs")
        .get("p95")
        .f64();
    checks.push(check(
        "Pair query",
        pair_p95 <= 2000.0 && query.get("pairs").get("completeCount").f64() == query.get("pairs").get("pairs").f64(),
        format!(
            "1,000 cross-tile pairs, two snaps + path + straight path: p95 {pair_p95:.1} us (limit 2000); without the straight path p95 {:.1} us; complete {}",
            query.get("pairs").get("snapsPlusPathUs").get("p95").f64(),
            query.get("pairs").get("completeCount").f64()
        ),
    ));
    let create_p95 = query.get("queryCreationUs").get("p95").f64();
    checks.push(check(
        "Query creation",
        create_p95 <= 1000.0,
        format!(
            "NavMeshQuery::new with max_nodes 65535: p95 {create_p95:.1} us (limit 1000); with max_nodes 4096 p95 {:.1} us",
            query.get("queryCreationUsMaxNodes4096").get("p95").f64()
        ),
    ));
    let load_p95 = query.get("tileLoadTotalUs").get("p95").f64();
    checks.push(check(
        "Tile load",
        load_p95 <= 10_000.0,
        format!("prepare_tile + commit of a world 1 tile: p95 {load_p95:.1} us (limit 10000)"),
    ));
    let long_timings = long_route.get("timings");
    let long_p95 = long_timings.get("snapsPlusPathUs").get("p95").f64();
    let long_complete = long_timings.get("completeCount").f64();
    checks.push(check(
        "Long route",
        long_complete == 200.0 && long_timings.get("outOfNodesCount").f64() == 0.0 && long_p95 <= 20_000.0,
        format!(
            "200 pairs, node limit 65535: complete {long_complete}, out of nodes {}, buffer too small {}, p95 {long_p95:.1} us (limit 20000); minimum nodes median {} max {}; nodes per straight yard median {:.3} max {:.3}; route feature not needed",
            long_timings.get("outOfNodesCount").f64(),
            long_timings.get("bufferTooSmallCount").f64(),
            long_route.get("minimumNodes").get("median").f64(),
            long_route.get("minimumNodes").get("max").f64(),
            long_route.get("nodesPerStraightYard").get("median").f64(),
            long_route.get("nodesPerStraightYard").get("max").f64()
        ),
    ));
    let headroom_same =
        churn.get("headroomBefore").to_json() == churn.get("headroomAfter").to_json();
    let resident_before = churn.get("residentBytesBefore").f64();
    let resident_after = churn.get("residentBytesAfter").f64();
    let resident_change = (resident_after - resident_before).abs() / resident_before.max(1.0);
    let process = runner.get("churnProcess");
    let process_change = if process.is_null() {
        None
    } else {
        let start = process.get("startBytes").f64();
        Some((process.get("endBytes").f64() - start).abs() / start.max(1.0))
    };
    let plateau = runner.get("churnPlateauProcess");
    let plateau_text = if plateau.is_null() {
        "not measured".to_string()
    } else {
        let start = plateau.get("startBytes").f64();
        format!(
            "{:.2}% after {} cycles ({} -> {} bytes)",
            (plateau.get("endBytes").f64() - start) / start.max(1.0) * 100.0,
            plateau.get("cycles").f64(),
            start,
            plateau.get("endBytes").f64()
        )
    };
    checks.push(check(
        "Churn",
        churn.get("cycles").f64() == 10_000.0
            && churn.get("errors").f64() == 0.0
            && headroom_same
            && resident_change <= 0.05
            && process_change.is_none_or(|change| change <= 0.05),
        format!(
            "{} unload + prepare_tile + commit cycles, errors {}, salt headroom {} before and after, adapter resident bytes {resident_before} -> {resident_after}, process working set {} -> {} bytes, change {}; longer run for the plateau: {plateau_text}; routes after churn {}",
            churn.get("cycles").f64(),
            churn.get("errors").f64(),
            if headroom_same { "unchanged" } else { "CHANGED" },
            process.get("startBytes").f64(),
            process.get("endBytes").f64(),
            process_change.map_or("not measured".to_string(), |c| format!("{:.2}%", c * 100.0)),
            matches!(churn.get("routesAfterChurn"), Value::Bool(true))
        ),
    ));
    let stress_bake = stress.get("bake");
    let plain_error = stress_bake.get("plainBakeError");
    let top_floor = matches!(
        stress.get("stress").get("topFloorReached"),
        Value::Bool(true)
    );
    let used_ms = stress_bake.get("usedBakeMs").f64();
    checks.push(check(
        "Stress",
        plain_error.is_null() && used_ms <= 300_000.0 && top_floor,
        format!(
            "world 3 as one tile: {} after {:.0} ms; queries ran on: {} (bake {:.0} ms, {} cells per tile side); stair floors reached {} of 5; spiral {}; doorways: {}; full triangle set cut into tiles: {}",
            if plain_error.is_null() { "baked".to_string() } else { format!("bake failed: {}", plain_error.str()) },
            stress_bake.get("plainBakeMs").f64(),
            stress_bake.get("usedVariant").str(),
            used_ms,
            stress_bake.get("usedCellsPerTileSide").f64(),
            stress.get("stress").get("stairFloorsReached").f64(),
            stress.get("stress").get("spiralStatus").str(),
            stress.get("stress").get("stairsDetail").str(),
            if stress_bake.get("splitFull").is_null() {
                "not run".to_string()
            } else {
                format!(
                    "{} tiles per side, bake {:.0} ms, stair floors reached {}",
                    stress_bake.get("splitFull").get("splitTilesPerSide").f64(),
                    stress_bake.get("splitFull").get("bakeMs").f64(),
                    stress_bake.get("splitFull").get("stairFloorsReached").f64()
                )
            }
        ),
    ));
    let audit = runner.get("licenceAudit");
    // The audit runs once, on Windows: cargo-deny is not in the Linux image, so that platform adds no entry.
    if !audit.is_null() {
        checks.push(check(
            "Licence audit",
            audit.get("exitCode").f64() == 0.0,
            format!(
                "cargo deny check exit {}; {}",
                audit.get("exitCode").f64(),
                audit.get("summary").str()
            ),
        ));
    }

    let mut queries: Vec<Value> = check_fragment.get("queries").items().to_vec();
    queries.extend(stress.get("stress").get("queries").items().iter().cloned());

    let sweep: Vec<Value> = [(1280, &sweep_small), (2000, &sweep_large)]
        .iter()
        .map(|(n, fragment)| {
            let tile = &fragment.get("world").get("tiles").items()[0];
            obj(vec![
                ("n", num(*n)),
                ("bakeMs", number_or_null(tile.get("bakeMs"))),
                ("polyCount", number_or_null(tile.get("polyCount"))),
                ("vertexCount", number_or_null(tile.get("vertexCount"))),
                ("detailTriCount", number_or_null(tile.get("detailTriCount"))),
                ("bytes", number_or_null(tile.get("bytes"))),
            ])
        })
        .collect();

    let timings = obj(vec![
        ("bakeMsMedian", num_or_null(bake_median)),
        (
            "pairQueryUsMedian",
            number_or_null(
                query
                    .get("pairs")
                    .get("snapsPlusPathPlusStraightUs")
                    .get("median"),
            ),
        ),
        ("pairQueryUsP95", num(pair_p95)),
        (
            "longRouteUsMedian",
            number_or_null(long_timings.get("snapsPlusPathUs").get("median")),
        ),
        ("longRouteUsP95", num(long_p95)),
        ("longRouteCompleteCount", num(long_complete)),
        ("bakePeakBytes", number_or_null(peak)),
        (
            "stressBakeMs",
            number_or_null(stress_bake.get("usedBakeMs")),
        ),
        ("sweep", Value::Arr(sweep)),
    ]);
    let extra = obj(vec![
        ("pairs", query.get("pairs").clone()),
        ("queryCreationUs", query.get("queryCreationUs").clone()),
        (
            "queryCreationUsMaxNodes4096",
            query.get("queryCreationUsMaxNodes4096").clone(),
        ),
        ("tileLoadPrepareUs", query.get("tileLoadPrepareUs").clone()),
        ("tileLoadCommitUs", query.get("tileLoadCommitUs").clone()),
        ("tileLoadTotalUs", query.get("tileLoadTotalUs").clone()),
        ("longRoute", long_route.clone()),
        ("coldLoad", cold),
        ("churn", churn),
        ("stress", stress.get("stress").clone()),
        ("stressBake", stress_bake.clone()),
        ("followup", followup),
        ("runner", runner),
        (
            "bakeMsPerTileMedian",
            Value::Arr(bake_ms.iter().map(|v| num(*v)).collect()),
        ),
    ]);
    let metrics = obj(vec![
        ("leg", text("navmesh-rs")),
        ("platform", text(&args.get("platform", "unknown"))),
        ("toolchain", extra.get("runner").get("toolchain").clone()),
        ("settings", settings),
        ("worlds", Value::Arr(worlds)),
        ("queries", Value::Arr(queries)),
        ("checks", Value::Arr(checks)),
        ("timings", timings),
        ("extra", extra),
    ]);
    crate::util::write_fragment(work, "metrics", &metrics)
}
