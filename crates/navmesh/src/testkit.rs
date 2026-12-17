//! Synthetic scenes for the tests of this crate: a [`Scene`] builder that implements
//! [`CollisionSource`], a source that runs a script, a fake indoor source and readers for baked tiles.
//!
//! Every scene is built from flat quads, ramps, walls and boxes in code; nothing comes from game data. Scenes live in
//! ADT `(32, 32)`, whose north-west corner is the origin of frame F, so coordinates stay small.

use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::area::SurfaceArea;
use crate::bake::{AdtBake, AdtBakeOutcome, BakeLimits, bake_adt};
use crate::dnav::{DnavTile, parse_dnav};
use crate::error::NavError;
use crate::frame::{AdtKey, BakeBox, SubtileKey, WorldPoint};
use crate::hash::sha256;
use crate::islands::{IslandAdt, IslandSubtile, IslandTable};
use crate::settings::NavSettings;
use crate::source::{CollisionSource, IndoorSource, OffMeshLink, PaintOut, TriangleOut};
use crate::wnav::{encode_wnav, parse_wnav};
use crate::world::{BakedAdtSpec, Generation, WorldSpec};

/// Settings of the scenes: the product values with the agent radius of the caller, four sub-tiles per edge and no
/// indoor bits.
pub(crate) fn settings(radius_cells: u16) -> NavSettings {
    NavSettings {
        cells_per_adt: 2000,
        subtiles_per_adt: 4,
        cell_height_yd: 0.2,
        agent_radius_cells: radius_cells,
        agent_height_cells: 10,
        climb_cells: 4,
        max_slope_deg: 50.0,
        steep_from_deg: 46.0,
        max_edge_len_cells: 48,
        max_simplification_error: 1.3,
        min_region_area_cells: 64,
        merge_region_area_cells: 400,
        max_verts_per_poly: 6,
        detail_sample_dist_cells: 6.0,
        detail_sample_max_error_yd: 0.2,
        surface_min_depth_yd: 0.6,
        deep_from_depth_yd: 1.5,
        indoor_bits: false,
    }
}

/// The ADT of the scenes.
pub(crate) fn adt() -> AdtKey {
    AdtKey { ax: 32, ay: 32 }
}

/// The key of sub-tile `(sc, sr)` of the scene ADT.
pub(crate) fn sub(sc: u8, sr: u8) -> SubtileKey {
    SubtileKey { adt: adt(), sc, sr }
}

/// The core box of sub-tile `(sc, sr)` of the scene ADT with four sub-tiles per edge.
pub(crate) fn core_box(sc: u8, sr: u8) -> BakeBox {
    sub(sc, sr).bounds(4).unwrap()
}

/// The bordered box of sub-tile `(sc, sr)` for `settings`: the core box grown by `agent_radius_cells + 3` cells.
/// Returned as `(x0, y0, x1, y1)`.
pub(crate) fn bordered(sc: u8, sr: u8, settings: &NavSettings) -> (f32, f32, f32, f32) {
    let core = sub(sc, sr).bounds(settings.subtiles_per_adt).unwrap();
    let margin = f64::from(settings.agent_radius_cells + 3) * settings.cell_size_yd();
    (
        narrow(core.min_x - margin),
        narrow(core.min_y - margin),
        narrow(core.max_x + margin),
        narrow(core.max_y + margin),
    )
}

/// A point in frame F.
pub(crate) fn point(x: f32, y: f32, z: f32) -> WorldPoint {
    WorldPoint { x, y, z }
}

/// `value` as `f32`, for test geometry.
#[allow(clippy::cast_possible_truncation, reason = "test geometry is small")]
pub(crate) fn narrow(value: f64) -> f32 {
    value as f32
}

/// A triangle of a scene and the area it is forced to, if any.
#[derive(Clone, Copy, Debug)]
struct SceneTriangle {
    /// Corners in frame F.
    corners: [WorldPoint; 3],
    /// The forced area, or `None` to classify the slope.
    forced: Option<SurfaceArea>,
}

/// A paint of a scene.
#[derive(Clone, Debug)]
struct ScenePaint {
    /// Outline `(x, y)`.
    outline: Vec<(f32, f32)>,
    /// Lowest painted span top.
    z_min: f32,
    /// Highest painted span top.
    z_max: f32,
    /// The painted area.
    area: SurfaceArea,
}

