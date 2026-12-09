//! Per-chunk liquid summaries of a root ADT, from its `MH2O` chunk.
//!
//! Port of the summary half of the Python `wowread.adt` module (`parse_mh2o_chunks` and `read_mh2o_chunks`). An ADT is
//! split into 16 x 16 map chunks, and each chunk into 8 x 8 liquid tiles. The `MH2O` chunk holds, for each of the 256
//! chunks, a 12-byte header that gives the offset of its liquid instances. Each 24-byte instance names a liquid type, a
//! rectangle of tiles, an optional 64-bit bitmap of the tiles that hold liquid and an optional block of vertex heights.
//!
//! The offsets count from the first byte after the chunk header (the payload). Only the summary is ported here: the
//! per-cell liquid map and the depth map belong to the terrain tile bake, which is not part of the liquids and dem
//! stages.

use std::collections::{BTreeMap, BTreeSet};

use crate::adt_heights::{first_payload, read_array, read_f32};
use crate::error::{Result, format_error};

/// Map chunks per side of one ADT.
const CHUNKS_PER_SIDE: usize = 16;

/// Number of map chunks in one ADT.
const CHUNK_COUNT: usize = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE;

/// Liquid tiles per side of one map chunk.
const TILES_PER_CHUNK_SIDE: usize = 8;

/// Size in bytes of one chunk header: `offset_instances`, `layer_count` and `offset_attributes`, three `u32`.
const CHUNK_HEADER_SIZE: usize = 12;

/// Size in bytes of one liquid instance record.
const INSTANCE_SIZE: usize = 24;

/// Size in bytes of the 64-bit exists bitmap of an instance.
const EXISTS_BITMAP_SIZE: usize = 8;

/// Liquid type id reserved for cells that hold no liquid. It may not be used by an instance.
const NO_LIQUID: u16 = 0xFFFF;

/// Liquid type ids of rivers.
const RIVER_LIQUID_TYPES: &[u16] = &[1288];

/// Liquid type ids of lakes and springs.
const LAKE_LIQUID_TYPES: &[u16] = &[5, 1240, 1306, 1319, 1320, 1324, 1325, 1337, 1343];

/// Liquid type ids of the ocean.
const OCEAN_LIQUID_TYPES: &[u16] = &[1250];

/// Liquid type ids of magma, slime, tar and swamps, which take priority over every other water.
const SPECIAL_LIQUID_TYPES: &[u16] = &[7, 1267, 1268, 1269, 1284, 1297, 1313, 1338, 1339, 1340, 1345, 1347, 1348, 1349];

/// Predominant liquid summary of one `MCNK` map chunk.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChunkLiquid {
    /// Predominant liquid type id of the chunk.
    pub liquid_type: u16,
    /// Mean surface height in yards, from the active vertices, or from the instance header bounds when there are none.
    pub mean_height: f64,
    /// Downhill gradient along X in yards per liquid tile (`-dh/dx`, positive is east).
    pub grad_x: f64,
    /// Downhill gradient along Y in yards per liquid tile (`-dh/dy`, positive is south).
    pub grad_y: f64,
}

/// One liquid instance record of an `MH2O` chunk, with its offsets resolved.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Instance {
    /// Liquid type id, already checked not to be `NO_LIQUID`.
    liquid_type: u16,
    /// Liquid vertex format field of the header (`liquid_object_or_lvf`).
    lvf: u16,
    /// Lower height bound in yards, from the header.
    min_height: f32,
    /// Upper height bound in yards, from the header.
    max_height: f32,
    /// First tile column inside the 8 x 8 chunk.
    x_offset: usize,
    /// First tile row inside the 8 x 8 chunk.
    y_offset: usize,
    /// Tile width of the rectangle.
    width: usize,
    /// Tile height of the rectangle.
    height: usize,
    /// Payload offset of the exists bitmap, or 0 when the instance has none.
    exists_at: usize,
    /// Payload offset of the vertex heights, or 0 when the instance has none.
    vertices_at: usize,
}

