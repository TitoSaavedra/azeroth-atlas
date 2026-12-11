//! The `followup` subcommand: like-for-like measurements added after the first
//! comparison. It reads the tiles the `bake` steps wrote and bakes the stress
//! variants into the same work folder under their own world ids.
//!
//! Output fragment `followup.json`: `trenchExit` (path length with and without
//! area crossings), `heightSampling` (world 1 terrain samples), `tileAreas`
//! (summed polygon area per tile of worlds 1 and 2) and `stressVariants`
//! (bake, queries and pair timings on the single tile without `slivers` and on
//! the full triangle set cut into 4 x 4 tiles).

use std::path::PathBuf;

use crate::adapter::{NavWorld, SnapOutcome, SpikeFilter, TileCoord, decode_tile_file, tile_area};
use crate::bake_cmd::{bake_world, split_variant, without_group};
use crate::checks::run_stress_queries;
use crate::json::{Value, num, num_usize, obj, text};
use crate::perf::{time_pairs, timings_json};
use crate::queries::MAX_NODES;
use crate::scene::{Settings, World};
use crate::util::{
    Args, Ctx, load_all, median, ms, percentile, read_tile_file, timed, write_fragment,
};

/// Id given to the single tile without the `slivers` group, so its tile files do not collide.
const VARIANT_A_ID: u32 = 31;
/// Id given to the 4 x 4 split of the full triangle set.
const VARIANT_B_ID: u32 = 32;

