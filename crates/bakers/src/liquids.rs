//! The world liquid map, `world/liquids.png`: one 16 x 16 RGB patch per ADT with a liquid category and river flow.
//!
//! Port of the Python `liquid` module's `build_map_liquid_rgb_patches`, `_propagate_river_flow` and
//! `update_world_liquid_map`. Each chunk of the map is one pixel. The red channel is the category code (`0` ocean, `42`
//! lake, `85` river, `128` swamp, `170` magma, `212` slime, `255` tar). The green and blue channels are the unit downhill
//! flow vector of a river, encoded as `round((v * 0.5 + 0.5) * 255)`, or the neutral `(128, 128)` for other chunks.
//!
//! Lengths and dot products use [`py_hypot`], which reproduces CPython 3.12's `math.hypot`, so the flow vectors round
//! the same way as in the Python importer.

use std::collections::BTreeMap;

use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ExtendedColorType, ImageEncoder, Rgb, RgbImage};
use wowread::adt_liquid::ChunkLiquid;

use crate::error::EncodeError;
use crate::world::{Placement, world_cell};

/// Category code of ocean liquid.
pub const LIQUID_CODE_OCEAN: u8 = 0;
/// Category code of lakes and springs.
pub const LIQUID_CODE_LAKE: u8 = 42;
/// Category code of rivers, which carry a flow vector.
pub const LIQUID_CODE_RIVER: u8 = 85;
/// Category code of swamps.
pub const LIQUID_CODE_SWAMP: u8 = 128;
/// Category code of magma.
pub const LIQUID_CODE_MAGMA: u8 = 170;
/// Category code of slime.
pub const LIQUID_CODE_SLIME: u8 = 212;
/// Category code of tar.
pub const LIQUID_CODE_TAR: u8 = 255;

/// Side of one ADT's patch in the world map, in pixels: one pixel per map chunk.
pub const LIQUID_MAP_CELL_PX: usize = 16;

/// Number of pixels in one ADT patch.
const PATCH_PIXELS: usize = LIQUID_MAP_CELL_PX * LIQUID_MAP_CELL_PX;

/// Map chunks per side of one ADT.
const CHUNKS_PER_SIDE: usize = 16;

/// Number of map chunks in one ADT.
const CHUNK_COUNT: usize = CHUNKS_PER_SIDE * CHUNKS_PER_SIDE;

/// Liquid tiles per side of one map chunk, used to scale the local gradient.
const TILES_PER_CHUNK_SIDE: f64 = 8.0;

/// Flow byte written for chunks without a flow vector: the zero vector.
const FLOW_NEUTRAL_BYTE: u8 = 128;

/// Height drop, in yards, that counts as a slope toward a neighbouring water chunk.
const FLOW_SLOPE_THRESHOLD: f64 = 0.03;

/// Local height gradient above which a freshwater chunk is classified as a river.
const FLOW_LOCAL_GRAD_EPS: f64 = 1e-4;

/// Number of smoothing passes that spread river flow along the river.
const FLOW_SMOOTH_PASSES: usize = 8;

/// Vector length below which a flow vector counts as zero.
const UNIT_EPS: f64 = 1e-6;

/// Liquid type ids of the ocean category.
const OCEAN_TYPES: &[u16] = &[1250, 1251];

/// Liquid type ids of the lake category.
const LAKE_TYPES: &[u16] = &[5, 1240, 1279, 1306, 1319, 1320, 1324, 1325, 1337, 1343];

/// Liquid type ids of the river category.
const RIVER_TYPES: &[u16] = &[1288];

/// Liquid type ids of the swamp category.
const SWAMP_TYPES: &[u16] = &[1297, 1313, 1338, 1339, 1340];

/// Liquid type ids of the magma category.
const MAGMA_TYPES: &[u16] = &[7, 1267];

/// Liquid type ids of the slime category.
const SLIME_TYPES: &[u16] = &[1268, 1269, 1345, 1347, 1348, 1349];

