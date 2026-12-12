//! M2 model (`MD21`/`MD20`, `SFID`, `TXID`, `LDV1`), `.skin` submeshes and the M2 placement transform.
//!
//! Verified on the Forever client (build 1.60.1.71139) against Kalimdor and Eastern Kingdoms:
//!
//! - `MDDF` entries are 36 bytes. With `flags & 0x0040` the `name_id` is the M2 `FileDataID`; otherwise it indexes
//!   `MMID`/`MMDX`. `scale` is `raw_scale / 1024` (`1.0` when `0`).
//! - Modern M2 files use forward 4-byte ASCII chunk IDs. `MD21` wraps the `MD20` header: vertices at `0x3C` (48-byte
//!   records, `uv1` at bytes `32..40`), materials at `0x70` (`<2H` `flags, blending_mode`), texture lookup at `0x80`,
//!   bounding box at `0xA0`. `SFID` lists `.skin` `FileDataIDs`, `TXID` the diffuse textures, `LDV1` marks LOD skins.
//! - `.skin` files (`SKIN` magic, eleven `u32` after the magic, `boneCountMax` at `0x2C`) hold `u16` vertex and index
//!   buffers, 48-byte submeshes and 24-byte batches. A submesh is emitted once, with its first batch that has a diffuse
//!   texture.

use std::collections::{HashMap, HashSet};

use crate::bytes::{bytes_at, le_f32_at, le_u16_at};
use crate::error::{Result, format_error, le_u32_at};
use crate::wmo::{WorldCoords, transform_to_adt};

/// Size in bytes of one `MDDF` placement record.
pub const MDDF_ENTRY_SIZE: usize = 36;

/// `MDDF` flag `0x0040`: `name_id` is an M2 `FileDataID`.
pub const MDDF_FLAG_USE_FILEDATAID: u16 = 0x0040;

/// Size in bytes of one `MD20` vertex record.
pub const M2_VERTEX_SIZE: usize = 48;

/// Size in bytes of one `MD20` material record.
pub const M2_MATERIAL_SIZE: usize = 4;

/// Size in bytes of one `.skin` submesh record.
pub const M2_SKIN_SECTION_SIZE: usize = 48;

/// Size in bytes of one `.skin` batch record.
pub const M2_BATCH_SIZE: usize = 24;

/// Minimum size in bytes of the `MD20` header that is read.
pub const M2_HEADER_MIN_SIZE: usize = 0xB8;

/// Size in bytes of the `.skin` header that follows the magic.
pub const SKIN_HEADER_SIZE: usize = 48;

/// One M2 placement parsed from an `_obj0.adt` `MDDF` record.
#[derive(Debug, Clone, PartialEq)]
pub struct MddfEntry {
    /// M2 `FileDataID` when the name is stored directly (`flags & 0x0040`), else `None`.
    pub file_data_id: Option<u32>,
    /// Normalized M2 client path from `MMDX`/`MMID` when the name is not a `FileDataID`, else `None`.
    pub name_path: Option<String>,
    /// Globally unique placement identifier across ADTs.
    pub unique_id: u32,
    /// World placement `(x_east, z_up, y_south)` in yards, as stored (widened from `f32`).
    pub position: [f64; 3],
    /// Euler rotation `(rx, ry, rz)` in degrees.
    pub rotation_deg: [f64; 3],
    /// Uniform scale: `raw_scale / 1024`, or `1.0` when `raw_scale` is `0`.
    pub scale: f64,
    /// The stored 16-bit scale field.
    pub raw_scale: u16,
    /// Raw 16-bit `MDDF` flags.
    pub flags: u16,
}

/// Parsed M2 model: geometry, texture tables and skin list.
#[derive(Debug, Clone, PartialEq)]
pub struct M2Header {
    /// Local vertex positions in yards, `+Z` up.
    pub vertices: Vec<[f32; 3]>,
    /// Primary texture coordinates (`uv1`) per vertex.
    pub uvs: Vec<[f32; 2]>,
    /// `MD20` texture combo indirection: `textureComboIndex` to an index in `texture_fdids`.
    pub tex_lookup: Vec<u16>,
    /// `.skin` `FileDataIDs` from `SFID`: LOD0 first, lower-detail LOD skins after.
    pub skin_fdids: Vec<u32>,
    /// Diffuse BLP `FileDataIDs` from `TXID`.
    pub texture_fdids: Vec<u32>,
    /// True when the `LDV1` chunk is present.
    pub has_ldv1: bool,
    /// Root `MD20` bounding box `(min, max)`.
    pub bounding_box: ([f32; 3], [f32; 3]),
    /// `blending_mode` of each material: `0` opaque, `1` alpha key, `>= 2` alpha or additive.
    pub materials_blending_modes: Vec<u16>,
}