/// Parses the `MH2O` payload of a root ADT into one liquid summary per map chunk.
///
/// When a chunk has several instances, the instance with the highest tier wins: special liquids, then rivers, then
/// lakes, then ocean. Ties are broken by the number of active tiles, then by the later layer. An instance with no
/// active tile is skipped.
///
/// # Arguments
///
/// * `payload` - The `MH2O` payload, the bytes after its chunk header.
///
/// # Returns
///
/// 256 entries in `chunk_y * 16 + chunk_x` order: `Some` for a chunk with an active instance, otherwise `None`.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk headers are truncated, an instance or bitmap runs past the
/// payload, a rectangle leaves its 8 x 8 chunk, or a liquid type equals `NO_LIQUID`.
pub fn parse_mh2o_chunks(payload: &[u8]) -> Result<Vec<Option<ChunkLiquid>>> {
    let (raw_by_chunk, next_start) = collect_instances(payload)?;
    let mut out = vec![None; CHUNK_COUNT];
    for (chunk_index, instances) in raw_by_chunk.iter().enumerate() {
        let mut best: Option<((u8, usize, usize), ChunkLiquid)> = None;
        for (layer_idx, instance) in instances.iter().enumerate() {
            let Some((active_count, summary)) = summarize_instance(payload, &next_start, instance)? else {
                continue;
            };
            let rank = (liquid_priority(instance.liquid_type), active_count, layer_idx);
            if best.as_ref().is_none_or(|(best_rank, _)| rank > *best_rank) {
                best = Some((rank, summary));
            }
        }
        if let Some(slot) = out.get_mut(chunk_index) {
            *slot = best.map(|(_, summary)| summary);
        }
    }
    Ok(out)
}

/// Reads the per-chunk liquid summaries of a root ADT.
///
/// The top-level chunks are walked lazily, so damage after the `MH2O` chunk is not reached.
///
/// # Arguments
///
/// * `root_adt` - The bytes of the root `.adt` file.
///
/// # Returns
///
/// `None` when the file has no `MH2O` chunk, otherwise the 256 entries of [`parse_mh2o_chunks`].
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the top-level chunks before the `MH2O` chunk are malformed, or the
/// `MH2O` payload is malformed.
pub fn read_mh2o_chunks(root_adt: &[u8]) -> Result<Option<Vec<Option<ChunkLiquid>>>> {
    match first_payload(root_adt, *b"MH2O")? {
        Some(payload) => Ok(Some(parse_mh2o_chunks(payload)?)),
        None => Ok(None),
    }
}

/// Collects the raw instances of every chunk and the boundaries of the payload blocks.
///
/// # Arguments
///
/// * `payload` - The `MH2O` payload.
///
/// # Returns
///
/// The instances per chunk, in layer order, and a map from each block start to the start of the next block. The last
/// block ends at the payload length.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk headers are truncated, an instance runs past the payload, a
/// rectangle leaves its 8 x 8 chunk, or a liquid type equals `NO_LIQUID`.
fn collect_instances(payload: &[u8]) -> Result<(Vec<Vec<Instance>>, BTreeMap<usize, usize>)> {
    let headers_size = CHUNK_COUNT * CHUNK_HEADER_SIZE;
    if payload.len() < headers_size {
        return Err(format_error(format!(
            "MH2O payload is {} bytes, the 256 chunk headers need {headers_size}",
            payload.len()
        )));
    }

    let mut raw_by_chunk: Vec<Vec<Instance>> = vec![Vec::new(); CHUNK_COUNT];
    let mut block_starts: BTreeSet<usize> = BTreeSet::from([payload.len()]);
    for chunk_index in 0..CHUNK_COUNT {
        let header_at = chunk_index * CHUNK_HEADER_SIZE;
        let offset_instances = read_offset(payload, header_at)?;
        let layer_count = read_offset(payload, header_at + 4)?;
        let offset_attributes = read_offset(payload, header_at + 8)?;
        if offset_instances != 0 {
            block_starts.insert(offset_instances);
        }
        if offset_attributes != 0 {
            block_starts.insert(offset_attributes);
        }
        for layer in 0..layer_count {
            let instance_at = offset_instances + layer * INSTANCE_SIZE;
            if instance_at + INSTANCE_SIZE > payload.len() {
                return Err(format_error(format!("MH2O instance of chunk {chunk_index} runs past the payload")));
            }
            let instance = read_instance(payload, instance_at)?;
            if instance.x_offset + instance.width > TILES_PER_CHUNK_SIDE
                || instance.y_offset + instance.height > TILES_PER_CHUNK_SIDE
            {
                return Err(format_error(format!("MH2O instance of chunk {chunk_index} leaves its 8 x 8 tiles")));
            }
            check_liquid_value(instance.liquid_type)?;
            if instance.exists_at != 0 {
                block_starts.insert(instance.exists_at);
            }
            if instance.vertices_at != 0 {
                block_starts.insert(instance.vertices_at);
            }
            if let Some(chunk) = raw_by_chunk.get_mut(chunk_index) {
                chunk.push(instance);
            }
        }
    }

    let sorted: Vec<usize> = block_starts.into_iter().collect();
    let next_start = sorted.windows(2).map(|pair| (pair[0], pair[1])).collect();
    Ok((raw_by_chunk, next_start))
}