/// A synthetic scene that implements [`CollisionSource`]. Triangle, paint and link ids are their positions.
#[derive(Clone, Debug, Default)]
pub(crate) struct Scene {
    /// The triangles in push order.
    triangles: Vec<SceneTriangle>,
    /// The paints in push order.
    paints: Vec<ScenePaint>,
    /// The links.
    links: Vec<OffMeshLink>,
}

impl Scene {
    /// An empty scene.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Adds one triangle of the given corners.
    pub(crate) fn triangle(&mut self, corners: [WorldPoint; 3], forced: Option<SurfaceArea>) {
        self.triangles.push(SceneTriangle { corners, forced });
    }

    /// Adds a quad with the corners in counter-clockwise order seen from `+z`, as two triangles.
    pub(crate) fn quad(&mut self, corners: [WorldPoint; 4], forced: Option<SurfaceArea>) {
        self.triangle([corners[0], corners[1], corners[2]], forced);
        self.triangle([corners[0], corners[2], corners[3]], forced);
    }

    /// Adds a horizontal quad over `[x0, x1] x [y0, y1]` at height `z`, its top facing up.
    pub(crate) fn floor(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, z: f32) {
        self.quad(
            [
                point(x0, y0, z),
                point(x1, y0, z),
                point(x1, y1, z),
                point(x0, y1, z),
            ],
            None,
        );
    }

    /// Adds a planar quad over `[x0, x1] x [y0, y1]` whose height rises `tan(angle_deg)` per yard along the
    /// heading `heading_deg` (0 is `+x`, 90 is `+y`), from `z0` at the corner `(x0, y0)`.
    pub(crate) fn ramp(
        &mut self,
        (x0, y0, x1, y1): (f32, f32, f32, f32),
        z0: f32,
        angle_deg: f64,
        heading_deg: f64,
    ) {
        let rise = angle_deg.to_radians().tan();
        let heading = heading_deg.to_radians();
        let height = |x: f32, y: f32| {
            let along = f64::from(x - x0) * heading.cos() + f64::from(y - y0) * heading.sin();
            z0 + narrow(rise * along)
        };
        self.quad(
            [
                point(x0, y0, height(x0, y0)),
                point(x1, y0, height(x1, y0)),
                point(x1, y1, height(x1, y1)),
                point(x0, y1, height(x0, y1)),
            ],
            None,
        );
    }

    /// Adds a vertical wall along the segment `(x0, y0)` to `(x1, y1)` from height `z0` to `z1`.
    pub(crate) fn wall(&mut self, (x0, y0): (f32, f32), (x1, y1): (f32, f32), z0: f32, z1: f32) {
        self.quad(
            [
                point(x0, y0, z0),
                point(x1, y1, z0),
                point(x1, y1, z1),
                point(x0, y0, z1),
            ],
            None,
        );
    }

    /// Adds a box over `[x0, x1] x [y0, y1]` from `z0` to `z1`: four walls and a top.
    pub(crate) fn solid_box(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, z0: f32, z1: f32) {
        self.wall((x0, y0), (x1, y0), z0, z1);
        self.wall((x1, y0), (x1, y1), z0, z1);
        self.wall((x1, y1), (x0, y1), z0, z1);
        self.wall((x0, y1), (x0, y0), z0, z1);
        self.floor(x0, y0, x1, y1, z1);
    }

    /// Adds a paint.
    pub(crate) fn paint(
        &mut self,
        outline: &[(f32, f32)],
        z_min: f32,
        z_max: f32,
        area: SurfaceArea,
    ) {
        self.paints.push(ScenePaint {
            outline: outline.to_vec(),
            z_min,
            z_max,
            area,
        });
    }

    /// Adds an off-mesh link with id `link_id`.
    pub(crate) fn link(&mut self, link_id: u32, a: WorldPoint, b: WorldPoint) {
        self.links.push(OffMeshLink {
            link_id,
            a,
            b,
            radius_yd: 0.6,
            bidirectional: true,
        });
    }
}

