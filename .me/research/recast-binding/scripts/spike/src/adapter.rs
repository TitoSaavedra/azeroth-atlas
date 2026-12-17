//! Prototype of the adapter surface of memo section 4.2, over `navmesh-rs`.
//!
//! It covers the frame conversion, the slope classifier, a grid layout per
//! tile, the bake job over a `CollisionSource`, keyed slots, `unload`,
//! `prepare_tile` plus `commit`, and queries that report a missing tile.
//! Where the memo's signatures could not be followed, the difference is
//! listed in `notes/leg-rust.md`.

use std::collections::BTreeSet;
use std::fmt;

use navmesh_rs::bake::{
    BakeConfig, BakeJob, GeometrySource, GridLayout, JobOptions, OffMeshSink, TileKey as BakeKey,
    TriangleSink, VolumeSink,
};
use navmesh_rs::detour::{
    NavMesh, NavMeshParams, NavMeshQuery, POLYTYPE_OFFMESH_CONNECTION, PolyRef, QueryFilter,
    STRAIGHTPATH_AREA_CROSSINGS, SlotPolicy, TileKey, TileRef, UnloadedTile,
};
use navmesh_rs::{Budget, Limits, Progress};

use crate::scene::{FilterDef, LinkDef, Settings, VolumeDef, World};

/// A point in frame F: client world yards, x north, y west, z up.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WorldPoint {
    /// North, yards.
    pub x: f32,
    /// West, yards.
    pub y: f32,
    /// Up, yards.
    pub z: f32,
}

impl WorldPoint {
    /// Builds a point from a frame F array.
    #[must_use]
    pub fn from_array(value: [f32; 3]) -> Self {
        Self {
            x: value[0],
            y: value[1],
            z: value[2],
        }
    }

    /// Converts to Recast's Y-up frame: `(y, z, x)`.
    #[must_use]
    pub fn to_recast(self) -> [f32; 3] {
        [self.y, self.z, self.x]
    }

    /// Converts from Recast's frame back to F: `(r.z, r.x, r.y)`.
    #[must_use]
    pub fn from_recast(value: [f32; 3]) -> Self {
        Self {
            x: value[2],
            y: value[0],
            z: value[1],
        }
    }
}

/// Tile coordinates on a world's grid: `x` along Recast x, `y` along Recast z.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct TileCoord {
    /// Column.
    pub x: i32,
    /// Row.
    pub y: i32,
}

/// Surface area ids (memo section 3.1 and the scene).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum SurfaceArea {
    /// Slope up to the steep start.
    Ground = 1,
    /// Slope above the steep start, up to the ceiling.
    Steep = 2,
    /// Shallow water.
    #[allow(
        dead_code,
        reason = "area ids are painted by the scene, not classified"
    )]
    ShallowWater = 3,
    /// Deep water.
    #[allow(
        dead_code,
        reason = "area ids are painted by the scene, not classified"
    )]
    DeepWater = 4,
    /// Blocked.
    #[allow(
        dead_code,
        reason = "area ids are painted by the scene, not classified"
    )]
    Blocked = 5,
    /// Elevator link.
    #[allow(
        dead_code,
        reason = "area ids are painted by the scene, not classified"
    )]
    Elevator = 6,
}

/// Errors of the adapter.
#[derive(Debug)]
pub enum NavError {
    /// A `navmesh-rs` error.
    Nav(navmesh_rs::Error),
    /// A bake error with its tile.
    Bake(navmesh_rs::bake::BakeError),
    /// A settings or layout problem.
    InvalidSettings(String),
    /// A tile file header problem.
    BadTileHeader(String),
    /// The tile was baked with other settings.
    SettingsMismatch,
}

impl fmt::Display for NavError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            NavError::Nav(error) => write!(f, "navmesh-rs: {error}"),
            NavError::Bake(error) => write!(f, "bake: {error}"),
            NavError::InvalidSettings(message) => write!(f, "invalid settings: {message}"),
            NavError::BadTileHeader(message) => write!(f, "bad tile header: {message}"),
            NavError::SettingsMismatch => write!(f, "tile settings hash differs"),
        }
    }
}

impl std::error::Error for NavError {}

impl From<navmesh_rs::Error> for NavError {
    fn from(error: navmesh_rs::Error) -> Self {
        NavError::Nav(error)
    }
}

impl From<navmesh_rs::bake::BakeError> for NavError {
    fn from(error: navmesh_rs::bake::BakeError) -> Self {
        NavError::Bake(error)
    }
}

/// Classifies a triangle's slope the way Recast tests it: with the normalized
/// normal in the Recast frame and `cos` of the limit angles in `f32`.
///
/// Returns `None` above the walkable slope, for a degenerate triangle and for
/// a triangle that faces down.
#[must_use]
pub fn classify_slope(tri: &[WorldPoint; 3], settings: &Settings) -> Option<SurfaceArea> {
    let a = tri[0].to_recast();
    let b = tri[1].to_recast();
    let c = tri[2].to_recast();
    let e0 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    let e1 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let normal = [
        e0[1] * e1[2] - e0[2] * e1[1],
        e0[2] * e1[0] - e0[0] * e1[2],
        e0[0] * e1[1] - e0[1] * e1[0],
    ];
    let length = (normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]).sqrt();
    if !length.is_finite() || length <= 0.0 {
        return None;
    }
    let up = normal[1] / length;
    let ground_limit = (settings.steep_from_deg / 180.0 * std::f32::consts::PI).cos();
    let steep_limit = (settings.walkable_slope_deg / 180.0 * std::f32::consts::PI).cos();
    if up > ground_limit {
        Some(SurfaceArea::Ground)
    } else if up > steep_limit {
        Some(SurfaceArea::Steep)
    } else {
        None
    }
}

/// An area paint: a convex outline in F with a height range.
#[derive(Clone, Debug)]
pub struct AreaPaint {
    /// Outline in F (z is ignored).
    pub outline: Vec<WorldPoint>,
    /// Lowest painted height.
    pub z_min: f32,
    /// Highest painted height.
    pub z_max: f32,
    /// Area id.
    pub area: u8,
}

/// An authored link.
#[derive(Clone, Copy, Debug)]
pub struct OffMeshLink {
    /// First end.
    pub a: WorldPoint,
    /// Second end.
    pub b: WorldPoint,
    /// Landing radius.
    pub radius: f32,
    /// Both directions.
    pub bidirectional: bool,
    /// Area id.
    pub area: u8,
    /// Polygon flags.
    pub flags: u16,
    /// User id.
    pub user_id: u32,
}

