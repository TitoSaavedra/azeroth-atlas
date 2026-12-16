//! The synthetic input of the `WWLK` golden fixture and its JSON form.
//!
//! One synthetic ADT holds every raster class 0, 1, 2, 3, 4, 5, 7, 8, 16, 17 and 18, a bridge deck, a tunnel, a WMO
//! doodad platform, an M2 platform and one link. The `bakers` test compares [`golden_wwlk`] with the committed
//! `synthetic-v1.wwlk` and [`golden_json`] with `synthetic-v1.json`; the `write_wwlk_fixture` test of package `cli`
//! writes both files from the same functions. Nothing here comes from game data.

use std::fmt::Write;

use navmesh::{
    AdtBakeOutcome, AdtKey, AdtProbe, BakeLimits, NavSettings, OffMeshLink, WorldPoint, bake_adt,
    encode_wnav, sha256,
};
use wowread::world_frame::{AdtCoord, HorizontalBox};

use crate::collision::{
    FloorSource, HoleChunk, ImpassableChunk, LiquidCell, LiquidClass, LiquidSource, PlacementKind,
    PlacementRow, TileCollision, TileCollisionStats, TriangleSource,
};
use crate::navsource::NavSource;

use super::{WalkInput, decode_wwlk, encode_wwlk};

/// The map of the golden case.
const MAP_ID: u32 = 4242;

/// The ADT of the golden case; its north-west corner is the origin of frame F.
const TILE: AdtCoord = AdtCoord { x: 32, y: 32 };

/// A rectangle `(min x, min y, max x, max y)` in frame F.
type Rect = (f32, f32, f32, f32);

/// The ground of the case.
const GROUND: Rect = (-60.0, -60.0, -2.0, -2.0);

/// The cells of the hole: terrain cells rows 2 and 3, columns 2 and 3 of chunk 0, 4.1667 yards each.
const HOLE: Rect = (-16.666_668, -16.666_668, -8.333_334, -8.333_334);

/// The deep lake.
const DEEP: Rect = (-58.0, -58.0, -50.0, -50.0);

/// The fatigue water.
const FATIGUE: Rect = (-48.0, -58.0, -40.0, -50.0);

/// The shallow water.
const WADE: Rect = (-38.0, -58.0, -30.0, -50.0);

/// The lava.
const LAVA: Rect = (-28.0, -58.0, -20.0, -50.0);

/// The impassable chunk.
const IMPASSABLE: Rect = (-58.0, -46.0, -50.0, -38.0);

/// The ramp at 48 degrees.
const STEEP: Rect = (-48.0, -46.0, -40.0, -38.0);

/// The ramp at 65 degrees.
const TOO_STEEP: Rect = (-38.0, -46.0, -30.0, -38.0);

/// The ground under the low ceiling.
const CEILING: Rect = (-28.0, -46.0, -20.0, -38.0);

/// The river under the bridge.
const RIVER: Rect = (-58.0, -32.0, -42.0, -24.0);

/// The deck of the bridge, 2 yards above the water.
const DECK: Rect = (-52.0, -34.0, -48.0, -22.0);

/// The floor of the tunnel under the hole.
const TUNNEL: Rect = (-22.0, -22.0, -6.0, -6.0);

/// The platform of a WMO doodad.
const DOODAD: Rect = (-40.0, -20.0, -34.0, -14.0);

/// The platform of an M2.
const M2_PLATFORM: Rect = (-30.0, -20.0, -24.0, -14.0);

/// The parts of `rect` that `cut` does not cover.
///
/// # Arguments
///
/// * `rect` - The rectangle.
/// * `cut` - The part to remove.
///
/// # Returns
///
/// Up to four rectangles that cover `rect` without `cut`.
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

/// The geometry of the case, triangle by triangle.
#[derive(Default)]
struct Scene {
    /// The triangle corners.
    corners: Vec<[[f32; 3]; 3]>,
    /// The source of each triangle.
    sources: Vec<TriangleSource>,
}

