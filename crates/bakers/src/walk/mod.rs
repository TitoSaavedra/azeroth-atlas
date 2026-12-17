//! The `WWLK` v1 walkability overlay: the pure encoder (writer side of contract C3), a Rust decoder of the header
//! and the raster for the tests and the check, and the Rust-written golden fixture the engine reader tests against.
//!
//! One file covers one ADT. It holds a 512 by 512 raster of classes on the DEM texel grid, the surfaces mesh of the
//! walkable triangles that the raster cannot show (bridges, floors, tunnels, docks, lifts), the off-mesh links whose
//! end `a` lies in the ADT, and the source rows that give the engine the display height of each surface triangle.
//! Every stored coordinate comes from frame F: `south` and `east` offsets from the north-west corner of the ADT and a
//! height in yards; no engine-frame value is stored.
//!
//! Modules:
//! - `raster`: the C1 side of the texel rule ([`TexelGrid`]), the class of each texel and the run-length coding;
//! - `golden`: the synthetic input of the golden fixture and its JSON form.

pub mod golden;
mod raster;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap};

use navmesh::{AdtKey, AdtProbe, NavSettings, OffMeshLink, SurfaceArea, TILE_YD};
use thiserror::Error;

use crate::collision::{LiquidSource, PlacementKind, PlacementRow, TileCollision, TriangleSource};

pub use raster::TexelGrid;

use raster::{build_raster, decode_runs, encode_runs, is_water};

/// Version of `WWLK`.
pub const WWLK_VERSION: u16 = 1;

/// Bytes of the fixed header.
pub const WWLK_HEADER_BYTES: usize = 64;

/// Texels along one side of the raster.
pub(crate) const RASTER_SIDE: usize = 512;

/// Texels of the raster.
pub(crate) const RASTER_TEXELS: usize = RASTER_SIDE * RASTER_SIDE;

/// Side of one texel in yards.
pub(crate) const TEXEL_YD: f64 = TILE_YD / 512.0;

/// Source index of a triangle that has no placement by nature (terrain or an ADT liquid surface).
pub const SOURCE_NONE: u32 = 0xFFFF_FFFF;

/// Source index of a triangle whose source was not found.
pub const SOURCE_MISS: u32 = 0xFFFF_FFFE;

/// Group of a source row of an M2.
pub const GROUP_NONE: u16 = 0xFFFF;

/// How far outside the ADT a vertex may lie and still be clamped to its edge, in yards.
const RANGE_SLACK_YD: f64 = 0.01;

/// Bytes of one surface vertex.
const VERTEX_BYTES: usize = 8;

/// Bytes of one link record.
const LINK_BYTES: usize = 32;

/// Bytes of one source row.
const ROW_BYTES: usize = 24;

/// Inputs of one overlay file.
#[derive(Debug, Clone, Copy)]
pub struct WalkInput<'a> {
    /// The map id.
    pub map_id: u32,
    /// The ADT the file covers.
    pub adt: AdtKey,
    /// The world cell the ADT is placed in (addressing only).
    pub world_cell: (u16, u16),
    /// The collision gather of the ADT and its halo.
    pub tc: &'a TileCollision,
    /// The probe of the baked ADT; `None` for an `empty` ADT.
    pub probe: Option<&'a AdtProbe>,
    /// The off-mesh links of the map; those whose end `a` lies in the ADT are written.
    pub links: &'a [OffMeshLink],
    /// The SHA-256 of the `WNAV` file the overlay derives from; `None` for an `empty` ADT.
    pub wnav_sha256: Option<[u8; 32]>,
    /// The bake settings.
    pub settings: &'a NavSettings,
}

/// Counts the bake report needs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WalkStats {
    /// Surface vertices whose height is the detail height because no source lay under them within the climb.
    pub surface_vertices_unsnapped: u32,
    /// Surface triangles with no C1 triangle and no liquid surface under the centroid within the climb.
    pub surface_source_misses: u32,
    /// Triangles of the surfaces mesh.
    pub surface_triangles: u32,
    /// Source rows written.
    pub source_rows: u32,
    /// Detail triangles with a water area whose centroid lies more than the climb below the C1 terrain.
    pub water_under_terrain: u32,
}

/// Encoded bytes and their counts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalkOutput {
    /// The `WWLK` file.
    pub bytes: Vec<u8>,
    /// The counts of the bake report.
    pub stats: WalkStats,
}

/// Error of the encoder and the decoder.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum WalkError {
    /// The C1 data is inconsistent, or a count does not fit its field.
    #[error("inconsistent walk input: {0}")]
    Input(String),
    /// A vertex lies outside the ADT by more than 0.01 yards.
    #[error("surface vertex {vertex} lies outside the ADT")]
    Range {
        /// The index the vertex would have had.
        vertex: u32,
    },
    /// The file does not start with `WWLK`.
    #[error("the file does not start with WWLK")]
    BadMagic,
    /// The file has another version.
    #[error("unsupported WWLK version {0}")]
    UnsupportedVersion(u16),
    /// The file ends before a field or section.
    #[error("the WWLK file is truncated")]
    Truncated,
    /// A field or section breaks the layout.
    #[error("bad WWLK layout: {0}")]
    BadLayout(&'static str),
}

