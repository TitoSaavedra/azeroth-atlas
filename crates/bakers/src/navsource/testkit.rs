//! Synthetic scenes and bake helpers for the tests of the navmesh source and of `navcheck`.
//!
//! Every scene is built from flat quads, ramps, walls and liquid cells in code; nothing comes from game data. The
//! scenes live in ADT `(32, 32)` (and `(33, 32)` for the link scene), whose north-west corner is the origin of frame
//! F, so coordinates stay small. A [`Scene`] becomes the [`TileCollision`] of one ADT; the gathers of G6 and G7 go
//! through `gather_tile` instead.

use navmesh::{
    AdtBake, AdtBakeOutcome, AdtKey, AdtProbe, AreaSet, BakeLimits, BakedAdtSpec, CostProfile,
    Generation, IslandTable, NavSettings, NavWorld, OffMeshLink, PathCorner, PathOutcome,
    SurfaceArea, WorldPoint, WorldSpec, bake_adt, encode_wnav, sha256,
};
use wowread::m2_collision::M2Collision;
use wowread::wmo_collision::{
    WMO_GROUP_FLAG_INTERIOR, WmoGroupCollision, WmoGroupLiquid, is_collidable_face,
};
use wowread::world_frame::{AdtCoord, HorizontalBox, ModelRef};

use crate::collision::test_support::TestInputs;
use crate::collision::{
    FloorSource, HoleChunk, ImpassableChunk, LiquidCell, LiquidClass, LiquidSource, M2Input,
    ObjectTile, TileCollision, TileCollisionStats, TileRequest, TriangleSource, gather_tile,
};
use crate::navsource::NavSource;

/// The map of the scenes.
pub(crate) const MAP: u32 = 530;

/// The halo of the request box of a scene gather, in yards.
const BORDER_YD: f64 = 8.0;

/// The ADT of most scenes.
pub(crate) const TILE: AdtCoord = AdtCoord { x: 32, y: 32 };

/// The key of the ADT of most scenes.
pub(crate) fn adt() -> AdtKey {
    AdtKey { ax: 32, ay: 32 }
}

/// Settings of the scenes: the product values of the sizes with the agent radius of one cell, four sub-tiles per
/// edge, no indoor bits and the agent height of the caller.
///
/// # Arguments
///
/// * `agent_height_cells` - The agent height in cells.
///
/// # Returns
///
/// Settings that pass `NavSettings::validate`.
pub(crate) fn settings(agent_height_cells: u16) -> NavSettings {
    let settings = NavSettings {
        cells_per_adt: 2000,
        subtiles_per_adt: 4,
        cell_height_yd: 0.2,
        agent_radius_cells: 1,
        agent_height_cells,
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
    };
    settings.validate().expect("the scene settings are valid");
    settings
}

/// Settings of the scenes with `indoor_bits` enabled.
///
/// # Arguments
///
/// * `agent_height_cells` - The agent height in cells.
///
/// # Returns
///
/// Valid scene settings with `indoor_bits: true`.
pub(crate) fn settings_indoor(agent_height_cells: u16) -> NavSettings {
    let mut s = settings(agent_height_cells);
    s.indoor_bits = true;
    s
}

/// A point in frame F.
pub(crate) fn pt(x: f32, y: f32, z: f32) -> WorldPoint {
    WorldPoint { x, y, z }
}

/// A rectangle `(min x, min y, max x, max y)` in frame F.
pub(crate) type Rect = (f32, f32, f32, f32);

/// The parts of `rect` that `cut` does not cover.
fn subtract(rect: Rect, cut: Rect) -> Vec<Rect> {
    let overlaps = cut.0 < rect.2 && cut.2 > rect.0 && cut.1 < rect.3 && cut.3 > rect.1;
    if !overlaps {
        return vec![rect];
    }
    let (cx0, cy0) = (cut.0.max(rect.0), cut.1.max(rect.1));
    let (cx1, cy1) = (cut.2.min(rect.2), cut.3.min(rect.3));
    let mut parts = Vec::new();
    if cx0 > rect.0 {
        parts.push((rect.0, rect.1, cx0, rect.3));
    }
    if cx1 < rect.2 {
        parts.push((cx1, rect.1, rect.2, rect.3));
    }
    if cy0 > rect.1 {
        parts.push((cx0, rect.1, cx1, cy0));
    }
    if cy1 < rect.3 {
        parts.push((cx0, cy1, cx1, rect.3));
    }
    parts
}

