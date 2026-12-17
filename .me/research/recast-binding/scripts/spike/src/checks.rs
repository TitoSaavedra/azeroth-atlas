//! The `check` subcommand: correctness checks on worlds 1 and 2, and the
//! stress queries of world 3.

use std::collections::HashMap;

use crate::adapter::{
    NavWorld, PathCorner, PreparedTile, TileCoord, WorldPoint, assert_send_sync, classify_slope,
};
use crate::json::{Value, num_or_null, num_usize, obj, text};
use crate::queries::{MAX_NODES, Outcome, outcome_json, run_named, run_with};
use crate::scene::{QueryDef, Scene, World};
use crate::util::{
    Args, Ctx, load_world, ms, percentile, read_tile_file, tiles_on_disk, timed, write_fragment,
};

use crate::adapter::SpikeFilter;

/// One check result.
pub struct CheckResult {
    /// Check name from the brief.
    pub name: String,
    /// Whether it passed.
    pub pass: bool,
    /// Measured detail.
    pub detail: String,
}

impl CheckResult {
    fn new(name: &str, failures: &[String], detail: String) -> Self {
        let pass = failures.is_empty();
        let detail = if pass {
            detail
        } else {
            format!("{detail} FAILED: {}", failures.join("; "))
        };
        Self {
            name: name.to_string(),
            pass,
            detail,
        }
    }

    /// JSON form for the metrics schema.
    #[must_use]
    pub fn to_json(&self) -> Value {
        obj(vec![
            ("name", text(&self.name)),
            ("pass", Value::Bool(self.pass)),
            ("detail", text(&self.detail)),
        ])
    }
}

/// Whether the segment `a`-`b` enters the rectangle `[x_min, x_max] x [y_min, y_max]`
/// shrunk by `margin` (Liang-Barsky clipping).
fn segment_enters_rect(a: (f32, f32), b: (f32, f32), rect: [f32; 4], margin: f32) -> bool {
    let (x_min, x_max) = (rect[0] + margin, rect[1] - margin);
    let (y_min, y_max) = (rect[2] + margin, rect[3] - margin);
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let mut t0 = 0.0f32;
    let mut t1 = 1.0f32;
    let edges = [
        (-dx, a.0 - x_min),
        (dx, x_max - a.0),
        (-dy, a.1 - y_min),
        (dy, y_max - a.1),
    ];
    for (p, q) in edges {
        if p == 0.0 {
            if q < 0.0 {
                return false;
            }
        } else {
            let t = q / p;
            if p < 0.0 {
                if t > t1 {
                    return false;
                }
                t0 = t0.max(t);
            } else {
                if t < t0 {
                    return false;
                }
                t1 = t1.min(t);
            }
        }
    }
    t0 <= t1
}

fn corner_points(corners: &[PathCorner]) -> Vec<WorldPoint> {
    corners.iter().map(|corner| corner.point).collect()
}

fn tile_list(value: &Value) -> Vec<TileCoord> {
    value
        .items()
        .iter()
        .map(|pair| TileCoord {
            x: pair.items()[0].i32(),
            y: pair.items()[1].i32(),
        })
        .collect()
}