impl Scene {
    /// Adds a triangle.
    ///
    /// # Arguments
    ///
    /// * `corners` - The three corners.
    /// * `source` - Where the triangle comes from.
    fn triangle(&mut self, corners: [[f32; 3]; 3], source: TriangleSource) {
        self.corners.push(corners);
        self.sources.push(source);
    }

    /// Adds a quad of four corners as two triangles.
    ///
    /// # Arguments
    ///
    /// * `quad` - The corners in counter-clockwise order seen from `+z` for an upward face.
    /// * `source` - Where the triangles come from.
    fn quad(&mut self, quad: [[f32; 3]; 4], source: TriangleSource) {
        self.triangle([quad[0], quad[1], quad[2]], source);
        self.triangle([quad[0], quad[2], quad[3]], source);
    }

    /// Adds a horizontal floor.
    ///
    /// # Arguments
    ///
    /// * `rect` - The extent.
    /// * `z` - The height.
    /// * `source` - Where the triangles come from.
    fn floor(&mut self, rect: Rect, z: f32, source: TriangleSource) {
        self.quad(
            [
                [rect.0, rect.1, z],
                [rect.2, rect.1, z],
                [rect.2, rect.3, z],
                [rect.0, rect.3, z],
            ],
            source,
        );
    }

    /// Adds a floor with parts left open.
    ///
    /// # Arguments
    ///
    /// * `rect` - The extent.
    /// * `z` - The height.
    /// * `cuts` - The parts to leave out.
    fn terrain_minus(&mut self, rect: Rect, z: f32, cuts: &[Rect]) {
        let mut pieces = vec![rect];
        for cut in cuts {
            pieces = pieces
                .into_iter()
                .flat_map(|piece| subtract(piece, *cut))
                .collect();
        }
        for piece in pieces {
            self.floor(piece, z, terrain());
        }
    }

    /// Adds a ramp whose height runs from `z0` at the minimum `x` to `z1` at the maximum `x`.
    ///
    /// # Arguments
    ///
    /// * `rect` - The extent.
    /// * `z0` - The height at the south edge.
    /// * `z1` - The height at the north edge.
    fn ramp(&mut self, rect: Rect, z0: f32, z1: f32) {
        self.quad(
            [
                [rect.0, rect.1, z0],
                [rect.2, rect.1, z1],
                [rect.2, rect.3, z1],
                [rect.0, rect.3, z0],
            ],
            terrain(),
        );
    }
}

/// The source of a terrain triangle.
///
/// # Returns
///
/// A terrain source of the case ADT.
fn terrain() -> TriangleSource {
    TriangleSource::Terrain {
        tile: TILE,
        chunk: 0,
        cell: 0,
        fan: 0,
        impassable: false,
    }
}

/// The source of a face of the WMO placement.
///
/// # Arguments
///
/// * `group` - The group of the face.
///
/// # Returns
///
/// A WMO source on placement 0.
fn wmo_face(group: u16) -> TriangleSource {
    TriangleSource::Wmo {
        placement: 0,
        group,
        group_flags: 0,
        face: 0,
    }
}

/// A liquid cell with a flat surface.
///
/// # Arguments
///
/// * `rect` - The extent.
/// * `floor` - The floor height under each corner; the surface is at 0.
/// * `class` - Water or hazard.
/// * `fatigue` - Whether the cell drains fatigue.
/// * `cell` - The cell index inside chunk 0.
///
/// # Returns
///
/// The cell with its corners in the order NW, NE, SE, SW.
fn liquid_cell(rect: Rect, floor: f32, class: LiquidClass, fatigue: bool, cell: u8) -> LiquidCell {
    LiquidCell {
        outline: [
            [rect.2, rect.3],
            [rect.2, rect.1],
            [rect.0, rect.1],
            [rect.0, rect.3],
        ],
        surface_z: [0.0; 4],
        floor_z: [floor; 4],
        floor_source: [FloorSource::Terrain; 4],
        liquid_type: 1,
        class,
        fatigue,
        source: LiquidSource::Adt {
            tile: TILE,
            chunk: 0,
            layer: 0,
            cell,
        },
    }
}