/// A liquid cell over `rect` with a flat surface and one floor height under every corner.
///
/// # Arguments
///
/// * `rect` - The horizontal extent.
/// * `surface` - The surface height.
/// * `floor` - The floor height under the four corners.
/// * `class` - Water or hazard.
/// * `fatigue` - Whether the cell drains fatigue.
/// * `source` - Where the cell comes from.
///
/// # Returns
///
/// The cell with the corners in the order NW, NE, SE, SW.
pub(crate) fn liquid_cell(
    rect: Rect,
    surface: f32,
    floor: f32,
    class: LiquidClass,
    fatigue: bool,
    source: LiquidSource,
) -> LiquidCell {
    LiquidCell {
        outline: [
            [rect.2, rect.3],
            [rect.2, rect.1],
            [rect.0, rect.1],
            [rect.0, rect.3],
        ],
        surface_z: [surface; 4],
        floor_z: [floor; 4],
        floor_source: [FloorSource::Terrain; 4],
        liquid_type: 1,
        class,
        fatigue,
        source,
    }
}

/// A liquid cell of an ADT `MH2O` instance of the scene tile.
pub(crate) fn adt_source(chunk: u8, cell: u8) -> LiquidSource {
    LiquidSource::Adt {
        tile: TILE,
        chunk,
        layer: 0,
        cell,
    }
}

/// Collision geometry that becomes the [`TileCollision`] of an ADT.
#[derive(Clone, Debug, Default)]
pub(crate) struct Scene {
    /// The triangles, counter-clockwise from `+z` when they face up.
    pub(crate) triangles: Vec<[[f32; 3]; 3]>,
    /// The liquid cells.
    pub(crate) liquids: Vec<LiquidCell>,
    /// The impassable chunks.
    pub(crate) impassable: Vec<ImpassableChunk>,
    /// The hole chunks.
    pub(crate) holes: Vec<HoleChunk>,
}

impl Scene {
    /// An empty scene.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Adds a triangle.
    pub(crate) fn triangle(&mut self, a: [f32; 3], b: [f32; 3], c: [f32; 3]) {
        self.triangles.push([a, b, c]);
    }

    /// Adds a quad of four corners in counter-clockwise order, as two triangles.
    pub(crate) fn quad(&mut self, corners: [[f32; 3]; 4]) {
        self.triangle(corners[0], corners[1], corners[2]);
        self.triangle(corners[0], corners[2], corners[3]);
    }

    /// Adds a horizontal floor over `rect` at height `z`, its top facing up.
    pub(crate) fn floor(&mut self, rect: Rect, z: f32) {
        self.quad([
            [rect.0, rect.1, z],
            [rect.2, rect.1, z],
            [rect.2, rect.3, z],
            [rect.0, rect.3, z],
        ]);
    }

    /// Adds a floor over `rect` at height `z` with `cuts` left open.
    pub(crate) fn floor_minus(&mut self, rect: Rect, z: f32, cuts: &[Rect]) {
        let mut pieces = vec![rect];
        for cut in cuts {
            pieces = pieces
                .into_iter()
                .flat_map(|piece| subtract(piece, *cut))
                .collect();
        }
        for piece in pieces {
            self.floor(piece, z);
        }
    }

    /// Adds a planar quad over `rect` whose height runs from `z0` at `min y` to `z1` at `max y`.
    pub(crate) fn ramp_along_y(&mut self, rect: Rect, z0: f32, z1: f32) {
        self.quad([
            [rect.0, rect.1, z0],
            [rect.2, rect.1, z0],
            [rect.2, rect.3, z1],
            [rect.0, rect.3, z1],
        ]);
    }

    /// Adds a planar quad over `rect` whose height runs from `z0` at `min x` to `z1` at `max x`.
    pub(crate) fn ramp_along_x(&mut self, rect: Rect, z0: f32, z1: f32) {
        self.quad([
            [rect.0, rect.1, z0],
            [rect.2, rect.1, z1],
            [rect.2, rect.3, z1],
            [rect.0, rect.3, z0],
        ]);
    }

    /// Adds a vertical wall along `(x0, y0)` to `(x1, y1)` from height `z0` to `z1`.
    pub(crate) fn wall(&mut self, from: (f32, f32), to: (f32, f32), z0: f32, z1: f32) {
        self.quad([
            [from.0, from.1, z0],
            [to.0, to.1, z0],
            [to.0, to.1, z1],
            [from.0, from.1, z1],
        ]);
    }

    /// Adds a liquid cell.
    pub(crate) fn liquid(&mut self, cell: LiquidCell) -> usize {
        self.liquids.push(cell);
        self.liquids.len() - 1
    }

