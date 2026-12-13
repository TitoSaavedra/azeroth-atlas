//! WMO root (`MOHD`, `MOMT`, `MOGI`, `GFID`, `MOTX`), WMO group (`MOGP`) and placement transform.
//!
//! Verified on the Forever client (build 1.60.1.71139) against Eastern Kingdoms and Stormwind City:
//!
//! - `MODF` entries are 64 bytes. With `flags & 0x0008` the `name_id` is the WMO root `FileDataID`; otherwise it indexes
//!   `MWID`/`MWMO`. `scale` is `raw_scale / 1024` (`1.0` when `0`).
//! - `MOMT.texture_1` is a BLP `FileDataID` when `MOTX` is absent or empty. `GFID` stores `num_groups * max(1, num_lod)`
//!   `FileDataIDs` ordered as `lod * num_groups + group_index`.
//! - A group has a 68-byte `MOGP` header and standard subchunks. Classic groups carry `MOPY` (collision `0xFF`), updated
//!   groups `MPY2` (collision `0xFFFF`), and LOD1-LOD3 groups `MOBA` batches (`flags & 0x02` selects `material_large`).
//!   The first `MOTV` gives the `(u, v)` of `MOMT.texture_1`. `MOGP.liquid_type` (offset 52) tags the `MLIQ` surface.

use crate::adt_objects::{
    ChunkIter, bytes_at, le_f32_at, le_i32_at, le_u16_at, read_c_string, read_vec3,
};
use crate::error::{Result, format_error, le_u32_at};

/// Adt side length in yards (`1600 / 3`).
pub const ADT_SIZE_YARDS: f64 = 1600.0 / 3.0;

/// Side of one liquid grid cell in yards (`ADT_SIZE_YARDS / 128`).
pub const LIQUID_CELL_YARDS: f64 = ADT_SIZE_YARDS / 128.0;

/// Size in bytes of one `MODF` placement record.
pub const MODF_ENTRY_SIZE: usize = 64;

/// `MODF` flag: `name_id` is a WMO root `FileDataID`.
pub const MODF_FLAG_USE_FILEDATAID: u16 = 0x0008;

/// Size in bytes of the `MOHD` chunk header that is read.
pub const MOHD_SIZE: usize = 64;

/// Size in bytes of one `MOMT` material record.
pub const MOMT_ENTRY_SIZE: usize = 64;

/// Size in bytes of one `MOGI` group record.
pub const MOGI_ENTRY_SIZE: usize = 32;

/// Size in bytes of the `MOGP` header that precedes the group subchunks.
pub const MOGP_HEADER_SIZE: usize = 68;

/// Offset of `MOGP.liquid_type` (`uint32`) inside the `MOGP` payload.
pub const MOGP_LIQUID_TYPE_OFFSET: usize = 52;

/// Size in bytes of the `MLIQ` header.
pub const MLIQ_HEADER_SIZE: usize = 30;

/// Size in bytes of one `MOBA` render batch.
pub const MOBA_ENTRY_SIZE: usize = 24;

/// Group flag `0x0008`: exterior geometry.
pub const WMO_GROUP_FLAG_EXTERIOR: u32 = 0x0008;

/// `MOPY` material id that marks collision-only faces.
pub const MOPY_COLLISION_MATERIAL_ID: u8 = 0xFF;

/// `MPY2` material id that marks collision-only faces.
pub const MPY2_COLLISION_MATERIAL_ID: u16 = 0xFFFF;

/// One WMO placement parsed from an `_obj0.adt` `MODF` record.
#[derive(Debug, Clone, PartialEq)]
pub struct ModfEntry {
    /// WMO root `FileDataID` when the name is stored directly (`flags & 0x0008`), else `None`.
    pub file_data_id: Option<u32>,
    /// Normalized WMO client path from `MWMO`/`MWID` when the name is not a `FileDataID`, else `None`.
    pub name_path: Option<String>,
    /// Globally unique placement identifier across ADTs.
    pub unique_id: u32,
    /// World placement `(x_east, z_up, y_south)` in yards, as stored (widened from `f32`).
    pub position: [f64; 3],
    /// Euler rotation `(rx, ry, rz)` in degrees.
    pub rotation_deg: [f64; 3],
    /// World-space AABB minimum in `MODF` coordinates.
    pub bounds_min: [f64; 3],
    /// World-space AABB maximum in `MODF` coordinates.
    pub bounds_max: [f64; 3],
    /// Uniform scale: `raw_scale / 1024`, or `1.0` when `raw_scale` is `0`.
    pub scale: f64,
    /// Raw 16-bit `MODF` flags.
    pub flags: u16,
    /// Active doodad set index.
    pub doodad_set: u16,
    /// Active name set index.
    pub name_set: u16,
}