/// The fixed header of a `WWLK` file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WwlkHeader {
    /// Format version.
    pub version: u16,
    /// Header size in bytes, 64.
    pub header_size: u16,
    /// The map id.
    pub map_id: u32,
    /// ADT column.
    pub ax: u8,
    /// ADT row.
    pub ay: u8,
    /// World cell column.
    pub wx: u16,
    /// World cell row.
    pub wy: u16,
    /// Raster side, 512.
    pub raster_side: u16,
    /// First 8 bytes of the SHA-256 of the `WNAV` file; zeros for an `empty` ADT.
    pub wnav_sha8: [u8; 8],
    /// Bytes of the raster section.
    pub raster_bytes: u32,
    /// Surface vertices.
    pub vertex_count: u32,
    /// Surface triangles.
    pub triangle_count: u32,
    /// Links.
    pub link_count: u32,
    /// Source rows.
    pub source_row_count: u32,
    /// The bias subtracted from every stored height.
    pub surface_bias_yd: f32,
    /// Lowest vertex height of the surfaces mesh, 0 when empty.
    pub z_min: f32,
    /// Highest vertex height of the surfaces mesh, 0 when empty.
    pub z_max: f32,
    /// Flags, 0.
    pub flags: u32,
}

/// One link record of a decoded file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WalkLink {
    /// Southern offset of end `a` from the ADT corner.
    pub a_south: f32,
    /// Eastern offset of end `a`.
    pub a_east: f32,
    /// Height of end `a`.
    pub a_z: f32,
    /// Southern offset of end `b`.
    pub b_south: f32,
    /// Eastern offset of end `b`.
    pub b_east: f32,
    /// Height of end `b`.
    pub b_z: f32,
    /// The link id.
    pub link_id: u32,
    /// Area of the link, 6.
    pub area: u8,
    /// Whether the link can be taken both ways.
    pub bidirectional: bool,
}

/// One source row of a decoded file.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WalkSourceRow {
    /// 1 WMO face, 2 WMO doodad, 3 M2.
    pub kind: u8,
    /// WMO group index, `0xFFFF` for an M2.
    pub group: u16,
    /// Unique id of the placement.
    pub unique_id: u32,
    /// `FileDataID` of the model.
    pub file_id: u32,
    /// Stored up coordinate of the placement.
    pub position_z: f32,
    /// Highest stored bound of the placement, NaN when absent.
    pub bounds_max_z: f32,
    /// Larger horizontal side of the stored bounds, NaN when absent.
    pub extent_yd: f32,
}

/// Every section of a decoded file.
#[derive(Debug, Clone, PartialEq)]
pub struct WwlkFile {
    /// The header.
    pub header: WwlkHeader,
    /// Raster runs `(length, class)`.
    pub runs: Vec<(u16, u8)>,
    /// Surface vertices `(east, south, z)` as stored.
    pub vertices: Vec<(u16, u16, f32)>,
    /// Surface triangles as vertex indices.
    pub indices: Vec<[u32; 3]>,
    /// One area id per triangle.
    pub areas: Vec<u8>,
    /// One source row index per triangle, or `SOURCE_NONE` or `SOURCE_MISS`.
    pub sources: Vec<u32>,
    /// The links.
    pub links: Vec<WalkLink>,
    /// The source rows.
    pub rows: Vec<WalkSourceRow>,
}

/// A reader over a byte slice that reports a short slice as `Truncated`.
struct Cursor<'a> {
    /// The bytes.
    bytes: &'a [u8],
    /// The next byte to read.
    at: usize,
}

impl<'a> Cursor<'a> {
    /// Takes the next `count` bytes.
    ///
    /// # Arguments
    ///
    /// * `count` - How many bytes to take.
    ///
    /// # Returns
    ///
    /// The bytes.
    ///
    /// # Errors
    ///
    /// `WalkError::Truncated` when fewer remain.
    fn take(&mut self, count: usize) -> Result<&'a [u8], WalkError> {
        let end = self.at.checked_add(count).ok_or(WalkError::Truncated)?;
        let slice = self.bytes.get(self.at..end).ok_or(WalkError::Truncated)?;
        self.at = end;
        Ok(slice)
    }

    /// Reads one byte.
    ///
    /// # Errors
    ///
    /// `WalkError::Truncated` at the end.
    fn u8(&mut self) -> Result<u8, WalkError> {
        Ok(self.take(1)?[0])
    }

    /// Reads a little-endian `u16`.
    ///
    /// # Errors
    ///
    /// `WalkError::Truncated` at the end.
    fn u16(&mut self) -> Result<u16, WalkError> {
        let bytes = self.take(2)?;
        Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
    }

    /// Reads a little-endian `u32`.
    ///
    /// # Errors
    ///
    /// `WalkError::Truncated` at the end.
    fn u32(&mut self) -> Result<u32, WalkError> {
        let bytes = self.take(4)?;
        Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
    }

    /// Reads a little-endian `f32`.
    ///
    /// # Errors
    ///
    /// `WalkError::Truncated` at the end.
    fn f32(&mut self) -> Result<f32, WalkError> {
        Ok(f32::from_bits(self.u32()?))
    }
}