/// Liquid type ids of the tar category.
const TAR_TYPES: &[u16] = &[1284];

/// One ADT patch of the world map: the `(category, flow x, flow y)` bytes of its 16 x 16 chunks, row-major.
pub type LiquidPatch = [[u8; 3]; PATCH_PIXELS];

/// Returns the category code of one liquid type id.
///
/// # Arguments
///
/// * `liquid_type` - The liquid type id of a map chunk.
///
/// # Returns
///
/// The category code, or `None` for an unknown liquid type id.
pub fn liquid_category_code(liquid_type: u16) -> Option<u8> {
    let table: [(&[u16], u8); 7] = [
        (OCEAN_TYPES, LIQUID_CODE_OCEAN),
        (LAKE_TYPES, LIQUID_CODE_LAKE),
        (RIVER_TYPES, LIQUID_CODE_RIVER),
        (SWAMP_TYPES, LIQUID_CODE_SWAMP),
        (MAGMA_TYPES, LIQUID_CODE_MAGMA),
        (SLIME_TYPES, LIQUID_CODE_SLIME),
        (TAR_TYPES, LIQUID_CODE_TAR),
    ];
    table.iter().find(|(types, _)| types.contains(&liquid_type)).map(|(_, code)| *code)
}

/// Euclidean norm of two values, computed as CPython 3.12's `math.hypot` computes it.
///
/// The norm is evaluated on exactly scaled values with compensated products and sums, then corrected once. The
/// result matches Python's to the last bit in practice, which matters because the flow bytes are rounded.
///
/// # Arguments
///
/// * `x` - First component.
/// * `y` - Second component.
///
/// # Returns
///
/// `sqrt(x * x + y * y)`, with infinities and NaN propagated as Python does.
pub fn py_hypot(x: f64, y: f64) -> f64 {
    let (x, y) = (x.abs(), y.abs());
    if x.is_infinite() || y.is_infinite() {
        return f64::INFINITY;
    }
    if x.is_nan() || y.is_nan() {
        return f64::NAN;
    }
    let max = x.max(y);
    if max == 0.0 {
        return max;
    }
    vector_norm([x, y], max)
}

/// The scaled norm of two values, given their maximum, as CPython's `vector_norm` computes it.
///
/// # Arguments
///
/// * `values` - The two non-negative components.
/// * `max` - The larger of the two, non-zero and finite.
///
/// # Returns
///
/// The norm of the two values.
fn vector_norm(values: [f64; 2], max: f64) -> f64 {
    let max_e = frexp_exponent(max);
    if max_e < -1023 {
        let scaled = [values[0] / f64::MIN_POSITIVE, values[1] / f64::MIN_POSITIVE];
        return f64::MIN_POSITIVE * vector_norm(scaled, max / f64::MIN_POSITIVE);
    }
    let scale = 2.0_f64.powi(-max_e);
    let mut csum = 1.0_f64;
    let mut frac1 = 0.0_f64;
    let mut frac2 = 0.0_f64;
    for value in values {
        let x = value * scale;
        let (pr_hi, pr_lo) = double_length_mul(x, x);
        let (sm_hi, sm_lo) = double_length_fast_sum(csum, pr_hi);
        csum = sm_hi;
        frac1 += pr_lo;
        frac2 += sm_lo;
    }
    let mut h = (csum - 1.0 + (frac1 + frac2)).sqrt();
    let (pr_hi, pr_lo) = double_length_mul(-h, h);
    let (sm_hi, sm_lo) = double_length_fast_sum(csum, pr_hi);
    csum = sm_hi;
    frac1 += pr_lo;
    frac2 += sm_lo;
    let correction = csum - 1.0 + (frac1 + frac2);
    h += correction / (2.0 * h);
    h / scale
}