/// One WMO material record from `MOMT`, with its texture name when `MOTX` provides one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WmoMaterial {
    /// Raw 32-bit material flags.
    pub flags: u32,
    /// WMO shader id.
    pub shader: u32,
    /// Blend mode index.
    pub blend_mode: u32,
    /// Diffuse texture `FileDataID`, or the `MOTX` byte offset when `MOTX` is non-empty.
    pub texture_1: u32,
    /// Texture path from `MOTX` when `MOTX` is present and the offset is in range, else `None`.
    pub texture_1_name: Option<String>,
    /// Packed BGRA diffuse tint from `MOMT`.
    pub diffuse_color: u32,
}

/// One WMO group record from the root `MOGI` chunk.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WmoGroupInfo {
    /// 32-bit group flags.
    pub flags: u32,
    /// Group-local AABB minimum in yards.
    pub bounds_min: [f64; 3],
    /// Group-local AABB maximum in yards.
    pub bounds_max: [f64; 3],
    /// Offset into `MOGN`, or `-1` when unnamed.
    pub name_offset: i32,
}

impl WmoGroupInfo {
    /// Tells whether the exterior flag (`0x0008`) is set.
    ///
    /// # Returns
    ///
    /// True when `flags & WMO_GROUP_FLAG_EXTERIOR` is non-zero.
    #[must_use]
    pub fn is_exterior(&self) -> bool {
        self.flags & WMO_GROUP_FLAG_EXTERIOR != 0
    }
}

/// Parsed WMO root metadata.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoRoot {
    /// Material count declared in `MOHD`.
    pub num_textures: u32,
    /// Group count declared in `MOHD`.
    pub num_groups: u32,
    /// Portal count declared in `MOHD`.
    pub num_portals: u32,
    /// WMO id from `MOHD`.
    pub wmo_id: u32,
    /// 16-bit root flags from `MOHD`.
    pub flags: u16,
    /// LOD level count from `MOHD` (`0` when only LOD0 exists).
    pub num_lod: u16,
    /// Root-local AABB minimum in yards.
    pub bounds_min: [f64; 3],
    /// Root-local AABB maximum in yards.
    pub bounds_max: [f64; 3],
    /// Materials from `MOMT`, in file order.
    pub materials: Vec<WmoMaterial>,
    /// Group records from `MOGI`, in file order.
    pub groups: Vec<WmoGroupInfo>,
    /// Flat `GFID` `FileDataIDs`, `lod * num_groups + group_index`.
    pub group_fdids: Vec<u32>,
}

impl WmoRoot {
    /// Resolves the `FileDataID` of a group, preferring a given LOD and falling back to LOD0.
    ///
    /// The `preferred_lod` slot is used when it exists and is non-zero. Otherwise the LOD0 slot is used, and `None` is
    /// returned when that is zero too.
    ///
    /// # Arguments
    ///
    /// * `group_index` - Zero-based group index in `[0, num_groups)`.
    /// * `preferred_lod` - LOD level to try first (`0` for full detail).
    ///
    /// # Returns
    ///
    /// The non-zero `FileDataID`, or `None` when `GFID` has no usable entry.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when `group_index` is outside `[0, num_groups)`, the Python importer's
    /// `IndexError`.
    pub fn group_fdid(&self, group_index: usize, preferred_lod: usize) -> Result<Option<u32>> {
        let num_groups = self.num_groups as usize;
        if group_index >= num_groups {
            return Err(format_error(format!(
                "group_index {group_index} out of range for num_groups={num_groups}"
            )));
        }
        if num_groups == 0 || self.group_fdids.is_empty() {
            return Ok(None);
        }
        let lod_count = self.group_fdids.len() / num_groups;
        if lod_count == 0 {
            return Ok(None);
        }
        if preferred_lod < lod_count {
            let preferred = self
                .group_fdids
                .get(preferred_lod * num_groups + group_index)
                .copied()
                .unwrap_or(0);
            if preferred != 0 {
                return Ok(Some(preferred));
            }
        }
        let base = self.group_fdids.get(group_index).copied().unwrap_or(0);
        Ok(if base != 0 { Some(base) } else { None })
    }
}