/// Receives triangles in F; wraps the bake job's triangle sink.
pub struct TriangleOut<'a> {
    sink: &'a mut TriangleSink,
    settings: &'a Settings,
}

impl TriangleOut<'_> {
    /// Adds one triangle with an ascending id. With `forced` set, that area id
    /// is used (0 is not walkable); otherwise the slope classifier chooses.
    ///
    /// # Errors
    /// Returns the sink's error for a bad id or a non-finite vertex.
    pub fn push(
        &mut self,
        id: u64,
        tri: [WorldPoint; 3],
        forced: Option<u8>,
    ) -> Result<(), NavError> {
        let area =
            forced.unwrap_or_else(|| classify_slope(&tri, self.settings).map_or(0, |a| a as u8));
        self.sink.push(
            id,
            [tri[0].to_recast(), tri[1].to_recast(), tri[2].to_recast()],
            Some(area),
        )?;
        Ok(())
    }
}

/// Geometry provider for one tile's bordered box, in F.
pub trait CollisionSource: Sync {
    /// Pushes every triangle whose footprint touches the box, in ascending id order.
    ///
    /// # Errors
    /// Returns an error when the source or the sink fails.
    fn triangles(
        &self,
        min: WorldPoint,
        max: WorldPoint,
        out: &mut TriangleOut<'_>,
    ) -> Result<(), NavError>;
    /// Pushes the area paints that touch the box.
    ///
    /// # Errors
    /// Returns an error when the source fails.
    fn paints(
        &self,
        min: WorldPoint,
        max: WorldPoint,
        out: &mut Vec<AreaPaint>,
    ) -> Result<(), NavError>;
    /// Pushes the links with an end in the box.
    ///
    /// # Errors
    /// Returns an error when the source fails.
    fn links(
        &self,
        min: WorldPoint,
        max: WorldPoint,
        out: &mut Vec<OffMeshLink>,
    ) -> Result<(), NavError>;
}

/// Bridges a `CollisionSource` to `navmesh-rs`'s `GeometrySource`.
struct Bridge<'a, S: CollisionSource> {
    source: &'a S,
    settings: &'a Settings,
}

impl<S: CollisionSource> GeometrySource for Bridge<'_, S> {
    fn triangles(
        &self,
        bmin: [f32; 3],
        bmax: [f32; 3],
        out: &mut TriangleSink,
    ) -> Result<(), navmesh_rs::Error> {
        let mut wrapper = TriangleOut {
            sink: out,
            settings: self.settings,
        };
        self.source
            .triangles(
                WorldPoint::from_recast(bmin),
                WorldPoint::from_recast(bmax),
                &mut wrapper,
            )
            .map_err(|_| navmesh_rs::Error::InvalidInput("collision source"))
    }

    fn volumes(
        &self,
        bmin: [f32; 3],
        bmax: [f32; 3],
        out: &mut VolumeSink,
    ) -> Result<(), navmesh_rs::Error> {
        let mut paints = Vec::new();
        self.source
            .paints(
                WorldPoint::from_recast(bmin),
                WorldPoint::from_recast(bmax),
                &mut paints,
            )
            .map_err(|_| navmesh_rs::Error::InvalidInput("collision source"))?;
        for (index, paint) in paints.iter().enumerate() {
            let mut verts = Vec::with_capacity(paint.outline.len() * 3);
            for point in &paint.outline {
                verts.extend_from_slice(&[point.y, paint.z_min, point.x]);
            }
            out.push(index as u64, &verts, paint.z_min, paint.z_max, paint.area)?;
        }
        Ok(())
    }

    fn off_mesh(
        &self,
        bmin: [f32; 3],
        bmax: [f32; 3],
        out: &mut OffMeshSink,
    ) -> Result<(), navmesh_rs::Error> {
        let mut links = Vec::new();
        self.source
            .links(
                WorldPoint::from_recast(bmin),
                WorldPoint::from_recast(bmax),
                &mut links,
            )
            .map_err(|_| navmesh_rs::Error::InvalidInput("collision source"))?;
        for (index, link) in links.iter().enumerate() {
            out.push(
                index as u64,
                link.a.to_recast(),
                link.b.to_recast(),
                link.radius,
                link.flags,
                link.area,
                link.bidirectional,
                link.user_id,
            )?;
        }
        Ok(())
    }
}

/// A scene world as a collision source: triangles with the scene's areas.
pub struct SceneSource<'a> {
    world: &'a World,
    /// Per-triangle footprint `[min_x, min_z, max_x, max_z]` in the Recast frame.
    bounds: Vec<[f32; 4]>,
    paints: Vec<AreaPaint>,
    links: Vec<OffMeshLink>,
}

impl<'a> SceneSource<'a> {
    /// Indexes a world.
    #[must_use]
    pub fn new(world: &'a World) -> Self {
        let vertices = &world.recast_vertices;
        let mut bounds = Vec::with_capacity(world.areas.len());
        for triangle in world.indices.chunks_exact(3) {
            let mut footprint = [
                f32::INFINITY,
                f32::INFINITY,
                f32::NEG_INFINITY,
                f32::NEG_INFINITY,
            ];
            for &index in triangle {
                let base = usize::try_from(index).unwrap_or(0) * 3;
                let (x, z) = (vertices[base], vertices[base + 2]);
                footprint[0] = footprint[0].min(x);
                footprint[1] = footprint[1].min(z);
                footprint[2] = footprint[2].max(x);
                footprint[3] = footprint[3].max(z);
            }
            bounds.push(footprint);
        }
        let paints = world.volumes.iter().map(paint_of).collect();
        let links = world.links.iter().map(link_of).collect();
        Self {
            world,
            bounds,
            paints,
            links,
        }
    }

    fn vertex(&self, index: i32) -> WorldPoint {
        let base = usize::try_from(index).unwrap_or(0) * 3;
        let vertices = &self.world.recast_vertices;
        WorldPoint::from_recast([vertices[base], vertices[base + 1], vertices[base + 2]])
    }
}

fn paint_of(volume: &VolumeDef) -> AreaPaint {
    AreaPaint {
        outline: volume
            .polygon
            .iter()
            .map(|corner| WorldPoint {
                x: corner[0],
                y: corner[1],
                z: volume.z_min,
            })
            .collect(),
        z_min: volume.z_min,
        z_max: volume.z_max,
        area: volume.area,
    }
}

fn link_of(link: &LinkDef) -> OffMeshLink {
    OffMeshLink {
        a: WorldPoint::from_array(link.a),
        b: WorldPoint::from_array(link.b),
        radius: link.radius,
        bidirectional: link.bidirectional,
        area: link.area,
        flags: link.flags,
        user_id: link.user_id,
    }
}