/// Reads and checks the fixed header.
///
/// # Arguments
///
/// * `bytes` - The file.
///
/// # Returns
///
/// The header.
///
/// # Errors
///
/// `WalkError::Truncated` for fewer than 64 bytes, `BadMagic`, `UnsupportedVersion`, and `BadLayout` for a header
/// size other than 64, a raster side other than 512 or non-zero flags.
pub fn read_wwlk_header(bytes: &[u8]) -> Result<WwlkHeader, WalkError> {
    if bytes.len() < WWLK_HEADER_BYTES {
        return Err(WalkError::Truncated);
    }
    let mut cursor = Cursor { bytes, at: 0 };
    if cursor.take(4)? != b"WWLK" {
        return Err(WalkError::BadMagic);
    }
    let version = cursor.u16()?;
    if version != WWLK_VERSION {
        return Err(WalkError::UnsupportedVersion(version));
    }
    let header_size = cursor.u16()?;
    let map_id = cursor.u32()?;
    let (ax, ay) = (cursor.u8()?, cursor.u8()?);
    let (wx, wy) = (cursor.u16()?, cursor.u16()?);
    let raster_side = cursor.u16()?;
    let mut wnav_sha8 = [0u8; 8];
    wnav_sha8.copy_from_slice(cursor.take(8)?);
    let header = WwlkHeader {
        version,
        header_size,
        map_id,
        ax,
        ay,
        wx,
        wy,
        raster_side,
        wnav_sha8,
        raster_bytes: cursor.u32()?,
        vertex_count: cursor.u32()?,
        triangle_count: cursor.u32()?,
        link_count: cursor.u32()?,
        source_row_count: cursor.u32()?,
        surface_bias_yd: cursor.f32()?,
        z_min: cursor.f32()?,
        z_max: cursor.f32()?,
        flags: cursor.u32()?,
    };
    if usize::from(header.header_size) != WWLK_HEADER_BYTES {
        return Err(WalkError::BadLayout("the header size is not 64"));
    }
    if usize::from(header.raster_side) != RASTER_SIDE {
        return Err(WalkError::BadLayout("the raster side is not 512"));
    }
    if header.flags != 0 {
        return Err(WalkError::BadLayout("the flags are not zero"));
    }
    Ok(header)
}

/// Decodes the raster section.
///
/// # Arguments
///
/// * `bytes` - The file.
///
/// # Returns
///
/// The 262,144 classes, row-major, row 0 in the north and column 0 in the west.
///
/// # Errors
///
/// The errors of [`read_wwlk_header`]; `WalkError::Truncated` when the raster section runs past the file; and
/// `WalkError::BadLayout` for a zero run length, a reserved class, or run lengths that do not sum to 262,144.
pub fn decode_wwlk_raster(bytes: &[u8]) -> Result<Vec<u8>, WalkError> {
    let header = read_wwlk_header(bytes)?;
    let length = usize::try_from(header.raster_bytes).map_err(|_| WalkError::Truncated)?;
    let end = WWLK_HEADER_BYTES
        .checked_add(length)
        .ok_or(WalkError::Truncated)?;
    let section = bytes
        .get(WWLK_HEADER_BYTES..end)
        .ok_or(WalkError::Truncated)?;
    decode_runs(section)
}