/// Liquid surface of one WMO group, from the `MLIQ` subchunk.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoLiquidMesh {
    /// Liquid grid vertices in yards, `+Z` up.
    pub vertices: Vec<[f32; 3]>,
    /// Two triangles per active tile, counter-clockwise.
    pub triangles: Vec<[u32; 3]>,
    /// `LiquidType.db2` id from `MOGP` offset 52.
    pub liquid_type: u32,
}

/// Geometry of one WMO group file (`MOGP`).
#[derive(Debug, Clone, PartialEq)]
pub struct WmoGroupMesh {
    /// 32-bit `MOGP` flags.
    pub flags: u32,
    /// Local vertex positions in yards, `+Z` up.
    pub vertices: Vec<[f32; 3]>,
    /// Per-vertex `(u, v)` from the first `MOTV`, zero-padded to the vertex count.
    pub uvs: Vec<[f32; 2]>,
    /// Triangles that are not collision-only.
    pub triangles: Vec<[u32; 3]>,
    /// Material index of each kept triangle, truncated to `u8`.
    pub material_ids: Vec<u8>,
    /// Liquid surface, when the group has an `MLIQ` with at least one active tile.
    pub liquid: Option<WmoLiquidMesh>,
}

impl WmoGroupMesh {
    /// Tells whether the exterior flag (`0x0008`) is set.
    ///
    /// # Returns
    ///
    /// True when `flags & WMO_GROUP_FLAG_EXTERIOR` is non-zero.
    #[must_use]
    pub fn is_exterior(&self) -> bool {
        self.flags & WMO_GROUP_FLAG_EXTERIOR != 0
    }
}

/// Parses a WMO root file.
///
/// The first chunk of each kind is used. The walk covers the whole file.
///
/// # Arguments
///
/// * `data` - Raw bytes of the WMO root file.
///
/// # Returns
///
/// The parsed root.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the framing is malformed, `MOHD` is missing or shorter than 64 bytes, or
/// `MOMT`, `MOGI` or `GFID` has an invalid record size.
pub fn parse_wmo_root(data: &[u8]) -> Result<WmoRoot> {
    let mut mohd: Option<&[u8]> = None;
    let mut motx: Option<&[u8]> = None;
    let mut momt: Option<&[u8]> = None;
    let mut mogi: Option<&[u8]> = None;
    let mut gfid: Option<&[u8]> = None;
    for chunk in ChunkIter::new(data) {
        let chunk = chunk?;
        let slot = match &chunk.id {
            b"MOHD" => &mut mohd,
            b"MOTX" => &mut motx,
            b"MOMT" => &mut momt,
            b"MOGI" => &mut mogi,
            b"GFID" => &mut gfid,
            _ => continue,
        };
        if slot.is_none() {
            *slot = Some(chunk.payload);
        }
    }

    let mohd = mohd.ok_or_else(|| format_error("WMO root file has no MOHD chunk"))?;
    if mohd.len() < MOHD_SIZE {
        return Err(format_error(format!(
            "MOHD chunk is {} bytes, expected at least {MOHD_SIZE}",
            mohd.len()
        )));
    }
    let num_textures = le_u32_at(mohd, 0)?;
    let num_groups = le_u32_at(mohd, 4)?;
    let num_portals = le_u32_at(mohd, 8)?;
    let wmo_id = le_u32_at(mohd, 32)?;
    let bounds_min = read_vec3(mohd, 36)?;
    let bounds_max = read_vec3(mohd, 48)?;
    let flags = le_u16_at(mohd, 60)?;
    let num_lod = le_u16_at(mohd, 62)?;

    let has_motx = motx.is_some_and(|table| !table.is_empty());
    let mut materials = Vec::new();
    if let Some(momt) = momt {
        if momt.len() % MOMT_ENTRY_SIZE != 0 {
            return Err(format_error(format!(
                "MOMT chunk is {} bytes, expected a multiple of {MOMT_ENTRY_SIZE}",
                momt.len()
            )));
        }
        for record in momt.chunks_exact(MOMT_ENTRY_SIZE) {
            let texture_1 = le_u32_at(record, 12)?;
            let texture_1_name = match motx {
                Some(table) if has_motx && (texture_1 as usize) < table.len() => {
                    Some(read_c_string(table, texture_1 as usize, "MOTX")?.replace('\\', "/"))
                }
                _ => None,
            };
            materials.push(WmoMaterial {
                flags: le_u32_at(record, 0)?,
                shader: le_u32_at(record, 4)?,
                blend_mode: le_u32_at(record, 8)?,
                texture_1,
                texture_1_name,
                diffuse_color: le_u32_at(record, 28)?,
            });
        }
    }

    let mut groups = Vec::new();
    if let Some(mogi) = mogi {
        if mogi.len() % MOGI_ENTRY_SIZE != 0 {
            return Err(format_error(format!(
                "MOGI chunk is {} bytes, expected a multiple of {MOGI_ENTRY_SIZE}",
                mogi.len()
            )));
        }
        for record in mogi.chunks_exact(MOGI_ENTRY_SIZE) {
            groups.push(WmoGroupInfo {
                flags: le_u32_at(record, 0)?,
                bounds_min: read_vec3(record, 4)?,
                bounds_max: read_vec3(record, 16)?,
                name_offset: le_i32_at(record, 28)?,
            });
        }
    }

    let mut group_fdids = Vec::new();
    if let Some(gfid) = gfid {
        if gfid.len() % 4 != 0 {
            return Err(format_error(format!(
                "GFID chunk is {} bytes, expected a multiple of 4",
                gfid.len()
            )));
        }
        for record in gfid.chunks_exact(4) {
            group_fdids.push(le_u32_at(record, 0)?);
        }
    }

    Ok(WmoRoot {
        num_textures,
        num_groups,
        num_portals,
        wmo_id,
        flags,
        num_lod,
        bounds_min,
        bounds_max,
        materials,
        groups,
        group_fdids,
    })
}

