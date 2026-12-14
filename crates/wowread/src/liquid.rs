//! ADT `MH2O` liquid chunk parser: per-cell liquid types, per-chunk heights/gradients, and liquid depths.
//!
//! An ADT is split into `16 x 16` map chunks (`MCNK`), and each chunk into `8 x 8` liquid tiles, so one ADT has
//! `128 x 128` liquid cells. The `MH2O` chunk holds 256 12-byte chunk headers pointing to `SMLiquidInstance` entries,
//! optional 64-bit exists bitmaps, and optional vertex height/depth blocks.

use std::collections::BTreeSet;
use std::ops::Bound;

use crate::adt::ChunkWalk;
use crate::error::{Result, format_error, le_u32_at};

/// Map chunks (`MCNK`) per side of one ADT.
pub const CHUNKS_PER_SIDE: usize = crate::adt::CHUNKS_PER_SIDE;
/// Liquid tiles per side of one map chunk.
pub const TILES_PER_CHUNK_SIDE: usize = 8;
/// Liquid cells per side of one ADT (`16 * 8 = 128`).
pub const CELLS_PER_SIDE: usize = CHUNKS_PER_SIDE * TILES_PER_CHUNK_SIDE;
/// Sentinel cell value indicating no liquid is present; any other `u16` is a liquid type id.
pub const NO_LIQUID: u16 = 0xFFFF;

/// Number of `MCNK` chunks in one ADT.
const CHUNK_COUNT: usize = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE;
/// Byte size of one `MH2O` chunk header (`3 x u32`).
const CHUNK_HEADER_LEN: usize = 12;
/// Byte size of one `SMLiquidInstance` (`<HHffBBBBII`).
const INSTANCE_LEN: usize = 24;
/// Byte size of an exists bitmap (`u64`).
const EXISTS_BITMAP_LEN: usize = 8;
/// Minimum determinant magnitude for a non-degenerate least-squares plane fit.
const MIN_PLANE_DET: f64 = 1e-9;
/// Minimum height span (in yards) required before computing a surface gradient.
const MIN_GRADIENT_SPAN: f64 = 0.01;

const RIVER_LIQUID_TYPES: &[u16] = &[1288];
const LAKE_LIQUID_TYPES: &[u16] = &[5, 1240, 1279, 1306, 1319, 1320, 1324, 1325, 1337, 1343];
const OCEAN_LIQUID_TYPES: &[u16] = &[1250, 1251];
const SPECIAL_LIQUID_TYPES: &[u16] = &[
    7, 1267, 1268, 1269, 1284, 1297, 1313, 1338, 1339, 1340, 1345, 1347, 1348, 1349,
];

/// Full `8 x 8` sub-cell existence mask and `9 x 9` vertex height grid for one `MCNK` chunk.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChunkLiquidSurface {
    /// Predominant liquid type id (`u16`) in the chunk.
    pub liquid_type: u16,
    /// Bitmask of active `8 x 8` sub-cells (`bit = sy * 8 + sx`, `sx, sy in 0..8`).
    pub exists_mask: u64,
    /// `9 x 9` vertex heights in yards (`vy * 9 + vx`, `vx, vy in 0..9`).
    pub vertex_heights: [f32; 81],
}

/// Predominant `MH2O` liquid summary for one `MCNK` map chunk.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChunkLiquid {
    /// Predominant liquid type id (`u16`) in the chunk.
    pub liquid_type: u16,
    /// Mean surface height in yards from active vertices or instance header bounds.
    pub mean_height: f64,
    /// Downhill gradient X component (`-dh/dx`, positive = East) in yards per liquid tile.
    pub grad_x: f64,
    /// Downhill gradient Y component (`-dh/dy`, positive = South) in yards per liquid tile.
    pub grad_y: f64,
}

/// Raw unpacked fields of one `SMLiquidInstance`.
#[derive(Debug, Clone, Copy)]
struct RawInstance {
    liquid_type: u16,
    lvf: u16,
    min_h: f32,
    max_h: f32,
    x_off: u8,
    y_off: u8,
    width: u8,
    height: u8,
    exists_at: usize,
    vertices_at: usize,
}

/// Reads a little-endian `u16` at `at`.
fn le_u16_at(data: &[u8], at: usize) -> Result<u16> {
    let bytes = data
        .get(at..at + 2)
        .ok_or_else(|| format_error(format!("need 2 bytes at offset {at}, have {}", data.len())))?;
    Ok(u16::from_le_bytes([bytes[0], bytes[1]]))
}

/// Reads a little-endian `u64` at `at`.
fn le_u64_at(data: &[u8], at: usize) -> Result<u64> {
    let bytes = data
        .get(at..at + 8)
        .ok_or_else(|| format_error(format!("need 8 bytes at offset {at}, have {}", data.len())))?;
    Ok(u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]))
}