/// The binary exponent `e` such that `value = m * 2^e` with `0.5 <= m < 1`, for a finite non-zero value.
///
/// # Arguments
///
/// * `value` - A finite, positive, non-zero value.
///
/// # Returns
///
/// The exponent, as `frexp` returns it.
#[allow(clippy::cast_possible_truncation, reason = "the exponent field is 11 bits, so the cast is exact")]
fn frexp_exponent(value: f64) -> i32 {
    let biased = ((value.to_bits() >> 52) & 0x7FF) as i32;
    if biased == 0 {
        // Subnormal: scale into the normal range first, then undo the scaling in the exponent.
        return frexp_exponent(value * 2.0_f64.powi(64)) - 64;
    }
    biased - 1022
}

/// Exact product of two doubles as a pair `(hi, lo)` with `hi + lo == x * y`.
///
/// # Arguments
///
/// * `x` - First factor.
/// * `y` - Second factor.
///
/// # Returns
///
/// The rounded product and its rounding error.
fn double_length_mul(x: f64, y: f64) -> (f64, f64) {
    let hi = x * y;
    (hi, x.mul_add(y, -hi))
}

/// Sum of two doubles as a pair `(hi, lo)` with `hi + lo == a + b`, assuming `|a| >= |b|`.
///
/// # Arguments
///
/// * `a` - The larger addend.
/// * `b` - The smaller addend.
///
/// # Returns
///
/// The rounded sum and its rounding error.
fn double_length_fast_sum(a: f64, b: f64) -> (f64, f64) {
    let hi = a + b;
    (hi, b - (hi - a))
}

/// Encodes one unit flow component as its byte, `round((component * 0.5 + 0.5) * 255)` clamped to `0..=255`.
///
/// # Arguments
///
/// * `component` - A unit vector component in `[-1, 1]`.
///
/// # Returns
///
/// The byte, where `128` stands for zero.
#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss, reason = "the value is clamped to 0..=255 first")]
fn encode_flow_byte(component: f64) -> u8 {
    ((component * 0.5 + 0.5) * 255.0).round_ties_even().clamp(0.0, 255.0) as u8
}

/// The neighbour offsets of radius 2 used by the slope search, with their squared distances.
///
/// # Returns
///
/// Every offset `(dx, dy, dx² + dy²)` in the 5 x 5 square except the origin, rows outer and columns inner.
fn radius_two_offsets() -> Vec<(isize, isize, f64)> {
    let mut offsets = Vec::with_capacity(24);
    for oy in -2..=2 {
        for ox in -2..=2 {
            if (ox, oy) != (0, 0) {
                offsets.push((ox, oy, ((ox * ox + oy * oy) as f64)));
            }
        }
    }
    offsets
}

/// The neighbour offsets of radius 1 used by the flow smoothing, with their inverse distances.
///
/// # Returns
///
/// Every offset `(dx, dy, 1 / hypot(dx, dy))` in the 3 x 3 square except the origin, rows outer and columns inner.
fn radius_one_offsets() -> Vec<(isize, isize, f64)> {
    let mut offsets = Vec::with_capacity(8);
    for oy in -1..=1 {
        for ox in -1..=1 {
            if (ox, oy) != (0, 0) {
                offsets.push((ox, oy, 1.0 / py_hypot(ox as f64, oy as f64)));
            }
        }
    }
    offsets
}

/// The per-chunk state of the whole map before the flow is computed.
#[derive(Debug)]
struct ChunkGrid {
    /// Chunks per row of the whole map.
    width: usize,
    /// Chunks per column of the whole map.
    height: usize,
    /// Category code of each chunk, updated when freshwater is classified.
    codes: Vec<u8>,
    /// Whether each chunk is ocean, lake or river.
    is_water: Vec<bool>,
    /// Mean surface height of each chunk, in yards.
    heights: Vec<f64>,
    /// Local gradient along X of each chunk, from its liquid summary.
    local_gx: Vec<f64>,
    /// Local gradient along Y of each chunk, from its liquid summary.
    local_gy: Vec<f64>,
    /// Flow along X of each river chunk, before and after smoothing.
    flow_x: Vec<f64>,
    /// Flow along Y of each river chunk, before and after smoothing.
    flow_y: Vec<f64>,
}