/// The subchunks of one `MOGP` payload, first occurrence of each kind.
#[derive(Default)]
struct GroupSubchunks<'a> {
    /// `MOVT` vertex positions.
    movt: Option<&'a [u8]>,
    /// `MOTV` texture coordinates.
    motv: Option<&'a [u8]>,
    /// `MOVI` triangle indices.
    movi: Option<&'a [u8]>,
    /// `MPY2` per-triangle flags and material ids.
    mpy2: Option<&'a [u8]>,
    /// `MOPY` per-triangle flags and material ids.
    mopy: Option<&'a [u8]>,
    /// `MOBA` render batches.
    moba: Option<&'a [u8]>,
    /// `MLIQ` liquid surface.
    mliq: Option<&'a [u8]>,
}

/// Parses a WMO group file: the vertices, UVs, triangles, material ids and the optional liquid of its `MOGP`.
///
/// Collision-only faces are dropped. LOD1-LOD3 groups without `MOPY`/`MPY2` take their material ids from `MOBA`.
///
/// # Arguments
///
/// * `data` - Raw bytes of the group file.
///
/// # Returns
///
/// The group geometry.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when `MOGP` is missing or truncated, or a subchunk size or index is invalid.
pub fn parse_wmo_group(data: &[u8]) -> Result<WmoGroupMesh> {
    let mut mogp: Option<&[u8]> = None;
    for chunk in ChunkIter::new(data) {
        let chunk = chunk?;
        if &chunk.id == b"MOGP" {
            mogp = Some(chunk.payload);
            break;
        }
    }
    let mogp = mogp.ok_or_else(|| format_error("WMO group file has no MOGP chunk"))?;
    if mogp.len() < MOGP_HEADER_SIZE {
        return Err(format_error(format!(
            "MOGP chunk is {} bytes, expected at least {MOGP_HEADER_SIZE}",
            mogp.len()
        )));
    }
    let flags = le_u32_at(mogp, 8)?;
    let liquid_type = le_u32_at(mogp, MOGP_LIQUID_TYPE_OFFSET)?;

    let mut subchunks = GroupSubchunks::default();
    let body = bytes_at(mogp, MOGP_HEADER_SIZE, mogp.len() - MOGP_HEADER_SIZE)?;
    for chunk in ChunkIter::new(body) {
        let chunk = chunk?;
        let slot = match &chunk.id {
            b"MOVT" => &mut subchunks.movt,
            b"MOTV" => &mut subchunks.motv,
            b"MOVI" => &mut subchunks.movi,
            b"MPY2" => &mut subchunks.mpy2,
            b"MOPY" => &mut subchunks.mopy,
            b"MOBA" => &mut subchunks.moba,
            b"MLIQ" => &mut subchunks.mliq,
            _ => continue,
        };
        if slot.is_none() {
            *slot = Some(chunk.payload);
        }
    }

    let vertices = match subchunks.movt {
        None => Vec::new(),
        Some(movt) if movt.is_empty() => Vec::new(),
        Some(movt) => {
            if movt.len() % 12 != 0 {
                return Err(format_error(format!(
                    "MOVT chunk is {} bytes, expected a multiple of 12",
                    movt.len()
                )));
            }
            let mut positions = Vec::with_capacity(movt.len() / 12);
            for record in movt.chunks_exact(12) {
                positions.push([
                    le_f32_at(record, 0)?,
                    le_f32_at(record, 4)?,
                    le_f32_at(record, 8)?,
                ]);
            }
            positions
        }
    };

    let mut uvs = vec![[0.0_f32; 2]; vertices.len()];
    if let Some(motv) = subchunks.motv.filter(|payload| !payload.is_empty()) {
        if motv.len() % 8 != 0 {
            return Err(format_error(format!(
                "MOTV chunk is {} bytes, expected a multiple of 8",
                motv.len()
            )));
        }
        for (slot, record) in uvs.iter_mut().zip(motv.chunks_exact(8)) {
            *slot = [le_f32_at(record, 0)?, le_f32_at(record, 4)?];
        }
    }

    let raw_triangles: Vec<[u32; 3]> = match subchunks.movi {
        None => Vec::new(),
        Some(movi) if movi.is_empty() => Vec::new(),
        Some(movi) => {
            if movi.len() % 6 != 0 {
                return Err(format_error(format!(
                    "MOVI chunk is {} bytes, expected a multiple of 6",
                    movi.len()
                )));
            }
            let mut triangles = Vec::with_capacity(movi.len() / 6);
            for record in movi.chunks_exact(6) {
                triangles.push([
                    u32::from(le_u16_at(record, 0)?),
                    u32::from(le_u16_at(record, 2)?),
                    u32::from(le_u16_at(record, 4)?),
                ]);
            }
            triangles
        }
    };

    let tri_count = raw_triangles.len();
    if let Some(largest) = raw_triangles.iter().flatten().copied().max() {
        if (largest as usize) >= vertices.len() {
            return Err(format_error(format!(
                "MOVI references vertex {largest} with only {} MOVT vertices",
                vertices.len()
            )));
        }
    }

    let (keep, material_ids) =
        extract_material_mask(tri_count, subchunks.mpy2, subchunks.mopy, subchunks.moba)?;
    let triangles: Vec<[u32; 3]> = raw_triangles
        .into_iter()
        .zip(keep.iter())
        .filter_map(|(triangle, kept)| if *kept { Some(triangle) } else { None })
        .collect();

    let liquid = match subchunks.mliq {
        Some(mliq) => parse_mliq(mliq, liquid_type)?,
        None => None,
    };

    Ok(WmoGroupMesh {
        flags,
        vertices,
        uvs,
        triangles,
        material_ids,
        liquid,
    })
}