/// Reads a little-endian `f32` at `at`.
fn le_f32_at(data: &[u8], at: usize) -> Result<f32> {
    let bytes = data
        .get(at..at + 4)
        .ok_or_else(|| format_error(format!("need 4 bytes at offset {at}, have {}", data.len())))?;
    Ok(f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

/// Validates that a liquid type id is not the [`NO_LIQUID`] sentinel.
fn check_liquid_value(liquid_type: u16) -> Result<u16> {
    if liquid_type == NO_LIQUID {
        return Err(format_error(format!(
            "liquid type {liquid_type} is reserved for empty cells"
        )));
    }
    Ok(liquid_type)
}

/// Reads the optional 64-bit exists bitmap of an `SMLiquidInstance`.
fn exists_mask(payload: &[u8], exists_at: usize) -> Result<Option<u64>> {
    if exists_at == 0 {
        return Ok(None);
    }
    if exists_at.saturating_add(EXISTS_BITMAP_LEN) > payload.len() {
        return Err(format_error("MH2O exists bitmap runs past the payload"));
    }
    Ok(Some(le_u64_at(payload, exists_at)?))
}

/// Returns whether tile `(tile_x, tile_y)` inside an 8 x 8 chunk is active according to `exists`.
fn tile_exists(exists: Option<u64>, tile_x: usize, tile_y: usize) -> bool {
    match exists {
        None => true,
        Some(mask) => ((mask >> (tile_y * TILES_PER_CHUNK_SIDE + tile_x)) & 1) != 0,
    }
}

/// Unpacks and validates one `SMLiquidInstance` at `instance_at`.
fn read_instance(payload: &[u8], chunk_index: usize, instance_at: usize) -> Result<RawInstance> {
    if instance_at.saturating_add(INSTANCE_LEN) > payload.len() {
        return Err(format_error(format!(
            "MH2O instance of chunk {chunk_index} runs past the payload"
        )));
    }
    let liquid_type = check_liquid_value(le_u16_at(payload, instance_at)?)?;
    let lvf = le_u16_at(payload, instance_at + 2)?;
    let min_h = le_f32_at(payload, instance_at + 4)?;
    let max_h = le_f32_at(payload, instance_at + 8)?;
    let x_off = payload[instance_at + 12];
    let y_off = payload[instance_at + 13];
    let width = payload[instance_at + 14];
    let height = payload[instance_at + 15];
    if usize::from(x_off) + usize::from(width) > TILES_PER_CHUNK_SIDE
        || usize::from(y_off) + usize::from(height) > TILES_PER_CHUNK_SIDE
    {
        return Err(format_error(format!(
            "MH2O instance of chunk {chunk_index} leaves its 8 x 8 tiles"
        )));
    }
    let exists_at = usize::try_from(le_u32_at(payload, instance_at + 16)?).unwrap_or(usize::MAX);
    let vertices_at = usize::try_from(le_u32_at(payload, instance_at + 20)?).unwrap_or(usize::MAX);
    Ok(RawInstance {
        liquid_type,
        lvf,
        min_h,
        max_h,
        x_off,
        y_off,
        width,
        height,
        exists_at,
        vertices_at,
    })
}

/// Collects raw `MH2O` instances per chunk and the sorted block start offsets for LVF size inference.
fn collect_mh2o_instances(payload: &[u8]) -> Result<(Vec<Vec<RawInstance>>, BTreeSet<usize>)> {
    let headers_size = CHUNK_COUNT * CHUNK_HEADER_LEN;
    if payload.len() < headers_size {
        return Err(format_error(format!(
            "MH2O payload is {} bytes, the {CHUNK_COUNT} chunk headers need {headers_size}",
            payload.len()
        )));
    }

    let mut raw_by_chunk = vec![Vec::new(); CHUNK_COUNT];
    let mut block_starts = BTreeSet::new();
    block_starts.insert(payload.len());

    for (chunk_index, chunk_instances) in raw_by_chunk.iter_mut().enumerate() {
        let header_at = chunk_index * CHUNK_HEADER_LEN;
        let offset_instances =
            usize::try_from(le_u32_at(payload, header_at)?).unwrap_or(usize::MAX);
        let layer_count = usize::try_from(le_u32_at(payload, header_at + 4)?).unwrap_or(usize::MAX);
        let offset_attributes =
            usize::try_from(le_u32_at(payload, header_at + 8)?).unwrap_or(usize::MAX);

        if offset_instances != 0 {
            block_starts.insert(offset_instances);
        }
        if offset_attributes != 0 {
            block_starts.insert(offset_attributes);
        }

        for layer in 0..layer_count {
            let instance_at = offset_instances
                .checked_add(layer.saturating_mul(INSTANCE_LEN))
                .ok_or_else(|| {
                    format_error(format!(
                        "MH2O instance of chunk {chunk_index} runs past the payload"
                    ))
                })?;
            let inst = read_instance(payload, chunk_index, instance_at)?;
            if inst.exists_at != 0 {
                block_starts.insert(inst.exists_at);
            }
            if inst.vertices_at != 0 {
                block_starts.insert(inst.vertices_at);
            }
            chunk_instances.push(inst);
        }
    }

    Ok((raw_by_chunk, block_starts))
}

/// Returns the immediately following block offset after `at`, if `at` precedes a known boundary.
fn next_block_start(block_starts: &BTreeSet<usize>, at: usize) -> Option<usize> {
    block_starts
        .range((Bound::Excluded(at), Bound::Unbounded))
        .next()
        .copied()
}

/// Infers the `MH2O` liquid vertex format (`0..=3`) from `lvf` or the vertex block byte size.
fn infer_lvf(
    lvf: u16,
    vertices_at: usize,
    nv: usize,
    block_starts: &BTreeSet<usize>,
) -> Option<u16> {
    if lvf < 42 {
        return Some(lvf);
    }
    if vertices_at == 0 || nv == 0 {
        return None;
    }
    let next = next_block_start(block_starts, vertices_at)?;
    let vert_bytes = next.checked_sub(vertices_at)?;
    if vert_bytes % nv != 0 {
        return None;
    }
    match vert_bytes / nv {
        5 => Some(0),
        8 => Some(1),
        1 => Some(2),
        9 => Some(3),
        _ => None,
    }
}

/// Returns the layer priority tier so special liquids and rivers beat lakes and oceans.
fn liquid_priority(liquid_type: u16) -> u8 {
    if SPECIAL_LIQUID_TYPES.contains(&liquid_type) {
        4
    } else if RIVER_LIQUID_TYPES.contains(&liquid_type) {
        3
    } else if LAKE_LIQUID_TYPES.contains(&liquid_type) {
        2
    } else {
        u8::from(OCEAN_LIQUID_TYPES.contains(&liquid_type))
    }
}

/// Fits `h(x, y) = a*x + b*y + c` by least squares on `(vx, vy, h)` points.
fn fit_plane_gradient(points: &[(f64, f64, f64)]) -> Option<(f64, f64)> {
    let count = points.len();
    if count < 3 {
        return None;
    }
    #[allow(
        clippy::cast_precision_loss,
        reason = "vertex count in a 9x9 chunk grid is at most 81"
    )]
    let n = count as f64;
    let mx = points.iter().map(|p| p.0).sum::<f64>() / n;
    let my = points.iter().map(|p| p.1).sum::<f64>() / n;
    let mh = points.iter().map(|p| p.2).sum::<f64>() / n;
    let mut sxx = 0.0;
    let mut syy = 0.0;
    let mut sxy = 0.0;
    let mut sxh = 0.0;
    let mut syh = 0.0;
    for &(vx, vy, h) in points {
        let dx = vx - mx;
        let dy = vy - my;
        let dh = h - mh;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
        sxh += dx * dh;
        syh += dy * dh;
    }
    let det = sxx * syy - sxy * sxy;
    if det.abs() < MIN_PLANE_DET {
        return None;
    }
    Some(((sxh * syy - syh * sxy) / det, (syh * sxx - sxh * sxy) / det))
}