    /// The collision gather of `tile`: the geometry that touches the tile box grown by the halo.
    ///
    /// # Arguments
    ///
    /// * `tile` - The tile; the core is its whole box and the request box adds a halo of 8 yards.
    ///
    /// # Returns
    ///
    /// The gather, with one terrain source per triangle.
    pub(crate) fn collision(&self, tile: AdtCoord) -> TileCollision {
        let core = tile.bounds();
        let bounds = core.expanded(BORDER_YD).expect("the halo is valid");
        let touches = |lo: (f32, f32), hi: (f32, f32)| {
            f64::from(lo.0) <= bounds.max_x
                && f64::from(hi.0) >= bounds.min_x
                && f64::from(lo.1) <= bounds.max_y
                && f64::from(hi.1) >= bounds.min_y
        };
        let mut vertices = Vec::new();
        let mut triangles = Vec::new();
        let mut sources = Vec::new();
        for corners in &self.triangles {
            let xs = corners.iter().map(|c| c[0]);
            let ys = corners.iter().map(|c| c[1]);
            let lo = (
                xs.clone().fold(f32::MAX, f32::min),
                ys.clone().fold(f32::MAX, f32::min),
            );
            let hi = (xs.fold(f32::MIN, f32::max), ys.fold(f32::MIN, f32::max));
            if !touches(lo, hi) {
                continue;
            }
            let first = u32::try_from(vertices.len()).expect("few vertices");
            vertices.extend_from_slice(corners);
            triangles.push([first, first + 1, first + 2]);
            sources.push(TriangleSource::Terrain {
                tile,
                chunk: 0,
                cell: 0,
                fan: 0,
                impassable: false,
            });
        }
        let liquids = self
            .liquids
            .iter()
            .filter(|cell| {
                let xs = cell.outline.iter().map(|c| c[0]);
                let ys = cell.outline.iter().map(|c| c[1]);
                touches(
                    (
                        xs.clone().fold(f32::MAX, f32::min),
                        ys.clone().fold(f32::MAX, f32::min),
                    ),
                    (xs.fold(f32::MIN, f32::max), ys.fold(f32::MIN, f32::max)),
                )
            })
            .cloned()
            .collect();
        TileCollision {
            map_id: MAP,
            tile,
            core,
            bounds,
            vertices,
            triangles,
            sources,
            placements: Vec::new(),
            liquids,
            impassable_chunks: self
                .impassable
                .iter()
                .filter(|chunk| chunk.tile == tile)
                .copied()
                .collect(),
            hole_chunks: self
                .holes
                .iter()
                .filter(|hole| hole.tile == tile)
                .copied()
                .collect(),
            input_files: Vec::new(),
            stats: TileCollisionStats::default(),
        }
    }
}

/// A gather with two stacked floors at heights 0 and 6 over the scene area.
pub(crate) fn stacked_floors_collision() -> TileCollision {
    let mut scene = Scene::new();
    scene.floor((-100.0, -100.0, -20.0, -20.0), 0.0);
    scene.floor((-100.0, -100.0, -20.0, -20.0), 6.0);
    scene.collision(TILE)
}

/// Bakes the gather of `adt` with the default limits and returns the bake, failing when it is empty.
pub(crate) fn bake_one(
    adt: AdtKey,
    tc: &TileCollision,
    links: &[OffMeshLink],
    settings: &NavSettings,
) -> AdtBake {
    let source = NavSource::new(tc, links, settings).expect("the gather is valid");
    let outcome = bake_adt(
        &source,
        source.indoor(),
        MAP,
        adt,
        settings,
        &BakeLimits::default(),
    )
    .expect("the bake succeeds");
    match outcome {
        AdtBakeOutcome::Baked(bake) => bake,
        AdtBakeOutcome::Empty => panic!("the bake is empty"),
    }
}

/// A probe over the bake of the gather of the scene ADT.
pub(crate) fn probe(tc: &TileCollision, settings: &NavSettings) -> AdtProbe {
    let bake = bake_one(adt(), tc, &[], settings);
    AdtProbe::new(&bake, settings).expect("the probe builds")
}

/// The area and height of the surface over `(x, y)` nearest to `ref_z` within half a yard.
pub(crate) fn surface(probe: &AdtProbe, x: f32, y: f32, ref_z: f32) -> Option<(SurfaceArea, f32)> {
    probe
        .surface_at(x, y, ref_z, 0.5, 0.5)
        .map(|hit| (hit.area, hit.z))
}