impl CollisionSource for SceneSource<'_> {
    fn triangles(
        &self,
        min: WorldPoint,
        max: WorldPoint,
        out: &mut TriangleOut<'_>,
    ) -> Result<(), NavError> {
        let low = min.to_recast();
        let high = max.to_recast();
        for (index, footprint) in self.bounds.iter().enumerate() {
            let overlaps = footprint[0] <= high[0]
                && footprint[2] >= low[0]
                && footprint[1] <= high[2]
                && footprint[3] >= low[2];
            if !overlaps {
                continue;
            }
            let base = index * 3;
            let tri = [
                self.vertex(self.world.indices[base]),
                self.vertex(self.world.indices[base + 1]),
                self.vertex(self.world.indices[base + 2]),
            ];
            out.push(index as u64, tri, Some(self.world.areas[index]))?;
        }
        Ok(())
    }

    fn paints(
        &self,
        _min: WorldPoint,
        _max: WorldPoint,
        out: &mut Vec<AreaPaint>,
    ) -> Result<(), NavError> {
        out.extend(self.paints.iter().cloned());
        Ok(())
    }

    fn links(
        &self,
        _min: WorldPoint,
        _max: WorldPoint,
        out: &mut Vec<OffMeshLink>,
    ) -> Result<(), NavError> {
        out.extend(self.links.iter().copied());
        Ok(())
    }
}

/// Map grid: the south-east corner of tile `(0, 0)` and the tile counts.
#[derive(Clone, Copy, Debug)]
pub struct MapGrid {
    /// South-east corner in F: x (north).
    pub origin_x: f32,
    /// South-east corner in F: y (west).
    pub origin_y: f32,
    /// Columns along Recast x.
    pub tiles_x: i32,
    /// Rows along Recast z.
    pub tiles_y: i32,
}

impl MapGrid {
    /// Builds the grid of a scene world.
    #[must_use]
    #[allow(clippy::cast_possible_truncation)]
    pub fn of_world(world: &World) -> Self {
        Self {
            origin_x: world.origin_x as f32,
            origin_y: world.origin_y as f32,
            tiles_x: world.tiles_x,
            tiles_y: world.tiles_y,
        }
    }
}

/// Builds the bake configuration from the scene settings (cell units and world
/// units both set from the file).
#[must_use]
pub fn bake_config(settings: &Settings) -> BakeConfig {
    let mut config = BakeConfig::default();
    config.recast.tile_size = settings.cells_per_tile_side;
    config.recast.cs = settings.cell_size;
    config.recast.ch = settings.cell_height;
    config.recast.walkable_slope_angle = settings.walkable_slope_deg;
    config.filter_ledge = std::env::var_os("SPIKE_NO_LEDGE").is_none();
    config.recast.walkable_height = settings.walkable_height;
    config.recast.walkable_climb = settings.walkable_climb;
    config.recast.walkable_radius = settings.walkable_radius;
    config.recast.max_edge_len = settings.max_edge_len;
    config.recast.max_simplification_error = settings.max_simplification_error;
    config.recast.min_region_area = settings.min_region_area;
    config.recast.merge_region_area = settings.merge_region_area;
    config.recast.max_verts_per_poly = settings.max_verts_per_poly;
    config.recast.detail_sample_dist = settings.detail_sample_dist;
    config.recast.detail_sample_max_error = settings.detail_sample_max_error;
    // Diagnostics only: the results file never uses these.
    if let Some(value) = std::env::var("SPIKE_DIAG_RADIUS")
        .ok()
        .and_then(|v| v.parse().ok())
    {
        config.recast.walkable_radius = value;
    }
    if let Some(value) = std::env::var("SPIKE_DIAG_MIN_REGION")
        .ok()
        .and_then(|v| v.parse().ok())
    {
        config.recast.min_region_area = value;
        config.recast.merge_region_area = value;
    }
    config.walkable_height = settings.agent_height;
    config.walkable_radius = settings.agent_radius;
    config.walkable_climb = settings.agent_climb;
    config
}

/// Builds the layout of one tile column: the map's xz origin with this tile's
/// own vertical range (memo section 2.2, finding 2).
///
/// # Errors
/// Returns an error when the settings or the range are invalid.
pub fn tile_layout(
    grid: &MapGrid,
    settings: &Settings,
    z_min: f32,
    z_max: f32,
) -> Result<(BakeConfig, GridLayout), NavError> {
    let config = bake_config(settings);
    let origin = [grid.origin_y, z_min, grid.origin_x];
    let layout = GridLayout::new(origin, z_max, grid.tiles_x, grid.tiles_y, &config)?;
    if layout.halo_cells != settings.border_size && std::env::var_os("SPIKE_DIAG_RADIUS").is_none()
    {
        return Err(NavError::InvalidSettings(format!(
            "layout border {} differs from the scene border {}",
            layout.halo_cells, settings.border_size
        )));
    }
    Ok((config, layout))
}

/// Counts of a baked tile.
#[derive(Clone, Debug, Default)]
pub struct TileStats {
    /// Polygons in the tile header (ground and off-mesh polygons).
    pub poly_count: u32,
    /// Polygons per area id 0 to 7 (the last slot holds the rest).
    pub polys_by_area: [u32; 8],
    /// Vertices.
    pub vertex_count: u32,
    /// Detail triangles.
    pub detail_tri_count: u32,
    /// Off-mesh connections.
    pub off_mesh_count: u32,
    /// DNAV bytes.
    pub bytes: usize,
}

/// One baked tile: the DNAV bytes and its counts.
#[derive(Clone, Debug)]
pub struct TileBlob {
    /// Tile coordinates.
    #[allow(
        dead_code,
        reason = "part of the adapter surface, read by tests of the contract"
    )]
    pub coord: TileCoord,
    /// DNAV bytes.
    pub bytes: Vec<u8>,
    /// Counts.
    pub stats: TileStats,
}

/// Reads the counts of DNAV tile bytes.
///
/// # Errors
/// Returns an error when the bytes do not parse.
pub fn tile_stats(bytes: &[u8]) -> Result<TileStats, NavError> {
    let (nav, _) = NavMesh::new_single(bytes.to_vec())?;
    let mut stats = TileStats {
        bytes: bytes.len(),
        ..TileStats::default()
    };
    if let Some(tile) = nav.tile(0) {
        let header = &tile.header;
        stats.poly_count = u32::try_from(header.poly_count).unwrap_or(0);
        stats.vertex_count = u32::try_from(header.vert_count).unwrap_or(0);
        stats.detail_tri_count = u32::try_from(header.detail_tri_count).unwrap_or(0);
        stats.off_mesh_count = u32::try_from(header.off_mesh_con_count).unwrap_or(0);
        for poly in &tile.polys {
            let slot = usize::from(poly.area()).min(7);
            stats.polys_by_area[slot] += 1;
        }
    }
    Ok(stats)
}