/// Whether the corners of a triangle touch the box in the horizontal plane, edges included.
fn corners_touch(corners: &[WorldPoint], bounds: &BakeBox) -> bool {
    let xs = corners.iter().map(|p| f64::from(p.x));
    let ys = corners.iter().map(|p| f64::from(p.y));
    let (min_x, max_x) = xs.fold((f64::MAX, f64::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)));
    let (min_y, max_y) = ys.fold((f64::MAX, f64::MIN), |(lo, hi), v| (lo.min(v), hi.max(v)));
    min_x <= bounds.max_x && max_x >= bounds.min_x && min_y <= bounds.max_y && max_y >= bounds.min_y
}

/// Whether an outline touches the box.
fn outline_touches(outline: &[(f32, f32)], bounds: &BakeBox) -> bool {
    let corners: Vec<WorldPoint> = outline.iter().map(|p| point(p.0, p.1, 0.0)).collect();
    corners_touch(&corners, bounds)
}

impl CollisionSource for Scene {
    fn triangles(&self, bounds: &BakeBox, out: &mut TriangleOut) -> Result<(), NavError> {
        for (id, triangle) in (0u64..).zip(&self.triangles) {
            if corners_touch(&triangle.corners, bounds) {
                out.push(id, triangle.corners, triangle.forced)?;
            }
        }
        Ok(())
    }

    fn paints(&self, bounds: &BakeBox, out: &mut PaintOut) -> Result<(), NavError> {
        for (id, paint) in (0u64..).zip(&self.paints) {
            if outline_touches(&paint.outline, bounds) {
                out.push(id, &paint.outline, paint.z_min, paint.z_max, paint.area)?;
            }
        }
        Ok(())
    }

    fn links(&self, core: &BakeBox, out: &mut Vec<OffMeshLink>) -> Result<(), NavError> {
        for link in &self.links {
            let (x, y) = (f64::from(link.a.x), f64::from(link.a.y));
            let is_inside = x >= core.min_x && x < core.max_x && y >= core.min_y && y < core.max_y;
            if is_inside {
                out.push(link.clone());
            }
        }
        Ok(())
    }

    fn z_range(&self, bounds: &BakeBox) -> Result<Option<(f32, f32)>, NavError> {
        let mut heights: Vec<f32> = Vec::new();
        for triangle in &self.triangles {
            if corners_touch(&triangle.corners, bounds) {
                heights.extend(triangle.corners.iter().map(|p| p.z));
            }
        }
        for paint in &self.paints {
            if outline_touches(&paint.outline, bounds) {
                heights.push(paint.z_min);
                heights.push(paint.z_max);
            }
        }
        let low = heights.iter().copied().reduce(f32::min);
        let high = heights.iter().copied().reduce(f32::max);
        Ok(low.zip(high))
    }
}

/// A source that wraps a scene and counts how often the bake asked for triangles.
pub(crate) struct Counting<'a> {
    /// The wrapped scene.
    pub(crate) scene: &'a Scene,
    /// Number of calls of `triangles`.
    pub(crate) triangle_calls: AtomicUsize,
    /// Number of calls of `paints`, `links` and `z_range`.
    pub(crate) other_calls: AtomicUsize,
}

impl<'a> Counting<'a> {
    /// Wraps `scene`.
    pub(crate) fn new(scene: &'a Scene) -> Self {
        Self {
            scene,
            triangle_calls: AtomicUsize::new(0),
            other_calls: AtomicUsize::new(0),
        }
    }

    /// Calls of `triangles` so far.
    pub(crate) fn calls(&self) -> usize {
        self.triangle_calls.load(Ordering::Relaxed)
    }

    /// Calls of every method of the source so far: `triangles`, `paints`, `links` and `z_range`.
    pub(crate) fn total_calls(&self) -> usize {
        self.calls() + self.other_calls.load(Ordering::Relaxed)
    }
}

impl CollisionSource for Counting<'_> {
    fn triangles(&self, bounds: &BakeBox, out: &mut TriangleOut) -> Result<(), NavError> {
        self.triangle_calls.fetch_add(1, Ordering::Relaxed);
        self.scene.triangles(bounds, out)
    }

    fn paints(&self, bounds: &BakeBox, out: &mut PaintOut) -> Result<(), NavError> {
        self.other_calls.fetch_add(1, Ordering::Relaxed);
        self.scene.paints(bounds, out)
    }

    fn links(&self, core: &BakeBox, out: &mut Vec<OffMeshLink>) -> Result<(), NavError> {
        self.other_calls.fetch_add(1, Ordering::Relaxed);
        self.scene.links(core, out)
    }

    fn z_range(&self, bounds: &BakeBox) -> Result<Option<(f32, f32)>, NavError> {
        self.other_calls.fetch_add(1, Ordering::Relaxed);
        self.scene.z_range(bounds)
    }
}