/// Reads the seeded stress pairs written by `gen_stress_pairs.py`.
///
/// # Errors
/// Returns a message when the file is missing or malformed.
fn read_stress_pairs(scene_dir: &str) -> Result<Vec<[f32; 6]>, String> {
    let path = PathBuf::from(scene_dir).join("world3.stress-pairs.json");
    let content =
        std::fs::read_to_string(&path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let document = crate::json::parse(&content)?;
    let mut pairs = Vec::new();
    for row in document.get("pairs").items() {
        let values: Vec<f32> = row.items().iter().map(Value::f32).collect();
        let pair: [f32; 6] = values
            .try_into()
            .map_err(|_| "a stress pair does not have six numbers".to_string())?;
        pairs.push(pair);
    }
    Ok(pairs)
}

/// Path length of query `w1_trench_exit` with the plain and the area-crossing straight path.
///
/// # Errors
/// Returns a message when the query is missing or a call fails.
fn trench_exit(ctx: &Ctx, nav: &NavWorld, world: &World) -> Result<Value, String> {
    let def = world
        .queries
        .iter()
        .find(|q| q.name == "w1_trench_exit")
        .ok_or("query w1_trench_exit missing")?;
    let filter = SpikeFilter::from_def(ctx.scene.filter(&def.filter), 0.0);
    let mut query = nav.query(MAX_NODES).map_err(|e| e.to_string())?;
    let start = query
        .snap(
            crate::adapter::WorldPoint::from_array(def.start),
            def.half_horizontal,
            def.half_vertical,
            &filter,
        )
        .map_err(|e| e.to_string())?;
    let end = query
        .snap(
            crate::adapter::WorldPoint::from_array(def.end),
            def.half_horizontal,
            def.half_vertical,
            &filter,
        )
        .map_err(|e| e.to_string())?;
    let (SnapOutcome::Found(from), SnapOutcome::Found(to)) = (start, end) else {
        return Err("w1_trench_exit endpoints did not snap".to_string());
    };
    let corridor = query
        .corridor(&from, &to, &filter)
        .map_err(|e| e.to_string())?;
    let (plain_corners, plain_length) = query
        .straight_length(&corridor.polys, &from, &to, false)
        .map_err(|e| e.to_string())?;
    let (cross_corners, cross_length) = query
        .straight_length(&corridor.polys, &from, &to, true)
        .map_err(|e| e.to_string())?;
    Ok(obj(vec![
        ("corridorPolys", num_usize(corridor.poly_count)),
        ("plainCorners", num_usize(plain_corners)),
        ("plainLengthYd", num(plain_length)),
        ("areaCrossingsCorners", num_usize(cross_corners)),
        ("areaCrossingsLengthYd", num(cross_length)),
    ]))
}

/// Navmesh height minus terrain height at the 2,000 pair ends of world 1.
///
/// # Errors
/// Returns a message when a query fails.
fn height_sampling(nav: &NavWorld, world: &World) -> Result<Value, String> {
    let query = nav.query(64).map_err(|e| e.to_string())?;
    let mut signed = Vec::new();
    let mut missing = 0usize;
    for pair in &world.pairs {
        for end in [[pair[0], pair[1], pair[2]], [pair[3], pair[4], pair[5]]] {
            match query
                .height_at(end[0], end[1], end[2], 3.0)
                .map_err(|e| e.to_string())?
            {
                Some(height) => signed.push(f64::from(height - end[2])),
                None => missing += 1,
            }
        }
    }
    let absolute: Vec<f64> = signed.iter().map(|e| e.abs()).collect();
    let mean = signed.iter().sum::<f64>() / (signed.len().max(1) as f64);
    let maximum = absolute.iter().copied().fold(0.0f64, f64::max);
    let over = absolute.iter().filter(|e| **e > 0.2).count();
    Ok(obj(vec![
        ("samples", num_usize(signed.len())),
        ("withoutPolygon", num_usize(missing)),
        ("meanSignedErrorYd", num(mean)),
        ("medianAbsErrorYd", num(median(&absolute))),
        ("p95AbsErrorYd", num(percentile(&absolute, 95.0))),
        ("maxAbsErrorYd", num(maximum)),
        ("countAbove0p2", num_usize(over)),
        (
            "method",
            text(
                "levels_at/height_at: closest_point_on_poly over the detail surface, level closest to the sample z within 3 yd",
            ),
        ),
    ]))
}

/// Summed polygon area and polygon count of every baked tile of a world.
///
/// # Errors
/// Returns a message when a tile file does not parse.
fn tile_areas(ctx: &Ctx, world: &World) -> Result<Vec<Value>, String> {
    let mut rows = Vec::new();
    for tile in &world.tiles {
        let coord = TileCoord {
            x: tile.tx,
            y: tile.ty,
        };
        let Some(bytes) = read_tile_file(
            &ctx.work,
            world.id,
            ctx.scene.settings.cells_per_tile_side,
            coord,
        ) else {
            continue;
        };
        let file = decode_tile_file(&bytes).map_err(|e| e.to_string())?;
        let (area, ground_polys) = tile_area(&file.dnav).map_err(|e| e.to_string())?;
        rows.push(obj(vec![
            ("world", num(world.id)),
            ("tx", num(tile.tx)),
            ("ty", num(tile.ty)),
            ("polyCount", num_usize(ground_polys)),
            ("areaSqYd", num(area)),
        ]));
    }
    Ok(rows)
}

/// Bakes one stress variant, runs the stress queries and times the stress pairs on it.
///
/// # Errors
/// Returns a message when the bake, the queries or the timings fail.
fn run_variant(
    ctx: &Ctx,
    label: &str,
    world: &World,
    settings: &Settings,
    pairs: &[[f32; 6]],
) -> Result<Value, String> {
    let (baked, bake_time) =
        timed(|| bake_world(&ctx.work, &ctx.scene, world, settings, None, 1, true));
    let baked = baked.map_err(|e| format!("{label} bake: {e}"))?;
    let polys: f64 = baked
        .get("tiles")
        .items()
        .iter()
        .map(|t| t.get("polyCount").f64())
        .sum();
    let queries = run_stress_queries(ctx, world, settings)?;
    let statuses: Vec<Value> = queries
        .get("queries")
        .items()
        .iter()
        .map(|q| {
            obj(vec![
                ("name", q.get("name").clone()),
                ("status", q.get("status").clone()),
                ("polyCount", q.get("polyCount").clone()),
            ])
        })
        .collect();
    let nav: NavWorld = load_all(&ctx.work, world, settings)?;
    let filter = SpikeFilter::from_def(ctx.scene.filter("default"), 0.0);
    let timings = time_pairs(&nav, pairs, &filter, MAX_NODES)?;
    Ok(obj(vec![
        ("label", text(label)),
        ("tiles", num_usize(world.tiles.len())),
        ("cellsPerTileSide", num(settings.cells_per_tile_side)),
        ("bakeMs", num(ms(bake_time))),
        ("polyCount", num(polys)),
        (
            "stairFloorsReached",
            queries.get("stairFloorsReached").clone(),
        ),
        ("queries", Value::Arr(statuses)),
        ("pairTimings", timings_json(&timings, pairs.len())),
    ]))
}

/// Diagnostics only: when `SPIKE_DIAG_DROP` lists group names (comma separated), returns a copy of
/// the world without those triangle groups; otherwise an unchanged copy. Never used for a recorded result.
fn drop_groups_from_env(world: &World) -> World {
    let Ok(list) = std::env::var("SPIKE_DIAG_DROP") else {
        return world.clone();
    };
    let dropped: Vec<&str> = list.split(',').collect();
    let mut kept = world.clone();
    kept.indices.clear();
    kept.areas.clear();
    for (name, first, count) in &world.groups {
        if dropped.contains(&name.as_str()) {
            continue;
        }
        kept.indices
            .extend_from_slice(&world.indices[first * 3..(first + count) * 3]);
        kept.areas
            .extend_from_slice(&world.areas[*first..first + count]);
    }
    kept
}

/// The `followup` subcommand: `--scene DIR --work DIR`.
///
/// # Errors
/// Returns a message when a tile, a file or a query fails.
pub fn run_followup(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let world1 = ctx.scene.world(1);
    let nav1 = load_all(&ctx.work, world1, &ctx.scene.settings)?;
    let exit = trench_exit(ctx, &nav1, world1)?;
    let heights = height_sampling(&nav1, world1)?;
    let mut areas = tile_areas(ctx, world1)?;
    areas.extend(tile_areas(ctx, ctx.scene.world(2))?);

    let pairs = read_stress_pairs(&args.get("scene", "scene"))?;
    let settings = &ctx.scene.settings;
    let world3 = ctx.scene.world(3);
    let mut variant_a = without_group(world3, "slivers")?;
    variant_a.id = VARIANT_A_ID;
    let result_a = run_variant(
        ctx,
        "a: one tile without slivers",
        &variant_a,
        settings,
        &pairs,
    )?;
    let diagnostic_source = drop_groups_from_env(world3);
    let (mut variant_b, settings_b) =
        split_variant(&diagnostic_source, settings, args.number("split", 4));
    variant_b.id = VARIANT_B_ID;
    let result_b = run_variant(
        ctx,
        "b: full triangle set cut 4 x 4",
        &variant_b,
        &settings_b,
        &pairs,
    )?;

    let fragment = obj(vec![
        ("trenchExit", exit),
        ("heightSampling", heights),
        ("tileAreas", Value::Arr(areas)),
        (
            "stressVariants",
            obj(vec![("a", result_a), ("b", result_b)]),
        ),
    ]);
    write_fragment(&ctx.work, "followup", &fragment)
}