/// Summed horizontal area of the ground polygons of DNAV tile bytes, in square
/// yards: each polygon's shoelace area in the Recast xz plane. Off-mesh
/// connection polygons are skipped. Also returns the number of ground polygons.
///
/// # Errors
/// Returns an error when the bytes do not parse.
pub fn tile_area(bytes: &[u8]) -> Result<(f64, usize), NavError> {
    let (nav, _) = NavMesh::new_single(bytes.to_vec())?;
    let mut total = 0.0f64;
    let mut ground = 0usize;
    let Some(tile) = nav.tile(0) else {
        return Ok((total, ground));
    };
    for poly in &tile.polys {
        if poly.poly_type() == POLYTYPE_OFFMESH_CONNECTION {
            continue;
        }
        ground += 1;
        let count = usize::from(poly.vert_count);
        let mut twice = 0.0f64;
        for index in 0..count {
            let a = usize::from(poly.verts[index]) * 3;
            let b = usize::from(poly.verts[(index + 1) % count]) * 3;
            twice += f64::from(tile.verts[a]) * f64::from(tile.verts[b + 2])
                - f64::from(tile.verts[b]) * f64::from(tile.verts[a + 2]);
        }
        total += twice.abs() / 2.0;
    }
    Ok((total, ground))
}

/// Bakes one tile; `Ok(None)` when the tile has no polygon.
///
/// # Errors
/// Returns an error for invalid settings or a failed bake.
pub fn bake_tile<S: CollisionSource>(
    source: &S,
    grid: &MapGrid,
    settings: &Settings,
    coord: TileCoord,
    z_min: f32,
    z_max: f32,
) -> Result<Option<TileBlob>, NavError> {
    let (config, layout) = tile_layout(grid, settings, z_min, z_max)?;
    let bridge = Bridge { source, settings };
    let mut options = JobOptions::default();
    options.reports = false;
    let mut job = BakeJob::new(
        &bridge,
        &config,
        &layout,
        vec![BakeKey {
            x: coord.x,
            z: coord.y,
        }],
        options,
    )?;
    let mut result = None;
    loop {
        let progress = job.step(&mut Budget::unlimited())?;
        while let Some(output) = job.next_ready() {
            result = output.data;
        }
        if progress == Progress::Done {
            break;
        }
    }
    let Some(bytes) = result else {
        return Ok(None);
    };
    let stats = tile_stats(&bytes)?;
    Ok(Some(TileBlob {
        coord,
        bytes,
        stats,
    }))
}

/// Magic of the tile file header.
const TILE_FILE_MAGIC: [u8; 4] = *b"NSPK";
/// Size of the tile file header in bytes.
pub const TILE_HEADER_BYTES: usize = 32;

/// FNV-1a 64 hash of a byte string.
#[must_use]
pub fn fnv64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// Wraps DNAV bytes in the 32-byte tile file header: magic, version `u16`,
/// world `u16`, tile `x` and `y` `i32`, settings hash `u64`, ref width `u8`,
/// 3 reserved bytes, payload length `u32`. Little-endian.
#[must_use]
pub fn encode_tile_file(
    world_id: u32,
    coord: TileCoord,
    settings_hash: u64,
    dnav: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(TILE_HEADER_BYTES + dnav.len());
    out.extend_from_slice(&TILE_FILE_MAGIC);
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&u16::try_from(world_id).unwrap_or(0).to_le_bytes());
    out.extend_from_slice(&coord.x.to_le_bytes());
    out.extend_from_slice(&coord.y.to_le_bytes());
    out.extend_from_slice(&settings_hash.to_le_bytes());
    out.push(64);
    out.extend_from_slice(&[0, 0, 0]);
    out.extend_from_slice(&u32::try_from(dnav.len()).unwrap_or(u32::MAX).to_le_bytes());
    out.extend_from_slice(dnav);
    out
}

/// A tile file header and payload.
#[derive(Debug)]
pub struct TileFile {
    /// Tile coordinates.
    pub coord: TileCoord,
    /// Settings hash.
    pub settings_hash: u64,
    /// DNAV bytes.
    pub dnav: Vec<u8>,
}

/// Parses a tile file.
///
/// # Errors
/// Returns `BadTileHeader` for a wrong magic, version, ref width or length.
pub fn decode_tile_file(bytes: &[u8]) -> Result<TileFile, NavError> {
    if bytes.len() < TILE_HEADER_BYTES || bytes[0..4] != TILE_FILE_MAGIC {
        return Err(NavError::BadTileHeader("magic".to_string()));
    }
    let version = u16::from_le_bytes([bytes[4], bytes[5]]);
    if version != 1 || bytes[24] != 64 {
        return Err(NavError::BadTileHeader("version or ref width".to_string()));
    }
    let read_i32 =
        |at: usize| i32::from_le_bytes([bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]]);
    let mut hash_bytes = [0u8; 8];
    hash_bytes.copy_from_slice(&bytes[16..24]);
    let length = u32::from_le_bytes([bytes[28], bytes[29], bytes[30], bytes[31]]) as usize;
    if bytes.len() != TILE_HEADER_BYTES + length {
        return Err(NavError::BadTileHeader("length".to_string()));
    }
    Ok(TileFile {
        coord: TileCoord {
            x: read_i32(8),
            y: read_i32(12),
        },
        settings_hash: u64::from_le_bytes(hash_bytes),
        dnav: bytes[TILE_HEADER_BYTES..].to_vec(),
    })
}

/// A tile parsed and validated off the owner thread.
pub struct PreparedTile {
    inner: navmesh_rs::detour::PreparedTile,
    /// Tile coordinates from the file header.
    #[allow(dead_code, reason = "part of the adapter surface")]
    pub coord: TileCoord,
}

/// Query filter with the scene's flags and costs, plus an optional wait added
/// to every traversal of an off-mesh link (seconds times reference speed).
#[derive(Clone, Debug)]
pub struct SpikeFilter {
    /// Include flags.
    pub include_flags: u16,
    /// Exclude flags.
    pub exclude_flags: u16,
    /// Cost multiplier per area.
    pub area_cost: [f32; 64],
    /// Extra cost per off-mesh link traversal, in the cost unit.
    pub link_wait_cost: f32,
}