/// Decodes every section of a file.
///
/// # Arguments
///
/// * `bytes` - The file.
///
/// # Returns
///
/// The header and the sections.
///
/// # Errors
///
/// The errors of [`decode_wwlk_raster`]; `WalkError::Truncated` for a section that runs past the file; and
/// `WalkError::BadLayout` for bytes after the last section.
pub fn decode_wwlk(bytes: &[u8]) -> Result<WwlkFile, WalkError> {
    let header = read_wwlk_header(bytes)?;
    decode_wwlk_raster(bytes)?;
    let mut cursor = Cursor {
        bytes,
        at: WWLK_HEADER_BYTES,
    };
    let raster_bytes = usize::try_from(header.raster_bytes).map_err(|_| WalkError::Truncated)?;
    let mut runs = Vec::new();
    let mut section = Cursor {
        bytes: cursor.take(raster_bytes)?,
        at: 0,
    };
    while section.at < raster_bytes {
        let length = section.u16()?;
        let class = section.u8()?;
        section.u8()?;
        runs.push((length, class));
    }
    let count = |value: u32| usize::try_from(value).map_err(|_| WalkError::Truncated);
    let mut vertices = Vec::new();
    for _ in 0..count(header.vertex_count)? {
        vertices.push((cursor.u16()?, cursor.u16()?, cursor.f32()?));
    }
    let triangles = count(header.triangle_count)?;
    let mut indices = Vec::new();
    for _ in 0..triangles {
        indices.push([cursor.u32()?, cursor.u32()?, cursor.u32()?]);
    }
    let areas = cursor.take(triangles)?.to_vec();
    cursor.take(padding(triangles))?;
    let mut sources = Vec::new();
    for _ in 0..triangles {
        sources.push(cursor.u32()?);
    }
    let mut links = Vec::new();
    for _ in 0..count(header.link_count)? {
        links.push(WalkLink {
            a_south: cursor.f32()?,
            a_east: cursor.f32()?,
            a_z: cursor.f32()?,
            b_south: cursor.f32()?,
            b_east: cursor.f32()?,
            b_z: cursor.f32()?,
            link_id: cursor.u32()?,
            area: cursor.u8()?,
            bidirectional: {
                let flag = cursor.u8()? != 0;
                cursor.u16()?;
                flag
            },
        });
    }
    let mut rows = Vec::new();
    for _ in 0..count(header.source_row_count)? {
        let kind = cursor.u8()?;
        cursor.u8()?;
        rows.push(WalkSourceRow {
            kind,
            group: cursor.u16()?,
            unique_id: cursor.u32()?,
            file_id: cursor.u32()?,
            position_z: cursor.f32()?,
            bounds_max_z: cursor.f32()?,
            extent_yd: cursor.f32()?,
        });
    }
    if cursor.at != bytes.len() {
        return Err(WalkError::BadLayout("bytes follow the last section"));
    }
    Ok(WwlkFile {
        header,
        runs,
        vertices,
        indices,
        areas,
        sources,
        links,
        rows,
    })
}

/// Bytes that pad `count` bytes to a multiple of 4.
///
/// # Arguments
///
/// * `count` - The unpadded length.
///
/// # Returns
///
/// 0 to 3.
fn padding(count: usize) -> usize {
    (4 - count % 4) % 4
}

/// The climb of the agent in yards.
///
/// # Arguments
///
/// * `settings` - The bake settings.
///
/// # Returns
///
/// `climb_cells * cell_height_yd`.
fn climb_yd(settings: &NavSettings) -> f32 {
    f32::from(settings.climb_cells) * settings.cell_height_yd
}

/// A count as a `u32`.
///
/// # Arguments
///
/// * `length` - The count.
/// * `what` - What was counted, for the error.
///
/// # Returns
///
/// The count.
///
/// # Errors
///
/// `WalkError::Input` when it does not fit.
fn count_u32(length: usize, what: &str) -> Result<u32, WalkError> {
    u32::try_from(length).map_err(|_| WalkError::Input(format!("too many {what} for a u32")))
}

/// Quantises an offset along the ADT to `0..=65535`.
///
/// # Arguments
///
/// * `offset` - The offset in yards from the ADT corner.
///
/// # Returns
///
/// `round(offset / TILE_YD * 65535)`, clamped; `None` when the offset lies more than 0.01 yards outside the ADT.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the value is rounded and clamped into 0..=65535 before the conversion"
)]
fn quantise(offset: f64) -> Option<u16> {
    let is_inside = (-RANGE_SLACK_YD..=TILE_YD + RANGE_SLACK_YD).contains(&offset);
    if !is_inside {
        return None;
    }
    let scaled = (offset / TILE_YD * 65_535.0).round().clamp(0.0, 65_535.0);
    Some(scaled as u16)
}

/// The key of a source row: `(kind, unique id, group)`.
type RowKey = (u8, u32, u16);

/// The display-height inputs of one source row.
#[derive(Clone, Copy, Debug)]
struct RowData {
    /// `FileDataID` of the model.
    file_id: u32,
    /// Stored up coordinate of the placement.
    position_z: f32,
    /// Highest stored bound, NaN when absent.
    bounds_max_z: f32,
    /// Larger side of the stored bounds, NaN when absent.
    extent_yd: f32,
}

/// What a surface triangle cites.
#[derive(Clone, Copy, Debug)]
enum Choice {
    /// No placement by nature.
    Nature,
    /// Nothing found.
    Miss,
    /// A placement row.
    Row(RowKey, RowData),
}

/// The surfaces mesh and its sources, before the rows are numbered.
#[derive(Debug, Default)]
struct Mesh {
    /// Deduplicated vertices `(east, south, z)`.
    vertices: Vec<(u16, u16, f32)>,
    /// Vertex indices of each triangle.
    indices: Vec<[u32; 3]>,
    /// Area id of each triangle.
    areas: Vec<u8>,
    /// What each triangle cites.
    choices: Vec<Choice>,
}