/// Builds the RGB category-and-flow patch of every ADT of one map.
///
/// Freshwater chunks (lake and river) become rivers when they are a river type, or when their height falls toward a
/// neighbouring water chunk or their local gradient is measurable. Other freshwater chunks stay lakes. River flow is
/// normalised and smoothed over 8 passes along the connected river chunks.
///
/// # Arguments
///
/// * `adt_chunks` - The 256 liquid summaries of each ADT, keyed by its map-local `(x, y)`.
/// * `placement` - Placement of the map, which gives its footprint and world offset.
///
/// # Returns
///
/// One patch per ADT, keyed by its world cell `(world_x, world_y)`.
///
/// # Errors
///
/// Returns [`EncodeError::Layout`] when an ADT lies outside the placement's footprint, and
/// [`EncodeError::InvalidInput`] when an ADT does not hold 256 chunk entries.
pub fn build_map_liquid_patches(
    adt_chunks: &BTreeMap<(i32, i32), Vec<Option<ChunkLiquid>>>,
    placement: &Placement,
) -> Result<BTreeMap<(i32, i32), LiquidPatch>, EncodeError> {
    let footprint = placement.footprint;
    let width = grid_extent(footprint.min_x, footprint.max_x)?;
    let height = grid_extent(footprint.min_y, footprint.max_y)?;
    let cells = width * height;
    let mut grid = ChunkGrid {
        width,
        height,
        codes: vec![LIQUID_CODE_OCEAN; cells],
        is_water: vec![false; cells],
        heights: vec![0.0; cells],
        local_gx: vec![0.0; cells],
        local_gy: vec![0.0; cells],
        flow_x: vec![0.0; cells],
        flow_y: vec![0.0; cells],
    };

    for (&(adt_x, adt_y), chunks) in adt_chunks {
        world_cell(placement, adt_x, adt_y)?;
        if chunks.len() != CHUNK_COUNT {
            return Err(EncodeError::InvalidInput(format!(
                "ADT ({adt_x}, {adt_y}) must have {CHUNK_COUNT} chunks, got {}",
                chunks.len()
            )));
        }
        let (base_x, base_y) = adt_base(placement, adt_x, adt_y)?;
        for (index, chunk) in chunks.iter().enumerate() {
            let Some(chunk) = chunk else {
                continue;
            };
            let Some(code) = liquid_category_code(chunk.liquid_type) else {
                continue;
            };
            let cell = (base_y + index / CHUNKS_PER_SIDE) * width + base_x + index % CHUNKS_PER_SIDE;
            grid.codes[cell] = code;
            grid.is_water[cell] = matches!(code, LIQUID_CODE_OCEAN | LIQUID_CODE_LAKE | LIQUID_CODE_RIVER);
            grid.heights[cell] = chunk.mean_height;
            grid.local_gx[cell] = chunk.grad_x;
            grid.local_gy[cell] = chunk.grad_y;
        }
    }

    classify_freshwater(&mut grid);
    propagate_river_flow(&mut grid);

    let mut patches = BTreeMap::new();
    for &(adt_x, adt_y) in adt_chunks.keys() {
        let world = world_cell(placement, adt_x, adt_y)?;
        let (base_x, base_y) = adt_base(placement, adt_x, adt_y)?;
        let mut patch = [[0_u8; 3]; PATCH_PIXELS];
        for cy in 0..CHUNKS_PER_SIDE {
            for cx in 0..CHUNKS_PER_SIDE {
                let cell = (base_y + cy) * width + base_x + cx;
                let code = grid.codes[cell];
                let pixel = if code == LIQUID_CODE_RIVER {
                    let (fx, fy) = (grid.flow_x[cell], grid.flow_y[cell]);
                    let mag = py_hypot(fx, fy);
                    if mag > UNIT_EPS {
                        [code, encode_flow_byte(fx / mag), encode_flow_byte(fy / mag)]
                    } else {
                        [code, FLOW_NEUTRAL_BYTE, FLOW_NEUTRAL_BYTE]
                    }
                } else {
                    [code, FLOW_NEUTRAL_BYTE, FLOW_NEUTRAL_BYTE]
                };
                patch[cy * CHUNKS_PER_SIDE + cx] = pixel;
            }
        }
        patches.insert(world, patch);
    }
    Ok(patches)
}