/// Evaluates the `expect` object of a query; returns the failed conditions.
fn evaluate(
    nav: &NavWorld,
    def: &QueryDef,
    outcome: &Outcome,
    named: &HashMap<String, Outcome>,
) -> Result<Vec<String>, String> {
    let expect = &def.expect;
    let mut failures = Vec::new();
    let known_status = ["Complete", "Incomplete", "NeedTiles"];
    let wanted = expect.get("status").str();
    if known_status.contains(&wanted) && outcome.status != wanted {
        failures.push(format!("status {} expected {wanted}", outcome.status));
    }
    if let Value::Arr(options) = expect.get("statusIn") {
        let allowed = options.iter().any(|option| option.str() == outcome.status);
        if !allowed {
            failures.push(format!("status {} not in the allowed set", outcome.status));
        }
    }
    if let Value::Obj(members) = expect
        && members.iter().any(|(key, _)| key == "usesLink")
    {
        let wanted_link = expect.get("usesLink");
        let found = outcome.uses_link();
        let matches = if wanted_link.is_null() {
            found.is_none()
        } else {
            found == Some(wanted_link.u32())
        };
        if !matches {
            failures.push(format!("usesLink {found:?} expected {wanted_link:?}"));
        }
    }
    let areas = outcome.areas();
    for area in expect.get("areasVisitedInclude").items() {
        if !areas.contains(&u8::try_from(area.u32()).unwrap_or(0)) {
            failures.push(format!(
                "area {} not visited (visited {areas:?})",
                area.u32()
            ));
        }
    }
    for area in expect.get("areasVisitedExclude").items() {
        if areas.contains(&u8::try_from(area.u32()).unwrap_or(0)) {
            failures.push(format!("area {} visited", area.u32()));
        }
    }
    let probe = nav.query(64).map_err(|e| e.to_string())?;
    if let Some(path) = &outcome.path {
        let corners = corner_points(&path.corners);
        for target in expect.get("passThrough").items() {
            let point = WorldPoint {
                x: target.get("x").f32(),
                y: target.get("y").f32(),
                z: target.get("z").f32(),
            };
            let radius = target.get("radius").f32();
            let tolerance = target.get("zTolerance").f32();
            let by_corner = corners.iter().any(|corner| {
                let horizontal =
                    ((corner.x - point.x).powi(2) + (corner.y - point.y).powi(2)).sqrt();
                horizontal <= radius && (corner.z - point.z).abs() <= tolerance
            });
            let by_polygon = probe
                .corridor_touches(&path.polys, point, radius, tolerance)
                .map_err(|e| e.to_string())?;
            if !by_corner && !by_polygon {
                failures.push(format!(
                    "path misses ({:.1}, {:.1}, {:.2}) within {radius} / {tolerance}",
                    point.x, point.y, point.z
                ));
            }
        }
        let corridor_lowest = probe
            .corridor_lowest(&path.polys)
            .map_err(|e| e.to_string())?;
        let lowest = corners.iter().map(|c| c.z).fold(corridor_lowest, f32::min);
        if !expect.get("minCornerZAtMost").is_null()
            && lowest > expect.get("minCornerZAtMost").f32()
        {
            failures.push(format!(
                "lowest corner {lowest:.2} above {}",
                expect.get("minCornerZAtMost").f32()
            ));
        }
        if !expect.get("minCornerZAtLeast").is_null()
            && lowest < expect.get("minCornerZAtLeast").f32()
        {
            failures.push(format!(
                "lowest corner {lowest:.2} below {}",
                expect.get("minCornerZAtLeast").f32()
            ));
        }
        if let Value::Arr(rect) = expect.get("avoidRectF") {
            let rect = [rect[0].f32(), rect[1].f32(), rect[2].f32(), rect[3].f32()];
            for pair in corners.windows(2) {
                if segment_enters_rect((pair[0].x, pair[0].y), (pair[1].x, pair[1].y), rect, 0.5) {
                    failures.push("a straight segment enters the avoid rectangle".to_string());
                    break;
                }
            }
        }
        if (expect.get("crossesBorderTile").f64() != 0.0
            || matches!(expect.get("crossesBorderTile"), Value::Bool(true)))
            && path.tiles_crossed.len() < 2
        {
            failures.push("corridor stays in one tile".to_string());
        }
    } else if !expect.get("passThrough").items().is_empty() {
        failures.push("no path to test passThrough".to_string());
    }
    if let Value::Arr(wanted_tiles) = expect.get("tilesNeeded") {
        let mut want = tile_list(&Value::Arr(wanted_tiles.clone()));
        want.sort();
        if want != outcome.tiles_needed {
            failures.push(format!(
                "tilesNeeded {:?} expected {want:?}",
                outcome.tiles_needed
            ));
        }
    }
    let ratio = expect.get("ifComplete");
    if !ratio.is_null() && outcome.status == "Complete" {
        let other = named.get(ratio.get("lengthRatioMinAgainst").str());
        if let Some(other) = other {
            let needed = ratio.get("ratio").f32() * other.length();
            if outcome.length() < needed {
                failures.push(format!(
                    "length {:.2} below {:.2}",
                    outcome.length(),
                    needed
                ));
            }
        }
    }
    if !expect.get("costExceedsQueryOf").is_null() {
        let other = named.get(expect.get("costExceedsQueryOf").str());
        if let Some(other) = other {
            let extra = outcome.cost() - other.cost();
            if extra < expect.get("extraCostAtLeastYd").f32() - 0.01 {
                failures.push(format!(
                    "cost {:.2} exceeds {:.2} by {extra:.2}, expected at least {}",
                    outcome.cost(),
                    other.cost(),
                    expect.get("extraCostAtLeastYd").f32()
                ));
            }
        }
    }
    Ok(failures)
}