/// Derives the keep mask and the material ids of a group's triangles from `MPY2`, `MOPY` or `MOBA`.
///
/// The first of the three present subchunks wins, in that order. Without any, every triangle is kept with material `0`.
///
/// # Arguments
///
/// * `tri_count` - Number of triangles in `MOVI`.
/// * `mpy2` - `MPY2` payload: 4 bytes per triangle, `uint16 flags, uint16 material_id`.
/// * `mopy` - `MOPY` payload: 2 bytes per triangle, `uint8 flags, uint8 material_id`.
/// * `moba` - `MOBA` payload: 24 bytes per render batch.
///
/// # Returns
///
/// `(keep, material_ids)`: one flag per triangle, and one `u8` per kept triangle.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a payload size disagrees with `tri_count` or a batch range is invalid.
fn extract_material_mask(
    tri_count: usize,
    mpy2: Option<&[u8]>,
    mopy: Option<&[u8]>,
    moba: Option<&[u8]>,
) -> Result<(Vec<bool>, Vec<u8>)> {
    if tri_count == 0 {
        return Ok((Vec::new(), Vec::new()));
    }

    if let Some(mpy2) = mpy2 {
        if mpy2.len() != tri_count * 4 {
            return Err(format_error(format!(
                "MPY2 chunk is {} bytes for {tri_count} triangles, expected {}",
                mpy2.len(),
                tri_count * 4
            )));
        }
        let mut keep = Vec::with_capacity(tri_count);
        let mut ids = Vec::new();
        for record in mpy2.chunks_exact(4) {
            let material = le_u16_at(record, 2)?;
            let kept = material != MPY2_COLLISION_MATERIAL_ID;
            keep.push(kept);
            if kept {
                ids.push(material as u8);
            }
        }
        return Ok((keep, ids));
    }

    if let Some(mopy) = mopy {
        if mopy.len() != tri_count * 2 {
            return Err(format_error(format!(
                "MOPY chunk is {} bytes for {tri_count} triangles, expected {}",
                mopy.len(),
                tri_count * 2
            )));
        }
        let mut keep = Vec::with_capacity(tri_count);
        let mut ids = Vec::new();
        for record in mopy.chunks_exact(2) {
            let material = record[1];
            let kept = material != MOPY_COLLISION_MATERIAL_ID;
            keep.push(kept);
            if kept {
                ids.push(material);
            }
        }
        return Ok((keep, ids));
    }

    if let Some(moba) = moba {
        if moba.len() % MOBA_ENTRY_SIZE != 0 {
            return Err(format_error(format!(
                "MOBA chunk is {} bytes, expected a multiple of {MOBA_ENTRY_SIZE}",
                moba.len()
            )));
        }
        let mut mat_arr = vec![u32::from(MPY2_COLLISION_MATERIAL_ID); tri_count];
        let index_count = tri_count * 3;
        for (idx, record) in moba.chunks_exact(MOBA_ENTRY_SIZE).enumerate() {
            let mat_large = le_u16_at(record, 10)?;
            let start_idx = le_u32_at(record, 12)? as usize;
            let count = le_u16_at(record, 16)? as usize;
            let b_flags = record[22];
            let mat_small = record[23];
            if count == 0 {
                continue;
            }
            if !start_idx.is_multiple_of(3)
                || !count.is_multiple_of(3)
                || start_idx + count > index_count
            {
                return Err(format_error(format!(
                    "MOBA batch {idx} range [{start_idx}, {}) invalid for {index_count} indices",
                    start_idx + count
                )));
            }
            let mat_id = if b_flags & 0x02 != 0 {
                u32::from(mat_large)
            } else {
                u32::from(mat_small)
            };
            for slot in &mut mat_arr[start_idx / 3..(start_idx + count) / 3] {
                *slot = mat_id;
            }
        }
        let keep: Vec<bool> = mat_arr
            .iter()
            .map(|id| *id != u32::from(MPY2_COLLISION_MATERIAL_ID))
            .collect();
        let ids: Vec<u8> = mat_arr
            .iter()
            .filter(|id| **id != u32::from(MPY2_COLLISION_MATERIAL_ID))
            .map(|id| *id as u8)
            .collect();
        return Ok((keep, ids));
    }

    Ok((vec![true; tri_count], vec![0; tri_count]))
}