/// Builds the source row of a placement.
///
/// # Arguments
///
/// * `tc` - The gather.
/// * `placement` - Index into `TileCollision::placements`.
/// * `kind` - 1 WMO face, 2 WMO doodad, 3 M2.
/// * `group` - The WMO group, `0xFFFF` for an M2.
///
/// # Returns
///
/// The choice that cites the row.
///
/// # Errors
///
/// `WalkError::Input` when the placement index is outside the list.
fn row_choice(
    tc: &TileCollision,
    placement: u32,
    kind: u8,
    group: u16,
) -> Result<Choice, WalkError> {
    let row: &PlacementRow = usize::try_from(placement)
        .ok()
        .and_then(|slot| tc.placements.get(slot))
        .ok_or_else(|| WalkError::Input(format!("placement {placement} is outside the list")))?;
    let expected = match row.kind {
        PlacementKind::Wmo => kind == 1 || kind == 2,
        PlacementKind::M2 => kind == 3,
    };
    if !expected {
        return Err(WalkError::Input(format!(
            "placement {placement} is not the kind its triangle names"
        )));
    }
    let narrow = |value: f64| crate::collision::narrow_f32(value);
    let data = RowData {
        file_id: row.file_id,
        position_z: narrow(row.position[2]),
        bounds_max_z: row
            .stored_bounds
            .map_or(f32::NAN, |bounds| narrow(bounds.1[2])),
        extent_yd: row.stored_extent_yd.map_or(f32::NAN, narrow),
    };
    Ok(Choice::Row((kind, row.unique_id, group), data))
}

/// The id of the entry of `candidates` whose height is nearest to `z` and within `limit`.
///
/// # Arguments
///
/// * `candidates` - `(id, height)` pairs.
/// * `z` - The height to be near.
/// * `limit` - Largest distance accepted.
///
/// # Returns
///
/// The id of the first nearest entry, `None` when none is within `limit`.
fn nearest<T: Copy>(candidates: &[(T, f32)], z: f32, limit: f32) -> Option<T> {
    candidates
        .iter()
        .filter(|(_, height)| (height - z).abs() <= limit)
        .min_by(|a, b| (a.1 - z).abs().total_cmp(&(b.1 - z).abs()))
        .map(|(id, _)| *id)
}

/// Builds the surfaces mesh, one triangle at a time.
struct MeshBuilder<'a, 'b> {
    /// The C1 side of the texel rule.
    grid: &'b TexelGrid<'a>,
    /// The gather.
    tc: &'a TileCollision,
    /// North-west corner of the ADT in frame F.
    corner: (f64, f64),
    /// The climb in yards.
    climb: f32,
    /// The mesh so far.
    mesh: Mesh,
    /// Position of each stored vertex.
    seen: HashMap<(u16, u16, u32), u32>,
    /// The counts.
    stats: WalkStats,
}

impl MeshBuilder<'_, '_> {
    /// The height a surface vertex is stored at (L106).
    ///
    /// # Arguments
    ///
    /// * `x` - Frame F `x`.
    /// * `y` - Frame F `y`.
    /// * `detail_z` - The bias-corrected detail height at the vertex.
    ///
    /// # Returns
    ///
    /// `(height, is_snapped)`: the plane of the C1 triangle or the liquid surface under the vertex nearest to
    /// `detail_z` when it lies within `climb + 0.5` yards of it, else `detail_z`.
    fn vertex_height(&self, x: f64, y: f64, detail_z: f32) -> (f32, bool) {
        let mut heights: Vec<(f32, f32)> = self
            .grid
            .solids_under(x, y)
            .into_iter()
            .map(|(_, height)| (height, height))
            .collect();
        heights.extend(
            self.grid
                .liquids_under(x, y)
                .into_iter()
                .map(|(_, height)| (height, height)),
        );
        match nearest(&heights, detail_z, self.climb + 0.5) {
            Some(height) => (height, true),
            None => (detail_z, false),
        }
    }

    /// Stores one vertex, reusing an equal one.
    ///
    /// # Arguments
    ///
    /// * `x` - Frame F `x`.
    /// * `y` - Frame F `y`.
    /// * `detail_z` - The bias-corrected detail height.
    ///
    /// # Returns
    ///
    /// The vertex index.
    ///
    /// # Errors
    ///
    /// `WalkError::Range` when the vertex lies more than 0.01 yards outside the ADT.
    fn vertex(&mut self, x: f32, y: f32, detail_z: f32) -> Result<u32, WalkError> {
        let next = count_u32(self.mesh.vertices.len(), "vertices")?;
        let south = quantise(self.corner.0 - f64::from(x));
        let east = quantise(self.corner.1 - f64::from(y));
        let (Some(south), Some(east)) = (south, east) else {
            return Err(WalkError::Range { vertex: next });
        };
        let (height, is_snapped) = self.vertex_height(f64::from(x), f64::from(y), detail_z);
        let key = (east, south, height.to_bits());
        if let Some(index) = self.seen.get(&key) {
            return Ok(*index);
        }
        if !is_snapped {
            self.stats.surface_vertices_unsnapped += 1;
        }
        self.seen.insert(key, next);
        self.mesh.vertices.push((east, south, height));
        Ok(next)
    }