/// What a [`Scripted`] source does when it is asked for triangles.
pub(crate) type TriangleScript = Box<dyn Fn(&mut TriangleOut) -> Result<(), NavError> + Sync>;
/// What a [`Scripted`] source does when it is asked for paints.
pub(crate) type PaintScript = Box<dyn Fn(&mut PaintOut) -> Result<(), NavError> + Sync>;

/// A source whose answers are scripts, for the tests of the rules of the sinks. Every box has the height range
/// `(0, 1)`.
pub(crate) struct Scripted {
    /// The triangle script.
    pub(crate) on_triangles: TriangleScript,
    /// The paint script.
    pub(crate) on_paints: PaintScript,
    /// The links, returned for every core box whatever their position.
    pub(crate) links: Vec<OffMeshLink>,
    /// The height range answered for every box.
    pub(crate) heights: (f32, f32),
}

impl Scripted {
    /// A source that pushes nothing and returns no links.
    pub(crate) fn silent() -> Self {
        Self {
            on_triangles: Box::new(|_| Ok(())),
            on_paints: Box::new(|_| Ok(())),
            links: Vec::new(),
            heights: (0.0, 1.0),
        }
    }
}

impl CollisionSource for Scripted {
    fn triangles(&self, _bounds: &BakeBox, out: &mut TriangleOut) -> Result<(), NavError> {
        (self.on_triangles)(out)
    }

    fn paints(&self, _bounds: &BakeBox, out: &mut PaintOut) -> Result<(), NavError> {
        (self.on_paints)(out)
    }

    fn links(&self, _core: &BakeBox, out: &mut Vec<OffMeshLink>) -> Result<(), NavError> {
        out.extend(self.links.iter().cloned());
        Ok(())
    }

    fn z_range(&self, _bounds: &BakeBox) -> Result<Option<(f32, f32)>, NavError> {
        Ok(Some(self.heights))
    }
}

/// An indoor source that calls every point with `y` at or below `boundary_y` indoor, and records the `max_dz` it
/// was given.
pub(crate) struct HalfIndoor {
    /// Points with `y <= boundary_y` are indoor.
    pub(crate) boundary_y: f32,
    /// The `max_dz` of every call.
    pub(crate) seen_max_dz: Mutex<Vec<f32>>,
    /// The point of every call.
    pub(crate) seen_points: Mutex<Vec<WorldPoint>>,
}

impl HalfIndoor {
    /// A source that calls `y <= boundary_y` indoor.
    pub(crate) fn new(boundary_y: f32) -> Self {
        Self {
            boundary_y,
            seen_max_dz: Mutex::new(Vec::new()),
            seen_points: Mutex::new(Vec::new()),
        }
    }
}

impl IndoorSource for HalfIndoor {
    fn is_indoor(&self, p: WorldPoint, max_dz: f32) -> Result<bool, NavError> {
        self.seen_max_dz.lock().unwrap().push(max_dz);
        self.seen_points.lock().unwrap().push(p);
        Ok(p.y <= self.boundary_y)
    }
}

/// Bakes the scene with the default limits.
pub(crate) fn bake(scene: &Scene, settings: &NavSettings) -> Result<AdtBakeOutcome, NavError> {
    bake_adt(scene, None, 1, adt(), settings, &BakeLimits::default())
}

/// Bakes the scene and returns the bake, failing the test when the outcome is `Empty`.
pub(crate) fn bake_ok(scene: &Scene, settings: &NavSettings) -> AdtBake {
    match bake(scene, settings).unwrap() {
        AdtBakeOutcome::Baked(bake) => bake,
        AdtBakeOutcome::Empty => panic!("the bake is empty"),
    }
}

