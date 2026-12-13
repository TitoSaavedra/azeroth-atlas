//! World coast distance field (`world/coast.bin`, `WCST` v1) and two-pass Chamfer transform.
//!
//! Computes a normalized 8-bit ocean-to-coast distance field where land cells are `0` and deep ocean cells at or
//! beyond [`COAST_MAX_DISTANCE_PX`] pixels from land are `255`. Encodes and decodes the little-endian `WCST` v1
//! container read by the WebGPU water layer.

use crate::error::EncodeError;

/// Four-byte magic that opens every `WCST` coast distance file.
pub const COAST_MAGIC: [u8; 4] = *b"WCST";

/// Supported `WCST` format version.
pub const COAST_VERSION: u32 = 1;

/// Size in bytes of the `WCST` v1 header (`magic`, `version`, `width`, `height`, `max_dist_cells`).
pub const COAST_HEADER_LEN: usize = 20;

/// Default width and height in pixels of the world coast distance field (2 pixels per ADT cell over 128 ADTs).
pub const COAST_FIELD_SIZE: u32 = 256;

/// Maximum distance in field pixels mapped to byte `255` (`14.0` ADT cells at 2 pixels per cell).
pub const COAST_MAX_DISTANCE_PX: f32 = 28.0;

/// Maximum distance in ADT cells stored in the `WCST` header (`COAST_MAX_DISTANCE_PX / 2.0`).
pub const COAST_MAX_DIST_CELLS: f32 = 14.0;

/// Minimum alpha channel value (`0..=255`) required to classify a world tile pixel as solid land.
pub const LAND_ALPHA_THRESHOLD: u8 = 96;

/// Orthogonal step weight of the two-pass Chamfer transform.
const CHAMFER_ORTHO: f32 = 1.0;

/// Diagonal step weight of the two-pass Chamfer transform (`sqrt(2)`).
const CHAMFER_DIAG: f32 = std::f32::consts::SQRT_2;

/// Decoded `WCST` v1 coast distance field.
#[derive(Debug, Clone, PartialEq)]
pub struct CoastField {
    /// Field width in pixels (positive).
    pub width: u32,
    /// Field height in pixels (positive).
    pub height: u32,
    /// Distance in world ADT cells corresponding to byte `255` (positive, finite).
    pub max_dist_cells: f32,
    /// Row-major 8-bit distances (`0` = land, `255` = deep ocean), length `width * height`.
    pub distances: Vec<u8>,
}