    /// Finds what a surface triangle cites.
    ///
    /// # Arguments
    ///
    /// * `area` - The area of the triangle.
    /// * `centroid` - The centroid `(x, y, z)`.
    ///
    /// # Returns
    ///
    /// The choice: a liquid surface wins for a liquid area, else the C1 triangle under the centroid within the climb,
    /// else a liquid surface, else a miss.
    ///
    /// # Errors
    ///
    /// `WalkError::Input` for a placement index outside the list.
    fn choose(&self, area: SurfaceArea, centroid: (f64, f64, f32)) -> Result<Choice, WalkError> {
        let (x, y, z) = centroid;
        let solids = self.grid.solids_under(x, y);
        let liquids = self.grid.liquids_under(x, y);
        let solid = nearest(&solids, z, self.climb);
        let liquid = nearest(&liquids, z, self.climb);
        let liquid_first = is_water(area) && liquid.is_some();
        if liquid_first || (solid.is_none() && liquid.is_some()) {
            return self.liquid_choice(liquid);
        }
        match solid {
            Some(id) => self.solid_choice(id),
            None => Ok(Choice::Miss),
        }
    }

    /// The choice of a liquid surface triangle.
    ///
    /// # Arguments
    ///
    /// * `slot` - Position in the liquid list.
    ///
    /// # Returns
    ///
    /// A WMO liquid cites its placement with kind 1 and its group; an ADT liquid has no placement.
    ///
    /// # Errors
    ///
    /// `WalkError::Input` for a placement index outside the list.
    fn liquid_choice(&self, slot: Option<usize>) -> Result<Choice, WalkError> {
        let cell = slot
            .and_then(|slot| self.grid.liquid_cell(slot))
            .and_then(|cell| self.tc.liquids.get(cell));
        match cell.map(|cell| cell.source) {
            Some(LiquidSource::Wmo {
                placement, group, ..
            }) => row_choice(self.tc, placement, 1, group),
            _ => Ok(Choice::Nature),
        }
    }

    /// The choice of a C1 triangle.
    ///
    /// # Arguments
    ///
    /// * `id` - The C1 triangle id.
    ///
    /// # Returns
    ///
    /// A terrain triangle has no placement; a WMO face cites kind 1, a doodad triangle kind 2 with its parent WMO,
    /// an M2 triangle kind 3 with group `0xFFFF`.
    ///
    /// # Errors
    ///
    /// `WalkError::Input` for a placement index outside the list.
    fn solid_choice(&self, id: u32) -> Result<Choice, WalkError> {
        let source = usize::try_from(id)
            .ok()
            .and_then(|slot| self.tc.sources.get(slot));
        match source {
            Some(TriangleSource::Wmo {
                placement, group, ..
            }) => row_choice(self.tc, *placement, 1, *group),
            Some(TriangleSource::WmoDoodad {
                placement, group, ..
            }) => row_choice(self.tc, *placement, 2, *group),
            Some(TriangleSource::M2 { placement, .. }) => {
                row_choice(self.tc, *placement, 3, GROUP_NONE)
            }
            _ => Ok(Choice::Nature),
        }
    }
}

/// Builds the surfaces mesh and counts the water under the terrain.
///
/// # Arguments
///
/// * `grid` - The C1 side of the texel rule.
/// * `input` - The inputs of the file.
/// * `references` - The reference height of each texel.
/// * `climb` - The climb in yards.
///
/// # Returns
///
/// The mesh and the counts.
///
/// # Errors
///
/// `WalkError::Range` and `WalkError::Input`.
fn build_mesh(
    grid: &TexelGrid<'_>,
    input: &WalkInput<'_>,
    references: &[Option<f32>],
    climb: f32,
) -> Result<(Mesh, WalkStats), WalkError> {
    let mut builder = MeshBuilder {
        grid,
        tc: input.tc,
        corner: input.adt.corner(),
        climb,
        mesh: Mesh::default(),
        seen: HashMap::new(),
        stats: WalkStats::default(),
    };
    let Some(probe) = input.probe else {
        return Ok((builder.mesh, builder.stats));
    };
    for triangle in probe.detail_triangles() {
        let [a, b, c] = triangle.v;
        let cx = (f64::from(a.x) + f64::from(b.x) + f64::from(c.x)) / 3.0;
        let cy = (f64::from(a.y) + f64::from(b.y) + f64::from(c.y)) / 3.0;
        let cz = (a.z + b.z + c.z) / 3.0;
        if is_water(triangle.area) {
            let terrain = grid.terrain_under(cx, cy);
            if terrain.is_some_and(|(_, height)| cz < height - climb) {
                builder.stats.water_under_terrain += 1;
            }
        }
        let reference = references
            .get(texel_index(builder.corner, cx, cy))
            .copied()
            .flatten();
        let is_in_raster = reference
            .is_some_and(|reference| cz >= reference - 0.5 && cz <= reference + climb + 0.5);
        if is_in_raster {
            continue;
        }
        let mut corners = [0u32; 3];
        for (slot, corner) in corners.iter_mut().zip([a, b, c]) {
            *slot = builder.vertex(corner.x, corner.y, corner.z)?;
        }
        let choice = builder.choose(triangle.area, (cx, cy, cz))?;
        builder.mesh.indices.push(corners);
        builder.mesh.areas.push(triangle.area as u8);
        builder.mesh.choices.push(choice);
    }
    builder.stats.surface_triangles = count_u32(builder.mesh.indices.len(), "triangles")?;
    Ok((builder.mesh, builder.stats))
}