/// Triangles of one `.skin` file, resolved to model vertices and diffuse textures.
#[derive(Debug, Clone, PartialEq)]
pub struct M2SkinMesh {
    /// Triangle vertex indices into [`M2Header::vertices`].
    pub triangles: Vec<[u32; 3]>,
    /// Diffuse texture `FileDataID` of each triangle, `0` when untextured or out of range.
    pub triangle_texture_fdids: Vec<u32>,
    /// `boneCountMax` from the `.skin` header at offset `0x2C`.
    pub bone_count_max: u32,
    /// Diffuse `FileDataIDs` (`> 0`) of batches whose material has `blending_mode >= 1`.
    pub alpha_texture_fdids: HashSet<u32>,
}

/// Iterates the chunks of a modern M2 file: forward 4-byte ASCII IDs, not reversed.
///
/// # Arguments
///
/// * `data` - Raw bytes of the chunked M2 file.
///
/// # Returns
///
/// `(chunk_id, payload)` pairs in file order.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a header is truncated or a payload runs past the end of `data`.
fn iter_m2_chunks(data: &[u8]) -> Result<Vec<([u8; 4], &[u8])>> {
    let mut chunks = Vec::new();
    let mut position = 0usize;
    while position < data.len() {
        let header = bytes_at(data, position, 8)
            .map_err(|_| format_error("M2 chunk header is truncated"))?;
        let id = [header[0], header[1], header[2], header[3]];
        let size = le_u32_at(header, 4)? as usize;
        let start = position + 8;
        let end = start
            .checked_add(size)
            .filter(|end| *end <= data.len())
            .ok_or_else(|| format_error("M2 chunk runs past the end of the file"))?;
        chunks.push((id, &data[start..end]));
        position = end;
    }
    Ok(chunks)
}

/// Reads a payload of little-endian `u32` values.
///
/// # Arguments
///
/// * `payload` - The chunk payload.
/// * `chunk_name` - Chunk ID used in error messages.
///
/// # Returns
///
/// The values in order.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the length is not a multiple of 4.
fn unpack_u32_list(payload: &[u8], chunk_name: &str) -> Result<Vec<u32>> {
    if payload.len() % 4 != 0 {
        return Err(format_error(format!(
            "{chunk_name} chunk is {} bytes, expected a multiple of 4",
            payload.len()
        )));
    }
    payload
        .chunks_exact(4)
        .map(|record| le_u32_at(record, 0))
        .collect()
}

/// Locates the `MD20` block of an M2 file.
///
/// # Arguments
///
/// * `data` - Raw bytes of the `.m2` file.
///
/// # Returns
///
/// The payload of the first `MD21` chunk (forward ID), or the whole input when it starts with the bare `MD20` magic.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the input is shorter than 4 bytes, the chunk framing is malformed, or
/// no `MD21` chunk exists.
pub(crate) fn md20_block(data: &[u8]) -> Result<&[u8]> {
    if data.len() < 4 {
        return Err(format_error(format!(
            "M2 file is {} bytes, expected at least 4",
            data.len()
        )));
    }
    if &data[..4] == b"MD20" {
        return Ok(data);
    }
    for (id, payload) in iter_m2_chunks(data)? {
        if &id == b"MD21" {
            return Ok(payload);
        }
    }
    Err(format_error("M2 file has no MD21 or MD20 header"))
}