/// Reads one 24-byte liquid instance record.
///
/// # Arguments
///
/// * `payload` - The `MH2O` payload.
/// * `at` - Offset of the record in the payload.
///
/// # Returns
///
/// The record, with its offsets as `usize`.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the record runs past the payload.
fn read_instance(payload: &[u8], at: usize) -> Result<Instance> {
    let liquid_type = read_u16(payload, at)?;
    let lvf = read_u16(payload, at + 2)?;
    let min_height = read_f32(payload, at + 4)?;
    let max_height = read_f32(payload, at + 8)?;
    let [x_offset, y_offset, width, height] = read_array::<4>(payload, at + 12)?;
    let exists_at = read_offset(payload, at + 16)?;
    let vertices_at = read_offset(payload, at + 20)?;
    Ok(Instance {
        liquid_type,
        lvf,
        min_height,
        max_height,
        x_offset: usize::from(x_offset),
        y_offset: usize::from(y_offset),
        width: usize::from(width),
        height: usize::from(height),
        exists_at,
        vertices_at,
    })
}

/// Checks that a liquid type id can be stored in a cell.
///
/// # Arguments
///
/// * `liquid_type` - The liquid type id of an instance.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the id equals `NO_LIQUID`, which is reserved for empty cells.
fn check_liquid_value(liquid_type: u16) -> Result<()> {
    if liquid_type == NO_LIQUID {
        return Err(format_error(format!("liquid type {liquid_type} is reserved for empty cells")));
    }
    Ok(())
}

/// Reads a little-endian `u32` offset or count at `at`, as `usize`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first byte.
///
/// # Returns
///
/// The decoded value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than four bytes are available at `at`, or the value does not fit
/// in `usize`.
fn read_offset(data: &[u8], at: usize) -> Result<usize> {
    let value = u32::from_le_bytes(read_array::<4>(data, at)?);
    usize::try_from(value).map_err(|_| format_error(format!("MH2O offset {value} does not fit in memory")))
}

/// Reads a little-endian `u16` at `at`.
///
/// # Arguments
///
/// * `data` - Bytes to read from.
/// * `at` - Byte offset of the first byte.
///
/// # Returns
///
/// The decoded value.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when fewer than two bytes are available at `at`.
fn read_u16(data: &[u8], at: usize) -> Result<u16> {
    Ok(u16::from_le_bytes(read_array::<2>(data, at)?))
}

/// Reads the 64-bit exists bitmap of an instance.
///
/// # Arguments
///
/// * `payload` - The `MH2O` payload.
/// * `exists_at` - Offset of the bitmap, or 0 when the instance has none.
///
/// # Returns
///
/// The bitmap, or `None` when the instance has no bitmap, in which case every tile of its rectangle holds liquid.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the bitmap runs past the payload.
fn exists_mask(payload: &[u8], exists_at: usize) -> Result<Option<u64>> {
    if exists_at == 0 {
        return Ok(None);
    }
    if exists_at + EXISTS_BITMAP_SIZE > payload.len() {
        return Err(format_error("MH2O exists bitmap runs past the payload"));
    }
    Ok(Some(u64::from_le_bytes(read_array::<8>(payload, exists_at)?)))
}