/// Summarizes one `SMLiquidInstance` into `(active_tile_count, ChunkLiquid)`, or `None` when empty.
fn summarize_instance(
    payload: &[u8],
    block_starts: &BTreeSet<usize>,
    inst: RawInstance,
) -> Result<Option<(usize, ChunkLiquid)>> {
    let exists = exists_mask(payload, inst.exists_at)?;
    let x_off = usize::from(inst.x_off);
    let y_off = usize::from(inst.y_off);
    let width = usize::from(inst.width);
    let height = usize::from(inst.height);
    let stride = width + 1;

    let mut active_verts = vec![false; stride * (height + 1)];
    let mut active_count = 0usize;
    for ty in y_off..(y_off + height) {
        for tx in x_off..(x_off + width) {
            if !tile_exists(exists, tx, ty) {
                continue;
            }
            active_count += 1;
            let lx = tx - x_off;
            let ly = ty - y_off;
            active_verts[ly * stride + lx] = true;
            active_verts[ly * stride + lx + 1] = true;
            active_verts[(ly + 1) * stride + lx] = true;
            active_verts[(ly + 1) * stride + lx + 1] = true;
        }
    }
    if active_count == 0 {
        return Ok(None);
    }

    let safe_min = if inst.min_h.is_finite() {
        f64::from(inst.min_h)
    } else {
        0.0
    };
    let safe_max = if inst.max_h.is_finite() {
        f64::from(inst.max_h)
    } else {
        safe_min
    };
    let mut mean_height = (safe_min + safe_max) * 0.5;
    let mut grad_x = 0.0;
    let mut grad_y = 0.0;

    let nv = stride * (height + 1);
    let inferred_lvf = infer_lvf(inst.lvf, inst.vertices_at, nv, block_starts);
    if inst.vertices_at != 0
        && nv > 0
        && matches!(inferred_lvf, Some(0 | 1 | 3))
        && inst.vertices_at.saturating_add(nv * 4) <= payload.len()
    {
        let mut pts = Vec::with_capacity(nv);
        for vy in 0..=height {
            for vx in 0..=width {
                let idx = vy * stride + vx;
                if !active_verts[idx] {
                    continue;
                }
                let hv = f64::from(le_f32_at(payload, inst.vertices_at + idx * 4)?);
                if hv.is_finite() {
                    pts.push((
                        f64::from(u8::try_from(vx).unwrap_or(0)),
                        f64::from(u8::try_from(vy).unwrap_or(0)),
                        hv,
                    ));
                }
            }
        }
        if !pts.is_empty() {
            let mut sum_h = 0.0;
            let mut min_pt = f64::INFINITY;
            let mut max_pt = f64::NEG_INFINITY;
            for &(_, _, hv) in &pts {
                sum_h += hv;
                min_pt = min_pt.min(hv);
                max_pt = max_pt.max(hv);
            }
            #[allow(
                clippy::cast_precision_loss,
                reason = "vertex count in a 9x9 chunk grid is at most 81"
            )]
            {
                mean_height = sum_h / (pts.len() as f64);
            }
            if (safe_max - safe_min) > MIN_GRADIENT_SPAN || (max_pt - min_pt) > MIN_GRADIENT_SPAN {
                if let Some((dh_dx, dh_dy)) = fit_plane_gradient(&pts) {
                    // Negate uphill gradient (+dh/dx, +dh/dy) so flow points downhill (-grad h).
                    grad_x = -dh_dx;
                    grad_y = -dh_dy;
                }
            }
        }
    }

    Ok(Some((
        active_count,
        ChunkLiquid {
            liquid_type: inst.liquid_type,
            mean_height,
            grad_x,
            grad_y,
        },
    )))
}