/// Parses an `MLIQ` subchunk into a liquid grid and its active quads.
///
/// A tile is active when `(flag & 0x0F) != 0x0F`. Each active tile gives two counter-clockwise triangles. Vertex heights
/// that are not finite or are zero take the header's `base_z`.
///
/// # Arguments
///
/// * `mliq` - The `MLIQ` payload.
/// * `liquid_type` - `LiquidType.db2` id from `MOGP`.
///
/// # Returns
///
/// The liquid mesh, or `None` when a tile count is zero or no tile is active.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the payload is shorter than its header declares or the vertex grid is
/// smaller than the tile grid.
fn parse_mliq(mliq: &[u8], liquid_type: u32) -> Result<Option<WmoLiquidMesh>> {
    if mliq.len() < MLIQ_HEADER_SIZE {
        return Err(format_error(format!(
            "MLIQ chunk is {} bytes, expected at least {MLIQ_HEADER_SIZE}",
            mliq.len()
        )));
    }
    let xverts = le_u32_at(mliq, 0)? as usize;
    let yverts = le_u32_at(mliq, 4)? as usize;
    let xtiles = le_u32_at(mliq, 8)? as usize;
    let ytiles = le_u32_at(mliq, 12)? as usize;
    let base_x = le_f32_at(mliq, 16)?;
    let base_y = le_f32_at(mliq, 20)?;
    let base_z = le_f32_at(mliq, 24)?;
    if xtiles == 0 || ytiles == 0 {
        return Ok(None);
    }
    if xverts < xtiles + 1 || yverts < ytiles + 1 {
        return Err(format_error(format!(
            "MLIQ vertex grid ({xverts}x{yverts}) is smaller than required ({}x{})",
            xtiles + 1,
            ytiles + 1
        )));
    }

    let vert_count = xverts * yverts;
    let tile_count = xtiles * ytiles;
    let expected_size = MLIQ_HEADER_SIZE + vert_count * 8 + tile_count;
    if mliq.len() < expected_size {
        return Err(format_error(format!(
            "MLIQ chunk is {} bytes, expected at least {expected_size}",
            mliq.len()
        )));
    }

    let tile_flags =
        &mliq[MLIQ_HEADER_SIZE + vert_count * 8..MLIQ_HEADER_SIZE + vert_count * 8 + tile_count];
    let active: Vec<bool> = tile_flags.iter().map(|flag| flag & 0x0F != 0x0F).collect();
    if !active.iter().any(|tile| *tile) {
        return Ok(None);
    }

    let cell = LIQUID_CELL_YARDS as f32;
    let xs: Vec<f32> = (0..xverts)
        .map(|index| base_x + (index as f32) * cell)
        .collect();
    let ys: Vec<f32> = (0..yverts)
        .map(|index| base_y + (index as f32) * cell)
        .collect();
    let mut vertices = Vec::with_capacity(vert_count);
    for (row, y) in ys.iter().enumerate() {
        for (column, x) in xs.iter().enumerate() {
            let at = MLIQ_HEADER_SIZE + (row * xverts + column) * 8 + 4;
            let mut height = le_f32_at(mliq, at)?;
            if !height.is_finite() || height == 0.0 {
                height = base_z;
            }
            vertices.push([*x, *y, height]);
        }
    }

    let mut triangles = Vec::new();
    for ty in 0..ytiles {
        for tx in 0..xtiles {
            if !active[ty * xtiles + tx] {
                continue;
            }
            let i00 = (ty * xverts + tx) as u32;
            let i10 = i00 + 1;
            let i01 = ((ty + 1) * xverts + tx) as u32;
            let i11 = i01 + 1;
            triangles.push([i00, i10, i11]);
            triangles.push([i00, i11, i01]);
        }
    }

    Ok(Some(WmoLiquidMesh {
        vertices,
        triangles,
        liquid_type,
    }))
}