/// One baked ADT file with the sub-tiles it holds.
struct BakedFile {
    /// The ADT.
    adt: AdtKey,
    /// The `WNAV` bytes.
    bytes: Vec<u8>,
    /// The `(sc, sr)` of each sub-tile.
    subtiles: Vec<(u8, u8)>,
}

/// Bakes every gather of `adts` into one world with every file resident and one island.
///
/// # Arguments
///
/// * `adts` - Each ADT with its gather.
/// * `links` - The links of the map.
/// * `settings` - The bake settings.
///
/// # Returns
///
/// The world; an ADT whose bake is empty is left out.
pub(crate) fn bake_world(
    adts: &[(AdtKey, &TileCollision)],
    links: &[OffMeshLink],
    settings: &NavSettings,
) -> NavWorld {
    let mut files: Vec<BakedFile> = Vec::new();
    for (key, tc) in adts {
        let source = NavSource::new(tc, links, settings).expect("the gather is valid");
        let outcome = bake_adt(
            &source,
            source.indoor(),
            MAP,
            *key,
            settings,
            &BakeLimits::default(),
        )
        .expect("the bake succeeds");
        if let AdtBakeOutcome::Baked(bake) = outcome {
            let bytes = encode_wnav(&bake, settings, [1; 16]).expect("the file encodes");
            let subtiles = bake
                .subtiles
                .iter()
                .map(|blob| (blob.sc, blob.sr))
                .collect();
            files.push(BakedFile {
                adt: *key,
                bytes,
                subtiles,
            });
        }
    }
    let borrowed: Vec<(AdtKey, &[u8])> = files
        .iter()
        .map(|file| (file.adt, file.bytes.as_slice()))
        .collect();
    let islands = IslandTable::single_island(MAP, &borrowed).expect("the islands build");
    let spec = WorldSpec {
        map_id: MAP,
        settings: *settings,
        generation: Generation(7),
        z_min: -100.0,
        z_max: 200.0,
        baked: files
            .iter()
            .map(|file| BakedAdtSpec {
                adt: file.adt,
                sha256: sha256(&file.bytes),
                subtiles: file.subtiles.clone(),
            })
            .collect(),
        islands,
    };
    let mut world = NavWorld::new(spec).expect("the world builds");
    for file in &files {
        let prepared = world
            .prepare(file.adt, file.bytes.clone())
            .expect("the file loads");
        world.commit(prepared).expect("the file commits");
    }
    world
}

/// The `WNAV` bytes of the bake of every gather, in the order given.
pub(crate) fn wnav_bytes(
    adts: &[(AdtKey, &TileCollision)],
    links: &[OffMeshLink],
    settings: &NavSettings,
) -> Vec<Vec<u8>> {
    adts.iter()
        .map(|(key, tc)| {
            let bake = bake_one(*key, tc, links, settings);
            encode_wnav(&bake, settings, [1; 16]).expect("the file encodes")
        })
        .collect()
}

/// A traveller with every area costing 1, the given areas excluded and `Hazard` always excluded.
///
/// # Arguments
///
/// * `excluded` - The areas the traveller refuses besides `Hazard`.
/// * `links` - `(link id, wait + ride seconds)` of each link the traveller may take.
pub(crate) fn profile(excluded: &[SurfaceArea], links: Vec<(u32, f32)>) -> CostProfile {
    let mut set = AreaSet::default().with(SurfaceArea::Hazard);
    for area in excluded {
        set = set.with(*area);
    }
    CostProfile::new([1.0; 9], set, 7.0, links, 1.0).expect("the profile is valid")
}

/// The default traveller: it refuses `Fatigue`, `Hazard` and `Impassable` and takes no link.
pub(crate) fn default_cost() -> CostProfile {
    profile(&[SurfaceArea::Fatigue, SurfaceArea::Impassable], Vec::new())
}

/// The outcome of a path between two points, each snapped to the nearest polygon within `half_z` yards of height.
///
/// # Arguments
///
/// * `world` - The world.
/// * `from` - The start.
/// * `to` - The end.
/// * `half_z` - Half the height of the snap box.
/// * `cost` - The traveller.
pub(crate) fn path_between(
    world: &NavWorld,
    from: WorldPoint,
    to: WorldPoint,
    half_z: f32,
    cost: &CostProfile,
) -> PathOutcome {
    let mut query = world.query(4_096).expect("the query builds");
    let start = query
        .snap(from, 6.0, half_z, cost, None)
        .expect("the snap runs")
        .unwrap_or_else(|| panic!("no polygon near {from:?}"));
    let end = query
        .snap(to, 6.0, half_z, cost, None)
        .expect("the snap runs")
        .unwrap_or_else(|| panic!("no polygon near {to:?}"));
    query.path(&start, &end, cost, None).expect("the path runs")
}