/// Computes an 8-bit coast distance field from a boolean land mask using a two-pass Chamfer distance transform.
///
/// Land pixels (`true`) have distance `0`. Ocean pixels (`false`) receive their approximate Euclidean distance to the
/// nearest land pixel using orthogonal step `1.0` and diagonal step `1.41421356`, scaled by `255.0 / max_distance_px`
/// and clamped to `0..=255`. When no pixel is land, every pixel is `255`.
///
/// # Arguments
///
/// * `land_mask` - Row-major boolean mask (`true` = land, `false` = ocean), length `width * height`.
/// * `width` - Grid width in pixels (must be positive).
/// * `height` - Grid height in pixels (must be positive).
/// * `max_distance_px` - Distance in pixels that maps to `255` (must be positive and finite).
///
/// # Returns
///
/// Row-major `u8` distance bytes of length `width * height`.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when dimensions are zero, `max_distance_px` is not positive/finite, or
/// `land_mask.len()` does not match `width * height`.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "normalized distance is clamped to 0.0..=255.0 before casting to u8"
)]
pub fn compute_coast_distance_field(
    land_mask: &[bool],
    width: u32,
    height: u32,
    max_distance_px: f32,
) -> Result<Vec<u8>, EncodeError> {
    if width == 0 || height == 0 {
        return Err(EncodeError::InvalidInput(format!(
            "coast field dimensions must be positive, got {width}x{height}"
        )));
    }
    if !max_distance_px.is_finite() || max_distance_px <= 0.0 {
        return Err(EncodeError::InvalidInput(format!(
            "coast max_distance_px must be positive and finite, got {max_distance_px}"
        )));
    }
    let (w, h) = (width as usize, height as usize);
    let total = w
        .checked_mul(h)
        .ok_or_else(|| EncodeError::InvalidInput("coast field size overflows usize".to_owned()))?;
    if land_mask.len() != total {
        return Err(EncodeError::InvalidInput(format!(
            "land mask has {} cells, expected {total} for {width}x{height}",
            land_mask.len()
        )));
    }

    let mut dist = vec![max_distance_px; total];
    for (slot, &is_land) in dist.iter_mut().zip(land_mask) {
        if is_land {
            *slot = 0.0;
        }
    }

    // Pass 1: top-left to bottom-right.
    for y in 0..h {
        let row = y * w;
        for x in 0..w {
            let idx = row + x;
            let mut d = dist[idx];
            if d == 0.0 {
                continue;
            }
            if x > 0 {
                d = d.min(dist[idx - 1] + CHAMFER_ORTHO);
            }
            if y > 0 {
                let up = idx - w;
                d = d.min(dist[up] + CHAMFER_ORTHO);
                if x > 0 {
                    d = d.min(dist[up - 1] + CHAMFER_DIAG);
                }
                if x + 1 < w {
                    d = d.min(dist[up + 1] + CHAMFER_DIAG);
                }
            }
            dist[idx] = d;
        }
    }

    // Pass 2: bottom-right to top-left.
    for y in (0..h).rev() {
        let row = y * w;
        for x in (0..w).rev() {
            let idx = row + x;
            let mut d = dist[idx];
            if d == 0.0 {
                continue;
            }
            if x + 1 < w {
                d = d.min(dist[idx + 1] + CHAMFER_ORTHO);
            }
            if y + 1 < h {
                let down = idx + w;
                d = d.min(dist[down] + CHAMFER_ORTHO);
                if x > 0 {
                    d = d.min(dist[down - 1] + CHAMFER_DIAG);
                }
                if x + 1 < w {
                    d = d.min(dist[down + 1] + CHAMFER_DIAG);
                }
            }
            dist[idx] = d;
        }
    }

    let scale = 255.0 / max_distance_px;
    let out: Vec<u8> = dist
        .into_iter()
        .map(|d| (d * scale).round().clamp(0.0, 255.0) as u8)
        .collect();
    Ok(out)
}

/// Builds a `COAST_FIELD_SIZE x COAST_FIELD_SIZE` land mask from a decoded RGB world liquids canvas.
///
/// Pixels whose red channel (liquid category code) is at least `20` are treated as non-ocean/land, matching the
/// water shader's ocean threshold (`R < 20`). Each coast cell averages/samples the corresponding block of the
/// liquids image and is marked land if any pixel in that block is non-ocean.
///
/// Note: `world/liquids.png` encodes `R = 0` for both open ocean and dry land, so production coast baking uses the
/// RGBA world tile alpha channel via [`land_mask_from_rgba`] and [`encode_coast_from_world_tile_rgba`].
///
/// # Arguments
///
/// * `rgb` - Row-major 3-byte RGB pixels of `world/liquids.png`.
/// * `src_width` - Width of the liquids image in pixels (positive).
/// * `src_height` - Height of the liquids image in pixels (positive).
/// * `out_size` - Width and height of the target square coast mask (positive).
///
/// # Returns
///
/// Row-major boolean land mask of length `out_size * out_size`.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when dimensions are zero or `rgb.len()` does not equal
/// `src_width * src_height * 3`.
pub fn land_mask_from_liquids_rgb(
    rgb: &[u8],
    src_width: u32,
    src_height: u32,
    out_size: u32,
) -> Result<Vec<bool>, EncodeError> {
    if src_width == 0 || src_height == 0 || out_size == 0 {
        return Err(EncodeError::InvalidInput(format!(
            "liquids dimensions ({src_width}x{src_height}) and out_size ({out_size}) must be positive"
        )));
    }
    let (sw, sh, ow) = (src_width as usize, src_height as usize, out_size as usize);
    let expected_rgb = sw
        .checked_mul(sh)
        .and_then(|pixels| pixels.checked_mul(3))
        .ok_or_else(|| {
            EncodeError::InvalidInput("liquids image size overflows usize".to_owned())
        })?;
    if rgb.len() != expected_rgb {
        return Err(EncodeError::InvalidInput(format!(
            "liquids RGB buffer has {} bytes, expected {expected_rgb}",
            rgb.len()
        )));
    }

    let mut mask = vec![false; ow * ow];
    for oy in 0..ow {
        let y0 = (oy * sh) / ow;
        let y1 = (((oy + 1) * sh) / ow).max(y0 + 1).min(sh);
        for ox in 0..ow {
            let x0 = (ox * sw) / ow;
            let x1 = (((ox + 1) * sw) / ow).max(x0 + 1).min(sw);
            let mut has_land = false;
            'block: for sy in y0..y1 {
                for sx in x0..x1 {
                    let r = rgb[(sy * sw + sx) * 3];
                    if r >= 20 {
                        has_land = true;
                        break 'block;
                    }
                }
            }
            mask[oy * ow + ox] = has_land;
        }
    }
    Ok(mask)
}