/// Returns the number of chunks along one axis of a footprint.
///
/// # Arguments
///
/// * `min` - The smallest ADT index of the footprint.
/// * `max` - The largest ADT index of the footprint, inclusive.
///
/// # Returns
///
/// The chunk count along the axis.
///
/// # Errors
///
/// Returns [`EncodeError::Layout`] when `max < min`.
fn grid_extent(min: i32, max: i32) -> Result<usize, EncodeError> {
    usize::try_from(max - min + 1)
        .map(|adts| adts * CHUNKS_PER_SIDE)
        .map_err(|_| EncodeError::Layout(format!("empty footprint {min}..={max}")))
}

/// Returns the top-left chunk of an ADT in the map-wide chunk grid.
///
/// # Arguments
///
/// * `placement` - Placement of the map.
/// * `adt_x` - ADT column in the map's own numbering.
/// * `adt_y` - ADT row in the map's own numbering.
///
/// # Returns
///
/// The chunk column and row of the ADT's first chunk.
///
/// # Errors
///
/// Returns [`EncodeError::Layout`] when the ADT lies before the footprint.
fn adt_base(placement: &Placement, adt_x: i32, adt_y: i32) -> Result<(usize, usize), EncodeError> {
    let footprint = placement.footprint;
    let base_x = usize::try_from((adt_x - footprint.min_x) * CHUNKS_PER_SIDE as i32)
        .map_err(|_| EncodeError::Layout(format!("ADT {adt_x},{adt_y} is outside the footprint")))?;
    let base_y = usize::try_from((adt_y - footprint.min_y) * CHUNKS_PER_SIDE as i32)
        .map_err(|_| EncodeError::Layout(format!("ADT {adt_x},{adt_y} is outside the footprint")))?;
    Ok((base_x, base_y))
}

/// Turns freshwater chunks into rivers where the water flows, and leaves the rest as lakes.
///
/// A chunk is a river when it is a river type, when its height falls by more than the slope threshold toward a
/// neighbouring water chunk within radius 2, or when its local gradient is measurable. The flow of a river is the
/// sum of those downhill steps plus the local gradient scaled to tiles.
///
/// # Arguments
///
/// * `grid` - The map state; its codes and flow vectors are updated in place.
fn classify_freshwater(grid: &mut ChunkGrid) {
    let offsets = radius_two_offsets();
    let width = grid.width;
    let height = grid.height;
    for cell in 0..grid.codes.len() {
        let code = grid.codes[cell];
        if code != LIQUID_CODE_LAKE && code != LIQUID_CODE_RIVER {
            continue;
        }
        let gx = (cell % width) as isize;
        let gy = (cell / width) as isize;
        let h_here = grid.heights[cell];
        let mut dx = 0.0_f64;
        let mut dy = 0.0_f64;
        for &(ox, oy, dist_sq) in &offsets {
            let Some(neighbour) = neighbour_index(gx + ox, gy + oy, width, height) else {
                continue;
            };
            if !grid.is_water[neighbour] {
                continue;
            }
            let diff = h_here - grid.heights[neighbour];
            if diff > FLOW_SLOPE_THRESHOLD {
                dx += (ox as f64 * diff) / dist_sq;
                dy += (oy as f64 * diff) / dist_sq;
            }
        }

        let lgx = grid.local_gx[cell];
        let lgy = grid.local_gy[cell];
        let lg_mag = py_hypot(lgx, lgy);
        dx += lgx * TILES_PER_CHUNK_SIDE;
        dy += lgy * TILES_PER_CHUNK_SIDE;
        let flow_len = py_hypot(dx, dy);

        if code == LIQUID_CODE_RIVER || flow_len > FLOW_SLOPE_THRESHOLD || lg_mag > FLOW_LOCAL_GRAD_EPS {
            grid.codes[cell] = LIQUID_CODE_RIVER;
            grid.flow_x[cell] = dx;
            grid.flow_y[cell] = dy;
        } else {
            grid.codes[cell] = LIQUID_CODE_LAKE;
        }
    }
}

