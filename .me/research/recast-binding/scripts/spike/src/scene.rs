//! Reader for the synthetic scene (`scene/scene.json` and the `.bin` geometry).
//!
//! The format is documented in `scene/FORMAT.md`. Geometry is stored in frame
//! `F` (x north, y west, z up); this module keeps it in `F` and also builds the
//! Recast-frame copy `(y, z, x)` once per world.

use std::fmt::Write;
use std::fs;
use std::path::Path;

use crate::json::{self, Value};

/// Build settings of one cell resolution, read from `scene.json`.
#[derive(Clone, Debug)]
pub struct Settings {
    /// Cells per tile side.
    pub cells_per_tile_side: i32,
    /// Cell size on the ground plane, yards.
    pub cell_size: f32,
    /// Cell height, yards.
    pub cell_height: f32,
    /// Agent height, yards.
    pub agent_height: f32,
    /// Agent radius, yards.
    pub agent_radius: f32,
    /// Agent climb, yards.
    pub agent_climb: f32,
    /// Walkable slope ceiling, degrees.
    pub walkable_slope_deg: f32,
    /// Start of the steep band, degrees.
    pub steep_from_deg: f32,
    /// Agent height in cells.
    pub walkable_height: i32,
    /// Agent climb in cells.
    pub walkable_climb: i32,
    /// Agent radius in cells.
    pub walkable_radius: i32,
    /// Tile border in cells.
    pub border_size: i32,
    /// Longest contour edge in cells.
    pub max_edge_len: i32,
    /// Contour simplification error in cells.
    pub max_simplification_error: f32,
    /// Smallest region in cells.
    pub min_region_area: i32,
    /// Region merge size in cells.
    pub merge_region_area: i32,
    /// Vertices per polygon.
    pub max_verts_per_poly: i32,
    /// Detail mesh sample distance, yards.
    pub detail_sample_dist: f32,
    /// Detail mesh maximum error, yards.
    pub detail_sample_max_error: f32,
    /// Border width in yards.
    pub halo_yd: f64,
    /// The original JSON object, echoed into the results.
    pub raw: Value,
}

impl Settings {
    fn from_json(value: &Value) -> Settings {
        Settings {
            cells_per_tile_side: value.get("cellsPerTileSide").i32(),
            cell_size: value.get("cellSizeYd").f32(),
            cell_height: value.get("cellHeightYd").f32(),
            agent_height: value.get("agentHeightYd").f32(),
            agent_radius: value.get("agentRadiusYd").f32(),
            agent_climb: value.get("agentClimbYd").f32(),
            walkable_slope_deg: value.get("walkableSlopeDeg").f32(),
            steep_from_deg: value.get("steepFromDeg").f32(),
            walkable_height: value.get("walkableHeight").i32(),
            walkable_climb: value.get("walkableClimb").i32(),
            walkable_radius: value.get("walkableRadius").i32(),
            border_size: value.get("borderSize").i32(),
            max_edge_len: value.get("maxEdgeLen").i32(),
            max_simplification_error: value.get("maxSimplificationError").f32(),
            min_region_area: value.get("minRegionArea").i32(),
            merge_region_area: value.get("mergeRegionArea").i32(),
            max_verts_per_poly: value.get("maxVertsPerPoly").i32(),
            detail_sample_dist: value.get("detailSampleDist").f32(),
            detail_sample_max_error: value.get("detailSampleMaxError").f32(),
            halo_yd: value.get("haloYd").f64(),
            raw: value.clone(),
        }
    }
}

/// A named query filter.
#[derive(Clone, Debug)]
pub struct FilterDef {
    /// Include flag mask.
    pub include_flags: u16,
    /// Exclude flag mask.
    pub exclude_flags: u16,
    /// Cost multiplier per area id.
    pub area_cost: [f32; 64],
}

/// One tile of a world with its vertical range.
#[derive(Clone, Debug)]
pub struct TileDef {
    /// Tile index along Recast x.
    pub tx: i32,
    /// Tile index along Recast z.
    pub ty: i32,
    /// Lowest height of the tile's heightfield, yards.
    pub z_min: f32,
    /// Highest height of the tile's heightfield, yards.
    pub z_max: f32,
    /// Triangle count the scene promises for the tile's expanded bounds.
    pub expected_triangles: usize,
}

/// A convex area volume.
#[derive(Clone, Debug)]
pub struct VolumeDef {
    /// Name in the scene.
    #[allow(dead_code, reason = "kept for diagnostics")]
    pub name: String,
    /// Area id painted.
    pub area: u8,
    /// Lowest painted height, yards.
    pub z_min: f32,
    /// Highest painted height, yards.
    pub z_max: f32,
    /// Footprint polygon `(x, y)` in frame F.
    pub polygon: Vec<[f32; 2]>,
}