/// The raster index of the texel that holds a point, clamped into the raster.
///
/// # Arguments
///
/// * `corner` - North-west corner of the ADT.
/// * `x` - Frame F `x`.
/// * `y` - Frame F `y`.
///
/// # Returns
///
/// `row * 512 + col`.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the value is floored and clamped into 0..512 before the conversion"
)]
fn texel_index(corner: (f64, f64), x: f64, y: f64) -> usize {
    let last = 511.0;
    let row = ((corner.0 - x) / TEXEL_YD).floor().clamp(0.0, last) as usize;
    let col = ((corner.1 - y) / TEXEL_YD).floor().clamp(0.0, last) as usize;
    row * RASTER_SIDE + col
}

/// Writes the fixed header.
///
/// # Arguments
///
/// * `header` - The header fields; the magic is added.
///
/// # Returns
///
/// 64 bytes.
fn write_header(header: &WwlkHeader) -> Vec<u8> {
    let mut out = Vec::with_capacity(WWLK_HEADER_BYTES);
    out.extend_from_slice(b"WWLK");
    out.extend_from_slice(&header.version.to_le_bytes());
    out.extend_from_slice(&header.header_size.to_le_bytes());
    out.extend_from_slice(&header.map_id.to_le_bytes());
    out.push(header.ax);
    out.push(header.ay);
    out.extend_from_slice(&header.wx.to_le_bytes());
    out.extend_from_slice(&header.wy.to_le_bytes());
    out.extend_from_slice(&header.raster_side.to_le_bytes());
    out.extend_from_slice(&header.wnav_sha8);
    for value in [
        header.raster_bytes,
        header.vertex_count,
        header.triangle_count,
        header.link_count,
        header.source_row_count,
    ] {
        out.extend_from_slice(&value.to_le_bytes());
    }
    for value in [header.surface_bias_yd, header.z_min, header.z_max] {
        out.extend_from_slice(&value.to_le_bytes());
    }
    out.extend_from_slice(&header.flags.to_le_bytes());
    out
}

/// Writes the records of the links whose end `a` lies in the ADT. Both end heights are the raw height minus the
/// surface bias of the settings.
///
/// # Arguments
///
/// * `input` - The inputs of the file.
///
/// # Returns
///
/// The link count and the records.
///
/// # Errors
///
/// `WalkError::Input` when the count does not fit a `u32`.
fn write_links(input: &WalkInput<'_>) -> Result<(u32, Vec<u8>), WalkError> {
    let corner = input.adt.corner();
    let offsets = |x: f32, y: f32| (corner.0 - f64::from(x), corner.1 - f64::from(y));
    // The ADT is half-open in F like the bake core: `[corner - TILE_YD, corner)`, so an end on the north or west
    // edge belongs to the neighbour. In offsets that is `(0, TILE_YD]`.
    let is_inside = |offset: (f64, f64)| {
        offset.0 > 0.0 && offset.0 <= TILE_YD && offset.1 > 0.0 && offset.1 <= TILE_YD
    };
    let narrow = |value: f64| crate::collision::narrow_f32(value);
    // Every stored height is the raw height minus the surface bias, link ends included.
    let bias = input.settings.surface_bias_yd();
    let mut out = Vec::new();
    let mut count = 0usize;
    for link in input.links {
        let a = offsets(link.a.x, link.a.y);
        if !is_inside(a) {
            continue;
        }
        let b = offsets(link.b.x, link.b.y);
        let values = [
            narrow(a.0),
            narrow(a.1),
            link.a.z - bias,
            narrow(b.0),
            narrow(b.1),
            link.b.z - bias,
        ];
        for value in values {
            out.extend_from_slice(&value.to_le_bytes());
        }
        out.extend_from_slice(&link.link_id.to_le_bytes());
        out.push(SurfaceArea::Elevator as u8);
        out.push(u8::from(link.bidirectional));
        out.extend_from_slice(&[0, 0]);
        count += 1;
    }
    Ok((count_u32(count, "links")?, out))
}