/// A placement row of the case.
///
/// # Arguments
///
/// * `kind` - WMO or M2.
/// * `unique_id` - The placement id.
/// * `file_id` - The model id.
/// * `z` - The stored up coordinate.
/// * `stored_bounds` - The stored box of a WMO.
///
/// # Returns
///
/// The row.
fn placement(
    kind: PlacementKind,
    unique_id: u32,
    file_id: u32,
    z: f64,
    stored_bounds: Option<([f64; 3], [f64; 3])>,
) -> PlacementRow {
    PlacementRow {
        kind,
        unique_id,
        file_id,
        position: [-30.0, -30.0, z],
        rotation_deg: [0.0; 3],
        scale: 1.0,
        raw_scale: 1024,
        flags: 0,
        doodad_set: 0,
        stored_bounds,
        stored_extent_yd: stored_bounds.map(|(low, high)| (high[0] - low[0]).max(high[1] - low[1])),
        collision_bounds: ([-60.0, -60.0, -14.0], [-2.0, -2.0, 4.0]),
    }
}

/// The collision gather of the golden case.
///
/// # Returns
///
/// The gather of the ADT with a halo of 8 yards.
fn golden_collision() -> TileCollision {
    let mut scene = Scene::default();
    let cuts = [DEEP, FATIGUE, WADE, LAVA, HOLE, STEEP, TOO_STEEP, RIVER];
    scene.terrain_minus(GROUND, 0.0, &cuts);
    for (rect, floor) in [
        (DEEP, -3.0),
        (FATIGUE, -3.0),
        (WADE, -0.65),
        (LAVA, -1.0),
        (RIVER, -3.0),
    ] {
        scene.floor(rect, floor, terrain());
    }
    scene.ramp(STEEP, 0.0, 8.885);
    scene.ramp(TOO_STEEP, 0.0, 17.16);
    // A downward face 1 yard over the ground leaves no room for the agent beneath it.
    scene.quad(
        [
            [CEILING.0, CEILING.1, 1.0],
            [CEILING.0, CEILING.3, 1.0],
            [CEILING.2, CEILING.3, 1.0],
            [CEILING.2, CEILING.1, 1.0],
        ],
        wmo_face(2),
    );
    scene.floor(DECK, 2.0, wmo_face(0));
    scene.floor(TUNNEL, -14.0, wmo_face(1));
    let doodad = TriangleSource::WmoDoodad {
        placement: 0,
        doodad: 0,
        model_file_id: 7001,
        group: 0,
        group_flags: 0,
        triangle: 0,
    };
    scene.floor(DOODAD, 3.0, doodad);
    scene.floor(
        M2_PLATFORM,
        4.0,
        TriangleSource::M2 {
            placement: 1,
            triangle: 0,
        },
    );
    let mut vertices = Vec::new();
    let mut triangles = Vec::new();
    for corners in &scene.corners {
        let first = u32::try_from(vertices.len()).unwrap_or(0);
        vertices.extend_from_slice(corners);
        triangles.push([first, first + 1, first + 2]);
    }
    let core = TILE.bounds();
    let bounds = core.expanded(8.0).unwrap_or(core);
    let impassable_bounds = HorizontalBox {
        min_x: f64::from(IMPASSABLE.0),
        min_y: f64::from(IMPASSABLE.1),
        max_x: f64::from(IMPASSABLE.2),
        max_y: f64::from(IMPASSABLE.3),
    };
    TileCollision {
        map_id: MAP_ID,
        tile: TILE,
        core,
        bounds,
        vertices,
        triangles,
        sources: scene.sources,
        placements: vec![
            placement(
                PlacementKind::Wmo,
                1001,
                5001,
                0.5,
                Some(([-40.0, -40.0, -1.0], [-20.0, -20.0, 7.0])),
            ),
            placement(PlacementKind::M2, 2001, 6001, 4.0, None),
        ],
        liquids: vec![
            liquid_cell(DEEP, -3.0, LiquidClass::Water, false, 0),
            liquid_cell(FATIGUE, -3.0, LiquidClass::Water, true, 1),
            liquid_cell(WADE, -0.65, LiquidClass::Water, false, 2),
            liquid_cell(LAVA, -1.0, LiquidClass::Hazard, false, 3),
            liquid_cell(RIVER, -3.0, LiquidClass::Water, false, 4),
        ],
        impassable_chunks: vec![ImpassableChunk {
            tile: TILE,
            chunk: 1,
            bounds: impassable_bounds,
            min_z: 0.0,
            max_z: 0.0,
        }],
        hole_chunks: vec![HoleChunk {
            tile: TILE,
            chunk: 0,
            hole_cells: (1 << 18) | (1 << 19) | (1 << 26) | (1 << 27),
        }],
        input_files: Vec::new(),
        stats: TileCollisionStats::default(),
    }
}