/// Parses an M2 model: a chunked file (`MD21` with `SFID`, `TXID`, `LDV1`) or a raw `MD20` file.
///
/// # Arguments
///
/// * `data` - Raw bytes of the `.m2` file.
///
/// # Returns
///
/// The parsed model.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the framing is malformed, `MD21`/`MD20` is missing or truncated, `SFID` or
/// `TXID` has a bad length, or a vertex, material or lookup array runs past the `MD20` payload.
#[allow(
    clippy::too_many_lines,
    reason = "one pass over the MD20 arrays, kept as the Python reader reads them"
)]
pub fn parse_m2(data: &[u8]) -> Result<M2Header> {
    let md20 = md20_block(data)?;
    let mut skin_fdids: Vec<u32> = Vec::new();
    let mut texture_fdids: Vec<u32> = Vec::new();
    let mut has_ldv1 = false;

    if &data[..4] != b"MD20" {
        for (id, payload) in iter_m2_chunks(data)? {
            match &id {
                b"SFID" => skin_fdids = unpack_u32_list(payload, "SFID")?,
                b"TXID" => texture_fdids = unpack_u32_list(payload, "TXID")?,
                b"LDV1" => has_ldv1 = true,
                _ => {}
            }
        }
    }

    if md20.len() < M2_HEADER_MIN_SIZE {
        return Err(format_error(format!(
            "MD20 header is {} bytes, expected at least {M2_HEADER_MIN_SIZE}",
            md20.len()
        )));
    }
    if &md20[..4] != b"MD20" {
        return Err(format_error(format!(
            "Expected MD20 magic inside M2 header, got {:?}",
            String::from_utf8_lossy(&md20[..4])
        )));
    }

    let n_vertices = le_u32_at(md20, 0x3C)? as usize;
    let ofs_vertices = le_u32_at(md20, 0x40)? as usize;
    let n_materials = le_u32_at(md20, 0x70)? as usize;
    let ofs_materials = le_u32_at(md20, 0x74)? as usize;
    let n_tex_lookup = le_u32_at(md20, 0x80)? as usize;
    let ofs_tex_lookup = le_u32_at(md20, 0x84)? as usize;
    let bounding_box = (
        [
            le_f32_at(md20, 0xA0)?,
            le_f32_at(md20, 0xA4)?,
            le_f32_at(md20, 0xA8)?,
        ],
        [
            le_f32_at(md20, 0xAC)?,
            le_f32_at(md20, 0xB0)?,
            le_f32_at(md20, 0xB4)?,
        ],
    );

    let mut vertices = Vec::new();
    let mut uvs = Vec::new();
    if n_vertices != 0 {
        let verts_end = ofs_vertices as u64 + n_vertices as u64 * M2_VERTEX_SIZE as u64;
        if verts_end > md20.len() as u64 {
            return Err(format_error(format!(
                "MD20 vertices [{ofs_vertices}, {verts_end}) exceed MD20 payload size ({})",
                md20.len()
            )));
        }
        for index in 0..n_vertices {
            let base = ofs_vertices + index * M2_VERTEX_SIZE;
            vertices.push([
                le_f32_at(md20, base)?,
                le_f32_at(md20, base + 4)?,
                le_f32_at(md20, base + 8)?,
            ]);
            uvs.push([le_f32_at(md20, base + 32)?, le_f32_at(md20, base + 36)?]);
        }
    }

    let mut materials_blending_modes = Vec::new();
    if n_materials != 0 {
        let materials_end = ofs_materials as u64 + n_materials as u64 * M2_MATERIAL_SIZE as u64;
        if materials_end > md20.len() as u64 {
            return Err(format_error(format!(
                "MD20 materials [{ofs_materials}, {materials_end}) exceed MD20 payload size ({})",
                md20.len()
            )));
        }
        for index in 0..n_materials {
            materials_blending_modes.push(le_u16_at(
                md20,
                ofs_materials + index * M2_MATERIAL_SIZE + 2,
            )?);
        }
    }

    let mut tex_lookup = Vec::new();
    if n_tex_lookup != 0 {
        let lookup_end = ofs_tex_lookup as u64 + n_tex_lookup as u64 * 2;
        if lookup_end > md20.len() as u64 {
            return Err(format_error(format!(
                "MD20 tex_lookup [{ofs_tex_lookup}, {lookup_end}) exceed MD20 payload size ({})",
                md20.len()
            )));
        }
        for index in 0..n_tex_lookup {
            tex_lookup.push(le_u16_at(md20, ofs_tex_lookup + index * 2)?);
        }
    }

    Ok(M2Header {
        vertices,
        uvs,
        tex_lookup,
        skin_fdids,
        texture_fdids,
        has_ldv1,
        bounding_box,
        materials_blending_modes,
    })
}