impl SpikeFilter {
    /// Builds a filter from a scene definition.
    #[must_use]
    pub fn from_def(def: &FilterDef, link_wait_cost: f32) -> Self {
        Self {
            include_flags: def.include_flags,
            exclude_flags: def.exclude_flags,
            area_cost: def.area_cost,
            link_wait_cost,
        }
    }

    /// A filter that passes every polygon at unit cost.
    #[must_use]
    pub fn permissive() -> Self {
        Self {
            include_flags: 0xffff,
            exclude_flags: 0,
            area_cost: [1.0; 64],
            link_wait_cost: 0.0,
        }
    }
}

fn distance3(a: &[f32; 3], b: &[f32; 3]) -> f32 {
    let (dx, dy, dz) = (b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    (dx * dx + dy * dy + dz * dz).sqrt()
}

impl QueryFilter for SpikeFilter {
    fn pass_filter(
        &self,
        _r: PolyRef,
        _tile: &navmesh_rs::detour::MeshTile,
        poly: &navmesh_rs::detour::Poly,
    ) -> bool {
        (poly.flags & self.include_flags) != 0 && (poly.flags & self.exclude_flags) == 0
    }

    fn cost(
        &self,
        pa: &[f32; 3],
        pb: &[f32; 3],
        _prev: Option<(
            PolyRef,
            &navmesh_rs::detour::MeshTile,
            &navmesh_rs::detour::Poly,
        )>,
        cur: (
            PolyRef,
            &navmesh_rs::detour::MeshTile,
            &navmesh_rs::detour::Poly,
        ),
        _next: Option<(
            PolyRef,
            &navmesh_rs::detour::MeshTile,
            &navmesh_rs::detour::Poly,
        )>,
    ) -> f32 {
        let base = distance3(pa, pb) * self.area_cost[usize::from(cur.2.area())];
        if cur.2.poly_type() == POLYTYPE_OFFMESH_CONNECTION {
            base + self.link_wait_cost
        } else {
            base
        }
    }
}

/// One map's navmesh with keyed slots.
pub struct NavWorld {
    nav: NavMesh,
    params: NavMeshParams,
    settings_hash: u64,
}

/// Maximum polygons one tile may hold (64-bit refs give 20 polygon bits).
const MAX_POLYS_PER_TILE: i32 = 1 << 20;

impl NavWorld {
    /// Empty navmesh for `grid`; `tiles_on_disk` are declared known.
    ///
    /// # Errors
    /// Returns an error when the layout is invalid.
    pub fn new(
        grid: &MapGrid,
        settings: &Settings,
        settings_hash: u64,
        tiles_on_disk: &[TileCoord],
    ) -> Result<Self, NavError> {
        let params = nav_params(grid, settings);
        let policy = SlotPolicy::Keyed {
            origin: [0, 0],
            width: u32::try_from(grid.tiles_x).unwrap_or(1),
            height: u32::try_from(grid.tiles_y).unwrap_or(1),
            max_layers: 1,
        };
        let mut nav = NavMesh::with_policy(&params, Limits::UNLIMITED, policy)?;
        for coord in tiles_on_disk {
            nav.mark_known(
                TileKey {
                    x: coord.x,
                    y: coord.y,
                },
                1,
            );
        }
        Ok(Self {
            nav,
            params,
            settings_hash,
        })
    }

    /// The underlying navmesh.
    #[must_use]
    pub fn nav(&self) -> &NavMesh {
        &self.nav
    }

    /// Parses the file header and validates the DNAV bytes. Needs no lock.
    ///
    /// # Errors
    /// Returns an error for a bad header, other settings or invalid bytes.
    pub fn prepare_tile(&self, file_bytes: &[u8]) -> Result<PreparedTile, NavError> {
        prepare_tile(&self.params, self.settings_hash, file_bytes)
    }

    /// Links a prepared tile in.
    ///
    /// # Errors
    /// Returns an error when the slot is taken or the tile lies outside the grid.
    pub fn commit(&mut self, tile: PreparedTile) -> Result<TileRef, NavError> {
        Ok(self.nav.commit(tile.inner)?)
    }

    /// Evicts a tile and keeps its refs valid for an identical reload.
    ///
    /// # Errors
    /// Returns an error when the tile is not resident.
    pub fn unload(&mut self, coord: TileCoord) -> Result<UnloadedTile, NavError> {
        let index = self
            .nav
            .tile_index_at(coord.x, coord.y, 0)
            .ok_or(NavError::Nav(navmesh_rs::Error::InvalidRef))?;
        let tile_ref = self.nav.tile_ref(index);
        Ok(self.nav.unload_tile(tile_ref)?)
    }

    /// Salt advances left for the slot of `coord`.
    #[must_use]
    pub fn salt_headroom(&self, coord: TileCoord) -> Option<u32> {
        self.nav.salt_headroom(
            TileKey {
                x: coord.x,
                y: coord.y,
            },
            0,
        )
    }

    /// Bytes held by resident tiles (tile bytes plus parsed arrays).
    #[must_use]
    pub fn resident_bytes(&self) -> usize {
        let mut total = 0usize;
        for index in 0..self.params.max_tiles {
            let Some(tile) = usize::try_from(index).ok().and_then(|i| self.nav.tile(i)) else {
                continue;
            };
            if tile.polys.is_empty() {
                continue;
            }
            total += std::mem::size_of_val(tile)
                + tile.data.len()
                + tile.verts.len() * 4
                + tile.polys.len() * std::mem::size_of::<navmesh_rs::detour::Poly>()
                + tile.links.len() * std::mem::size_of::<navmesh_rs::detour::Link>()
                + tile.detail_meshes.len() * std::mem::size_of::<navmesh_rs::detour::PolyDetail>()
                + tile.detail_verts.len() * 4
                + tile.detail_tris.len()
                + tile.bv_tree.len() * std::mem::size_of::<navmesh_rs::detour::BvNode>()
                + tile.off_mesh_cons.len()
                    * std::mem::size_of::<navmesh_rs::detour::OffMeshConnection>();
        }
        total
    }

    /// Creates a query object with `max_nodes` search nodes (at most 65,535).
    ///
    /// # Errors
    /// Returns an error for an invalid node count.
    pub fn query(&self, max_nodes: usize) -> Result<NavQuery<'_>, NavError> {
        Ok(NavQuery {
            inner: NavMeshQuery::new(&self.nav, max_nodes)?,
            world: self,
        })
    }
}