/// Builds the 3 x 3 rotation `Ry(ry) @ Rx(rx) @ Rz(rz)` in `MODF`/`MDDF` space.
///
/// # Arguments
///
/// * `rx_deg` - Rotation around the X axis in degrees.
/// * `ry_deg` - Rotation around the Y (vertical) axis in degrees.
/// * `rz_deg` - Rotation around the Z axis in degrees.
///
/// # Returns
///
/// The rotation matrix, row-major.
#[must_use]
pub fn rotation_matrix_y_x_z(rx_deg: f64, ry_deg: f64, rz_deg: f64) -> [[f64; 3]; 3] {
    let (ax, ay, az) = (
        rx_deg.to_radians(),
        ry_deg.to_radians(),
        rz_deg.to_radians(),
    );
    let (cx, sx) = (ax.cos(), ax.sin());
    let (cy, sy) = (ay.cos(), ay.sin());
    let (cz, sz) = (az.cos(), az.sin());
    let rx_m = [[1.0, 0.0, 0.0], [0.0, cx, -sx], [0.0, sx, cx]];
    let ry_m = [[cy, 0.0, sy], [0.0, 1.0, 0.0], [-sy, 0.0, cy]];
    let rz_m = [[cz, -sz, 0.0], [sz, cz, 0.0], [0.0, 0.0, 1.0]];
    matmul3(&matmul3(&ry_m, &rx_m), &rz_m)
}