fn query_failures_text(results: &[(String, Vec<String>)]) -> Vec<String> {
    results
        .iter()
        .filter(|(_, failures)| !failures.is_empty())
        .map(|(name, failures)| format!("{name}: {}", failures.join(", ")))
        .collect()
}

/// Everything the world 1 checks learn from one pass over the named queries.
struct QueryRuns {
    outcomes: HashMap<String, Outcome>,
    failures: HashMap<String, Vec<String>>,
    json: Vec<Value>,
}

fn run_world_queries(
    scene: &Scene,
    world: &World,
    full: &NavWorld,
    partial: Option<&NavWorld>,
) -> Result<QueryRuns, String> {
    let mut runs = QueryRuns {
        outcomes: HashMap::new(),
        failures: HashMap::new(),
        json: Vec::new(),
    };
    for def in &world.queries {
        let nav = if def.tiles_unloaded.is_empty() {
            full
        } else {
            partial.ok_or("partial navmesh missing")?
        };
        let outcome = run_named(nav, scene, def)?;
        let failures = evaluate(nav, def, &outcome, &runs.outcomes)?;
        runs.json.push(outcome_json(def, world.id, &outcome));
        runs.failures.insert(def.name.clone(), failures);
        runs.outcomes.insert(def.name.clone(), outcome);
    }
    Ok(runs)
}

fn failures_for(runs: &QueryRuns, purpose_queries: &[&str]) -> Vec<(String, Vec<String>)> {
    purpose_queries
        .iter()
        .map(|name| {
            (
                (*name).to_string(),
                runs.failures
                    .get(*name)
                    .cloned()
                    .unwrap_or_else(|| vec!["query missing".to_string()]),
            )
        })
        .collect()
}