/// An off-mesh link.
#[derive(Clone, Debug)]
pub struct LinkDef {
    /// User id.
    pub user_id: u32,
    /// First end in frame F.
    pub a: [f32; 3],
    /// Second end in frame F.
    pub b: [f32; 3],
    /// Landing radius, yards.
    pub radius: f32,
    /// Whether the link works both ways.
    pub bidirectional: bool,
    /// Area id.
    pub area: u8,
    /// Polygon flags.
    pub flags: u16,
}

/// A polygon probe: the area a nearest-polygon query must find.
#[derive(Clone, Debug)]
pub struct PolygonProbe {
    /// Name.
    pub name: String,
    /// Position in frame F.
    pub pos: [f32; 3],
    /// Horizontal half extent.
    pub horizontal_radius: f32,
    /// Vertical half extent.
    pub z_tolerance: f32,
    /// Expected area, or `None` when no polygon may exist.
    pub expect_area: Option<u8>,
}

/// A walkable level expected at an XY.
#[derive(Clone, Debug)]
pub struct XyProbe {
    /// Name.
    pub name: String,
    /// Position `(x, y)` in frame F.
    pub xy: [f32; 2],
    /// Vertical range searched above and below, yards.
    pub vertical_range: f32,
    /// Expected `(z, area)` levels.
    pub levels: Vec<(f32, u8)>,
}

/// A named query with its expectation.
#[derive(Clone, Debug)]
pub struct QueryDef {
    /// Name.
    pub name: String,
    /// The check the query serves.
    #[allow(dead_code, reason = "kept for diagnostics")]
    pub purpose: String,
    /// Filter name.
    pub filter: String,
    /// Start in frame F.
    pub start: [f32; 3],
    /// End in frame F.
    pub end: [f32; 3],
    /// Horizontal half extent of the snaps.
    pub half_horizontal: f32,
    /// Vertical half extent of the snaps.
    pub half_vertical: f32,
    /// Tiles known but not loaded, `(tx, ty)`.
    pub tiles_unloaded: Vec<(i32, i32)>,
    /// Wait added to a link, seconds.
    pub link_wait_seconds: f32,
    /// The `expect` object.
    pub expect: Value,
}

/// One world: geometry, tiles, volumes, links, queries.
#[derive(Clone, Debug)]
pub struct World {
    /// World id (1 to 3).
    pub id: u32,
    /// World name.
    pub name: String,
    /// South-east corner x in frame F.
    pub origin_x: f64,
    /// South-east corner y in frame F.
    pub origin_y: f64,
    /// Tile columns along Recast x.
    pub tiles_x: i32,
    /// Tile rows along Recast z.
    pub tiles_y: i32,
    /// Vertices in the Recast frame, three `f32` each.
    pub recast_vertices: Vec<f32>,
    /// Triangle indices, three per triangle.
    pub indices: Vec<i32>,
    /// One area per triangle.
    pub areas: Vec<u8>,
    /// Tiles.
    pub tiles: Vec<TileDef>,
    /// Convex volumes in file order.
    pub volumes: Vec<VolumeDef>,
    /// Off-mesh links.
    pub links: Vec<LinkDef>,
    /// Polygon probes.
    pub polygon_probes: Vec<PolygonProbe>,
    /// XY probes.
    pub xy_probes: Vec<XyProbe>,
    /// Named queries.
    pub queries: Vec<QueryDef>,
    /// Timing pairs `[sx, sy, sz, ex, ey, ez]` in frame F.
    pub pairs: Vec<[f32; 6]>,
    /// Tile load order of the cold load.
    pub cold_load_order: Vec<(i32, i32)>,
    /// Triangle groups: name, first triangle and count.
    pub groups: Vec<(String, usize, usize)>,
}

impl World {}

/// The whole scene.
#[derive(Clone, Debug)]
pub struct Scene {
    /// Tile side in yards (the double 533.3333).
    pub tile_size: f64,
    /// Settings at `n = 1280`.
    pub settings: Settings,
    /// Settings at `n = 2000`.
    pub sweep_settings: Settings,
    /// Named filters.
    pub filters: Vec<(String, FilterDef)>,
    /// Reference speed, yards per second.
    pub reference_speed: f32,
    /// Worlds 1 to 3.
    pub worlds: Vec<World>,
}