/// Returns the `(width + 1) * (height + 1)` depth byte slice for one instance, or `None` when absent.
fn instance_depth_map<'a>(
    payload: &'a [u8],
    block_starts: &BTreeSet<usize>,
    inst: RawInstance,
) -> Option<&'a [u8]> {
    if inst.vertices_at == 0 {
        return None;
    }
    let nv = (usize::from(inst.width) + 1) * (usize::from(inst.height) + 1);
    if nv == 0 {
        return None;
    }
    let inferred_lvf = infer_lvf(inst.lvf, inst.vertices_at, nv, block_starts)?;
    let multiplier = match inferred_lvf {
        0 => 4,
        2 => 0,
        3 => 8,
        _ => return None,
    };
    let depth_at = inst.vertices_at.checked_add(multiplier * nv)?;
    let block_end = next_block_start(block_starts, inst.vertices_at)
        .unwrap_or(payload.len())
        .min(payload.len());
    let depth_end = depth_at.checked_add(nv)?;
    if depth_end > block_end {
        return None;
    }
    payload.get(depth_at..depth_end)
}

/// Parses the `MH2O` chunk payload into the `128 x 128` liquid cells of one ADT.
///
/// Each cell is [`NO_LIQUID`] or the liquid type id of the instance covering it. Where two layers overlap, the later
/// instance wins.
///
/// # Arguments
///
/// * `mh2o_payload` - The payload of the `MH2O` chunk, the bytes after its 8-byte header.
///
/// # Returns
///
/// Row-major `u16` values (`128 * 128`, index `y * 128 + x`).
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] if chunk headers are truncated, an instance or bitmap runs past the payload,
/// a rectangle leaves its `8 x 8` chunk, or a liquid type equals [`NO_LIQUID`].
pub fn parse_liquid_cells(mh2o_payload: &[u8]) -> Result<Vec<u16>> {
    let headers_size = CHUNK_COUNT * CHUNK_HEADER_LEN;
    if mh2o_payload.len() < headers_size {
        return Err(format_error(format!(
            "MH2O payload is {} bytes, the {CHUNK_COUNT} chunk headers need {headers_size}",
            mh2o_payload.len()
        )));
    }

    let mut cells = vec![NO_LIQUID; CELLS_PER_SIDE * CELLS_PER_SIDE];
    for chunk_index in 0..CHUNK_COUNT {
        let header_at = chunk_index * CHUNK_HEADER_LEN;
        let offset_instances =
            usize::try_from(le_u32_at(mh2o_payload, header_at)?).unwrap_or(usize::MAX);
        let layer_count =
            usize::try_from(le_u32_at(mh2o_payload, header_at + 4)?).unwrap_or(usize::MAX);
        let chunk_x = chunk_index % CHUNKS_PER_SIDE;
        let chunk_y = chunk_index / CHUNKS_PER_SIDE;

        for layer in 0..layer_count {
            let instance_at = offset_instances
                .checked_add(layer.saturating_mul(INSTANCE_LEN))
                .ok_or_else(|| {
                    format_error(format!(
                        "MH2O instance of chunk {chunk_index} runs past the payload"
                    ))
                })?;
            let inst = read_instance(mh2o_payload, chunk_index, instance_at)?;
            let exists = exists_mask(mh2o_payload, inst.exists_at)?;
            let x_off = usize::from(inst.x_off);
            let y_off = usize::from(inst.y_off);
            let width = usize::from(inst.width);
            let height = usize::from(inst.height);
            for tile_y in y_off..(y_off + height) {
                for tile_x in x_off..(x_off + width) {
                    if !tile_exists(exists, tile_x, tile_y) {
                        continue;
                    }
                    let x = chunk_x * TILES_PER_CHUNK_SIDE + tile_x;
                    let y = chunk_y * TILES_PER_CHUNK_SIDE + tile_y;
                    cells[y * CELLS_PER_SIDE + x] = inst.liquid_type;
                }
            }
        }
    }
    Ok(cells)
}

/// Returns the `128 x 128` liquid cells of a root `.adt` file, or `None` when it has no `MH2O` chunk.
///
/// # Arguments
///
/// * `root_adt` - Complete bytes of the root `.adt` file.
///
/// # Returns
///
/// `Some(cells)` as in [`parse_liquid_cells`], or `None` if no `MH2O` chunk is present.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] if top-level chunks are truncated or the `MH2O` payload is malformed.
pub fn read_liquid_cells(root_adt: &[u8]) -> Result<Option<Vec<u16>>> {
    for chunk in ChunkWalk::new(root_adt) {
        let (id, payload) = chunk?;
        if &id == b"MH2O" {
            return parse_liquid_cells(payload).map(Some);
        }
    }
    Ok(None)
}