/// Builds an `out_size x out_size` land mask from a decoded RGBA8 world tile image using its alpha channel.
///
/// Pixels whose alpha channel is at least [`LAND_ALPHA_THRESHOLD`] (`96`) are classified as solid land (`true`),
/// while transparent pixels (`alpha < 96`) are classified as water (`false`). Each output cell covers a block of the
/// source image and is marked land if any pixel in that block has `alpha >= 96`.
///
/// # Arguments
///
/// * `rgba` - Row-major 4-byte RGBA8 pixels of a world overview tile (e.g. `world/0/0/0.webp`).
/// * `src_width` - Width of the source RGBA image in pixels (positive).
/// * `src_height` - Height of the source RGBA image in pixels (positive).
/// * `out_size` - Width and height of the target square coast mask (positive).
///
/// # Returns
///
/// Row-major boolean land mask of length `out_size * out_size`.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when dimensions are zero or `rgba.len()` does not equal
/// `src_width * src_height * 4`.
pub fn land_mask_from_rgba(
    rgba: &[u8],
    src_width: u32,
    src_height: u32,
    out_size: u32,
) -> Result<Vec<bool>, EncodeError> {
    if src_width == 0 || src_height == 0 || out_size == 0 {
        return Err(EncodeError::InvalidInput(format!(
            "world tile dimensions ({src_width}x{src_height}) and out_size ({out_size}) must be positive"
        )));
    }
    let (sw, sh, ow) = (src_width as usize, src_height as usize, out_size as usize);
    let expected_rgba = sw
        .checked_mul(sh)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| {
            EncodeError::InvalidInput("world tile RGBA size overflows usize".to_owned())
        })?;
    if rgba.len() != expected_rgba {
        return Err(EncodeError::InvalidInput(format!(
            "world tile RGBA buffer has {} bytes, expected {expected_rgba}",
            rgba.len()
        )));
    }

    let mut mask = vec![false; ow * ow];
    for oy in 0..ow {
        let y0 = (oy * sh) / ow;
        let y1 = (((oy + 1) * sh) / ow).max(y0 + 1).min(sh);
        for ox in 0..ow {
            let x0 = (ox * sw) / ow;
            let x1 = (((ox + 1) * sw) / ow).max(x0 + 1).min(sw);
            let mut has_land = false;
            'block: for sy in y0..y1 {
                for sx in x0..x1 {
                    let alpha = rgba[(sy * sw + sx) * 4 + 3];
                    if alpha >= LAND_ALPHA_THRESHOLD {
                        has_land = true;
                        break 'block;
                    }
                }
            }
            mask[oy * ow + ox] = has_land;
        }
    }
    Ok(mask)
}