/// Returns the index of a neighbouring chunk, or `None` when it lies outside the map.
///
/// # Arguments
///
/// * `nx` - Neighbour column.
/// * `ny` - Neighbour row.
/// * `width` - Chunks per row of the map.
/// * `height` - Chunks per column of the map.
///
/// # Returns
///
/// The row-major index of the neighbour, or `None` outside the map.
fn neighbour_index(nx: isize, ny: isize, width: usize, height: usize) -> Option<usize> {
    let column = usize::try_from(nx).ok().filter(|column| *column < width)?;
    let row = usize::try_from(ny).ok().filter(|row| *row < height)?;
    Some(row * width + column)
}

/// Normalises the river flow and smooths it along connected river chunks, as `_propagate_river_flow` does.
///
/// Every flow vector is first normalised, or set to zero when it is shorter than `UNIT_EPS`. Then 8 Jacobi passes run:
/// each river chunk blends its vector 3 : 1 with the normalised sum of its river neighbours' vectors. A flat chunk with no
/// flow takes the neighbours' direction outright.
///
/// # Arguments
///
/// * `grid` - The map state; the flow vectors are updated in place.
fn propagate_river_flow(grid: &mut ChunkGrid) {
    let offsets = radius_one_offsets();
    let width = grid.width;
    let height = grid.height;
    for cell in 0..grid.flow_x.len() {
        let mag = py_hypot(grid.flow_x[cell], grid.flow_y[cell]);
        if mag > UNIT_EPS {
            grid.flow_x[cell] /= mag;
            grid.flow_y[cell] /= mag;
        } else {
            grid.flow_x[cell] = 0.0;
            grid.flow_y[cell] = 0.0;
        }
    }

    for _ in 0..FLOW_SMOOTH_PASSES {
        let mut next_x = grid.flow_x.clone();
        let mut next_y = grid.flow_y.clone();
        for cell in 0..grid.codes.len() {
            if grid.codes[cell] != LIQUID_CODE_RIVER {
                continue;
            }
            let gx = (cell % width) as isize;
            let gy = (cell / width) as isize;
            let mut sum_x = 0.0_f64;
            let mut sum_y = 0.0_f64;
            for &(ox, oy, weight) in &offsets {
                let Some(neighbour) = neighbour_index(gx + ox, gy + oy, width, height) else {
                    continue;
                };
                if grid.codes[neighbour] != LIQUID_CODE_RIVER {
                    continue;
                }
                let nvx = grid.flow_x[neighbour];
                let nvy = grid.flow_y[neighbour];
                if nvx == 0.0 && nvy == 0.0 {
                    continue;
                }
                sum_x += nvx * weight;
                sum_y += nvy * weight;
            }
            let nbr_mag = py_hypot(sum_x, sum_y);
            if nbr_mag <= UNIT_EPS {
                continue;
            }
            let nbr_ux = sum_x / nbr_mag;
            let nbr_uy = sum_y / nbr_mag;
            let cur_x = grid.flow_x[cell];
            let cur_y = grid.flow_y[cell];
            if cur_x == 0.0 && cur_y == 0.0 {
                next_x[cell] = nbr_ux;
                next_y[cell] = nbr_uy;
                continue;
            }
            let blended_x = 0.75 * cur_x + 0.25 * nbr_ux;
            let blended_y = 0.75 * cur_y + 0.25 * nbr_uy;
            let blended_mag = py_hypot(blended_x, blended_y);
            if blended_mag > UNIT_EPS {
                next_x[cell] = blended_x / blended_mag;
                next_y[cell] = blended_y / blended_mag;
            }
        }
        grid.flow_x = next_x;
        grid.flow_y = next_y;
    }
}