/// Returns the layer priority tier of a liquid type: special liquids beat rivers, rivers beat lakes, lakes beat ocean.
///
/// # Arguments
///
/// * `liquid_type` - The liquid type id.
///
/// # Returns
///
/// 4 for special liquids, 3 for rivers, 2 for lakes and springs, 1 for ocean, and 0 for any other id.
fn liquid_priority(liquid_type: u16) -> u8 {
    if SPECIAL_LIQUID_TYPES.contains(&liquid_type) {
        4
    } else if RIVER_LIQUID_TYPES.contains(&liquid_type) {
        3
    } else if LAKE_LIQUID_TYPES.contains(&liquid_type) {
        2
    } else if OCEAN_LIQUID_TYPES.contains(&liquid_type) {
        1
    } else {
        0
    }
}

/// Infers the liquid vertex format (LVF) from the header field, or from the size of the vertex block.
///
/// Header values below 42 are taken as they are. Larger values are inferred from the bytes per vertex, which is the
/// distance from the vertex block to the next block divided by the vertex count.
///
/// # Arguments
///
/// * `lvf` - The header field.
/// * `vertices_at` - Payload offset of the vertex block, or 0 when absent.
/// * `nv` - Vertex count of the instance grid, `(width + 1) * (height + 1)`.
/// * `next_start` - Map from each block start to the start of the following block.
///
/// # Returns
///
/// The inferred format (`0`, `1`, `2` or `3`), or `None` when it cannot be determined.
fn infer_lvf(lvf: u16, vertices_at: usize, nv: usize, next_start: &BTreeMap<usize, usize>) -> Option<u16> {
    if lvf < 42 {
        return Some(lvf);
    }
    if vertices_at == 0 || nv == 0 {
        return None;
    }
    let next = *next_start.get(&vertices_at)?;
    let vertex_bytes = next - vertices_at;
    if vertex_bytes % nv != 0 {
        return None;
    }
    match vertex_bytes / nv {
        5 => Some(0),
        8 => Some(1),
        1 => Some(2),
        9 => Some(3),
        _ => None,
    }
}

/// Sums floats the way CPython 3.12's built-in `sum` does: Neumaier compensated summation, starting from zero.
///
/// # Arguments
///
/// * `values` - The values to add, in order.
///
/// # Returns
///
/// The compensated sum.
fn python_sum(values: impl IntoIterator<Item = f64>) -> f64 {
    let mut total = 0.0_f64;
    let mut compensation = 0.0_f64;
    for value in values {
        let next = total + value;
        if total.abs() >= value.abs() {
            compensation += (total - next) + value;
        } else {
            compensation += (value - next) + total;
        }
        total = next;
    }
    if compensation != 0.0 && compensation.is_finite() {
        total += compensation;
    }
    total
}

/// Fits the plane `h(x, y) = a * x + b * y + c` by least squares.
///
/// # Arguments
///
/// * `points` - The `(x, y, height)` samples, in tile units (`+x` east, `+y` south).
///
/// # Returns
///
/// `(dh/dx, dh/dy)` in yards per tile, or `None` for fewer than three points or a degenerate (collinear) set.
fn fit_plane_gradient(points: &[(f64, f64, f64)]) -> Option<(f64, f64)> {
    let count = points.len();
    if count < 3 {
        return None;
    }
    let n = count as f64;
    let mean_x = python_sum(points.iter().map(|p| p.0)) / n;
    let mean_y = python_sum(points.iter().map(|p| p.1)) / n;
    let mean_h = python_sum(points.iter().map(|p| p.2)) / n;
    let sxx = python_sum(points.iter().map(|p| (p.0 - mean_x) * (p.0 - mean_x)));
    let syy = python_sum(points.iter().map(|p| (p.1 - mean_y) * (p.1 - mean_y)));
    let sxy = python_sum(points.iter().map(|p| (p.0 - mean_x) * (p.1 - mean_y)));
    let sxh = python_sum(points.iter().map(|p| (p.0 - mean_x) * (p.2 - mean_h)));
    let syh = python_sum(points.iter().map(|p| (p.1 - mean_y) * (p.2 - mean_h)));
    let det = sxx * syy - sxy * sxy;
    if det.abs() < 1e-9 {
        return None;
    }
    Some(((sxh * syy - syh * sxy) / det, (syh * sxx - sxh * sxy) / det))
}