/// Encodes a [`CoastField`] into the little-endian `WCST` v1 binary format.
///
/// Layout:
/// - `0..4`: `"WCST"`
/// - `4..8`: `u32` version (`1`)
/// - `8..12`: `u32` `width`
/// - `12..16`: `u32` `height`
/// - `16..20`: `f32` `max_dist_cells`
/// - `20..(20 + width * height)`: row-major `u8` distance bytes
///
/// # Arguments
///
/// * `field` - The coast distance field to encode.
///
/// # Returns
///
/// The complete `WCST` v1 file bytes.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when dimensions are zero, `max_dist_cells` is not positive/finite, or
/// `field.distances.len()` does not match `width * height`.
pub fn encode_coast_v1(field: &CoastField) -> Result<Vec<u8>, EncodeError> {
    if field.width == 0 || field.height == 0 {
        return Err(EncodeError::InvalidInput(format!(
            "WCST dimensions must be positive, got {}x{}",
            field.width, field.height
        )));
    }
    if !field.max_dist_cells.is_finite() || field.max_dist_cells <= 0.0 {
        return Err(EncodeError::InvalidInput(format!(
            "WCST max_dist_cells must be positive and finite, got {}",
            field.max_dist_cells
        )));
    }
    let expected = (field.width as usize)
        .checked_mul(field.height as usize)
        .ok_or_else(|| EncodeError::InvalidInput("WCST byte size overflows usize".to_owned()))?;
    if field.distances.len() != expected {
        return Err(EncodeError::InvalidInput(format!(
            "WCST distances has {} bytes, expected {expected} for {}x{}",
            field.distances.len(),
            field.width,
            field.height
        )));
    }

    let mut out = Vec::with_capacity(COAST_HEADER_LEN + expected);
    out.extend_from_slice(&COAST_MAGIC);
    out.extend_from_slice(&COAST_VERSION.to_le_bytes());
    out.extend_from_slice(&field.width.to_le_bytes());
    out.extend_from_slice(&field.height.to_le_bytes());
    out.extend_from_slice(&field.max_dist_cells.to_le_bytes());
    out.extend_from_slice(&field.distances);
    Ok(out)
}

/// Decodes a little-endian `WCST` v1 coast distance file.
///
/// # Arguments
///
/// * `bytes` - Raw `WCST` file bytes.
///
/// # Returns
///
/// The decoded [`CoastField`].
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when the buffer is truncated, has bad magic, an unsupported version, zero
/// dimensions, non-positive/non-finite `max_dist_cells`, or mismatched payload length.
pub fn decode_coast_v1(bytes: &[u8]) -> Result<CoastField, EncodeError> {
    if bytes.len() < COAST_HEADER_LEN {
        return Err(EncodeError::InvalidInput(format!(
            "WCST buffer too short: {} bytes (need at least {COAST_HEADER_LEN})",
            bytes.len()
        )));
    }
    if bytes[0..4] != COAST_MAGIC {
        return Err(EncodeError::InvalidInput(
            "invalid WCST magic header".to_owned(),
        ));
    }
    let version = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    if version != COAST_VERSION {
        return Err(EncodeError::InvalidInput(format!(
            "unsupported WCST version {version}, expected {COAST_VERSION}"
        )));
    }
    let width = u32::from_le_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let height = u32::from_le_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let max_dist_cells = f32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    if width == 0 || height == 0 {
        return Err(EncodeError::InvalidInput(format!(
            "WCST dimensions must be positive, got {width}x{height}"
        )));
    }
    if !max_dist_cells.is_finite() || max_dist_cells <= 0.0 {
        return Err(EncodeError::InvalidInput(format!(
            "WCST max_dist_cells must be positive and finite, got {max_dist_cells}"
        )));
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| EncodeError::InvalidInput("WCST byte size overflows usize".to_owned()))?;
    let payload = &bytes[COAST_HEADER_LEN..];
    if payload.len() != expected {
        return Err(EncodeError::InvalidInput(format!(
            "WCST payload has {} bytes, expected {expected} for {width}x{height}",
            payload.len()
        )));
    }
    Ok(CoastField {
        width,
        height,
        max_dist_cells,
        distances: payload.to_vec(),
    })
}