/// Numbers the source rows and writes their records.
///
/// # Arguments
///
/// * `choices` - What each triangle cites.
/// * `stats` - Receives the miss count.
///
/// # Returns
///
/// The source index of each triangle and the row records, sorted by `(kind, unique id, group)`.
fn write_rows(choices: &[Choice], stats: &mut WalkStats) -> (Vec<u32>, Vec<u8>, u32) {
    let mut rows: BTreeMap<RowKey, RowData> = BTreeMap::new();
    for choice in choices {
        if let Choice::Row(key, data) = choice {
            rows.entry(*key).or_insert(*data);
        }
    }
    let positions: HashMap<RowKey, u32> = rows
        .keys()
        .enumerate()
        .map(|(at, key)| (*key, u32::try_from(at).unwrap_or(u32::MAX)))
        .collect();
    let mut sources = Vec::with_capacity(choices.len());
    for choice in choices {
        let source = match choice {
            Choice::Nature => SOURCE_NONE,
            Choice::Miss => {
                stats.surface_source_misses += 1;
                SOURCE_MISS
            }
            Choice::Row(key, _) => positions.get(key).copied().unwrap_or(SOURCE_MISS),
        };
        sources.push(source);
    }
    let mut out = Vec::with_capacity(rows.len() * ROW_BYTES);
    for ((kind, unique_id, group), data) in &rows {
        out.push(*kind);
        out.push(0);
        out.extend_from_slice(&group.to_le_bytes());
        out.extend_from_slice(&unique_id.to_le_bytes());
        out.extend_from_slice(&data.file_id.to_le_bytes());
        for value in [data.position_z, data.bounds_max_z, data.extent_yd] {
            out.extend_from_slice(&value.to_le_bytes());
        }
    }
    let count = u32::try_from(rows.len()).unwrap_or(u32::MAX);
    (sources, out, count)
}

/// Encodes `WWLK` v1; deterministic.
///
/// `probe` and `wnav_sha256` are `None` for an `empty` ADT: its file holds a zero `WNAV` prefix, no surfaces and
/// only the classes 0, 16, 17 and 18.
///
/// # Arguments
///
/// * `input` - The inputs of the file.
///
/// # Returns
///
/// The file bytes and the counts of the bake report.
///
/// # Errors
///
/// `WalkError::Input` for inconsistent C1 data, invalid settings or a count that does not fit its field, and
/// `WalkError::Range` for a surface vertex outside the ADT by more than 0.01 yards.
pub fn encode_wwlk(input: &WalkInput<'_>) -> Result<WalkOutput, WalkError> {
    input
        .settings
        .validate()
        .map_err(|error| WalkError::Input(error.to_string()))?;
    let grid = TexelGrid::new(input.tc, input.adt, input.settings)?;
    let climb = climb_yd(input.settings);
    let built = build_raster(&grid, input.probe, climb);
    let runs = encode_runs(&built.classes);
    let (mesh, mut stats) = build_mesh(&grid, input, &built.references, climb)?;
    let (sources, rows, row_count) = write_rows(&mesh.choices, &mut stats);
    stats.source_rows = row_count;
    let (link_count, links) = write_links(input)?;
    let heights = mesh.vertices.iter().map(|vertex| vertex.2);
    let z_min = heights.clone().reduce(f32::min).unwrap_or(0.0);
    let z_max = heights.reduce(f32::max).unwrap_or(0.0);
    let mut wnav_sha8 = [0u8; 8];
    if let Some(sha) = input.wnav_sha256 {
        wnav_sha8.copy_from_slice(&sha[..8]);
    }
    let header = WwlkHeader {
        version: WWLK_VERSION,
        header_size: 64,
        map_id: input.map_id,
        ax: input.adt.ax,
        ay: input.adt.ay,
        wx: input.world_cell.0,
        wy: input.world_cell.1,
        raster_side: 512,
        wnav_sha8,
        raster_bytes: count_u32(runs.len(), "raster bytes")?,
        vertex_count: count_u32(mesh.vertices.len(), "vertices")?,
        triangle_count: count_u32(mesh.indices.len(), "triangles")?,
        link_count,
        source_row_count: row_count,
        surface_bias_yd: input.settings.surface_bias_yd(),
        z_min,
        z_max,
        flags: 0,
    };
    let mut bytes = write_header(&header);
    bytes.extend_from_slice(&runs);
    for (east, south, z) in &mesh.vertices {
        bytes.extend_from_slice(&east.to_le_bytes());
        bytes.extend_from_slice(&south.to_le_bytes());
        bytes.extend_from_slice(&z.to_le_bytes());
    }
    debug_assert_eq!(
        bytes.len(),
        WWLK_HEADER_BYTES + runs.len() + mesh.vertices.len() * VERTEX_BYTES
    );
    for triangle in &mesh.indices {
        for index in triangle {
            bytes.extend_from_slice(&index.to_le_bytes());
        }
    }
    bytes.extend_from_slice(&mesh.areas);
    bytes.resize(bytes.len() + padding(mesh.areas.len()), 0);
    for source in &sources {
        bytes.extend_from_slice(&source.to_le_bytes());
    }
    debug_assert_eq!(
        links.len(),
        usize::try_from(link_count).unwrap_or(0) * LINK_BYTES
    );
    bytes.extend_from_slice(&links);
    bytes.extend_from_slice(&rows);
    Ok(WalkOutput { bytes, stats })
}