/// Builds the navmesh parameters of a map: origin in the Recast frame, tile
/// extent from the settings, one slot per tile.
fn nav_params(grid: &MapGrid, settings: &Settings) -> NavMeshParams {
    #[allow(clippy::cast_precision_loss)]
    let extent = settings.cells_per_tile_side as f32 * settings.cell_size;
    NavMeshParams {
        orig: [grid.origin_y, 0.0, grid.origin_x],
        tile_width: extent,
        tile_height: extent,
        max_tiles: grid.tiles_x * grid.tiles_y,
        max_polys: MAX_POLYS_PER_TILE,
    }
}

/// Parses a tile file header and validates the bytes (any thread).
///
/// # Errors
/// Returns an error for a bad header, other settings or invalid bytes.
pub fn prepare_tile(
    params: &NavMeshParams,
    settings_hash: u64,
    file_bytes: &[u8],
) -> Result<PreparedTile, NavError> {
    let file = decode_tile_file(file_bytes)?;
    if file.settings_hash != settings_hash {
        return Err(NavError::SettingsMismatch);
    }
    let inner = navmesh_rs::detour::prepare_tile(params, Limits::UNLIMITED, file.dnav)?;
    Ok(PreparedTile {
        inner,
        coord: file.coord,
    })
}

/// Result of a snap.
#[derive(Clone, Copy, Debug)]
pub struct Snap {
    /// Polygon ref.
    pub poly: PolyRef,
    /// Snapped point in F.
    pub point: WorldPoint,
    /// Distance moved, yards.
    #[allow(dead_code, reason = "part of the adapter surface")]
    pub moved: f32,
}

/// Outcome of a snap.
#[derive(Clone, Debug)]
pub enum SnapOutcome {
    /// A polygon was found.
    Found(Snap),
    /// No polygon, and the point lies in a known column that is not loaded.
    NeedTile(TileCoord),
    /// No polygon within the box.
    NotFound,
}

/// A straight-path corner.
#[derive(Clone, Copy, Debug)]
pub struct PathCorner {
    /// Position in F.
    pub point: WorldPoint,
    /// Area of the polygon entered at this corner (the last polygon at the end).
    pub enters_area: u8,
    /// `STRAIGHTPATH_*` flags.
    #[allow(dead_code, reason = "part of the adapter surface")]
    pub flags: u8,
}

/// Status of a path search.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PathStatus {
    /// The end polygon was reached.
    Complete,
    /// The search stopped short.
    Incomplete,
    /// The search touched these known but unloaded tiles.
    NeedTiles(Vec<TileCoord>),
}

/// Result of a path search.
#[derive(Clone, Debug)]
pub struct PathResult {
    /// Status.
    pub status: PathStatus,
    /// The search ran out of nodes.
    pub out_of_nodes: bool,
    /// The corridor did not fit the polygon buffer.
    pub buffer_too_small: bool,
    /// Corridor polygons.
    pub polys: Vec<PolyRef>,
    /// Straight-path corners.
    pub corners: Vec<PathCorner>,
    /// Straight-path length, yards.
    pub length: f32,
    /// Cost of the corridor under the filter.
    pub cost: f32,
    /// Areas of the corridor polygons, ascending, without repeats.
    pub areas_visited: Vec<u8>,
    /// User id of the first off-mesh link on the corridor.
    pub uses_link: Option<u32>,
    /// Tile columns the corridor crosses, ascending.
    pub tiles_crossed: Vec<TileCoord>,
}

/// Room for the polygon corridor.
pub const MAX_PATH_POLYS: usize = 4096;
/// Room for the straight path.
pub const MAX_CORNERS: usize = 4096;

/// A query over one `NavWorld`.
pub struct NavQuery<'w> {
    inner: NavMeshQuery<'w>,
    world: &'w NavWorld,
}