/// The corners of a complete path; fails the test for any other outcome.
pub(crate) fn complete_corners(outcome: PathOutcome) -> Vec<PathCorner> {
    match outcome {
        PathOutcome::Complete { corners, .. } => corners,
        other => panic!("the path is not complete: {other:?}"),
    }
}

/// Whether the outcome is a complete path.
pub(crate) fn is_complete(outcome: &PathOutcome) -> bool {
    matches!(outcome, PathOutcome::Complete { .. })
}

/// The 3D length of the polyline of `corners`.
pub(crate) fn length(corners: &[PathCorner]) -> f32 {
    corners
        .windows(2)
        .map(|pair| {
            let (a, b) = (pair[0].point, pair[1].point);
            ((a.x - b.x).powi(2) + (a.y - b.y).powi(2) + (a.z - b.z).powi(2)).sqrt()
        })
        .sum()
}

/// The horizontal box of a rectangle, for chunk bounds.
pub(crate) fn horizontal(rect: Rect) -> HorizontalBox {
    HorizontalBox {
        min_x: f64::from(rect.0),
        min_y: f64::from(rect.1),
        max_x: f64::from(rect.2),
        max_y: f64::from(rect.3),
    }
}

/// An off-mesh link between two points, usable both ways.
pub(crate) fn link(link_id: u32, a: WorldPoint, b: WorldPoint) -> OffMeshLink {
    OffMeshLink {
        link_id,
        a,
        b,
        radius_yd: 0.6,
        bidirectional: true,
    }
}

/// The area of the scenes that holds the ground.
pub(crate) const GROUND_AREA: Rect = (-125.0, -125.0, -5.0, -5.0);

/// G5: the chunk of the impassable scene, `x` and `y` from -100 to about -66.7.
pub(crate) const IMPASSABLE_CHUNK: Rect = (-100.0, -100.0, -66.7, -66.7);

/// G5: a flat floor with one chunk that carries the impassable tag.
pub(crate) fn impassable_scene() -> TileCollision {
    let mut scene = Scene::new();
    scene.floor(GROUND_AREA, 0.0);
    scene.impassable.push(ImpassableChunk {
        tile: TILE,
        chunk: 0,
        bounds: horizontal(IMPASSABLE_CHUNK),
        min_z: 0.0,
        max_z: 0.0,
    });
    scene.collision(TILE)
}

/// G8: the river, running north to south between two shallow banks.
pub(crate) const RIVER: Rect = (-125.0, -70.0, -5.0, -60.0);
/// G8: the shallow bank on the west side of the river.
pub(crate) const WEST_BANK: Rect = (-125.0, -74.0, -5.0, -70.0);
/// G8: the shallow bank on the east side of the river.
pub(crate) const EAST_BANK: Rect = (-125.0, -60.0, -5.0, -56.0);
/// G8: the deck of the bridge, 2 yards above the water.
pub(crate) const DECK: Rect = (-63.0, -75.0, -57.0, -55.0);

/// G8: a river 3 yards deep under a deck 2 yards above the water, with a ramp up to each end of the deck.
///
/// The liquid cells are, in order: the river, the west bank and the east bank.
pub(crate) fn river_scene() -> TileCollision {
    let mut scene = Scene::new();
    scene.floor_minus(GROUND_AREA, 0.0, &[WEST_BANK, RIVER, EAST_BANK]);
    scene.floor(RIVER, -3.0);
    scene.floor(WEST_BANK, -0.3);
    scene.floor(EAST_BANK, -0.3);
    scene.liquid(liquid_cell(
        RIVER,
        0.0,
        -3.0,
        LiquidClass::Water,
        false,
        adt_source(0, 0),
    ));
    scene.liquid(liquid_cell(
        WEST_BANK,
        0.0,
        -0.3,
        LiquidClass::Water,
        false,
        adt_source(0, 1),
    ));
    scene.liquid(liquid_cell(
        EAST_BANK,
        0.0,
        -0.3,
        LiquidClass::Water,
        false,
        adt_source(0, 2),
    ));
    scene.floor(DECK, 2.0);
    scene.ramp_along_y((-63.0, -95.0, -57.0, -75.0), 0.0, 2.0);
    scene.ramp_along_y((-63.0, -55.0, -57.0, -35.0), 2.0, 0.0);
    scene.collision(TILE)
}

/// G11: the hole in the terrain.
pub(crate) const HOLE: Rect = (-80.0, -70.0, -55.0, -61.5);