/// Resolves a batch `textureComboIndex` through the texture lookup to a diffuse `FileDataID`.
///
/// # Arguments
///
/// * `m2` - The parsed model with its lookup and texture tables.
/// * `texture_combo_index` - Index into `tex_lookup`, from the batch.
///
/// # Returns
///
/// The `FileDataID`, or `0` when either index is out of range.
fn resolve_batch_texture_fdid(m2: &M2Header, texture_combo_index: u16) -> u32 {
    let Some(tex_index) = m2.tex_lookup.get(texture_combo_index as usize) else {
        return 0;
    };
    m2.texture_fdids
        .get(*tex_index as usize)
        .copied()
        .unwrap_or(0)
}

/// Parses a `.skin` file into triangles and per-triangle diffuse `FileDataIDs`.
///
/// Local skin indices resolve through `skin_vertices[skin_indices] + vertex_base`, where `vertex_base` is `bone_count_max`
/// for a LOD skin of a model with `LDV1`, and `0` otherwise. Each submesh is emitted once, using the first batch that
/// has a diffuse texture, in the order the batches name the submeshes.
///
/// # Arguments
///
/// * `skin_bytes` - Raw bytes of the `.skin` file.
/// * `m2` - The parent model.
/// * `is_lod_skin` - True for a secondary LOD skin (`SFID[1:]`).
///
/// # Returns
///
/// The resolved mesh.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the magic or header is wrong, a buffer exceeds the file, a batch names a
/// missing submesh, a submesh range is invalid, or a resolved vertex is out of the model's range.
#[allow(
    clippy::too_many_lines,
    reason = "one pass over the skin buffers, kept as the Python reader reads them"
)]
#[allow(
    clippy::cast_possible_truncation,
    reason = "submesh ranges are built from u16 fields and checked against the index count"
)]
pub fn parse_skin(skin_bytes: &[u8], m2: &M2Header, is_lod_skin: bool) -> Result<M2SkinMesh> {
    if skin_bytes.len() < SKIN_HEADER_SIZE {
        return Err(format_error(format!(
            "SKIN file is {} bytes, expected at least {SKIN_HEADER_SIZE}",
            skin_bytes.len()
        )));
    }
    if &skin_bytes[..4] != b"SKIN" {
        return Err(format_error(format!(
            "Expected SKIN magic, got {:?}",
            String::from_utf8_lossy(&skin_bytes[..4])
        )));
    }

    let n_verts = le_u32_at(skin_bytes, 4)? as usize;
    let ofs_verts = le_u32_at(skin_bytes, 8)? as usize;
    let n_indices = le_u32_at(skin_bytes, 12)? as usize;
    let ofs_indices = le_u32_at(skin_bytes, 16)? as usize;
    let n_submeshes = le_u32_at(skin_bytes, 28)? as usize;
    let ofs_submeshes = le_u32_at(skin_bytes, 32)? as usize;
    let n_batches = le_u32_at(skin_bytes, 36)? as usize;
    let ofs_batches = le_u32_at(skin_bytes, 40)? as usize;
    let bone_count_max = le_u32_at(skin_bytes, 44)?;

    if n_verts == 0 || n_indices == 0 || n_submeshes == 0 || n_batches == 0 {
        return Ok(M2SkinMesh {
            triangles: Vec::new(),
            triangle_texture_fdids: Vec::new(),
            bone_count_max,
            alpha_texture_fdids: HashSet::new(),
        });
    }

    let ends = [
        ("vertices", ofs_verts as u64 + n_verts as u64 * 2),
        ("indices", ofs_indices as u64 + n_indices as u64 * 2),
        (
            "submeshes",
            ofs_submeshes as u64 + n_submeshes as u64 * M2_SKIN_SECTION_SIZE as u64,
        ),
        (
            "batches",
            ofs_batches as u64 + n_batches as u64 * M2_BATCH_SIZE as u64,
        ),
    ];
    for (label, end) in ends {
        if end > skin_bytes.len() as u64 {
            return Err(format_error(format!(
                "SKIN {label} end {end} exceeds file size ({})",
                skin_bytes.len()
            )));
        }
    }

    let mut skin_vertices = Vec::with_capacity(n_verts);
    for index in 0..n_verts {
        skin_vertices.push(u32::from(le_u16_at(skin_bytes, ofs_verts + index * 2)?));
    }
    let mut skin_indices = Vec::with_capacity(n_indices);
    for index in 0..n_indices {
        skin_indices.push(u32::from(le_u16_at(skin_bytes, ofs_indices + index * 2)?));
    }

    let large_index_buffer = skin_indices.len() > 65_535;
    let mut submesh_ranges: Vec<(u64, u64)> = Vec::with_capacity(n_submeshes);
    for index in 0..n_submeshes {
        let base = ofs_submeshes + index * M2_SKIN_SECTION_SIZE;
        let level = u64::from(le_u16_at(skin_bytes, base + 2)?);
        let start_tri = u64::from(le_u16_at(skin_bytes, base + 8)?)
            + if large_index_buffer { level << 16 } else { 0 };
        let n_tri_indices = u64::from(le_u16_at(skin_bytes, base + 10)?);
        submesh_ranges.push((start_tri, n_tri_indices));
    }

    let mut selected: Vec<(usize, u32)> = Vec::new();
    let mut position_of: HashMap<usize, usize> = HashMap::new();
    let mut alpha_texture_fdids = HashSet::new();
    for index in 0..n_batches {
        let base = ofs_batches + index * M2_BATCH_SIZE;
        let sub_idx = le_u16_at(skin_bytes, base + 4)? as usize;
        let mat_idx = le_u16_at(skin_bytes, base + 10)? as usize;
        let tex_combo_idx = le_u16_at(skin_bytes, base + 16)?;
        if sub_idx >= n_submeshes {
            return Err(format_error(format!(
                "SKIN batch {index} references submesh {sub_idx} >= n_submeshes ({n_submeshes})"
            )));
        }
        let tex_fdid = resolve_batch_texture_fdid(m2, tex_combo_idx);
        if tex_fdid > 0
            && m2
                .materials_blending_modes
                .get(mat_idx)
                .is_some_and(|mode| *mode >= 1)
        {
            alpha_texture_fdids.insert(tex_fdid);
        }
        match position_of.get(&sub_idx) {
            None => {
                position_of.insert(sub_idx, selected.len());
                selected.push((sub_idx, tex_fdid));
            }
            Some(&position) => {
                if selected[position].1 == 0 && tex_fdid > 0 {
                    selected[position].1 = tex_fdid;
                }
            }
        }
    }

    let vertex_base = if m2.has_ldv1 && is_lod_skin {
        bone_count_max
    } else {
        0
    };
    let vertex_limit = m2.vertices.len();
    let mut triangles = Vec::new();
    let mut triangle_texture_fdids = Vec::new();
    for (sub_idx, tex_fdid) in selected {
        let (start_idx, n_tri_indices) = submesh_ranges[sub_idx];
        if n_tri_indices == 0 {
            continue;
        }
        if n_tri_indices % 3 != 0 || start_idx + n_tri_indices > skin_indices.len() as u64 {
            return Err(format_error(format!(
                "SKIN submesh {sub_idx} range [{start_idx}, {}) invalid for {} indices",
                start_idx + n_tri_indices,
                skin_indices.len()
            )));
        }
        let start = start_idx as usize;
        let end = start + n_tri_indices as usize;
        let slice = &skin_indices[start..end];
        let max_index = slice.iter().copied().max().unwrap_or(0);
        if max_index as usize >= skin_vertices.len() {
            return Err(format_error(format!(
                "SKIN submesh {sub_idx} references skin vertex {max_index} with only {} skin vertices",
                skin_vertices.len()
            )));
        }
        let globals: Vec<u32> = slice
            .iter()
            .map(|index| skin_vertices[*index as usize].wrapping_add(vertex_base))
            .collect();
        let max_global = globals.iter().copied().max().unwrap_or(0);
        if vertex_limit == 0 || max_global as usize >= vertex_limit {
            return Err(format_error(format!(
                "SKIN submesh {sub_idx} resolves vertex {max_global} with only {vertex_limit} M2 vertices (vertex_base={vertex_base})"
            )));
        }
        for corner in globals.chunks_exact(3) {
            triangles.push([corner[0], corner[1], corner[2]]);
            triangle_texture_fdids.push(tex_fdid);
        }
    }

    Ok(M2SkinMesh {
        triangles,
        triangle_texture_fdids,
        bone_count_max,
        alpha_texture_fdids,
    })
}