/// Parses an `MH2O` chunk payload into per-`MCNK` chunk liquid summaries with heights and downhill gradients.
///
/// When a chunk has multiple layers, special liquids (magma, slime, tar, swamp) take priority over river (`1288`),
/// river takes priority over lakes/springs, and lakes take priority over ocean (`1250`). Ties within the same tier
/// are broken by active cell count, then by later layer index.
///
/// # Arguments
///
/// * `mh2o_payload` - The payload of the `MH2O` chunk, the bytes after its 8-byte header.
///
/// # Returns
///
/// A vector of 256 entries (`Some(ChunkLiquid)` or `None`), row-major (`chunk_y * 16 + chunk_x`).
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] if chunk headers are truncated, an instance or bitmap runs past the payload,
/// a rectangle leaves its `8 x 8` chunk, or a liquid type equals [`NO_LIQUID`].
/// Extracts `(active_tile_count, ChunkLiquidSurface)` for one `SMLiquidInstance`, or `None` when empty.
fn surface_from_instance(
    payload: &[u8],
    block_starts: &BTreeSet<usize>,
    inst: RawInstance,
) -> Result<Option<(usize, ChunkLiquidSurface)>> {
    let exists = exists_mask(payload, inst.exists_at)?;
    let x_off = usize::from(inst.x_off);
    let y_off = usize::from(inst.y_off);
    let width = usize::from(inst.width);
    let height = usize::from(inst.height);
    let stride = width + 1;

    let mut mask: u64 = 0;
    let mut active_count = 0usize;
    for ty in y_off..(y_off + height) {
        for tx in x_off..(x_off + width) {
            if tile_exists(exists, tx, ty) {
                mask |= 1_u64 << (ty * 8 + tx);
                active_count += 1;
            }
        }
    }
    if active_count == 0 {
        return Ok(None);
    }

    let safe_min = if inst.min_h.is_finite() {
        inst.min_h
    } else {
        0.0
    };
    let safe_max = if inst.max_h.is_finite() {
        inst.max_h
    } else {
        safe_min
    };
    let fallback_h = (safe_min + safe_max) * 0.5;
    let mut vertex_heights = [fallback_h; 81];

    let nv = stride * (height + 1);
    let inferred_lvf = infer_lvf(inst.lvf, inst.vertices_at, nv, block_starts);
    if inst.vertices_at != 0
        && nv > 0
        && matches!(inferred_lvf, Some(0 | 1 | 3))
        && inst.vertices_at.saturating_add(nv * 4) <= payload.len()
    {
        for vy in 0..=height {
            for vx in 0..=width {
                let idx = vy * stride + vx;
                let h = le_f32_at(payload, inst.vertices_at + idx * 4)?;
                if h.is_finite() {
                    let gx = x_off + vx;
                    let gy = y_off + vy;
                    if gx < 9 && gy < 9 {
                        vertex_heights[gy * 9 + gx] = h;
                    }
                }
            }
        }
    }

    Ok(Some((
        active_count,
        ChunkLiquidSurface {
            liquid_type: inst.liquid_type,
            exists_mask: mask,
            vertex_heights,
        },
    )))
}

/// Parses the `MH2O` chunk payload into 256 per-chunk [`ChunkLiquidSurface`] records.
///
/// # Returns
///
/// A vector of 256 entries (`Some(ChunkLiquidSurface)` or `None`), row-major (`chunk_y * 16 + chunk_x`).
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] on truncated headers, out-of-bounds bitmaps, or invalid liquid types.
pub fn parse_mh2o_surfaces(mh2o_payload: &[u8]) -> Result<Vec<Option<ChunkLiquidSurface>>> {
    let (raw_by_chunk, block_starts) = collect_mh2o_instances(mh2o_payload)?;
    let mut out = vec![None; CHUNK_COUNT];

    for (chunk_index, instances) in raw_by_chunk.into_iter().enumerate() {
        if instances.is_empty() {
            continue;
        }
        let mut best_rank: Option<(u8, usize, usize)> = None;
        let mut best_surface: Option<ChunkLiquidSurface> = None;
        for (layer_idx, inst) in instances.into_iter().enumerate() {
            let Some((active_count, surface)) =
                surface_from_instance(mh2o_payload, &block_starts, inst)?
            else {
                continue;
            };
            let rank = (liquid_priority(inst.liquid_type), active_count, layer_idx);
            if best_rank.is_none_or(|best| rank > best) {
                best_rank = Some(rank);
                best_surface = Some(surface);
            }
        }
        out[chunk_index] = best_surface;
    }

    Ok(out)
}

