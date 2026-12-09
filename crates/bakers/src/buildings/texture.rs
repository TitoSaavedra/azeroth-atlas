//! Building textures: the average colour of a material, the reuse check of an exported `3d/tex/{fdid}.webp`, and the WebP
//! export itself.
//!
//! An opaque export (WMO and M2 surfaces) is RGB at quality 80. An alpha export (M2 foliage and fences) is RGBA at quality
//! 85. The Python importer also sets WebP's `exact` flag on alpha exports, which keeps the RGB of transparent pixels. The
//! `webp` crate's high-level encoder does not expose that flag, so alpha exports are encoded without it. The difference
//! is only in the RGB of fully transparent pixels.

use crate::error::EncodeError;

use super::resample::{resize_lanczos, resize_rgba_lanczos};
use super::{BUILDING_TEX_ALPHA_WEBP_QUALITY, BUILDING_TEX_MAX_SIZE, BUILDING_TEX_WEBP_QUALITY, FALLBACK_MATERIAL_RGB};

/// Alpha value above which a pixel counts as opaque for the average colour.
const OPAQUE_ALPHA_THRESHOLD: u8 = 16;

/// Channel layout of an exported texture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextureMode {
    /// Opaque RGB, the layout of WMO and M2 surfaces.
    Rgb,
    /// RGBA with alpha, the layout of M2 foliage and fences.
    Rgba,
}

/// Header facts of an export already on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExistingTexture {
    /// `Rgba` when the file has an alpha channel, `Rgb` otherwise.
    pub mode: TextureMode,
    /// Longest side of the file, in pixels.
    pub max_side: u32,
}

/// Average colour of a decoded texture, over its opaque pixels.
///
/// Pixels with alpha above 16 count. A texture with no such pixel averages all of its pixels. The mean is rounded half to
/// even and clipped to `0..=255`. A texture with no pixel at all gets [`FALLBACK_MATERIAL_RGB`].
///
/// # Arguments
///
/// * `rgba` - Interleaved RGBA samples, row-major.
///
/// # Returns
///
/// The `[r, g, b]` average.
pub fn average_rgb(rgba: &[u8]) -> [u8; 3] {
    let any_opaque = rgba.chunks_exact(4).any(|pixel| pixel[3] > OPAQUE_ALPHA_THRESHOLD);
    let mut sums = [0.0_f64; 3];
    let mut count = 0_u64;
    for pixel in rgba.chunks_exact(4) {
        if any_opaque && pixel[3] <= OPAQUE_ALPHA_THRESHOLD {
            continue;
        }
        for (channel, sum) in sums.iter_mut().enumerate() {
            *sum += f64::from(pixel[channel]);
        }
        count += 1;
    }
    if count == 0 {
        return FALLBACK_MATERIAL_RGB;
    }
    let mut out = [0_u8; 3];
    for (channel, slot) in out.iter_mut().enumerate() {
        *slot = (sums[channel] / count as f64).round_ties_even().clamp(0.0, 255.0) as u8;
    }
    out
}

/// Reads the mode and size of a WebP file from its header, without decoding it.
///
/// # Arguments
///
/// * `bytes` - The file contents.
///
/// # Returns
///
/// The mode and the longest side, or the reason the header is not a WebP one.
///
/// # Errors
///
/// Returns a short reason string when the bytes are not a WebP file with a readable header.
pub fn probe_webp(bytes: &[u8]) -> Result<ExistingTexture, &'static str> {
    if bytes.len() < 30 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return Err("not a WebP file");
    }
    let payload = &bytes[20..];
    let (width, height, has_alpha) = match &bytes[12..16] {
        b"VP8 " => {
            if payload.len() < 10 || payload[3..6] != [0x9d, 0x01, 0x2a] {
                return Err("bad VP8 frame header");
            }
            let width = u32::from(u16::from_le_bytes([payload[6], payload[7]]) & 0x3fff);
            let height = u32::from(u16::from_le_bytes([payload[8], payload[9]]) & 0x3fff);
            (width, height, false)
        }
        b"VP8L" => {
            if payload.len() < 5 || payload[0] != 0x2f {
                return Err("bad VP8L signature");
            }
            let bits = u32::from_le_bytes([payload[1], payload[2], payload[3], payload[4]]);
            ((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1, (bits >> 28) & 1 == 1)
        }
        b"VP8X" => {
            if payload.len() < 10 {
                return Err("truncated VP8X chunk");
            }
            let flags = payload[0];
            let width = u32::from(payload[4]) | (u32::from(payload[5]) << 8) | (u32::from(payload[6]) << 16);
            let height = u32::from(payload[7]) | (u32::from(payload[8]) << 8) | (u32::from(payload[9]) << 16);
            (width + 1, height + 1, flags & 0x10 != 0)
        }
        _ => return Err("unknown WebP chunk"),
    };
    let mode = if has_alpha { TextureMode::Rgba } else { TextureMode::Rgb };
    Ok(ExistingTexture { mode, max_side: width.max(height) })
}