/// Transforms the local vertices of an M2 placement into ADT coordinates and yard elevations.
///
/// # Arguments
///
/// * `entry` - The `MDDF` placement: position, rotation and scale.
/// * `vertices` - Local M2 vertices.
///
/// # Returns
///
/// The transformed coordinates, one entry per vertex.
#[must_use]
pub fn mddf_to_world_coords(entry: &MddfEntry, vertices: &[[f32; 3]]) -> WorldCoords {
    transform_to_adt(vertices, entry.scale, entry.rotation_deg, entry.position)
}

#[cfg(test)]
mod tests {
    use super::{md20_block, parse_m2};
    use crate::WowReadError;
    use crate::test_fixtures::{forward_chunk, md20, md21};

    fn three_vertex_md20() -> Vec<u8> {
        let vertices = [
            ([1.0, 2.0, 3.0], [0.25, 0.75]),
            ([4.0, 5.0, 6.0], [0.5, 0.5]),
            ([7.0, 8.0, 9.0], [1.0, 0.0]),
        ];
        md20(&vertices, &[2, 0], [-1.0, -2.0, -3.0, 7.0, 8.0, 9.0], &[])
    }

    fn words(values: &[u32]) -> Vec<u8> {
        values
            .iter()
            .flat_map(|value| value.to_le_bytes())
            .collect()
    }