/// G11: terrain with a hole over a tunnel: a ramp down inside the hole, then a floor 14 yards below the terrain.
pub(crate) fn tunnel_scene() -> TileCollision {
    let mut scene = Scene::new();
    scene.floor_minus(GROUND_AREA, 0.0, &[HOLE]);
    scene.holes.push(HoleChunk {
        tile: TILE,
        chunk: 0,
        hole_cells: 0b11,
    });
    scene.ramp_along_x((-75.0, -70.0, -55.0, -61.5), -14.0, 0.0);
    scene.floor((-100.0, -70.0, -75.0, -61.5), -14.0);
    scene.collision(TILE)
}

/// G12: the floor of the corridor.
pub(crate) const CORRIDOR: Rect = (-125.0, -70.0, -5.0, -60.0);

/// G12: a corridor 10 yards wide with side walls and an internal wall that leaves a gap of 2 yards on the east side.
pub(crate) fn corridor_scene() -> TileCollision {
    let mut scene = Scene::new();
    scene.floor(CORRIDOR, 0.0);
    scene.wall((-125.0, -70.0), (-5.0, -70.0), 0.0, 4.0);
    scene.wall((-125.0, -60.0), (-5.0, -60.0), 0.0, 4.0);
    scene.wall((-65.0, -70.0), (-65.0, -62.0), 0.0, 4.0);
    scene.collision(TILE)
}

/// G10: the ADT east of the scene ADT.
pub(crate) const EAST_ADT: AdtKey = AdtKey { ax: 33, ay: 32 };

/// G10: two floors 40 yards apart in two ADTs, the low one in the scene ADT and the high one in its east neighbour.
///
/// # Returns
///
/// The gathers of the scene ADT and of its east neighbour.
pub(crate) fn link_scene() -> (TileCollision, TileCollision) {
    let mut scene = Scene::new();
    scene.floor((-130.0, -530.0, -10.0, -440.0), 0.0);
    scene.floor((-130.0, -640.0, -10.0, -537.0), 40.0);
    let west = scene.collision(TILE);
    let east = scene.collision(AdtCoord { x: 33, y: 32 });
    (west, east)
}

/// G15: the deep lake.
pub(crate) const LAKE: Rect = (-122.0, -100.0, -105.0, -83.0);
/// G15: the channel of fatigue water across the whole scene.
pub(crate) const CHANNEL: Rect = (-80.0, -125.0, -67.5, -5.0);
/// G15: the lava pool.
pub(crate) const LAVA: Rect = (-100.0, -40.0, -90.0, -25.0);
/// G15: the cell whose depth is not above zero at any corner.
pub(crate) const DRY: Rect = (-30.0, -110.0, -20.0, -100.0);
/// G15: the cell that is too shallow for a surface.
pub(crate) const SHALLOW: Rect = (-60.0, -110.0, -48.0, -95.0);
/// G15: the cell that has a surface but is too shallow for a deep floor.
pub(crate) const WADE: Rect = (-45.0, -80.0, -35.0, -68.0);
/// G15: the dock over the lake, 0.5 yards above the water.
pub(crate) const DOCK: Rect = (-121.0, -97.0, -118.0, -87.0);
/// G15: the slab over the lake, 0.2 yards above the water.
pub(crate) const LAKE_SLAB: Rect = (-116.0, -97.0, -113.0, -93.0);
/// G15: the slab over the fatigue channel, 0.2 yards above the water.
pub(crate) const CHANNEL_SLAB: Rect = (-76.0, -70.0, -72.0, -66.0);
/// G15: the floor of the tunnel under the lava, 20 yards below it.
pub(crate) const LAVA_TUNNEL: Rect = (-104.0, -45.0, -86.0, -20.0);

/// G15: the index of each liquid cell in the gather.
pub(crate) mod lake_cells {
    /// The deep lake.
    pub(crate) const LAKE: usize = 0;
    /// The fatigue channel.
    pub(crate) const CHANNEL: usize = 1;
    /// The lava.
    pub(crate) const LAVA: usize = 2;
    /// The dry cell.
    pub(crate) const DRY: usize = 3;
    /// The shallow cell without a surface.
    pub(crate) const SHALLOW: usize = 4;
    /// The wade cell.
    pub(crate) const WADE: usize = 5;
}

