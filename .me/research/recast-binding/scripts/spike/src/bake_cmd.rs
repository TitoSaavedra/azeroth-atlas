//! The `bake`, `stress` and `sweep` subcommands: bake tiles, write the tile
//! files, record counts and times.

use std::path::Path;

use crate::adapter::{MapGrid, SceneSource, TileBlob, TileCoord, bake_tile};
use crate::json::{Value, num, num_usize, obj, text};
use crate::scene::{Scene, Settings, TileDef, World};
use crate::util::{
    Args, Ctx, area_counts_json, median, ms, settings_for, sha256_hex, timed, write_fragment,
    write_tile_file,
};

/// Counts triangles overlapping a tile's bordered box with the scene's float64
/// rule, from the F-frame coordinates of the stored vertices.
#[must_use]
pub fn count_overlapping(world: &World, tile: &TileDef, tile_size: f64, halo: f64) -> usize {
    let x_min = world.origin_x + f64::from(tile.ty) * tile_size - halo;
    let x_max = world.origin_x + f64::from(tile.ty + 1) * tile_size + halo;
    let y_min = world.origin_y + f64::from(tile.tx) * tile_size - halo;
    let y_max = world.origin_y + f64::from(tile.tx + 1) * tile_size + halo;
    let vertices = &world.recast_vertices;
    let mut count = 0usize;
    for triangle in world.indices.chunks_exact(3) {
        let mut footprint = [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ];
        for &index in triangle {
            let base = usize::try_from(index).unwrap_or(0) * 3;
            // F.x = recast z, F.y = recast x
            let (x, y) = (f64::from(vertices[base + 2]), f64::from(vertices[base]));
            footprint[0] = footprint[0].min(x);
            footprint[1] = footprint[1].min(y);
            footprint[2] = footprint[2].max(x);
            footprint[3] = footprint[3].max(y);
        }
        if footprint[2] >= x_min
            && footprint[0] <= x_max
            && footprint[3] >= y_min
            && footprint[1] <= y_max
        {
            count += 1;
        }
    }
    count
}

/// JSON of one baked tile (counts, hash, bake times).
#[must_use]
pub fn tile_json(coord: TileCoord, blob: Option<&TileBlob>, samples: &[f64]) -> Value {
    let (stats, hash) = match blob {
        Some(blob) => (Some(&blob.stats), sha256_hex(&blob.bytes)),
        None => (None, String::new()),
    };
    obj(vec![
        ("tx", num(coord.x)),
        ("ty", num(coord.y)),
        ("polyCount", num(stats.map_or(0, |s| s.poly_count))),
        (
            "polyCountByArea",
            stats.map_or(Value::Obj(vec![]), |s| area_counts_json(&s.polys_by_area)),
        ),
        ("vertexCount", num(stats.map_or(0, |s| s.vertex_count))),
        (
            "detailTriCount",
            num(stats.map_or(0, |s| s.detail_tri_count)),
        ),
        ("offMeshCount", num(stats.map_or(0, |s| s.off_mesh_count))),
        ("bytes", num_usize(stats.map_or(0, |s| s.bytes))),
        ("bakeMs", num(median(samples))),
        (
            "bakeMsSamples",
            Value::Arr(samples.iter().map(|sample| num(*sample)).collect()),
        ),
        ("sha256", text(&hash)),
    ])
}

/// Bakes one tile `repeat` times; returns the last blob and the times in ms.
///
/// # Errors
/// Returns a message when a bake fails.
pub fn bake_repeated(
    source: &SceneSource<'_>,
    grid: &MapGrid,
    settings: &Settings,
    tile: &TileDef,
    repeat: usize,
) -> Result<(Option<TileBlob>, Vec<f64>), String> {
    let coord = TileCoord {
        x: tile.tx,
        y: tile.ty,
    };
    let mut samples = Vec::new();
    let mut last = None;
    for _ in 0..repeat.max(1) {
        let (result, elapsed) =
            timed(|| bake_tile(source, grid, settings, coord, tile.z_min, tile.z_max));
        last = result.map_err(|error| format!("tile ({}, {}): {error}", coord.x, coord.y))?;
        samples.push(ms(elapsed));
    }
    Ok((last, samples))
}

fn parse_tile(text: &str) -> Option<(i32, i32)> {
    let (x, y) = text.split_once(',')?;
    Some((x.trim().parse().ok()?, y.trim().parse().ok()?))
}