/// Decodes a `world/liquids.png` buffer and builds the corresponding `WCST` v1 `world/coast.bin` bytes.
///
/// Falls back cleanly to an all-ocean (`255`) field when the PNG is empty or contains only ocean pixels.
///
/// # Arguments
///
/// * `png_bytes` - Encoded PNG bytes of `world/liquids.png`.
///
/// # Returns
///
/// The serialized `WCST` v1 bytes (`256x256`, `max_dist_cells = 14.0`).
///
/// # Errors
///
/// Returns [`EncodeError::Image`] if `png_bytes` is non-empty and cannot be decoded, or [`EncodeError::InvalidInput`]
/// if the derived field is invalid.
pub fn encode_coast_from_liquids_png(png_bytes: &[u8]) -> Result<Vec<u8>, EncodeError> {
    let land_mask = if png_bytes.is_empty() {
        vec![false; (COAST_FIELD_SIZE as usize) * (COAST_FIELD_SIZE as usize)]
    } else {
        let decoded = image::load_from_memory(png_bytes)?.to_rgb8();
        land_mask_from_liquids_rgb(
            decoded.as_raw(),
            decoded.width(),
            decoded.height(),
            COAST_FIELD_SIZE,
        )?
    };
    let distances = compute_coast_distance_field(
        &land_mask,
        COAST_FIELD_SIZE,
        COAST_FIELD_SIZE,
        COAST_MAX_DISTANCE_PX,
    )?;
    encode_coast_v1(&CoastField {
        width: COAST_FIELD_SIZE,
        height: COAST_FIELD_SIZE,
        max_dist_cells: COAST_MAX_DIST_CELLS,
        distances,
    })
}