/// Summarizes one instance: its active tile count, mean height and downhill gradient.
///
/// The active vertices are the corners of the active tiles. When the instance has a usable vertex block, the mean
/// height is the mean of the finite active vertex heights, and the gradient is the negated plane fit of those heights
/// (so the flow points downhill). Without vertices, the mean is the midpoint of the header bounds and the gradient is 0.
///
/// # Arguments
///
/// * `payload` - The `MH2O` payload.
/// * `next_start` - Map from each block start to the start of the following block.
/// * `instance` - The instance to summarize.
///
/// # Returns
///
/// `Some((active_tile_count, summary))`, or `None` when the instance has no active tile.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the exists bitmap runs past the payload.
fn summarize_instance(
    payload: &[u8],
    next_start: &BTreeMap<usize, usize>,
    instance: &Instance,
) -> Result<Option<(usize, ChunkLiquid)>> {
    let exists = exists_mask(payload, instance.exists_at)?;
    let mut active_verts: BTreeSet<(usize, usize)> = BTreeSet::new();
    let mut active_count = 0usize;
    for ty in instance.y_offset..instance.y_offset + instance.height {
        for tx in instance.x_offset..instance.x_offset + instance.width {
            if exists.is_some_and(|mask| (mask >> (ty * TILES_PER_CHUNK_SIDE + tx)) & 1 == 0) {
                continue;
            }
            active_count += 1;
            let lx = tx - instance.x_offset;
            let ly = ty - instance.y_offset;
            active_verts.insert((lx, ly));
            active_verts.insert((lx + 1, ly));
            active_verts.insert((lx, ly + 1));
            active_verts.insert((lx + 1, ly + 1));
        }
    }
    if active_count == 0 {
        return Ok(None);
    }

    let min_h = f64::from(instance.min_height);
    let max_h = f64::from(instance.max_height);
    let safe_min = if min_h.is_finite() { min_h } else { 0.0 };
    let safe_max = if max_h.is_finite() { max_h } else { safe_min };
    let mut mean_height = (safe_min + safe_max) * 0.5;
    let mut grad_x = 0.0_f64;
    let mut grad_y = 0.0_f64;

    let nv = (instance.width + 1) * (instance.height + 1);
    let inferred_lvf = infer_lvf(instance.lvf, instance.vertices_at, nv, next_start);
    if instance.vertices_at != 0
        && nv > 0
        && matches!(inferred_lvf, Some(0 | 1 | 3))
        && instance.vertices_at + nv * 4 <= payload.len()
    {
        let heights = (0..nv)
            .map(|index| read_f32(payload, instance.vertices_at + index * 4).map(f64::from))
            .collect::<Result<Vec<f64>>>()?;
        let mut points: Vec<(f64, f64, f64)> = Vec::new();
        for &(vx, vy) in &active_verts {
            let index = vy * (instance.width + 1) + vx;
            if let Some(&height) = heights.get(index).filter(|height| height.is_finite()) {
                points.push((vx as f64, vy as f64, height));
            }
        }
        if !points.is_empty() {
            let hs: Vec<f64> = points.iter().map(|p| p.2).collect();
            mean_height = python_sum(hs.iter().copied()) / hs.len() as f64;
            let spread = hs.iter().copied().fold(f64::NEG_INFINITY, f64::max)
                - hs.iter().copied().fold(f64::INFINITY, f64::min);
            if (safe_max - safe_min) > 0.01 || spread > 0.01 {
                if let Some((dh_dx, dh_dy)) = fit_plane_gradient(&points) {
                    grad_x = -dh_dx;
                    grad_y = -dh_dy;
                }
            }
        }
    }

    Ok(Some((
        active_count,
        ChunkLiquid { liquid_type: instance.liquid_type, mean_height, grad_x, grad_y },
    )))
}