/// Encodes the golden case.
///
/// # Returns
///
/// The bytes of the `WWLK` file of the synthetic ADT.
///
/// # Panics
///
/// When the synthetic case fails to bake or to encode, which a change of the format or of the bake settings can
/// cause; the fixture is then written again on purpose.
#[must_use]
pub fn golden_wwlk() -> Vec<u8> {
    let tc = golden_collision();
    let adt = AdtKey { ax: 32, ay: 32 };
    let mut settings = NavSettings::product(4).expect("the product settings are valid");
    settings.indoor_bits = false;
    let links = [OffMeshLink {
        link_id: 11,
        a: WorldPoint {
            x: -8.0,
            y: -45.0,
            z: 0.0,
        },
        b: WorldPoint {
            x: -8.0,
            y: -35.0,
            z: 0.0,
        },
        radius_yd: 0.6,
        bidirectional: true,
    }];
    let source = NavSource::new(&tc, &links, &settings).expect("the golden gather is valid");
    let outcome = bake_adt(
        &source,
        None,
        MAP_ID,
        adt,
        &settings,
        &BakeLimits::default(),
    )
    .expect("the golden bake runs");
    let AdtBakeOutcome::Baked(bake) = outcome else {
        panic!("the golden bake is empty");
    };
    let probe = AdtProbe::new(&bake, &settings).expect("the golden probe builds");
    let wnav = encode_wnav(&bake, &settings, [1; 16]).expect("the golden file encodes");
    let input = WalkInput {
        map_id: MAP_ID,
        adt,
        world_cell: (7, 9),
        tc: &tc,
        probe: Some(&probe),
        links: &links,
        wnav_sha256: Some(sha256(&wnav)),
        settings: &settings,
    };
    encode_wwlk(&input).expect("the golden file encodes").bytes
}

/// Formats an `f32` as JSON: the shortest round-trip text, `null` for NaN and infinities.
///
/// # Arguments
///
/// * `value` - The value.
///
/// # Returns
///
/// The JSON text.
fn json_f32(value: f32) -> String {
    if value.is_finite() {
        format!("{value}")
    } else {
        "null".to_string()
    }
}

/// Joins JSON items, one per line, inside brackets.
///
/// # Arguments
///
/// * `items` - The items, already formatted.
///
/// # Returns
///
/// `[` and the items separated by commas, each on its own line, then `]`.
fn json_list(items: &[String]) -> String {
    if items.is_empty() {
        return "[]".to_string();
    }
    format!("[\n    {}\n  ]", items.join(",\n    "))
}