/// The blob of sub-tile `(sc, sr)` of a bake, parsed.
pub(crate) fn tile_of(bake: &AdtBake, sc: u8, sr: u8) -> DnavTile {
    let blob = bake
        .subtiles
        .iter()
        .find(|b| (b.sc, b.sr) == (sc, sr))
        .unwrap_or_else(|| panic!("sub-tile ({sc}, {sr}) is absent"));
    parse_dnav(&blob.dnav).unwrap()
}

/// The vertices of ground polygon `index` of a tile in frame F, as `(x, y)`.
pub(crate) fn polygon_outline(tile: &DnavTile, index: usize) -> Vec<(f32, f32)> {
    let poly = &tile.polys[index];
    poly.verts[..usize::from(poly.vert_count)]
        .iter()
        .map(|&v| {
            let vertex = tile.verts[usize::from(v)];
            (vertex[2], vertex[0])
        })
        .collect()
}

/// The horizontal area of ground polygon `index` in square yards.
pub(crate) fn polygon_area(tile: &DnavTile, index: usize) -> f64 {
    let outline = polygon_outline(tile, index);
    let mut twice = 0.0f64;
    for (at, p) in outline.iter().enumerate() {
        let q = outline[(at + 1) % outline.len()];
        twice += f64::from(p.0) * f64::from(q.1) - f64::from(q.0) * f64::from(p.1);
    }
    twice.abs() / 2.0
}

/// The mean of the corners of ground polygon `index`, as `(x, y, z)` in frame F.
pub(crate) fn polygon_mean(tile: &DnavTile, index: usize) -> (f32, f32, f32) {
    let poly = &tile.polys[index];
    let count = f32::from(u16::from(poly.vert_count));
    let mut sum = (0.0, 0.0, 0.0);
    for &v in &poly.verts[..usize::from(poly.vert_count)] {
        let vertex = tile.verts[usize::from(v)];
        sum = (sum.0 + vertex[2], sum.1 + vertex[0], sum.2 + vertex[1]);
    }
    (sum.0 / count, sum.1 / count, sum.2 / count)
}

/// Indices of the ground polygons of a tile (off-mesh polygons left out).
pub(crate) fn ground_polygons(tile: &DnavTile) -> Vec<usize> {
    tile.polys
        .iter()
        .enumerate()
        .filter(|(_, poly)| poly.kind == 0)
        .map(|(index, _)| index)
        .collect()
}

/// The ground polygons of a tile that are reachable from `start` through shared polygon edges inside the tile.
pub(crate) fn connected_from(tile: &DnavTile, start: usize) -> Vec<usize> {
    let mut seen = vec![false; tile.polys.len()];
    let mut stack = vec![start];
    seen[start] = true;
    while let Some(current) = stack.pop() {
        let poly = &tile.polys[current];
        for &neighbour in &poly.neis[..usize::from(poly.vert_count)] {
            let is_inside_link = neighbour != 0 && neighbour & 0x8000 == 0;
            if !is_inside_link {
                continue;
            }
            let next = usize::from(neighbour) - 1;
            if !seen[next] {
                seen[next] = true;
                stack.push(next);
            }
        }
    }
    seen.iter()
        .enumerate()
        .filter(|(_, reached)| **reached)
        .map(|(index, _)| index)
        .collect()
}

/// The ground polygon of a tile that holds the horizontal point `(x, y)`, if any. Polygons are convex.
pub(crate) fn polygon_at(tile: &DnavTile, x: f32, y: f32) -> Option<usize> {
    ground_polygons(tile).into_iter().find(|&index| {
        let outline = polygon_outline(tile, index);
        let mut signs = outline.iter().enumerate().map(|(at, p)| {
            let q = outline[(at + 1) % outline.len()];
            (q.0 - p.0) * (y - p.1) - (q.1 - p.1) * (x - p.0)
        });
        let all_left = signs.clone().all(|s| s >= 0.0);
        let all_right = signs.all(|s| s <= 0.0);
        all_left || all_right
    })
}

/// Whether the polygons that hold the points `from` and `to` exist and are linked through shared polygon edges.
pub(crate) fn is_linked(tile: &DnavTile, from: (f32, f32), to: (f32, f32)) -> bool {
    let (Some(start), Some(end)) = (
        polygon_at(tile, from.0, from.1),
        polygon_at(tile, to.0, to.1),
    ) else {
        return false;
    };
    connected_from(tile, start).contains(&end)
}