impl Scene {
    /// Returns the filter called `name`, or the default filter when unknown.
    #[must_use]
    pub fn filter(&self, name: &str) -> &FilterDef {
        let found = self.filters.iter().find(|(label, _)| label == name);
        match found {
            Some((_, filter)) => filter,
            None => &self.filters[0].1,
        }
    }

    /// Returns world `id`.
    ///
    /// # Panics
    /// Panics when the scene has no such world; callers pass ids 1 to 3.
    #[must_use]
    pub fn world(&self, id: u32) -> &World {
        self.worlds
            .iter()
            .find(|world| world.id == id)
            .expect("scene has worlds 1 to 3")
    }
}

fn point3(value: &Value) -> [f32; 3] {
    let list = value.items();
    [list[0].f32(), list[1].f32(), list[2].f32()]
}

fn lowercase_hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut text, byte| {
        let _ = write!(text, "{byte:02x}");
        text
    })
}

fn read_checked(dir: &Path, file: &Value) -> Result<Vec<u8>, String> {
    let name = file.get("file").str();
    let bytes = fs::read(dir.join(name)).map_err(|error| format!("read {name}: {error}"))?;
    let expected = file.get("sha256").str();
    let actual = lowercase_hex(&navmesh_rs::detour::content_hash(&bytes));
    if actual != expected {
        return Err(format!(
            "{name}: sha256 {actual} differs from scene.json {expected}; regenerate with gen_scene.py"
        ));
    }
    Ok(bytes)
}

fn load_world(dir: &Path, value: &Value) -> Result<World, String> {
    let files = value.get("files");
    let vertex_bytes = read_checked(dir, files.get("vertices"))?;
    let triangle_bytes = read_checked(dir, files.get("triangles"))?;
    let areas = read_checked(dir, files.get("areas"))?;
    let vertex_count = vertex_bytes.len() / 12;
    let triangle_count = triangle_bytes.len() / 12;
    if areas.len() != triangle_count {
        return Err("area count differs from triangle count".to_string());
    }
    let mut recast_vertices = Vec::with_capacity(vertex_count * 3);
    for chunk in vertex_bytes.chunks_exact(12) {
        let x = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        let y = f32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
        let z = f32::from_le_bytes([chunk[8], chunk[9], chunk[10], chunk[11]]);
        // recast = (F.y, F.z, F.x)
        recast_vertices.extend_from_slice(&[y, z, x]);
    }
    let mut indices = Vec::with_capacity(triangle_count * 3);
    for chunk in triangle_bytes.chunks_exact(4) {
        let index = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        indices.push(i32::try_from(index).map_err(|_| "index too large".to_string())?);
    }
    let tiles = value
        .get("tiles")
        .items()
        .iter()
        .map(|tile| TileDef {
            tx: tile.get("tx").i32(),
            ty: tile.get("ty").i32(),
            z_min: tile.get("zMin").f32(),
            z_max: tile.get("zMax").f32(),
            expected_triangles: tile.get("trianglesOverlappingExpandedBounds").u32() as usize,
        })
        .collect();
    let volumes = value
        .get("convexVolumes")
        .items()
        .iter()
        .map(|volume| VolumeDef {
            name: volume.get("name").str().to_string(),
            area: u8::try_from(volume.get("area").u32()).unwrap_or(0),
            z_min: volume.get("zMin").f32(),
            z_max: volume.get("zMax").f32(),
            polygon: volume
                .get("polygonF")
                .items()
                .iter()
                .map(|pair| [pair.items()[0].f32(), pair.items()[1].f32()])
                .collect(),
        })
        .collect();
    let links = value
        .get("offMeshLinks")
        .items()
        .iter()
        .map(|link| LinkDef {
            user_id: link.get("userId").u32(),
            a: point3(link.get("aF")),
            b: point3(link.get("bF")),
            radius: link.get("radius").f32(),
            bidirectional: matches!(link.get("bidirectional"), Value::Bool(true)),
            area: u8::try_from(link.get("area").u32()).unwrap_or(0),
            flags: u16::try_from(link.get("flags").u32()).unwrap_or(0),
        })
        .collect();
    let polygon_probes = value
        .get("polygonProbes")
        .items()
        .iter()
        .map(|probe| PolygonProbe {
            name: probe.get("name").str().to_string(),
            pos: [
                probe.get("x").f32(),
                probe.get("y").f32(),
                probe.get("z").f32(),
            ],
            horizontal_radius: probe.get("horizontalRadius").f32(),
            z_tolerance: probe.get("zTolerance").f32(),
            expect_area: if probe.get("expectArea").is_null() {
                None
            } else {
                u8::try_from(probe.get("expectArea").u32()).ok()
            },
        })
        .collect();
    let xy_probes = value
        .get("xyProbes")
        .items()
        .iter()
        .map(|probe| XyProbe {
            name: probe.get("name").str().to_string(),
            xy: [probe.get("x").f32(), probe.get("y").f32()],
            vertical_range: probe.get("verticalRangeYd").f32(),
            levels: probe
                .get("expectLevels")
                .items()
                .iter()
                .map(|level| {
                    (
                        level.get("z").f32(),
                        u8::try_from(level.get("area").u32()).unwrap_or(0),
                    )
                })
                .collect(),
        })
        .collect();
    let queries = value
        .get("queries")
        .items()
        .iter()
        .map(|query| QueryDef {
            name: query.get("name").str().to_string(),
            purpose: query.get("purpose").str().to_string(),
            filter: query.get("filter").str().to_string(),
            start: point3(query.get("start")),
            end: point3(query.get("end")),
            half_horizontal: query.get("halfExtents").get("horizontal").f32(),
            half_vertical: query.get("halfExtents").get("vertical").f32(),
            tiles_unloaded: query
                .get("tilesUnloaded")
                .items()
                .iter()
                .map(|pair| (pair.items()[0].i32(), pair.items()[1].i32()))
                .collect(),
            link_wait_seconds: query.get("linkWaitSeconds").f32(),
            expect: query.get("expect").clone(),
        })
        .collect();
    let pairs = value
        .get("pairs")
        .get("list")
        .items()
        .iter()
        .map(|pair| {
            let list = pair.items();
            [
                list[0].f32(),
                list[1].f32(),
                list[2].f32(),
                list[3].f32(),
                list[4].f32(),
                list[5].f32(),
            ]
        })
        .collect();
    let cold_load_order = value
        .get("features")
        .get("coldLoadOrder")
        .items()
        .iter()
        .map(|pair| (pair.items()[0].i32(), pair.items()[1].i32()))
        .collect();
    let groups = value
        .get("groups")
        .items()
        .iter()
        .map(|group| {
            (
                group.get("name").str().to_string(),
                group.get("firstTriangle").u32() as usize,
                group.get("triangleCount").u32() as usize,
            )
        })
        .collect();
    Ok(World {
        id: value.get("id").u32(),
        name: value.get("name").str().to_string(),
        origin_x: value.get("origin").get("x").f64(),
        origin_y: value.get("origin").get("y").f64(),
        tiles_x: value.get("tilesX").i32(),
        tiles_y: value.get("tilesY").i32(),
        recast_vertices,
        indices,
        areas,
        tiles,
        volumes,
        links,
        polygon_probes,
        xy_probes,
        queries,
        pairs,
        cold_load_order,
        groups,
    })
}