/// Writes the patches into the world liquid map, keeping the rest of the existing map.
///
/// When the existing map is an RGB image of the expected size, its pixels are kept and only the patches are
/// overwritten. Otherwise a new map is created, filled with `(LIQUID_CODE_OCEAN, 128, 128)`.
///
/// # Arguments
///
/// * `existing` - The bytes of the existing `world/liquids.png`, or `None` when it does not exist.
/// * `world_size_adt` - Width and height of the world grid in ADTs.
/// * `patches` - One patch per ADT, keyed by its world cell.
///
/// # Returns
///
/// The PNG bytes of the updated map, encoded with the strongest zlib effort (the Python importer uses `optimize=True`).
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] for a non-positive world size or a patch outside the grid, [`EncodeError::Image`]
/// when the existing map cannot be decoded or the PNG encoder fails.
pub fn update_world_liquid_map(
    existing: Option<&[u8]>,
    world_size_adt: i32,
    patches: &BTreeMap<(i32, i32), LiquidPatch>,
) -> Result<Vec<u8>, EncodeError> {
    if world_size_adt <= 0 {
        return Err(EncodeError::InvalidInput(format!("world size must be positive, got {world_size_adt}")));
    }
    let side_adt = world_size_adt;
    let side = u32::try_from(side_adt)
        .ok()
        .and_then(|adts| adts.checked_mul(LIQUID_MAP_CELL_PX as u32))
        .ok_or_else(|| EncodeError::InvalidInput(format!("world size {world_size_adt} is too large")))?;
    let default_background = Rgb([LIQUID_CODE_OCEAN, FLOW_NEUTRAL_BYTE, FLOW_NEUTRAL_BYTE]);

    let mut canvas = match existing {
        Some(bytes) => {
            let decoded = image::load_from_memory(bytes)?;
            let is_rgb = matches!(decoded.color(), ColorType::Rgb8 | ColorType::Rgb16);
            if is_rgb && decoded.width() == side && decoded.height() == side {
                decoded.to_rgb8()
            } else {
                RgbImage::from_pixel(side, side, default_background)
            }
        }
        None => RgbImage::from_pixel(side, side, default_background),
    };

    for (&(world_x, world_y), patch) in patches {
        let column = u32::try_from(world_x).ok().filter(|column| *column < side_adt as u32);
        let row = u32::try_from(world_y).ok().filter(|row| *row < side_adt as u32);
        let (Some(column), Some(row)) = (column, row) else {
            return Err(EncodeError::InvalidInput(format!(
                "patch coordinates ({world_x}, {world_y}) outside 0..{}",
                side_adt - 1
            )));
        };
        for py in 0..LIQUID_MAP_CELL_PX {
            for px in 0..LIQUID_MAP_CELL_PX {
                let x = column * LIQUID_MAP_CELL_PX as u32 + px as u32;
                let y = row * LIQUID_MAP_CELL_PX as u32 + py as u32;
                canvas.put_pixel(x, y, Rgb(patch[py * LIQUID_MAP_CELL_PX + px]));
            }
        }
    }

    let mut out = Vec::new();
    PngEncoder::new_with_quality(&mut out, CompressionType::Best, FilterType::Adaptive).write_image(
        canvas.as_raw(),
        side,
        side,
        ExtendedColorType::Rgb8,
    )?;
    Ok(out)
}