/// The bordered box of sub-tile `(sc, sr)` of `adt` for `settings`, as `(x0, y0, x1, y1)`.
fn bordered_in(adt: AdtKey, sc: u8, sr: u8, settings: &NavSettings) -> (f32, f32, f32, f32) {
    let core = SubtileKey { adt, sc, sr }
        .bounds(settings.subtiles_per_adt)
        .unwrap();
    let margin = f64::from(settings.agent_radius_cells + 3) * settings.cell_size_yd();
    (
        narrow(core.min_x - margin),
        narrow(core.min_y - margin),
        narrow(core.max_x + margin),
        narrow(core.max_y + margin),
    )
}

/// A scene with a flat floor at height 0 over the bordered box of each of `cells` in `adt`.
pub(crate) fn floor_scene(adt: AdtKey, cells: &[(u8, u8)], settings: &NavSettings) -> Scene {
    let mut scene = Scene::new();
    for &(sc, sr) in cells {
        let (x0, y0, x1, y1) = bordered_in(adt, sc, sr, settings);
        scene.floor(x0, y0, x1, y1, 0.0);
    }
    scene
}

/// Bakes a floor over `cells` of `adt` of map `map_id`; with `indoor` the settings must ask for indoor bits.
pub(crate) fn floor_bake(
    map_id: u32,
    adt: AdtKey,
    cells: &[(u8, u8)],
    settings: &NavSettings,
    indoor: Option<&dyn IndoorSource>,
) -> AdtBake {
    let scene = floor_scene(adt, cells, settings);
    let outcome = bake_adt(
        &scene,
        indoor,
        map_id,
        adt,
        settings,
        &BakeLimits::default(),
    )
    .unwrap();
    let AdtBakeOutcome::Baked(bake) = outcome else {
        panic!("the bake is empty");
    };
    bake
}

/// The `WNAV` file of [`floor_bake`].
pub(crate) fn wnav_file(
    map_id: u32,
    adt: AdtKey,
    cells: &[(u8, u8)],
    settings: &NavSettings,
    indoor: Option<&dyn IndoorSource>,
) -> Vec<u8> {
    let bake = floor_bake(map_id, adt, cells, settings, indoor);
    encode_wnav(&bake, settings, [1; 16]).unwrap()
}

/// The islands record of `adt` with the sub-tile layout of the valid file `layout` and the SHA-256 `sha`, every
/// polygon on island 0.
pub(crate) fn island_adt(adt: AdtKey, layout: &[u8], sha: [u8; 32]) -> IslandAdt {
    let parsed = parse_wnav(layout).unwrap();
    let subtiles = parsed
        .records
        .iter()
        .map(|record| IslandSubtile {
            sc: record.sc,
            sr: record.sr,
            poly_count: record.poly_count,
            runs: vec![(0, record.poly_count)],
        })
        .collect();
    IslandAdt {
        adt,
        sha256: sha,
        subtiles,
    }
}

/// A spec of one ADT whose recorded file is `served` and whose sub-tile layout is that of the valid file `layout`.
/// Use it to serve bytes that `single_island` would refuse.
pub(crate) fn spec_serving(
    settings: &NavSettings,
    map_id: u32,
    adt: AdtKey,
    layout: &[u8],
    served: &[u8],
) -> WorldSpec {
    let sha = sha256(served);
    let subtiles = parse_wnav(layout)
        .unwrap()
        .records
        .iter()
        .map(|record| (record.sc, record.sr))
        .collect();
    WorldSpec {
        map_id,
        settings: *settings,
        generation: Generation(0x0123_4567_89ab_cdef),
        z_min: -50.0,
        z_max: 200.0,
        baked: vec![BakedAdtSpec {
            adt,
            sha256: sha,
            subtiles,
        }],
        islands: IslandTable::from_runs(1, vec![island_adt(adt, layout, sha)]).unwrap(),
    }
}

/// A spec of the given valid files, with a provisional islands table.
pub(crate) fn world_spec(
    settings: &NavSettings,
    map_id: u32,
    files: &[(AdtKey, &[u8])],
) -> WorldSpec {
    let baked = files
        .iter()
        .map(|&(adt, bytes)| BakedAdtSpec {
            adt,
            sha256: sha256(bytes),
            subtiles: parse_wnav(bytes)
                .unwrap()
                .records
                .iter()
                .map(|record| (record.sc, record.sr))
                .collect(),
        })
        .collect();
    WorldSpec {
        map_id,
        settings: *settings,
        generation: Generation(0x0123_4567_89ab_cdef),
        z_min: -50.0,
        z_max: 200.0,
        baked,
        islands: IslandTable::single_island(map_id, files).unwrap(),
    }
}