/// G15: water of every depth, a fatigue channel, a lava pool with a tunnel under it, a dock and two slabs.
pub(crate) fn lake_scene() -> TileCollision {
    let mut scene = Scene::new();
    let cuts = [LAKE, CHANNEL, LAVA, SHALLOW, WADE];
    scene.floor_minus(GROUND_AREA, 0.0, &cuts);
    scene.floor(LAKE, -3.0);
    scene.floor(CHANNEL, -3.0);
    scene.floor(LAVA, -1.0);
    scene.floor(SHALLOW, -0.3);
    scene.floor(WADE, -0.65);
    let water = LiquidClass::Water;
    scene.liquid(liquid_cell(LAKE, 0.0, -3.0, water, false, adt_source(0, 0)));
    scene.liquid(liquid_cell(
        CHANNEL,
        0.0,
        -3.0,
        water,
        true,
        adt_source(0, 1),
    ));
    scene.liquid(liquid_cell(
        LAVA,
        0.0,
        -1.0,
        LiquidClass::Hazard,
        false,
        adt_source(0, 2),
    ));
    scene.liquid(liquid_cell(DRY, -0.5, 0.0, water, false, adt_source(0, 3)));
    scene.liquid(liquid_cell(
        SHALLOW,
        0.0,
        -0.3,
        water,
        false,
        adt_source(0, 4),
    ));
    scene.liquid(liquid_cell(
        WADE,
        0.0,
        -0.65,
        water,
        false,
        adt_source(0, 5),
    ));
    scene.floor(DOCK, 0.5);
    scene.floor(LAKE_SLAB, 0.2);
    scene.floor(CHANNEL_SLAB, 0.2);
    scene.floor(LAVA_TUNNEL, -20.0);
    scene.collision(TILE)
}

/// The request of the gather scenes: a core of 60 by 60 yards around `(-60, -60)` with a halo of 5 yards.
fn gather_request() -> TileRequest {
    use crate::collision::test_support::{TEST_MAP_ID, box_around};
    TileRequest {
        map_id: TEST_MAP_ID,
        tile: TILE,
        core: box_around(-60.0, -60.0, 30.0),
        border_yd: 5.0,
    }
}

/// Gathers the tile of the scene over the inputs and the placements listed in `tiles`.
fn gather_scene(inputs: &TestInputs, tiles: &[ObjectTile]) -> TileCollision {
    use crate::collision::test_support::{build_index, verified_settings};
    let (index, _) = build_index(tiles, inputs);
    gather_tile(inputs, &index, &gather_request(), &verified_settings()).expect("the gather runs")
}

/// G6: a WMO group of eight faces whose collidable ones come from the L11 rule of the reader.
///
/// The group sits at `(-60, -60, 0)` over terrain 30 yards below. Its local `(x, y)` maps to F as
/// `(-60 - x, -60 - y)`. The faces are a floor (kept), a second floor east of it (dropped), a wall across the floor at
/// local `x = 0` (kept) and a wall across it at local `y = 10` (dropped).
pub(crate) fn wmo_group_scene() -> TileCollision {
    use crate::collision::test_support::{
        TEST_MAP_ID, flat_adt, list_wmo, modf_at, object_tile, wmo_root_input,
    };
    let vertices = vec![
        [-10.0, -20.0, 0.0],
        [10.0, -20.0, 0.0],
        [10.0, 20.0, 0.0],
        [-10.0, 20.0, 0.0],
        [10.0, -20.0, 0.0],
        [30.0, -20.0, 0.0],
        [30.0, 20.0, 0.0],
        [10.0, 20.0, 0.0],
        [0.0, -20.0, 0.0],
        [0.0, 20.0, 0.0],
        [0.0, 20.0, 4.0],
        [0.0, -20.0, 4.0],
        [-10.0, 10.0, 0.0],
        [10.0, 10.0, 0.0],
        [10.0, 10.0, 4.0],
        [-10.0, 10.0, 4.0],
    ];
    let faces: [(u16, [u32; 3]); 8] = [
        (0x08, [0, 1, 2]),
        (0x08, [0, 2, 3]),
        (0x00, [4, 5, 6]),
        (0x00, [4, 6, 7]),
        (0x20, [8, 9, 10]),
        (0x20, [8, 10, 11]),
        (0x24, [12, 13, 14]),
        (0x24, [12, 14, 15]),
    ];
    let mut triangles = Vec::new();
    let mut face_ids = Vec::new();
    for (face, (flags, corners)) in faces.iter().enumerate() {
        if is_collidable_face(*flags) {
            triangles.push(*corners);
            face_ids.push(u32::try_from(face).expect("few faces"));
        }
    }
    let group = WmoGroupCollision {
        flags: 0,
        bounds: ([-10.0, -20.0, 0.0], [30.0, 20.0, 4.0]),
        group_liquid: 0,
        vertices,
        triangles,
        face_ids,
        faces_total: u32::try_from(faces.len()).expect("few faces"),
        both_face_chunks: false,
        used_movx: false,
        doodad_refs: Vec::new(),
        liquid: WmoGroupLiquid::None,
    };
    let mut inputs = TestInputs::new();
    inputs.insert(TEST_MAP_ID, TILE, flat_adt(TILE, -30.0));
    inputs.insert_wmo_root(ModelRef::FileDataId(100), wmo_root_input(100, &[200], 50.0));
    inputs.insert_wmo_group(200, group);
    let mut tiles = vec![object_tile(TILE)];
    list_wmo(&mut tiles, TILE, modf_at(7, 100, (-60.0, -60.0, 0.0)));
    gather_scene(&inputs, &tiles)
}