/// Bakes the tiles of one world and returns the world's JSON.
///
/// # Errors
/// Returns a message when a bake or a file write fails.
pub fn bake_world(
    work: &Path,
    scene: &Scene,
    world: &World,
    settings: &Settings,
    only: Option<(i32, i32)>,
    repeat: usize,
    write: bool,
) -> Result<Value, String> {
    let grid = MapGrid::of_world(world);
    let (source, index_time) = timed(|| SceneSource::new(world));
    let mut tiles_json = Vec::new();
    let mut consistency = Vec::new();
    for tile in &world.tiles {
        if let Some((tx, ty)) = only {
            if tile.tx != tx || tile.ty != ty {
                continue;
            }
        }
        let (blob, samples) = bake_repeated(&source, &grid, settings, tile, repeat)?;
        let coord = TileCoord {
            x: tile.tx,
            y: tile.ty,
        };
        if write {
            if let Some(blob) = &blob {
                write_tile_file(work, world, settings, coord, &blob.bytes)?;
            }
        }
        if settings.cells_per_tile_side == scene.settings.cells_per_tile_side {
            let counted = count_overlapping(world, tile, scene.tile_size, settings.halo_yd);
            consistency.push(obj(vec![
                ("tx", num(tile.tx)),
                ("ty", num(tile.ty)),
                ("counted", num_usize(counted)),
                ("expected", num_usize(tile.expected_triangles)),
            ]));
        }
        eprintln!(
            "world {} tile ({}, {}): {} polys, {} bytes, median {:.1} ms over {} runs",
            world.id,
            tile.tx,
            tile.ty,
            blob.as_ref().map_or(0, |b| b.stats.poly_count),
            blob.as_ref().map_or(0, |b| b.stats.bytes),
            median(&samples),
            samples.len()
        );
        tiles_json.push(tile_json(coord, blob.as_ref(), &samples));
    }
    Ok(obj(vec![
        ("name", text(&world.name)),
        ("id", num(world.id)),
        ("indexMs", num(ms(index_time))),
        ("triangleCountCheck", Value::Arr(consistency)),
        ("tiles", Value::Arr(tiles_json)),
    ]))
}

/// The `bake` subcommand: `--world 1,2 --n 1280 [--tile x,y] [--repeat N] [--no-write] [--name FRAGMENT]`.
///
/// # Errors
/// Returns a message when loading, baking or writing fails.
pub fn run_bake(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let cells: i32 = args.number("n", 1280);
    let settings = settings_for(&ctx.scene, cells);
    let repeat: usize = args.number("repeat", 1);
    let only = parse_tile(&args.get("tile", ""));
    let write = !args.flag("no-write");
    let worlds_tag = args.get("world", "1,2,3").replace(',', "");
    let name = args.get("name", &format!("bake_w{worlds_tag}_n{cells}"));
    let mut worlds = Vec::new();
    for world in &ctx.scene.worlds {
        worlds.push(bake_world(
            &ctx.work, &ctx.scene, world, settings, only, repeat, write,
        )?);
    }
    let fragment = obj(vec![
        ("settings", settings.raw.clone()),
        ("worlds", Value::Arr(worlds)),
    ]);
    write_fragment(&ctx.work, &name, &fragment)
}

/// The `stress` subcommand: bakes world 3 once, writes the tile and the bake
/// time, and runs the stress queries (see `checks::run_stress_queries`).
///
/// # Errors
/// Returns a message when loading, baking or writing fails.
pub fn run_stress(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let settings = &ctx.scene.settings;
    crate::util::probe("start", args.flag("probe"));
    let world = ctx.scene.world(3);
    let world_json = bake_world(&ctx.work, &ctx.scene, world, settings, None, 1, true)?;
    crate::util::probe("baked", args.flag("probe"));
    let queries = crate::checks::run_stress_queries(ctx)?;
    let fragment = obj(vec![("world", world_json), ("stress", queries)]);
    write_fragment(&ctx.work, "stress", &fragment)
}

/// The `sweep` subcommand: bakes tile A of world 1 at the cell count `--n`.
///
/// # Errors
/// Returns a message when loading, baking or writing fails.
pub fn run_sweep(ctx: &Ctx, args: &Args) -> Result<(), String> {
    let cells: i32 = args.number("n", 1280);
    let settings = settings_for(&ctx.scene, cells);
    crate::util::probe("start", args.flag("probe"));
    let world = ctx.scene.world(1);
    let world_json = bake_world(
        &ctx.work,
        &ctx.scene,
        world,
        settings,
        Some((0, 0)),
        1,
        false,
    )?;
    let fragment = obj(vec![("n", num(cells)), ("world", world_json)]);
    write_fragment(&ctx.work, &format!("sweep_n{cells}"), &fragment)
}