/// A spec of `adts` that list no sub-tiles, each with a distinct SHA-256 and a matching islands record. No file
/// belongs to it; it serves the tests of the lists of a world.
pub(crate) fn listing_spec(settings: &NavSettings, adts: &[AdtKey]) -> WorldSpec {
    let mut baked = Vec::new();
    let mut records = Vec::new();
    for (index, &adt) in adts.iter().enumerate() {
        let sha = [u8::try_from(index).unwrap() + 1; 32];
        baked.push(BakedAdtSpec {
            adt,
            sha256: sha,
            subtiles: Vec::new(),
        });
        records.push(IslandAdt {
            adt,
            sha256: sha,
            subtiles: Vec::new(),
        });
    }
    records.sort_by_key(|record| (record.adt.ay, record.adt.ax));
    WorldSpec {
        map_id: 1,
        settings: *settings,
        generation: Generation(1),
        z_min: -50.0,
        z_max: 200.0,
        baked,
        islands: IslandTable::from_runs(1, records).unwrap(),
    }
}

/// Bakes `scene` once for every ADT of `adts` and returns the `WNAV` file of each ADT that holds geometry.
pub(crate) fn scene_files(
    map_id: u32,
    scene: &Scene,
    adts: &[AdtKey],
    settings: &NavSettings,
    indoor: Option<&dyn IndoorSource>,
) -> Vec<(AdtKey, Vec<u8>)> {
    let mut files = Vec::new();
    for &adt in adts {
        let outcome =
            bake_adt(scene, indoor, map_id, adt, settings, &BakeLimits::default()).unwrap();
        if let AdtBakeOutcome::Baked(bake) = outcome {
            files.push((adt, encode_wnav(&bake, settings, [1; 16]).unwrap()));
        }
    }
    files
}

/// The islands table of `files` where polygon `p` of a sub-tile has the island `rule(sub, mean of p)`, with the mean
/// of the polygon corners in frame F; off-mesh polygons are asked too.
pub(crate) fn islands_by(
    files: &[(AdtKey, Vec<u8>)],
    rule: &dyn Fn(SubtileKey, (f32, f32, f32)) -> u32,
) -> IslandTable {
    let mut records = Vec::new();
    let mut highest = 0u32;
    for (adt, bytes) in files {
        let parsed = parse_wnav(bytes).unwrap();
        let mut subtiles = Vec::new();
        for record in &parsed.records {
            let sub = SubtileKey {
                adt: *adt,
                sc: record.sc,
                sr: record.sr,
            };
            let tile = parse_dnav(record.dnav).unwrap();
            let mut runs: Vec<(u32, u32)> = Vec::new();
            for index in 0..tile.polys.len() {
                let island = rule(sub, polygon_mean(&tile, index));
                highest = highest.max(island);
                match runs.last_mut() {
                    Some(last) if last.0 == island => last.1 += 1,
                    _ => runs.push((island, 1)),
                }
            }
            subtiles.push(IslandSubtile {
                sc: record.sc,
                sr: record.sr,
                poly_count: record.poly_count,
                runs,
            });
        }
        records.push(IslandAdt {
            adt: *adt,
            sha256: sha256(bytes),
            subtiles,
        });
    }
    records.sort_by_key(|record| (record.adt.ay, record.adt.ax));
    IslandTable::from_runs(highest + 1, records).unwrap()
}

/// A spec of the files with the given islands table.
pub(crate) fn world_spec_with(
    settings: &NavSettings,
    map_id: u32,
    files: &[(AdtKey, Vec<u8>)],
    islands: IslandTable,
) -> WorldSpec {
    let borrowed: Vec<(AdtKey, &[u8])> = files
        .iter()
        .map(|(adt, bytes)| (*adt, bytes.as_slice()))
        .collect();
    WorldSpec {
        islands,
        ..world_spec(settings, map_id, &borrowed)
    }
}