/// G7: flat terrain at height 0 with, when `fence` is set, an M2 fence 30 yards long and 3 yards high across `x = -60`
/// from `y = -75` to `y = -45`, and, when `empty_model` is set, an M2 placement whose model has no collision.
pub(crate) fn fence_scene(fence: bool, empty_model: bool) -> TileCollision {
    use crate::collision::test_support::{
        TEST_MAP_ID, file_key, flat_adt, list_m2, m2_without_collision, mddf_at, object_tile,
    };
    let mut inputs = TestInputs::new();
    inputs.insert(TEST_MAP_ID, TILE, flat_adt(TILE, 0.0));
    let mut tiles = vec![object_tile(TILE)];
    if fence {
        let model = M2Input {
            file: file_key(300),
            collision: Some(M2Collision {
                positions: vec![
                    [0.0, -15.0, 0.0],
                    [0.0, 15.0, 0.0],
                    [0.0, 15.0, 3.0],
                    [0.0, -15.0, 3.0],
                ],
                triangles: vec![[0, 1, 2], [0, 2, 3]],
                face_normals: vec![[1.0, 0.0, 0.0]; 2],
                collision_box: ([-1.0, -15.0, 0.0], [1.0, 15.0, 3.0]),
            }),
        };
        inputs.insert_m2(ModelRef::FileDataId(300), model);
        list_m2(&mut tiles, TILE, mddf_at(7, 300, (-60.0, -60.0, 0.0)));
    }
    if empty_model {
        inputs.insert_m2(ModelRef::FileDataId(301), m2_without_collision(301));
        list_m2(&mut tiles, TILE, mddf_at(8, 301, (-50.0, -50.0, 0.0)));
    }
    gather_scene(&inputs, &tiles)
}

/// G30: a WMO at `(-60, -60, 0)` over terrain 30 yards below, with an exterior group (`0x8`) from `x = -60` to `-40`
/// and an interior group (`WMO_GROUP_FLAG_INTERIOR`) from `x = -80` to `-60`, both spanning `y = -70..-50` at `z = 0`.
///
/// # Returns
///
/// The collision gather containing both WMO groups and the deep terrain below.
pub(crate) fn wmo_indoor_scene() -> TileCollision {
    use crate::collision::test_support::{
        TEST_MAP_ID, flat_adt, list_wmo, modf_at, object_tile, wmo_root_input,
    };
    let make_group = |flags: u32, x0: f32, x1: f32| WmoGroupCollision {
        flags,
        bounds: ([x0, -10.0, 0.0], [x1, 10.0, 4.0]),
        group_liquid: 0,
        vertices: vec![
            [x0, -10.0, 0.0],
            [x1, -10.0, 0.0],
            [x1, 10.0, 0.0],
            [x0, 10.0, 0.0],
        ],
        triangles: vec![[0, 1, 2], [0, 2, 3]],
        face_ids: vec![0, 1],
        faces_total: 2,
        both_face_chunks: false,
        used_movx: false,
        doodad_refs: Vec::new(),
        liquid: WmoGroupLiquid::None,
    };
    let exterior = make_group(0x8, -20.0, 0.0);
    let interior = make_group(WMO_GROUP_FLAG_INTERIOR, 0.0, 20.0);
    let mut inputs = TestInputs::new();
    inputs.insert(TEST_MAP_ID, TILE, flat_adt(TILE, -30.0));
    inputs.insert_wmo_root(
        ModelRef::FileDataId(101),
        wmo_root_input(101, &[210, 211], 50.0),
    );
    inputs.insert_wmo_group(210, exterior);
    inputs.insert_wmo_group(211, interior);
    let mut tiles = vec![object_tile(TILE)];
    list_wmo(&mut tiles, TILE, modf_at(9, 101, (-60.0, -60.0, 0.0)));
    gather_scene(&inputs, &tiles)
}