/// Multiplies two 3 x 3 matrices.
///
/// # Arguments
///
/// * `a` - Left factor, row-major.
/// * `b` - Right factor, row-major.
///
/// # Returns
///
/// The product `a @ b`.
pub(crate) fn matmul3(a: &[[f64; 3]; 3], b: &[[f64; 3]; 3]) -> [[f64; 3]; 3] {
    let mut out = [[0.0_f64; 3]; 3];
    for (row, out_row) in out.iter_mut().enumerate() {
        for (column, cell) in out_row.iter_mut().enumerate() {
            *cell = a[row][0] * b[0][column] + a[row][1] * b[1][column] + a[row][2] * b[2][column];
        }
    }
    out
}

/// World-space result of a local-to-ADT transform: fractional ADT coordinates and yard elevations.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WorldCoords {
    /// Fractional ADT column of each vertex, `f32`.
    pub adt_x: Vec<f32>,
    /// Fractional ADT row of each vertex, `f32`.
    pub adt_y: Vec<f32>,
    /// Elevation of each vertex in yards.
    pub z_yards: Vec<f32>,
}

/// Transforms local vertices into map-local ADT coordinates and yard elevations.
///
/// Local `(lx, ly, lz)` is scaled, swizzled to `(ly, lz, lx)`, rotated by `Ry Rx Rz`, translated and divided horizontally
/// by [`ADT_SIZE_YARDS`]. The arithmetic is `f64`, and each output is narrowed to `f32`.
///
/// # Arguments
///
/// * `vertices` - Local vertices.
/// * `scale` - Uniform placement scale.
/// * `rotation_deg` - Euler rotation `(rx, ry, rz)` in degrees.
/// * `position` - World placement `(x_east, z_up, y_south)` in yards.
///
/// # Returns
///
/// The transformed coordinates, one entry per vertex.
#[must_use]
pub fn transform_to_adt(
    vertices: &[[f32; 3]],
    scale: f64,
    rotation_deg: [f64; 3],
    position: [f64; 3],
) -> WorldCoords {
    let rot = rotation_matrix_y_x_z(rotation_deg[0], rotation_deg[1], rotation_deg[2]);
    let mut out = WorldCoords {
        adt_x: Vec::with_capacity(vertices.len()),
        adt_y: Vec::with_capacity(vertices.len()),
        z_yards: Vec::with_capacity(vertices.len()),
    };
    for vertex in vertices {
        let scaled = [
            f64::from(vertex[0]) * scale,
            f64::from(vertex[1]) * scale,
            f64::from(vertex[2]) * scale,
        ];
        let swizzled = [scaled[1], scaled[2], scaled[0]];
        let mut world = [0.0_f64; 3];
        for (axis, slot) in world.iter_mut().enumerate() {
            *slot = (swizzled[0] * rot[axis][0]
                + swizzled[1] * rot[axis][1]
                + swizzled[2] * rot[axis][2])
                + position[axis];
        }
        out.adt_x.push((world[0] / ADT_SIZE_YARDS) as f32);
        out.adt_y.push((world[2] / ADT_SIZE_YARDS) as f32);
        out.z_yards.push(world[1] as f32);
    }
    out
}

/// Transforms the local vertices of a WMO placement into ADT coordinates and yard elevations.
///
/// # Arguments
///
/// * `entry` - The `MODF` placement: position, rotation and scale.
/// * `vertices` - Local WMO vertices.
///
/// # Returns
///
/// The transformed coordinates, one entry per vertex.
#[must_use]
pub fn modf_to_world_coords(entry: &ModfEntry, vertices: &[[f32; 3]]) -> WorldCoords {
    transform_to_adt(vertices, entry.scale, entry.rotation_deg, entry.position)
}