impl NavQuery<'_> {
    /// Nearest polygon within the box `(horizontal, vertical, horizontal)`.
    ///
    /// # Errors
    /// Returns an error for non-finite input.
    pub fn snap(
        &self,
        point: WorldPoint,
        half_horizontal: f32,
        half_vertical: f32,
        filter: &SpikeFilter,
    ) -> Result<SnapOutcome, NavError> {
        let center = point.to_recast();
        let half = [half_horizontal, half_vertical, half_horizontal];
        let (poly, nearest, _over) = self.inner.find_nearest_poly(&center, &half, filter)?;
        if poly == 0 {
            let column = self.world.nav.unloaded_column_at(&center);
            return Ok(match column {
                Some(key) => SnapOutcome::NeedTile(TileCoord { x: key.x, y: key.y }),
                None => SnapOutcome::NotFound,
            });
        }
        let snapped = WorldPoint::from_recast(nearest);
        let moved = distance3(&center, &nearest);
        Ok(SnapOutcome::Found(Snap {
            poly,
            point: snapped,
            moved,
        }))
    }

    /// Finds the corridor and the straight path between two snaps.
    ///
    /// # Errors
    /// Returns an error for invalid refs or non-finite input.
    pub fn path(
        &mut self,
        from: &Snap,
        to: &Snap,
        filter: &SpikeFilter,
    ) -> Result<PathResult, NavError> {
        let mut polys = Vec::new();
        let start = from.point.to_recast();
        let end = to.point.to_recast();
        let (status, frontier) = self.inner.find_path_report(
            from.poly,
            to.poly,
            &start,
            &end,
            filter,
            &mut polys,
            MAX_PATH_POLYS,
        )?;
        let partial = status.has_detail(navmesh_rs::detour::Status::PARTIAL_RESULT);
        let kind = if !partial {
            PathStatus::Complete
        } else if frontier.is_empty() {
            PathStatus::Incomplete
        } else {
            PathStatus::NeedTiles(
                frontier
                    .iter()
                    .map(|key| TileCoord { x: key.x, y: key.y })
                    .collect(),
            )
        };
        let mut result = PathResult {
            status: kind,
            out_of_nodes: status.has_detail(navmesh_rs::detour::Status::OUT_OF_NODES),
            buffer_too_small: status.has_detail(navmesh_rs::detour::Status::BUFFER_TOO_SMALL),
            polys: Vec::new(),
            corners: Vec::new(),
            length: 0.0,
            cost: 0.0,
            areas_visited: Vec::new(),
            uses_link: None,
            tiles_crossed: Vec::new(),
        };
        if polys.is_empty() {
            return Ok(result);
        }
        result.polys.clone_from(&polys);
        self.fill_corridor(&mut result, &polys, &start, &end, filter)?;
        Ok(result)
    }

    /// Fills the corridor-derived fields of a result.
    fn fill_corridor(
        &self,
        result: &mut PathResult,
        polys: &[PolyRef],
        start: &[f32; 3],
        end: &[f32; 3],
        filter: &SpikeFilter,
    ) -> Result<(), NavError> {
        let nav = &self.world.nav;
        let mut areas = BTreeSet::new();
        let mut tiles = BTreeSet::new();
        for &poly_ref in polys {
            let (tile, poly) = nav.tile_and_poly_by_ref(poly_ref)?;
            areas.insert(poly.area());
            tiles.insert(TileCoord {
                x: tile.header.x,
                y: tile.header.y,
            });
            if poly.poly_type() == POLYTYPE_OFFMESH_CONNECTION && result.uses_link.is_none() {
                result.uses_link = nav
                    .off_mesh_connection_by_ref(poly_ref)
                    .map(|link| link.user_id);
            }
        }
        result.areas_visited = areas.into_iter().collect();
        result.tiles_crossed = tiles.into_iter().collect();
        let mut raw = Vec::new();
        self.inner.find_straight_path(
            start,
            end,
            polys,
            &mut raw,
            MAX_CORNERS,
            STRAIGHTPATH_AREA_CROSSINGS,
        )?;
        let last_area = nav.poly_area(polys[polys.len() - 1])?;
        for corner in &raw {
            let area = if corner.r#ref == 0 {
                last_area
            } else {
                nav.poly_area(corner.r#ref)?
            };
            result.corners.push(PathCorner {
                point: WorldPoint::from_recast(corner.pos),
                enters_area: area,
                flags: corner.flags,
            });
        }
        for pair in raw.windows(2) {
            result.length += distance3(&pair[0].pos, &pair[1].pos);
        }
        result.cost = self.corridor_cost(polys, start, end, filter)?;
        Ok(())
    }

    /// Cost of a corridor as the A* search charges it: node positions are the
    /// portal midpoints, the first is the start, and the last leg ends at `end`.
    fn corridor_cost(
        &self,
        polys: &[PolyRef],
        start: &[f32; 3],
        end: &[f32; 3],
        filter: &SpikeFilter,
    ) -> Result<f32, NavError> {
        let nav = &self.world.nav;
        let mut positions = vec![*start];
        for pair in polys.windows(2) {
            let (left, right) = self.inner.portal_points(pair[0], pair[1])?;
            positions.push([
                (left[0] + right[0]) * 0.5,
                (left[1] + right[1]) * 0.5,
                (left[2] + right[2]) * 0.5,
            ]);
        }
        let mut total = 0.0f32;
        for index in 0..polys.len() {
            let (cur_tile, cur_poly) = nav.tile_and_poly_by_ref(polys[index])?;
            let current = (polys[index], cur_tile, cur_poly);
            let previous = match index.checked_sub(1) {
                Some(prior) => {
                    let (tile, poly) = nav.tile_and_poly_by_ref(polys[prior])?;
                    Some((polys[prior], tile, poly))
                }
                None => None,
            };
            let next = match polys.get(index + 1) {
                Some(&next_ref) => {
                    let (tile, poly) = nav.tile_and_poly_by_ref(next_ref)?;
                    Some((next_ref, tile, poly))
                }
                None => None,
            };
            let to = positions.get(index + 1).unwrap_or(end);
            total += filter.cost(&positions[index], to, previous, current, next);
        }
        Ok(total)
    }

    /// Area of the nearest polygon whose closest point lies inside the box, or
    /// `None`. Detour returns the nearest polygon whose bounds overlap the box
    /// even when its closest point is outside it; that counts as no polygon here.
    ///
    /// # Errors
    /// Returns an error for non-finite input.
    pub fn nearest_area(
        &self,
        point: WorldPoint,
        half_horizontal: f32,
        half_vertical: f32,
    ) -> Result<Option<u8>, NavError> {
        let filter = SpikeFilter::permissive();
        let center = point.to_recast();
        let half = [half_horizontal, half_vertical, half_horizontal];
        let (poly, nearest, _) = self.inner.find_nearest_poly(&center, &half, &filter)?;
        if poly == 0 {
            return Ok(None);
        }
        let inside = (nearest[0] - center[0]).abs() <= half[0]
            && (nearest[1] - center[1]).abs() <= half[1]
            && (nearest[2] - center[2]).abs() <= half[2];
        if !inside {
            return Ok(None);
        }
        Ok(Some(self.world.nav.poly_area(poly)?))
    }

    /// Every walkable level over `(x, y)` within `range` of `z_center`:
    /// `(height, area)` pairs, ascending by height.
    ///
    /// # Errors
    /// Returns an error for non-finite input.
    pub fn levels_at(
        &self,
        x: f32,
        y: f32,
        z_center: f32,
        range: f32,
    ) -> Result<Vec<(f32, u8)>, NavError> {
        let center = [y, z_center, x];
        let half = [0.01, range, 0.01];
        let mut found = Vec::new();
        let mut failure = None;
        self.inner.query_polygons_with(
            &center,
            &half,
            &SpikeFilter::permissive(),
            &mut |_tile, _index, poly_ref| match self.inner.closest_point_on_poly(poly_ref, &center)
            {
                Ok((closest, over)) => {
                    if over {
                        let area = self.world.nav.poly_area(poly_ref).unwrap_or(0);
                        found.push((closest[1], area));
                    }
                }
                Err(error) => failure = Some(error),
            },
        )?;
        if let Some(error) = failure {
            return Err(NavError::Nav(error));
        }
        found.sort_by(|a, b| a.0.total_cmp(&b.0));
        Ok(found)
    }

    /// Navmesh height at `(x, y)` on the level closest to `z_hint`, within
    /// `range`; `None` when no polygon lies over the point.
    ///
    /// # Errors
    /// Returns an error for non-finite input.
    pub fn height_at(
        &self,
        x: f32,
        y: f32,
        z_hint: f32,
        range: f32,
    ) -> Result<Option<f32>, NavError> {
        let levels = self.levels_at(x, y, z_hint, range)?;
        let best = levels
            .iter()
            .map(|level| level.0)
            .min_by(|a, b| (a - z_hint).abs().total_cmp(&(b - z_hint).abs()));
        Ok(best)
    }
}

/// Compile-time check that a type is `Send + Sync`.
pub fn assert_send_sync<T: Send + Sync>() {}