/// The decoded expectation of a golden file as JSON, LF line ends, keys in a fixed order.
///
/// # Arguments
///
/// * `bytes` - A `WWLK` file, as returned by [`golden_wwlk`].
///
/// # Returns
///
/// The JSON text: `header` (camelCase fields, `wnavSha8` as 16 hex digits), `rasterRuns` as `[length, class]`,
/// `vertices` as `[east, south, z]` with the stored integers and the `f32` height, `indices`, `areas`, `sources`,
/// `links` and `sourceRows`. NaN is `null`.
///
/// # Panics
///
/// When `bytes` is not a valid `WWLK` file.
#[must_use]
pub fn golden_json(bytes: &[u8]) -> String {
    let file = decode_wwlk(bytes).expect("the golden bytes are a valid WWLK file");
    let h = &file.header;
    let mut sha = String::new();
    for byte in h.wnav_sha8 {
        let _ = write!(sha, "{byte:02x}");
    }
    let mut out = String::from("{\n  \"header\": {\n");
    let fields = [
        "\"magic\": \"WWLK\"".to_string(),
        format!("\"version\": {}", h.version),
        format!("\"headerSize\": {}", h.header_size),
        format!("\"mapId\": {}", h.map_id),
        format!("\"ax\": {}", h.ax),
        format!("\"ay\": {}", h.ay),
        format!("\"wx\": {}", h.wx),
        format!("\"wy\": {}", h.wy),
        format!("\"rasterSide\": {}", h.raster_side),
        format!("\"wnavSha8\": \"{sha}\""),
        format!("\"rasterBytes\": {}", h.raster_bytes),
        format!("\"vertexCount\": {}", h.vertex_count),
        format!("\"triangleCount\": {}", h.triangle_count),
        format!("\"linkCount\": {}", h.link_count),
        format!("\"sourceRowCount\": {}", h.source_row_count),
        format!("\"surfaceBiasYd\": {}", json_f32(h.surface_bias_yd)),
        format!("\"zMin\": {}", json_f32(h.z_min)),
        format!("\"zMax\": {}", json_f32(h.z_max)),
        format!("\"flags\": {}", h.flags),
    ];
    let _ = writeln!(out, "    {}\n  }},", fields.join(",\n    "));
    let runs: Vec<String> = file
        .runs
        .iter()
        .map(|(length, class)| format!("[{length}, {class}]"))
        .collect();
    let vertices: Vec<String> = file
        .vertices
        .iter()
        .map(|(east, south, z)| format!("[{east}, {south}, {}]", json_f32(*z)))
        .collect();
    let indices: Vec<String> = file
        .indices
        .iter()
        .map(|t| format!("[{}, {}, {}]", t[0], t[1], t[2]))
        .collect();
    let areas: Vec<String> = file.areas.iter().map(ToString::to_string).collect();
    let sources: Vec<String> = file.sources.iter().map(ToString::to_string).collect();
    let links: Vec<String> = file
        .links
        .iter()
        .map(|l| {
            format!(
                "{{\"aSouth\": {}, \"aEast\": {}, \"aZ\": {}, \"bSouth\": {}, \"bEast\": {}, \"bZ\": {}, \"linkId\": {}, \"area\": {}, \"bidirectional\": {}}}",
                json_f32(l.a_south),
                json_f32(l.a_east),
                json_f32(l.a_z),
                json_f32(l.b_south),
                json_f32(l.b_east),
                json_f32(l.b_z),
                l.link_id,
                l.area,
                l.bidirectional
            )
        })
        .collect();
    let rows: Vec<String> = file
        .rows
        .iter()
        .map(|r| {
            format!(
                "{{\"kind\": {}, \"group\": {}, \"uniqueId\": {}, \"fileId\": {}, \"positionZ\": {}, \"boundsMaxZ\": {}, \"extentYd\": {}}}",
                r.kind,
                r.group,
                r.unique_id,
                r.file_id,
                json_f32(r.position_z),
                json_f32(r.bounds_max_z),
                json_f32(r.extent_yd)
            )
        })
        .collect();
    let _ = write!(
        out,
        "  \"rasterRuns\": {},\n  \"vertices\": {},\n  \"indices\": {},\n  \"areas\": [{}],\n  \"sources\": [{}],\n  \"links\": {},\n  \"sourceRows\": {}\n}}\n",
        json_list(&runs),
        json_list(&vertices),
        json_list(&indices),
        areas.join(", "),
        sources.join(", "),
        json_list(&links),
        json_list(&rows)
    );
    out
}