/// Builds `WCST` v1 `world/coast.bin` bytes from a decoded RGBA8 world overview tile (such as `world/0/0/0.webp`).
///
/// Uses [`land_mask_from_rgba`] (`alpha >= 96` as solid land) downsampled to [`COAST_FIELD_SIZE`] and runs the
/// two-pass Chamfer distance transform with [`COAST_MAX_DISTANCE_PX`].
///
/// # Arguments
///
/// * `rgba` - Row-major 4-byte RGBA8 pixels of the world overview tile.
/// * `width` - Source image width in pixels (positive).
/// * `height` - Source image height in pixels (positive).
///
/// # Returns
///
/// The serialized `WCST` v1 bytes (`256x256`, `max_dist_cells = 14.0`).
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when dimensions are zero or `rgba.len()` does not equal `width * height * 4`.
pub fn encode_coast_from_world_tile_rgba(
    rgba: &[u8],
    width: u32,
    height: u32,
) -> Result<Vec<u8>, EncodeError> {
    let land_mask = land_mask_from_rgba(rgba, width, height, COAST_FIELD_SIZE)?;
    let distances = compute_coast_distance_field(
        &land_mask,
        COAST_FIELD_SIZE,
        COAST_FIELD_SIZE,
        COAST_MAX_DISTANCE_PX,
    )?;
    encode_coast_v1(&CoastField {
        width: COAST_FIELD_SIZE,
        height: COAST_FIELD_SIZE,
        max_dist_cells: COAST_MAX_DIST_CELLS,
        distances,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chamfer_all_land_and_all_ocean() {
        let land = vec![true; 16];
        let d_land = compute_coast_distance_field(&land, 4, 4, 10.0).expect("all land");
        assert!(d_land.iter().all(|&v| v == 0));

        let ocean = vec![false; 16];
        let d_ocean = compute_coast_distance_field(&ocean, 4, 4, 10.0).expect("all ocean");
        assert!(d_ocean.iter().all(|&v| v == 255));
    }

    #[test]
    fn chamfer_single_land_pixel_matches_ortho_and_diag_steps() {
        let mut mask = vec![false; 9];
        mask[4] = true; // center of 3x3
        let dists = compute_coast_distance_field(&mask, 3, 3, 2.0).expect("3x3");
        // Center = 0, ortho = 1.0/2.0*255 = 128, diag = 1.41421356/2.0*255 = 180
        assert_eq!(dists, vec![180, 128, 180, 128, 0, 128, 180, 128, 180]);
    }

    #[test]
    fn wcst_v1_golden_roundtrip_and_version_rejection() {
        let field = CoastField {
            width: 3,
            height: 2,
            max_dist_cells: COAST_MAX_DIST_CELLS,
            distances: vec![0, 64, 128, 180, 220, 255],
        };
        let encoded = encode_coast_v1(&field).expect("encode wcst");
        let mut expected = Vec::new();
        expected.extend_from_slice(b"WCST");
        expected.extend_from_slice(&1_u32.to_le_bytes());
        expected.extend_from_slice(&3_u32.to_le_bytes());
        expected.extend_from_slice(&2_u32.to_le_bytes());
        expected.extend_from_slice(&14.0_f32.to_le_bytes());
        expected.extend_from_slice(&[0, 64, 128, 180, 220, 255]);
        assert_eq!(encoded, expected);

        let decoded = decode_coast_v1(&encoded).expect("decode wcst");
        assert_eq!(decoded, field);

        let mut bad_version = encoded.clone();
        bad_version[4..8].copy_from_slice(&2_u32.to_le_bytes());
        assert!(decode_coast_v1(&bad_version).is_err());

        let mut bad_magic = encoded;
        bad_magic[0] = b'X';
        assert!(decode_coast_v1(&bad_magic).is_err());
    }

    #[test]
    fn land_mask_from_liquids_detects_non_ocean_blocks() {
        // 4x4 RGB image, only bottom-right 2x2 has R=42 (lake).
        let mut rgb = vec![0_u8; 4 * 4 * 3];
        rgb[(2 * 4 + 2) * 3] = 42;
        let mask = land_mask_from_liquids_rgb(&rgb, 4, 4, 2).expect("downsample");
        assert_eq!(mask, vec![false, false, false, true]);
    }

    #[test]
    fn encode_coast_from_empty_liquids_falls_back_to_all_ocean() {
        let bytes = encode_coast_from_liquids_png(&[]).expect("empty fallback");
        let decoded = decode_coast_v1(&bytes).expect("decode fallback");
        assert_eq!(decoded.width, COAST_FIELD_SIZE);
        assert_eq!(decoded.height, COAST_FIELD_SIZE);
        assert!((decoded.max_dist_cells - COAST_MAX_DIST_CELLS).abs() < f32::EPSILON);
        assert!(decoded.distances.iter().all(|&d| d == 255));
    }

    #[test]
    fn land_mask_from_rgba_detects_opaque_land_blocks() {
        // 4x4 RGBA image: bottom-right 2x2 has alpha = 96 (land), top-left has alpha = 95 (water).
        let mut rgba = vec![0_u8; 4 * 4 * 4];
        rgba[3] = LAND_ALPHA_THRESHOLD - 1;
        rgba[(2 * 4 + 2) * 4 + 3] = LAND_ALPHA_THRESHOLD;
        let mask = land_mask_from_rgba(&rgba, 4, 4, 2).expect("downsample rgba");
        assert_eq!(mask, vec![false, false, false, true]);

        assert!(land_mask_from_rgba(&rgba, 0, 4, 2).is_err());
        assert!(land_mask_from_rgba(&rgba[..12], 4, 4, 2).is_err());
    }

    #[test]
    fn encode_coast_from_world_tile_rgba_roundtrips_wcst_v1() {
        // 512x512 RGBA tile with an opaque land block in the centre.
        let size = 512_usize;
        let mut rgba = vec![0_u8; size * size * 4];
        for y in 240..272 {
            for x in 240..272 {
                rgba[(y * size + x) * 4 + 3] = 255;
            }
        }
        let bytes = encode_coast_from_world_tile_rgba(&rgba, 512, 512).expect("encode rgba coast");
        let decoded = decode_coast_v1(&bytes).expect("decode rgba coast");
        assert_eq!(decoded.width, COAST_FIELD_SIZE);
        assert_eq!(decoded.height, COAST_FIELD_SIZE);
        assert!((decoded.max_dist_cells - COAST_MAX_DIST_CELLS).abs() < f32::EPSILON);
        assert_eq!(
            decoded.distances[128 * (COAST_FIELD_SIZE as usize) + 128],
            0
        );
        assert_eq!(decoded.distances[0], 255);
    }
}