/// Parses the `MH2O` chunk payload into 256 per-chunk [`ChunkLiquid`] summaries.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] on truncated headers, out-of-bounds bitmaps, or invalid liquid types.
pub fn parse_mh2o_chunks(mh2o_payload: &[u8]) -> Result<Vec<Option<ChunkLiquid>>> {
    let (raw_by_chunk, block_starts) = collect_mh2o_instances(mh2o_payload)?;
    let mut out = vec![None; CHUNK_COUNT];

    for (chunk_index, instances) in raw_by_chunk.into_iter().enumerate() {
        if instances.is_empty() {
            continue;
        }
        let mut best_rank: Option<(u8, usize, usize)> = None;
        let mut best_summary: Option<ChunkLiquid> = None;
        for (layer_idx, inst) in instances.into_iter().enumerate() {
            let Some((active_count, summary)) =
                summarize_instance(mh2o_payload, &block_starts, inst)?
            else {
                continue;
            };
            let rank = (liquid_priority(inst.liquid_type), active_count, layer_idx);
            if best_rank.is_none_or(|best| rank > best) {
                best_rank = Some(rank);
                best_summary = Some(summary);
            }
        }
        out[chunk_index] = best_summary;
    }

    Ok(out)
}

/// Returns the per-chunk `MH2O` liquid summaries of a root `.adt` file, or `None` when it has no `MH2O` chunk.
///
/// # Arguments
///
/// * `root_adt` - Complete bytes of the root `.adt` file.
///
/// # Returns
///
/// The 256 `Option<ChunkLiquid>` entries as in [`parse_mh2o_chunks`], or `None` when the file has no `MH2O` chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] if top-level chunks are truncated or the `MH2O` payload is malformed.
/// Returns the per-chunk `MH2O` liquid surfaces of a root `.adt` file, or `None` when it has no `MH2O` chunk.
///
/// # Arguments
///
/// * `root_adt` - Complete bytes of the root `.adt` file.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the `MH2O` payload is malformed.
pub fn read_mh2o_surfaces(root_adt: &[u8]) -> Result<Option<Vec<Option<ChunkLiquidSurface>>>> {
    for chunk in ChunkWalk::new(root_adt) {
        let (id, payload) = chunk?;
        if &id == b"MH2O" {
            return parse_mh2o_surfaces(payload).map(Some);
        }
    }
    Ok(None)
}

/// Returns the per-chunk `MH2O` liquid summaries of a root `.adt` file, or `None` when it has no `MH2O` chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the `MH2O` payload is malformed.
pub fn read_mh2o_chunks(root_adt: &[u8]) -> Result<Option<Vec<Option<ChunkLiquid>>>> {
    for chunk in ChunkWalk::new(root_adt) {
        let (id, payload) = chunk?;
        if &id == b"MH2O" {
            return parse_mh2o_chunks(payload).map(Some);
        }
    }
    Ok(None)
}

/// Parses the `MH2O` chunk payload into the `128 x 128` liquid depth values (`0..=255`) of one ADT.
///
/// Each active liquid cell receives the rounded average of its 4 corner vertex depths from the instance `depth_map`
/// (`LVF 0`, `LVF 2`, or `LVF 3`). Cells covered by instances without a `depth_map` (`LVF 1`, `vertices_at == 0`,
/// unknown format, or truncated block) receive `255`. Empty cells remain `0`. Where layers overlap, later wins.
///
/// # Arguments
///
/// * `mh2o_payload` - The payload of the `MH2O` chunk, the bytes after its 8-byte header.
///
/// # Returns
///
/// Row-major `u8` depth values (`128 * 128`, index `y * 128 + x`).
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] if chunk headers are truncated, an instance or bitmap runs past the payload,
/// a rectangle leaves its `8 x 8` chunk, or a liquid type equals [`NO_LIQUID`].
pub fn parse_liquid_depths(mh2o_payload: &[u8]) -> Result<Vec<u8>> {
    let (raw_by_chunk, block_starts) = collect_mh2o_instances(mh2o_payload)?;
    let mut depths = vec![0_u8; CELLS_PER_SIDE * CELLS_PER_SIDE];

    for (chunk_index, instances) in raw_by_chunk.into_iter().enumerate() {
        if instances.is_empty() {
            continue;
        }
        let chunk_x = chunk_index % CHUNKS_PER_SIDE;
        let chunk_y = chunk_index / CHUNKS_PER_SIDE;
        for inst in instances {
            let exists = exists_mask(mh2o_payload, inst.exists_at)?;
            let depth_map = instance_depth_map(mh2o_payload, &block_starts, inst);
            let x_off = usize::from(inst.x_off);
            let y_off = usize::from(inst.y_off);
            let width = usize::from(inst.width);
            let height = usize::from(inst.height);
            let stride = width + 1;

            for tile_y in y_off..(y_off + height) {
                for tile_x in x_off..(x_off + width) {
                    if !tile_exists(exists, tile_x, tile_y) {
                        continue;
                    }
                    let cell_depth = match depth_map {
                        None => 255,
                        Some(map) => {
                            let lx = tile_x - x_off;
                            let ly = tile_y - y_off;
                            let row0 = ly * stride + lx;
                            let row1 = row0 + stride;
                            let sum = u16::from(map[row0])
                                + u16::from(map[row0 + 1])
                                + u16::from(map[row1])
                                + u16::from(map[row1 + 1]);
                            #[allow(
                                clippy::cast_possible_truncation,
                                clippy::cast_sign_loss,
                                reason = "average of four u8 values is always in 0..=255"
                            )]
                            {
                                (f64::from(sum) / 4.0).round_ties_even() as u8
                            }
                        }
                    };
                    let x = chunk_x * TILES_PER_CHUNK_SIDE + tile_x;
                    let y = chunk_y * TILES_PER_CHUNK_SIDE + tile_y;
                    depths[y * CELLS_PER_SIDE + x] = cell_depth;
                }
            }
        }
    }

    Ok(depths)
}