    #[test]
    fn parses_chunked_and_legacy_md20() {
        let block = three_vertex_md20();
        let chunked = [
            md21(&block),
            forward_chunk("LDV1", &[0u8; 16]),
            forward_chunk("SFID", &words(&[9001, 9002])),
            forward_chunk("TXID", &words(&[3001, 0, 3002])),
        ]
        .concat();

        let parsed = parse_m2(&chunked).unwrap();

        assert!(parsed.has_ldv1);
        assert_eq!(parsed.skin_fdids, vec![9001, 9002]);
        assert_eq!(parsed.texture_fdids, vec![3001, 0, 3002]);
        assert_eq!(parsed.tex_lookup, vec![2, 0]);
        assert_eq!(parsed.bounding_box, ([-1.0, -2.0, -3.0], [7.0, 8.0, 9.0]));
        assert_eq!(
            parsed.vertices,
            vec![[1.0, 2.0, 3.0], [4.0, 5.0, 6.0], [7.0, 8.0, 9.0]]
        );
        assert_eq!(parsed.uvs, vec![[0.25, 0.75], [0.5, 0.5], [1.0, 0.0]]);

        let legacy = parse_m2(&block).unwrap();
        assert!(!legacy.has_ldv1);
        assert!(legacy.skin_fdids.is_empty());
        assert!(legacy.texture_fdids.is_empty());
        assert_eq!(legacy.tex_lookup, vec![2, 0]);
        assert_eq!(legacy.vertices, parsed.vertices);

        let missing = parse_m2(&forward_chunk("SFID", &words(&[123])));
        assert!(
            matches!(missing, Err(WowReadError::Format(ref text)) if text.contains("MD21 or MD20"))
        );
    }

    #[test]
    fn md20_block_finds_the_chunked_and_the_bare_payload() {
        let block = three_vertex_md20();
        let chunked = [
            forward_chunk("SFID", &words(&[1])),
            md21(&block),
            md21(b"MD20second"),
        ]
        .concat();

        assert_eq!(md20_block(&chunked).unwrap(), block.as_slice());
        assert_eq!(md20_block(&block).unwrap(), block.as_slice());
    }

    #[test]
    fn md20_block_rejects_short_unframed_and_missing_blocks() {
        assert!(matches!(md20_block(&[]), Err(WowReadError::Format(_))));
        assert!(matches!(md20_block(b"MD2"), Err(WowReadError::Format(_))));
        assert!(matches!(md20_block(b"MD21"), Err(WowReadError::Format(_))));
        let overrun = [b"MD21".as_slice(), &99u32.to_le_bytes(), b"abc"].concat();
        assert!(matches!(md20_block(&overrun), Err(WowReadError::Format(_))));
        let no_block = forward_chunk("TXID", &words(&[1]));
        assert!(matches!(
            md20_block(&no_block),
            Err(WowReadError::Format(_))
        ));
    }
}