impl NavQuery<'_> {
    /// Whether a corridor polygon passes within `radius` horizontally and
    /// `z_tolerance` vertically of `point`: the closest point of the polygon to
    /// `point` (detail-mesh height) must lie inside that box.
    ///
    /// # Errors
    /// Returns an error for an invalid ref.
    pub fn corridor_touches(
        &self,
        polys: &[PolyRef],
        point: WorldPoint,
        radius: f32,
        z_tolerance: f32,
    ) -> Result<bool, NavError> {
        let target = point.to_recast();
        for &poly_ref in polys {
            let (closest, _over) = self.inner.closest_point_on_poly(poly_ref, &target)?;
            let dx = closest[0] - target[0];
            let dz = closest[2] - target[2];
            let near = (dx * dx + dz * dz).sqrt() <= radius;
            if near && (closest[1] - target[1]).abs() <= z_tolerance {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

/// A polygon seen by `polygons_near`: its area and its vertex bounds in F.
#[derive(Clone, Copy, Debug)]
pub struct PolygonInfo {
    /// Area id.
    pub area: u8,
    /// Polygon type (0 ground, 1 off-mesh).
    pub kind: u8,
    /// Lowest vertex height.
    pub z_min: f32,
    /// Highest vertex height.
    pub z_max: f32,
    /// Vertex count.
    pub vertices: u8,
    /// Centroid in F.
    pub center: WorldPoint,
}

impl NavQuery<'_> {
    /// Lists the polygons whose bounds overlap a box (diagnostics).
    ///
    /// # Errors
    /// Returns an error for non-finite input.
    pub fn polygons_near(
        &self,
        center: WorldPoint,
        half_horizontal: f32,
        half_vertical: f32,
    ) -> Result<Vec<PolygonInfo>, NavError> {
        let c = center.to_recast();
        let half = [half_horizontal, half_vertical, half_horizontal];
        let mut found = Vec::new();
        self.inner.query_polygons_with(
            &c,
            &half,
            &SpikeFilter::permissive(),
            &mut |tile, index, _poly_ref| {
                let poly = &tile.polys[index];
                let mut z_min = f32::INFINITY;
                let mut z_max = f32::NEG_INFINITY;
                let mut sum = [0.0f32; 3];
                for &vertex in &poly.verts[..usize::from(poly.vert_count)] {
                    let base = usize::from(vertex) * 3;
                    let v = &tile.verts[base..base + 3];
                    z_min = z_min.min(v[1]);
                    z_max = z_max.max(v[1]);
                    sum[0] += v[0];
                    sum[1] += v[1];
                    sum[2] += v[2];
                }
                let n = f32::from(poly.vert_count.max(1));
                found.push(PolygonInfo {
                    area: poly.area(),
                    kind: poly.poly_type(),
                    z_min,
                    z_max,
                    vertices: poly.vert_count,
                    center: WorldPoint::from_recast([sum[0] / n, sum[1] / n, sum[2] / n]),
                });
            },
        )?;
        Ok(found)
    }
}

impl NavQuery<'_> {
    /// Lowest vertex height over the polygons of a corridor, in yards.
    ///
    /// # Errors
    /// Returns an error for an invalid ref.
    pub fn corridor_lowest(&self, polys: &[PolyRef]) -> Result<f32, NavError> {
        let mut lowest = f32::INFINITY;
        for &poly_ref in polys {
            let (tile, poly) = self.world.nav.tile_and_poly_by_ref(poly_ref)?;
            for &vertex in &poly.verts[..usize::from(poly.vert_count)] {
                lowest = lowest.min(tile.verts[usize::from(vertex) * 3 + 1]);
            }
        }
        Ok(lowest)
    }
}

impl NavQuery<'_> {}

/// Result of a corridor-only search (no straight path, no cost).
#[derive(Clone, Debug)]
pub struct CorridorResult {
    /// True when the corridor reaches the end polygon.
    pub complete: bool,
    /// True when the node limit stopped the search.
    pub out_of_nodes: bool,
    /// True when the 4,096 polygon buffer was too small.
    pub buffer_too_small: bool,
    /// Number of polygons in the corridor.
    pub poly_count: usize,
    /// The corridor polygons.
    pub polys: Vec<PolyRef>,
}

impl NavQuery<'_> {
    /// Runs only the A* search between two snapped points.
    ///
    /// # Errors
    /// Returns an error when the search rejects its input.
    pub fn corridor(
        &mut self,
        from: &Snap,
        to: &Snap,
        filter: &SpikeFilter,
    ) -> Result<CorridorResult, NavError> {
        let mut polys = Vec::new();
        let (status, _frontier) = self.inner.find_path_report(
            from.poly,
            to.poly,
            &from.point.to_recast(),
            &to.point.to_recast(),
            filter,
            &mut polys,
            MAX_PATH_POLYS,
        )?;
        Ok(CorridorResult {
            complete: !status.has_detail(navmesh_rs::detour::Status::PARTIAL_RESULT),
            out_of_nodes: status.has_detail(navmesh_rs::detour::Status::OUT_OF_NODES),
            buffer_too_small: status.has_detail(navmesh_rs::detour::Status::BUFFER_TOO_SMALL),
            poly_count: polys.len(),
            polys,
        })
    }

    /// Runs only the funnel pass over a corridor and returns the corner count.
    /// With `crossings` the pass also reports the corners where the area changes
    /// (`STRAIGHTPATH_AREA_CROSSINGS`); without it only the plain corners.
    ///
    /// # Errors
    /// Returns an error when the corridor is invalid.
    pub fn corner_count(
        &self,
        polys: &[PolyRef],
        from: &Snap,
        to: &Snap,
        crossings: bool,
    ) -> Result<usize, NavError> {
        let flags = if crossings {
            STRAIGHTPATH_AREA_CROSSINGS
        } else {
            0
        };
        let mut raw = Vec::new();
        self.inner.find_straight_path(
            &from.point.to_recast(),
            &to.point.to_recast(),
            polys,
            &mut raw,
            MAX_CORNERS,
            flags,
        )?;
        Ok(raw.len())
    }

    /// Runs the funnel pass and returns the corner count and the 3D length of
    /// the corner polyline, with or without the area-crossing corners.
    ///
    /// # Errors
    /// Returns an error when the corridor is invalid.
    pub fn straight_length(
        &self,
        polys: &[PolyRef],
        from: &Snap,
        to: &Snap,
        crossings: bool,
    ) -> Result<(usize, f32), NavError> {
        let flags = if crossings {
            STRAIGHTPATH_AREA_CROSSINGS
        } else {
            0
        };
        let mut raw = Vec::new();
        self.inner.find_straight_path(
            &from.point.to_recast(),
            &to.point.to_recast(),
            polys,
            &mut raw,
            MAX_CORNERS,
            flags,
        )?;
        let mut length = 0.0f32;
        for pair in raw.windows(2) {
            length += distance3(&pair[0].pos, &pair[1].pos);
        }
        Ok((raw.len(), length))
    }
}