fn queries_summary(runs: &QueryRuns, names: &[&str]) -> String {
    names
        .iter()
        .filter_map(|name| {
            runs.outcomes.get(*name).map(|o| {
                format!(
                    "{name}: {} ({} polys, {} corners, {:.1} yd)",
                    o.status,
                    o.poly_count(),
                    o.corner_count(),
                    o.length()
                )
            })
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// Checks the prototype classifier against the scene's area of every triangle.
fn check_classifier(scene: &Scene) -> CheckResult {
    let mut differing = 0usize;
    let mut total = 0usize;
    for world in scene.worlds.iter().filter(|w| w.id == 1 || w.id == 2) {
        let vertex = |index: i32| {
            let base = usize::try_from(index).unwrap_or(0) * 3;
            WorldPoint::from_recast([
                world.recast_vertices[base],
                world.recast_vertices[base + 1],
                world.recast_vertices[base + 2],
            ])
        };
        for (index, triangle) in world.indices.chunks_exact(3).enumerate() {
            let tri = [
                vertex(triangle[0]),
                vertex(triangle[1]),
                vertex(triangle[2]),
            ];
            let area = classify_slope(&tri, &scene.settings).map_or(0, |a| a as u8);
            total += 1;
            if area != world.areas[index] {
                differing += 1;
            }
        }
    }
    let failures = if differing == 0 {
        Vec::new()
    } else {
        vec![format!("{differing} triangles differ")]
    };
    CheckResult::new(
        "Classifier",
        &failures,
        format!("{differing} of {total} triangles of worlds 1 and 2 differ from the scene area"),
    )
}

fn check_thread_safety() -> CheckResult {
    assert_send_sync::<navmesh_rs::detour::NavMesh>();
    assert_send_sync::<NavWorld>();
    assert_send_sync::<PreparedTile>();
    CheckResult::new(
        "Thread safety",
        &[],
        "compile-time: NavMesh, NavWorld and PreparedTile are Send + Sync".to_string(),
    )
}

fn probe_areas(
    nav: &NavWorld,
    world: &World,
    names: &[&str],
) -> Result<(Vec<String>, String), String> {
    let query = nav.query(64).map_err(|e| e.to_string())?;
    let mut failures = Vec::new();
    let mut detail = Vec::new();
    for probe in world
        .polygon_probes
        .iter()
        .filter(|p| names.contains(&p.name.as_str()))
    {
        let found = query
            .nearest_area(
                WorldPoint::from_array(probe.pos),
                probe.horizontal_radius,
                probe.z_tolerance,
            )
            .map_err(|e| e.to_string())?;
        detail.push(format!(
            "{}: area {found:?} (expected {:?})",
            probe.name, probe.expect_area
        ));
        if found != probe.expect_area {
            failures.push(format!(
                "probe {} found {found:?}, expected {:?}",
                probe.name, probe.expect_area
            ));
        }
    }
    if detail.is_empty() {
        failures.push("no probe found".to_string());
    }
    Ok((failures, detail.join("; ")))
}

fn check_heights(nav: &NavWorld, world: &World) -> Result<CheckResult, String> {
    let query = nav.query(64).map_err(|e| e.to_string())?;
    let mut probe_errors = Vec::new();
    for probe in world
        .polygon_probes
        .iter()
        .filter(|p| p.expect_area.is_some())
    {
        let height = query
            .height_at(probe.pos[0], probe.pos[1], probe.pos[2], 3.0)
            .map_err(|e| e.to_string())?;
        if let Some(height) = height {
            probe_errors.push(f64::from((height - probe.pos[2]).abs()));
        } else {
            probe_errors.push(f64::INFINITY);
        }
    }
    let mut pair_errors = Vec::new();
    let mut missing = 0usize;
    let mut signed_sum = 0.0f64;
    for pair in &world.pairs {
        for end in [[pair[0], pair[1], pair[2]], [pair[3], pair[4], pair[5]]] {
            match query
                .height_at(end[0], end[1], end[2], 3.0)
                .map_err(|e| e.to_string())?
            {
                Some(height) => {
                    pair_errors.push(f64::from((height - end[2]).abs()));
                    signed_sum += f64::from(height - end[2]);
                }
                None => missing += 1,
            }
        }
    }
    let probe_max = probe_errors.iter().copied().fold(0.0f64, f64::max);
    let pair_max = pair_errors.iter().copied().fold(0.0f64, f64::max);
    let over = pair_errors.iter().filter(|e| **e > 0.2).count();
    let mut failures = Vec::new();
    if probe_max > 0.2 {
        failures.push(format!("probe error {probe_max:.3} above 0.2"));
    }
    if pair_max > 0.2 {
        failures.push(format!(
            "{over} of {} relief samples above 0.2",
            pair_errors.len()
        ));
    }
    Ok(CheckResult::new(
        "Height sampling",
        &failures,
        format!(
            "levels_at/height_at over the polygon detail surface: {} feature probes max error {probe_max:.3} yd; {} terrain samples (pair ends) max {pair_max:.3}, median {:.3}, p95 {:.3}, mean signed error {:.3} (mesh minus terrain), {over} above 0.2, {missing} without a polygon",
            probe_errors.len(),
            pair_errors.len(),
            percentile(&pair_errors, 50.0),
            percentile(&pair_errors, 95.0),
            signed_sum / (pair_errors.len().max(1) as f64)
        ),
    ))
}

fn check_xy(nav: &NavWorld, world: &World) -> Result<CheckResult, String> {
    let query = nav.query(64).map_err(|e| e.to_string())?;
    let mut failures = Vec::new();
    let mut detail = Vec::new();
    for probe in &world.xy_probes {
        let found = query
            .levels_at(probe.xy[0], probe.xy[1], 0.0, probe.vertical_range)
            .map_err(|e| e.to_string())?;
        for (z, area) in &probe.levels {
            let hit = found
                .iter()
                .any(|(fz, fa)| (fz - z).abs() <= 0.6 && fa == area);
            if !hit {
                failures.push(format!("{}: level z {z} area {area} missing", probe.name));
            }
        }
        let listed: Vec<String> = found.iter().map(|(z, a)| format!("{z:.2}/a{a}")).collect();
        detail.push(format!(
            "{}: {} levels [{}]",
            probe.name,
            found.len(),
            listed.join(", ")
        ));
    }
    Ok(CheckResult::new(
        "XY-only snap",
        &failures,
        detail.join("; "),
    ))
}

fn partial_world(work: &std::path::Path, world: &World, scene: &Scene) -> Result<NavWorld, String> {
    let settings = &scene.settings;
    let on_disk = tiles_on_disk(work, world, settings);
    let first = [TileCoord { x: 0, y: 0 }];
    load_world(work, world, settings, &first, &on_disk)
}

fn tile_ranges(nav: &NavWorld) -> String {
    let mut parts = Vec::new();
    for index in 0..nav.nav().max_tiles() {
        let Some(tile) = usize::try_from(index).ok().and_then(|i| nav.nav().tile(i)) else {
            continue;
        };
        if tile.polys.is_empty() {
            continue;
        }
        parts.push(format!(
            "({}, {}) y [{:.1}, {:.1}]",
            tile.header.x, tile.header.y, tile.header.bmin[1], tile.header.bmax[1]
        ));
    }
    parts.join(", ")
}

/// The `check` subcommand.
///
/// # Errors
/// Returns a message when tiles are missing or an adapter call fails.
pub fn run_check(ctx: &Ctx, _args: &Args) -> Result<(), String> {
    let scene = &ctx.scene;
    let world1 = scene.world(1);
    let nav1 = crate::util::load_all(&ctx.work, world1, &scene.settings)?;
    let partial = partial_world(&ctx.work, world1, scene)?;
    let mut runs = run_world_queries(scene, world1, &nav1, Some(&partial))?;
    let mut results: Vec<CheckResult> = vec![check_classifier(scene)];

    let (failures, detail) = probe_areas(
        &nav1,
        world1,
        &["ramp_seg1_mid", "ramp_seg2_mid", "ramp_seg3_mid"],
    )?;
    results.push(CheckResult::new("Slope band", &failures, detail));

    // Steep toggle, with a supplemental variant that snaps with the default filter.
    let toggle = ["w1_ramp_up_default", "w1_ramp_up_avoidSteep"];
    let mut failures = query_failures_text(&failures_for(&runs, &toggle));
    let avoid_def = world1
        .queries
        .iter()
        .find(|q| q.name == "w1_ramp_up_avoidSteep")
        .ok_or("query missing")?;
    let mut query = nav1.query(MAX_NODES).map_err(|e| e.to_string())?;
    let default_filter = SpikeFilter::from_def(scene.filter("default"), 0.0);
    let avoid_filter = SpikeFilter::from_def(scene.filter("avoidSteep"), 0.0);
    let variant = run_with(&mut query, avoid_def, &default_filter, &avoid_filter)?;
    let variant_steep = variant.areas().contains(&2);
    if variant_steep {
        failures.push("supplemental variant: corridor holds Steep polygons".to_string());
    }
    let default_length = runs
        .outcomes
        .get("w1_ramp_up_default")
        .map_or(0.0, Outcome::length);
    if variant.status == "Complete" && variant.length() < 1.2 * default_length {
        failures.push(
            "supplemental variant: complete but shorter than 1.2 times the default".to_string(),
        );
    }
    let avoid_main = runs.outcomes.get("w1_ramp_up_avoidSteep");
    results.push(CheckResult::new(
        "Steep toggle",
        &failures,
        format!(
            "{}; avoidSteep snap failure: {:?}; supplemental (snap with default, path with avoidSteep): {} with {} polys, areas {:?}",
            queries_summary(&runs, &toggle),
            avoid_main.and_then(|o| o.snap_failure.clone()),
            variant.status,
            variant.poly_count(),
            variant.areas()
        ),
    ));

    let steps = ["w1_step_07", "w1_step_09", "w1_step_15"];
    let (probe_failures, probe_detail) = probe_areas(
        &nav1,
        world1,
        &["plinth_07_top", "plinth_09_top", "plinth_15_top"],
    )?;
    let mut failures = query_failures_text(&failures_for(&runs, &steps));
    failures.extend(probe_failures);
    results.push(CheckResult::new(
        "Step height",
        &failures,
        format!("{}; {probe_detail}", queries_summary(&runs, &steps)),
    ));

    let bridge = ["w1_bridge_cross", "w1_trench_floor"];
    let (probe_failures, probe_detail) =
        probe_areas(&nav1, world1, &["deck_mid", "trench_floor_mid"])?;
    let mut failures = query_failures_text(&failures_for(&runs, &bridge));
    failures.extend(probe_failures);
    results.push(CheckResult::new(
        "Bridge",
        &failures,
        format!("{}; {probe_detail}", queries_summary(&runs, &bridge)),
    ));

    let blocked = ["w1_blocked_default"];
    let (probe_failures, probe_detail) = probe_areas(&nav1, world1, &["blocked_center"])?;
    let mut failures = query_failures_text(&failures_for(&runs, &blocked));
    failures.extend(probe_failures);
    results.push(CheckResult::new(
        "Blocked",
        &failures,
        format!("{}; {probe_detail}", queries_summary(&runs, &blocked)),
    ));

    let tunnel = [
        "w1_tunnel_enter",
        "w1_tunnel_through",
        "w1_tunnel_exit",
        "w1_tunnel_roof",
    ];
    let (probe_failures, probe_detail) = probe_areas(
        &nav1,
        world1,
        &[
            "tunnel_roof_mid",
            "tunnel_floor_mid",
            "hole1_center_at_surface",
            "hole2_center_at_surface",
        ],
    )?;
    let mut failures = query_failures_text(&failures_for(&runs, &tunnel));
    failures.extend(probe_failures);
    let xy = check_xy(&nav1, world1)?;
    if !xy.pass {
        failures.push("tunnel column levels (see XY-only snap)".to_string());
    }
    results.push(CheckResult::new(
        "Tunnel",
        &failures,
        format!("{}; {probe_detail}", queries_summary(&runs, &tunnel)),
    ));

    let one_tile = ["w1_link1_up", "w1_link1_down", "w1_link1_wait"];
    let failures = query_failures_text(&failures_for(&runs, &one_tile));
    let base = runs.outcomes.get("w1_link1_up").map_or(0.0, Outcome::cost);
    let waited = runs
        .outcomes
        .get("w1_link1_wait")
        .map_or(0.0, Outcome::cost);
    results.push(CheckResult::new(
        "Off-mesh, one tile",
        &failures,
        format!(
            "{}; cost units without wait {base:.2}, with 30 s wait (210 units) {waited:.2}",
            queries_summary(&runs, &one_tile)
        ),
    ));

    let two_tiles = ["w1_link2_up", "w1_link2_down", "w1_link2_unloadedB"];
    let failures = query_failures_text(&failures_for(&runs, &two_tiles));
    results.push(CheckResult::new(
        "Off-mesh, two tiles",
        &failures,
        queries_summary(&runs, &two_tiles),
    ));

    let mut stitch_failures = query_failures_text(&failures_for(&runs, &["w1_stitch"]));
    let mut stitch_detail = queries_summary(&runs, &["w1_stitch"]);
    stitch_detail.push_str(&format!("; tile vertical ranges {}", tile_ranges(&nav1)));
    let world2 = scene.world(2);
    let nav2 = crate::util::load_all(&ctx.work, world2, &scene.settings);
    match nav2 {
        Ok(nav2) => {
            for def in &world2.queries {
                let outcome = run_named(&nav2, scene, def)?;
                let failures = evaluate(&nav2, def, &outcome, &HashMap::new())?;
                runs.json.push(outcome_json(def, world2.id, &outcome));
                stitch_detail.push_str(&format!(
                    "; {}: {} ({} polys)",
                    def.name,
                    outcome.status,
                    outcome.poly_count()
                ));
                stitch_failures.extend(failures.into_iter().map(|f| format!("{}: {f}", def.name)));
            }
        }
        Err(error) => stitch_failures.push(format!("world 2 not loaded: {error}")),
    }
    results.push(CheckResult::new(
        "Cross-tile stitch",
        &stitch_failures,
        stitch_detail,
    ));

    results.push(check_lazy(ctx, &runs, partial, world1)?);

    let mut failures = Vec::new();
    let exit = runs.outcomes.get("w1_trench_exit");
    let corner_areas: Vec<u8> = exit
        .and_then(|o| o.path.as_ref())
        .map_or_else(Vec::new, |p| {
            p.corners.iter().map(|c| c.enters_area).collect()
        });
    let has_change = corner_areas
        .windows(2)
        .any(|pair| pair[0] == 4 && pair[1] == 1);
    if !has_change {
        failures.push("no corner where DeepWater changes to Ground".to_string());
    }
    results.push(CheckResult::new(
        "Area crossings",
        &failures,
        format!(
            "find_straight_path with STRAIGHTPATH_AREA_CROSSINGS (detour/mod.rs:116-117, detour/query.rs find_straight_path_impl); corner areas {corner_areas:?}"
        ),
    ));

    results.push(check_heights(&nav1, world1)?);
    results.push(xy);
    results.push(check_thread_safety());

    let checks_json: Vec<Value> = results.iter().map(CheckResult::to_json).collect();
    for result in &results {
        eprintln!(
            "{} {}: {}",
            if result.pass { "PASS" } else { "FAIL" },
            result.name,
            result.detail
        );
    }
    let fragment = obj(vec![
        ("checks", Value::Arr(checks_json)),
        ("queries", Value::Arr(runs.json)),
    ]);
    write_fragment(&ctx.work, "check", &fragment)
}

/// Lazy load: with tile B known but not loaded the query asks for B; after
/// `prepare_tile` plus `commit` of B it matches the fully loaded result.
fn check_lazy(
    ctx: &Ctx,
    runs: &QueryRuns,
    mut partial: NavWorld,
    world1: &World,
) -> Result<CheckResult, String> {
    let scene = &ctx.scene;
    let mut failures = query_failures_text(&failures_for(runs, &["w1_lazy_unloadedB"]));
    let bytes = read_tile_file(
        &ctx.work,
        1,
        scene.settings.cells_per_tile_side,
        TileCoord { x: 1, y: 0 },
    )
    .ok_or("tile B file missing")?;
    let (prepared, prepare_time) = timed(|| partial.prepare_tile(&bytes));
    let prepared = prepared.map_err(|e| e.to_string())?;
    let (committed, commit_time) = timed(|| partial.commit(prepared));
    committed.map_err(|e| e.to_string())?;
    let def = world1
        .queries
        .iter()
        .find(|q| q.name == "w1_lazy_unloadedB")
        .ok_or("query missing")?;
    let after = run_named(&partial, scene, def)?;
    let reference = runs.outcomes.get("w1_stitch");
    if after.status != "Complete" {
        failures.push(format!("after loading B the status is {}", after.status));
    }
    if let Some(reference) = reference
        && (after.poly_count() != reference.poly_count()
            || after.corner_count() != reference.corner_count())
    {
        failures.push(format!(
            "after loading B: {} polys / {} corners, full mesh {} / {}",
            after.poly_count(),
            after.corner_count(),
            reference.poly_count(),
            reference.corner_count()
        ));
    }
    Ok(CheckResult::new(
        "Lazy load",
        &failures,
        format!(
            "before: {}; after prepare_tile ({:.2} ms) + commit ({:.2} ms): {} with {} polys, {} corners",
            queries_summary(runs, &["w1_lazy_unloadedB"]),
            ms(prepare_time),
            ms(commit_time),
            after.status,
            after.poly_count(),
            after.corner_count()
        ),
    ))
}

/// Runs the stress queries of world 3 and returns their JSON (queries, doorway
/// results, the building column levels and the checks).
///
/// # Errors
/// Returns a message when the tile is missing or an adapter call fails.
pub fn run_stress_queries(
    ctx: &Ctx,
    world: &World,
    settings: &crate::scene::Settings,
) -> Result<Value, String> {
    let scene = &ctx.scene;
    let nav = crate::util::load_all(&ctx.work, world, settings)?;
    let mut queries = Vec::new();
    let mut doors = Vec::new();
    let mut floors = 0usize;
    let mut spiral = String::new();
    for def in &world.queries {
        let outcome = run_named(&nav, scene, def)?;
        queries.push(outcome_json(def, world.id, &outcome));
        if def.name.starts_with("w3_stairs_floor") && outcome.status == "Complete" {
            floors += 1;
        }
        if def.name.starts_with("w3_door_") || def.name == "w3_entry" {
            doors.push(obj(vec![
                ("name", text(&def.name)),
                ("status", text(&outcome.status)),
                ("polyCount", num_usize(outcome.poly_count())),
                ("lengthYd", num_or_null(f64::from(outcome.length()))),
            ]));
        }
        if def.name == "w3_spiral_up" {
            spiral.clone_from(&outcome.status);
        }
    }
    let xy = check_xy(&nav, world)?;
    let passable: Vec<String> = doors
        .iter()
        .map(|door| format!("{} {}", door.get("name").str(), door.get("status").str()))
        .collect();
    let top_floor = queries
        .iter()
        .any(|q| q.get("name").str() == "w3_stairs_floor5" && q.get("status").str() == "Complete");
    let mut failures = Vec::new();
    if !top_floor {
        failures.push("no path from the ground floor to the top floor".to_string());
    }
    let fragment = obj(vec![
        ("queries", Value::Arr(queries)),
        ("doors", Value::Arr(doors)),
        ("stairFloorsReached", num_usize(floors)),
        ("spiralStatus", text(&spiral)),
        ("levels", xy.to_json()),
        ("stairsDetail", text(&passable.join("; "))),
        (
            "failures",
            Value::Arr(failures.iter().map(|f| text(f)).collect()),
        ),
        ("topFloorReached", Value::Bool(top_floor)),
    ]);
    Ok(fragment)
}

/// The world and settings a diagnostic subcommand reads: the scene's own, or its `--split` variant.
fn diagnostic_variant(ctx: &Ctx, world_id: u32, args: &Args) -> (World, crate::scene::Settings) {
    let world = ctx.scene.world(world_id);
    let split: i32 = args.number("split", 1);
    if split > 1 {
        crate::bake_cmd::split_variant(world, &ctx.scene.settings, split)
    } else {
        (world.clone(), ctx.scene.settings.clone())
    }
}

/// The `dump` subcommand: lists polygons near `--at x,y,z` (frame F) within `--radius` and `--vertical`.
///
/// # Errors
/// Returns a message when tiles are missing.
pub fn run_dump(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let at = args.get("at", "0,0,0");
    let parts: Vec<f32> = at
        .split(',')
        .filter_map(|p| p.trim().parse().ok())
        .collect();
    if parts.len() != 3 {
        return Err("--at needs x,y,z".to_string());
    }
    let world_id: u32 = args.number("world", 1);
    let (world, settings) = diagnostic_variant(ctx, world_id, args);
    let nav = crate::util::load_all(&ctx.work, &world, &settings)?;
    let query = nav.query(64).map_err(|e| e.to_string())?;
    let list = query
        .polygons_near(
            WorldPoint {
                x: parts[0],
                y: parts[1],
                z: parts[2],
            },
            args.number("radius", 5.0),
            args.number("vertical", 5.0),
        )
        .map_err(|e| e.to_string())?;
    for poly in list {
        println!(
            "area {} kind {} verts {} z [{:.2}, {:.2}] center ({:.1}, {:.1}, {:.2})",
            poly.area,
            poly.kind,
            poly.vertices,
            poly.z_min,
            poly.z_max,
            poly.center.x,
            poly.center.y,
            poly.center.z
        );
    }
    Ok(())
}

/// The `route` subcommand: prints the path between `--from` and `--to` (diagnostics).
///
/// # Errors
/// Returns a message when tiles are missing or an adapter call fails.
pub fn run_route(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let parse = |key: &str| -> Result<[f32; 3], String> {
        let list: Vec<f32> = args
            .get(key, "")
            .split(',')
            .filter_map(|p| p.trim().parse().ok())
            .collect();
        if list.len() == 3 {
            Ok([list[0], list[1], list[2]])
        } else {
            Err(format!("--{key} needs x,y,z"))
        }
    };
    let (world, settings) = diagnostic_variant(ctx, args.number("world", 1), args);
    let nav = crate::util::load_all(&ctx.work, &world, &settings)?;
    let def = QueryDef {
        name: "adhoc".to_string(),
        purpose: String::new(),
        filter: "default".to_string(),
        start: parse("from")?,
        end: parse("to")?,
        half_horizontal: args.number("half", 3.0),
        half_vertical: args.number("vhalf", 1.0),
        tiles_unloaded: Vec::new(),
        link_wait_seconds: 0.0,
        expect: Value::Null,
    };
    let outcome = run_named(&nav, &ctx.scene, &def)?;
    println!(
        "{} {} polys {} corners {:.2} yd areas {:?} snap {:?}",
        outcome.status,
        outcome.poly_count(),
        outcome.corner_count(),
        outcome.length(),
        outcome.areas(),
        outcome.snap_failure
    );
    if let Some(path) = &outcome.path {
        for corner in &path.corners {
            println!(
                "  corner ({:.2}, {:.2}, {:.2}) area {}",
                corner.point.x, corner.point.y, corner.point.z, corner.enters_area
            );
        }
    }
    Ok(())
}