/// Loads the scene from `dir` (the folder holding `scene.json`), loading only
/// the worlds in `wanted`.
///
/// # Errors
/// Returns a message when a file is missing, malformed, or its sha256 differs
/// from the one in `scene.json`.
pub fn load(dir: &Path, wanted: &[u32]) -> Result<Scene, String> {
    let text = fs::read_to_string(dir.join("scene.json"))
        .map_err(|error| format!("read scene.json: {error}"))?;
    let root = json::parse(&text)?;
    let filters_value = root.get("filters");
    let mut filters = Vec::new();
    for name in ["default", "avoidSteep"] {
        let definition = filters_value.get(name);
        let mut area_cost = [definition.get("unlistedAreaCost").f32(); 64];
        if let Value::Obj(members) = definition.get("areaCost") {
            for (key, cost) in members {
                if let Ok(index) = key.parse::<usize>()
                    && index < 64
                {
                    area_cost[index] = cost.f32();
                }
            }
        }
        filters.push((
            name.to_string(),
            FilterDef {
                include_flags: u16::try_from(definition.get("includeFlags").u32()).unwrap_or(0),
                exclude_flags: u16::try_from(definition.get("excludeFlags").u32()).unwrap_or(0),
                area_cost,
            },
        ));
    }
    let mut worlds = Vec::new();
    for world in root.get("worlds").items() {
        if wanted.contains(&world.get("id").u32()) {
            worlds.push(load_world(dir, world)?);
        }
    }
    Ok(Scene {
        tile_size: root.get("units").get("tileSizeYd").f64(),
        settings: Settings::from_json(root.get("settings")),
        sweep_settings: Settings::from_json(root.get("sweepSettings")),
        filters,
        reference_speed: filters_value.get("referenceSpeedYdPerSecond").f32(),
        worlds,
    })
}