/// Returns the `128 x 128` liquid depth map of a root `.adt` file, or `None` when it has no `MH2O` chunk.
///
/// # Arguments
///
/// * `root_adt` - Complete bytes of the root `.adt` file.
///
/// # Returns
///
/// `Some(depths)` as in [`parse_liquid_depths`], or `None` when the file has no `MH2O` chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] if top-level chunks are truncated or the `MH2O` payload is malformed.
pub fn read_liquid_depths(root_adt: &[u8]) -> Result<Option<Vec<u8>>> {
    for chunk in ChunkWalk::new(root_adt) {
        let (id, payload) = chunk?;
        if &id == b"MH2O" {
            return parse_liquid_depths(payload).map(Some);
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::WowReadError;

    struct InstanceSpec<'a> {
        chunk_index: usize,
        liquid_type: u16,
        lvf: u16,
        min_h: f32,
        max_h: f32,
        x_off: u8,
        y_off: u8,
        width: u8,
        height: u8,
        exists: Option<u64>,
        heights: Option<&'a [f32]>,
        depths: Option<&'a [u8]>,
    }

    fn build_mh2o_payload(specs: &[InstanceSpec<'_>]) -> Vec<u8> {
        let mut by_chunk: Vec<Vec<&InstanceSpec<'_>>> = vec![Vec::new(); CHUNK_COUNT];
        for spec in specs {
            by_chunk[spec.chunk_index].push(spec);
        }

        let mut payload = vec![0_u8; CHUNK_COUNT * CHUNK_HEADER_LEN];
        for (chunk_index, list) in by_chunk.iter().enumerate() {
            if list.is_empty() {
                continue;
            }
            let offset_instances = u32::try_from(payload.len()).expect("offset fits u32");
            let layer_count = u32::try_from(list.len()).expect("count fits u32");
            let header_at = chunk_index * CHUNK_HEADER_LEN;
            payload[header_at..header_at + 4].copy_from_slice(&offset_instances.to_le_bytes());
            payload[header_at + 4..header_at + 8].copy_from_slice(&layer_count.to_le_bytes());

            let instances_start = payload.len();
            payload.resize(instances_start + list.len() * INSTANCE_LEN, 0);

            for (layer, spec) in list.iter().enumerate() {
                let exists_at = if let Some(mask) = spec.exists {
                    let at = u32::try_from(payload.len()).expect("offset fits u32");
                    payload.extend_from_slice(&mask.to_le_bytes());
                    at
                } else {
                    0
                };

                let vertices_at = if spec.heights.is_some() || spec.depths.is_some() {
                    let at = u32::try_from(payload.len()).expect("offset fits u32");
                    if let Some(hs) = spec.heights {
                        for h in hs {
                            payload.extend_from_slice(&h.to_le_bytes());
                        }
                    }
                    if let Some(ds) = spec.depths {
                        payload.extend_from_slice(ds);
                    }
                    at
                } else {
                    0
                };

                let at = instances_start + layer * INSTANCE_LEN;
                payload[at..at + 2].copy_from_slice(&spec.liquid_type.to_le_bytes());
                payload[at + 2..at + 4].copy_from_slice(&spec.lvf.to_le_bytes());
                payload[at + 4..at + 8].copy_from_slice(&spec.min_h.to_le_bytes());
                payload[at + 8..at + 12].copy_from_slice(&spec.max_h.to_le_bytes());
                payload[at + 12] = spec.x_off;
                payload[at + 13] = spec.y_off;
                payload[at + 14] = spec.width;
                payload[at + 15] = spec.height;
                payload[at + 16..at + 20].copy_from_slice(&exists_at.to_le_bytes());
                payload[at + 20..at + 24].copy_from_slice(&vertices_at.to_le_bytes());
            }
        }
        payload
    }

    fn wrap_chunk(id_le: [u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + payload.len());
        out.extend_from_slice(&id_le);
        out.extend_from_slice(&u32::try_from(payload.len()).expect("len").to_le_bytes());
        out.extend_from_slice(payload);
        out
    }

    #[test]
    fn read_liquid_cells_returns_none_without_mh2o() {
        let adt = wrap_chunk(*b"KNCM", &[0_u8; 128]);
        assert_eq!(read_liquid_cells(&adt).expect("valid chunks"), None);
        assert_eq!(read_mh2o_chunks(&adt).expect("valid chunks"), None);
        assert_eq!(read_liquid_depths(&adt).expect("valid chunks"), None);
    }

    #[test]
    fn parse_liquid_cells_handles_exists_bitmap_and_later_layer_win() {
        // Chunk 17 = (x=1, y=1). Layer 0 fills 2x2 at (0,0) with ocean 1250; layer 1 overwrites (1,1) via exists mask.
        let payload = build_mh2o_payload(&[
            InstanceSpec {
                chunk_index: 17,
                liquid_type: 1250,
                lvf: 1,
                min_h: 0.0,
                max_h: 0.0,
                x_off: 0,
                y_off: 0,
                width: 2,
                height: 2,
                exists: None,
                heights: None,
                depths: None,
            },
            InstanceSpec {
                chunk_index: 17,
                liquid_type: 1288,
                lvf: 1,
                min_h: 1.0,
                max_h: 1.0,
                x_off: 0,
                y_off: 0,
                width: 2,
                height: 2,
                exists: Some(1 << 9),
                heights: None,
                depths: None,
            },
        ]);
        let cells = parse_liquid_cells(&payload).expect("parse cells");
        assert_eq!(cells.len(), CELLS_PER_SIDE * CELLS_PER_SIDE);
        assert_eq!(cells[8 * CELLS_PER_SIDE + 8], 1250);
        assert_eq!(cells[8 * CELLS_PER_SIDE + 9], 1250);
        assert_eq!(cells[9 * CELLS_PER_SIDE + 8], 1250);
        assert_eq!(cells[9 * CELLS_PER_SIDE + 9], 1288);
        assert_eq!(cells[0], NO_LIQUID);
    }

    #[test]
    fn parse_mh2o_chunks_computes_plane_gradient_and_priority() {
        // 2x2 tile grid -> 3x3 vertices with h(vx, vy) = 10 - 0.5*vx + 0.25*vy.
        // Uphill gradient is (-0.5, +0.25), so downhill gradient (-dh/dx, -dh/dy) is (+0.5, -0.25).
        let mut heights = Vec::with_capacity(9);
        for vy in 0_u8..3 {
            for vx in 0_u8..3 {
                heights.push(10.0_f32 - 0.5 * f32::from(vx) + 0.25 * f32::from(vy));
            }
        }
        // Layer 0: ocean 1250 covering 8x8; Layer 1: river 1288 covering 2x2. River wins on priority tier.
        let payload = build_mh2o_payload(&[
            InstanceSpec {
                chunk_index: 0,
                liquid_type: 1250,
                lvf: 1,
                min_h: 0.0,
                max_h: 0.0,
                x_off: 0,
                y_off: 0,
                width: 8,
                height: 8,
                exists: None,
                heights: None,
                depths: None,
            },
            InstanceSpec {
                chunk_index: 0,
                liquid_type: 1288,
                lvf: 1,
                min_h: 9.0,
                max_h: 10.5,
                x_off: 0,
                y_off: 0,
                width: 2,
                height: 2,
                exists: None,
                heights: Some(&heights),
                depths: None,
            },
        ]);
        let chunks = parse_mh2o_chunks(&payload).expect("parse chunks");
        assert_eq!(chunks.len(), CHUNK_COUNT);
        let c0 = chunks[0].expect("chunk 0 present");
        assert_eq!(c0.liquid_type, 1288);
        assert!((c0.mean_height - 9.75).abs() < 1e-6);
        assert!((c0.grad_x - 0.5).abs() < 1e-6);
        assert!((c0.grad_y - (-0.25)).abs() < 1e-6);
        assert!(chunks[1].is_none());
    }

    #[test]
    fn parse_liquid_depths_infers_lvf_and_averages_corners() {
        // LVF >= 42 -> inferred from block size: 1x1 tiles => 4 vertices * 5 bytes = 20 bytes => LVF 0.
        // Depth map sits at vertices_at + 4 * nv = +16 bytes: corners [10, 20, 30, 41] => avg 25.25 -> 25.
        let payload = build_mh2o_payload(&[InstanceSpec {
            chunk_index: 0,
            liquid_type: 1240,
            lvf: 42,
            min_h: 0.0,
            max_h: 0.0,
            x_off: 2,
            y_off: 3,
            width: 1,
            height: 1,
            exists: None,
            heights: Some(&[0.0, 0.0, 0.0, 0.0]),
            depths: Some(&[10, 20, 30, 41]),
        }]);
        let adt = wrap_chunk(*b"O2HM", &payload);
        let depths = read_liquid_depths(&adt)
            .expect("valid adt")
            .expect("has MH2O");
        assert_eq!(depths[3 * CELLS_PER_SIDE + 2], 25);
        assert_eq!(depths[0], 0);
    }

    #[test]
    fn parse_mh2o_rejects_truncated_and_out_of_bounds_inputs() {
        assert!(matches!(
            parse_liquid_cells(&[0_u8; 10]),
            Err(WowReadError::Format(_))
        ));

        let bad_rect = build_mh2o_payload(&[InstanceSpec {
            chunk_index: 0,
            liquid_type: 1250,
            lvf: 1,
            min_h: 0.0,
            max_h: 0.0,
            x_off: 6,
            y_off: 0,
            width: 3,
            height: 1,
            exists: None,
            heights: None,
            depths: None,
        }]);
        assert!(matches!(
            parse_mh2o_chunks(&bad_rect),
            Err(WowReadError::Format(_))
        ));

        let bad_type = build_mh2o_payload(&[InstanceSpec {
            chunk_index: 0,
            liquid_type: NO_LIQUID,
            lvf: 1,
            min_h: 0.0,
            max_h: 0.0,
            x_off: 0,
            y_off: 0,
            width: 1,
            height: 1,
            exists: None,
            heights: None,
            depths: None,
        }]);
        assert!(matches!(
            parse_liquid_cells(&bad_type),
            Err(WowReadError::Format(_))
        ));
    }
}