/// Tells whether an export on disk can be reused as it is.
///
/// It can when its mode matches the wanted one and its longest side reaches the target.
///
/// # Arguments
///
/// * `existing` - The export's header, or `None` when it cannot be read.
/// * `desired` - The mode the export should have.
/// * `target_max` - The longest side the export should reach, from [`super::mesh::export_target_max`].
///
/// # Returns
///
/// True when the file is reusable.
pub fn is_up_to_date(existing: Option<ExistingTexture>, desired: TextureMode, target_max: u32) -> bool {
    matches!(existing, Some(found) if found.mode == desired && found.max_side >= target_max)
}

/// Encodes a decoded texture as the export WebP: converted to the wanted mode, shrunk to at most 512 pixels on its longest
/// side, and written as lossy WebP.
///
/// The conversion drops the alpha channel for an opaque export. A longer side above 512 is scaled by `512 / longest`, with
/// each new side rounded half to even and at least 1. The resize follows Pillow's LANCZOS (see [`super::resample`]).
///
/// # Arguments
///
/// * `rgba` - Interleaved RGBA samples of the decoded texture, row-major.
/// * `width` - Texture width in pixels.
/// * `height` - Texture height in pixels.
/// * `desired` - The wanted layout: `Rgba` keeps alpha, `Rgb` drops it.
///
/// # Returns
///
/// The WebP file bytes.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when the buffer does not match the size.
pub fn encode_export(rgba: &[u8], width: u32, height: u32, desired: TextureMode) -> Result<Vec<u8>, EncodeError> {
    let (w, h) = (width as usize, height as usize);
    if rgba.len() != w * h * 4 || w == 0 || h == 0 {
        return Err(EncodeError::InvalidInput(format!(
            "RGBA buffer has {} bytes, expected {} for {width}x{height}",
            rgba.len(),
            w * h * 4
        )));
    }

    let (pixels, channels) = match desired {
        TextureMode::Rgba => (rgba.to_vec(), 4_usize),
        TextureMode::Rgb => (rgba.chunks_exact(4).flat_map(|pixel| [pixel[0], pixel[1], pixel[2]]).collect(), 3_usize),
    };

    let max_dim = w.max(h);
    let (out_w, out_h, resized) = if max_dim > BUILDING_TEX_MAX_SIZE as usize {
        let scale = f64::from(BUILDING_TEX_MAX_SIZE) / max_dim as f64;
        let new_w = ((w as f64 * scale).round_ties_even() as usize).max(1);
        let new_h = ((h as f64 * scale).round_ties_even() as usize).max(1);
        let data = match desired {
            TextureMode::Rgba => resize_rgba_lanczos(&pixels, w, h, new_w, new_h),
            TextureMode::Rgb => resize_lanczos(&pixels, channels, w, h, new_w, new_h),
        };
        (new_w, new_h, data)
    } else {
        (w, h, pixels)
    };

    let encoded = match desired {
        TextureMode::Rgba => webp::Encoder::from_rgba(&resized, out_w as u32, out_h as u32)
            .encode(BUILDING_TEX_ALPHA_WEBP_QUALITY)
            .to_vec(),
        TextureMode::Rgb => webp::Encoder::from_rgb(&resized, out_w as u32, out_h as u32)
            .encode(BUILDING_TEX_WEBP_QUALITY)
            .to_vec(),
    };
    Ok(encoded)
}
