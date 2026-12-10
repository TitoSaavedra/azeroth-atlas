//! Building textures: the average colour of a material, the reuse check of an exported `3d/tex/{fdid}.webp`, and the WebP
//! export itself.
//!
//! An opaque export (WMO and M2 surfaces) is RGB at quality 80. An alpha export (M2 foliage and fences) is RGBA at quality
//! 85. The Python importer also sets WebP's `exact` flag on alpha exports, which keeps the RGB of transparent pixels. The
//! `webp` crate's high-level encoder does not expose that flag, so alpha exports are encoded without it. The difference
//! is only in the RGB of fully transparent pixels.

use crate::error::EncodeError;
use crate::ktx2::{DEFAULT_ZLIB_LEVEL, KTX2_IDENTIFIER, Ktx2Image, encode_zlib};

use super::resample::{resize_lanczos, resize_rgba_lanczos};
use super::{
    BUILDING_TEX_ALPHA_WEBP_QUALITY, BUILDING_TEX_MAX_SIZE, BUILDING_TEX_WEBP_QUALITY,
    FALLBACK_MATERIAL_RGB,
};

/// Vulkan format value for `VK_FORMAT_R8G8B8A8_UNORM`.
pub const VK_FORMAT_R8G8B8A8_UNORM: u32 = 37;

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
#[must_use]
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    reason = "channel mean is clamped to 0.0..=255.0 before casting to u8"
)]
pub fn average_rgb(rgba: &[u8]) -> [u8; 3] {
    let any_opaque = rgba
        .chunks_exact(4)
        .any(|pixel| pixel[3] > OPAQUE_ALPHA_THRESHOLD);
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
        *slot = (sums[channel] / count as f64)
            .round_ties_even()
            .clamp(0.0, 255.0) as u8;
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
            (
                (bits & 0x3fff) + 1,
                ((bits >> 14) & 0x3fff) + 1,
                (bits >> 28) & 1 == 1,
            )
        }
        b"VP8X" => {
            if payload.len() < 10 {
                return Err("truncated VP8X chunk");
            }
            let flags = payload[0];
            let width = u32::from(payload[4])
                | (u32::from(payload[5]) << 8)
                | (u32::from(payload[6]) << 16);
            let height = u32::from(payload[7])
                | (u32::from(payload[8]) << 8)
                | (u32::from(payload[9]) << 16);
            (width + 1, height + 1, flags & 0x10 != 0)
        }
        _ => return Err("unknown WebP chunk"),
    };
    let mode = if has_alpha {
        TextureMode::Rgba
    } else {
        TextureMode::Rgb
    };
    Ok(ExistingTexture {
        mode,
        max_side: width.max(height),
    })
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
#[must_use]
pub fn is_up_to_date(
    existing: Option<ExistingTexture>,
    desired: TextureMode,
    target_max: u32,
) -> bool {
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
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    reason = "resized dimensions are bounded by BUILDING_TEX_MAX_SIZE (512)"
)]
pub fn encode_export(
    rgba: &[u8],
    width: u32,
    height: u32,
    desired: TextureMode,
) -> Result<Vec<u8>, EncodeError> {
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
        TextureMode::Rgb => (
            rgba.chunks_exact(4)
                .flat_map(|pixel| [pixel[0], pixel[1], pixel[2]])
                .collect(),
            3_usize,
        ),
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

/// Builds the 92-byte Khronos Data Format Descriptor (DFD) for straight `VK_FORMAT_R8G8B8A8_UNORM`.
///
/// # Returns
///
/// The little-endian DFD bytes (total size word + 88-byte basic descriptor block with R, G, B, A samples).
#[must_use]
pub fn rgba8_unorm_dfd() -> Vec<u8> {
    let mut dfd = Vec::with_capacity(92);
    // Total DFD size in bytes (4 + 24 + 4 * 16 = 92).
    dfd.extend_from_slice(&92_u32.to_le_bytes());
    // vendorId = 0, descriptorType = 0 (KHR_DF_KHR_DESCRIPTORTYPE_BASICFORMAT).
    dfd.extend_from_slice(&0_u32.to_le_bytes());
    // versionNumber = 2, descriptorBlockSize = 88.
    dfd.extend_from_slice(&(2_u32 | (88_u32 << 16)).to_le_bytes());
    // colorModel = 1 (RGBSDA), colorPrimaries = 1 (BT709), transferFunction = 1 (LINEAR), flags = 0 (straight).
    dfd.extend_from_slice(&0x0001_0101_u32.to_le_bytes());
    // texelBlockDimension0..3 = 0 (1x1x1x1).
    dfd.extend_from_slice(&0_u32.to_le_bytes());
    // bytesPlane0 = 4, bytesPlane1..3 = 0.
    dfd.extend_from_slice(&4_u32.to_le_bytes());
    // bytesPlane4..7 = 0.
    dfd.extend_from_slice(&0_u32.to_le_bytes());

    // Four 8-bit unsigned normalized channel samples: R(0), G(1), B(2), A(15).
    for (bit_offset, channel_id) in [(0_u32, 0_u32), (8, 1), (16, 2), (24, 15)] {
        let word0 = bit_offset | (7_u32 << 16) | (channel_id << 24);
        dfd.extend_from_slice(&word0.to_le_bytes());
        dfd.extend_from_slice(&0_u32.to_le_bytes());
        dfd.extend_from_slice(&0_u32.to_le_bytes());
        dfd.extend_from_slice(&255_u32.to_le_bytes());
    }
    dfd
}

/// Reads the dimensions of a KTX2 building texture from its 80-byte header without decompressing it.
///
/// # Arguments
///
/// * `bytes` - The file contents.
///
/// # Returns
///
/// The mode (`Rgba` for KTX2 `VK_FORMAT_R8G8B8A8_UNORM`) and longest side, or a short reason string.
///
/// # Errors
///
/// Returns an error string when the bytes do not open with a valid KTX2 header.
pub fn probe_ktx2(bytes: &[u8]) -> Result<ExistingTexture, &'static str> {
    if bytes.len() < 80 || bytes[0..12] != KTX2_IDENTIFIER {
        return Err("not a KTX2 file");
    }
    let width = u32::from_le_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    let height = u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]);
    if width == 0 || height == 0 {
        return Err("KTX2 has zero dimensions");
    }
    Ok(ExistingTexture {
        mode: TextureMode::Rgba,
        max_side: width.max(height),
    })
}

/// Encodes a decoded texture as a KTX2 v2 `VK_FORMAT_R8G8B8A8_UNORM` export with Zlib supercompression (`3`).
///
/// Textures larger than [`BUILDING_TEX_MAX_SIZE`] (512 px) on their longest side are resized with Pillow-compatible
/// Lanczos resampling (`max_side <= 512`). When `desired` is [`TextureMode::Rgb`], the alpha channel is forced to
/// `255` so opaque surfaces stay opaque in RGBA8.
///
/// # Arguments
///
/// * `rgba` - Interleaved RGBA samples of the decoded texture, row-major.
/// * `width` - Texture width in pixels.
/// * `height` - Texture height in pixels.
/// * `desired` - Whether to preserve alpha (`Rgba`) or force opaque alpha (`Rgb`).
///
/// # Returns
///
/// The complete KTX2 v2 file bytes.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when the buffer size does not match `width * height * 4` or dimensions are
/// zero, and [`EncodeError::Zlib`] if Zlib compression fails.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss,
    reason = "resized dimensions are bounded by BUILDING_TEX_MAX_SIZE (512)"
)]
pub fn encode_ktx2_export(
    rgba: &[u8],
    width: u32,
    height: u32,
    desired: TextureMode,
) -> Result<Vec<u8>, EncodeError> {
    let (w, h) = (width as usize, height as usize);
    if w == 0 || h == 0 || rgba.len() != w * h * 4 {
        return Err(EncodeError::InvalidInput(format!(
            "RGBA buffer has {} bytes, expected {} for {width}x{height}",
            rgba.len(),
            w * h * 4
        )));
    }

    let mut prepared = rgba.to_vec();
    if desired == TextureMode::Rgb {
        for pixel in prepared.chunks_exact_mut(4) {
            pixel[3] = 255;
        }
    }

    let max_dim = w.max(h);
    let (out_w, out_h, resized) = if max_dim > BUILDING_TEX_MAX_SIZE as usize {
        let scale = f64::from(BUILDING_TEX_MAX_SIZE) / max_dim as f64;
        let new_w = ((w as f64 * scale).round_ties_even() as usize).max(1);
        let new_h = ((h as f64 * scale).round_ties_even() as usize).max(1);
        let mut data = resize_rgba_lanczos(&prepared, w, h, new_w, new_h);
        if desired == TextureMode::Rgb {
            for pixel in data.chunks_exact_mut(4) {
                pixel[3] = 255;
            }
        }
        (new_w as u32, new_h as u32, data)
    } else {
        (width, height, prepared)
    };

    let image = Ktx2Image {
        vk_format: VK_FORMAT_R8G8B8A8_UNORM,
        type_size: 1,
        width: out_w,
        height: out_h,
        layers: 1,
        levels: vec![resized],
        data_format_descriptor: rgba8_unorm_dfd(),
        key_values: Vec::new(),
    };
    encode_zlib(&image, DEFAULT_ZLIB_LEVEL)
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use flate2::read::ZlibDecoder;

    use super::*;
    use crate::ktx2::SUPERCOMPRESSION_ZLIB;

    #[test]
    fn encode_ktx2_export_rgba_golden_and_roundtrip() {
        let rgba = vec![
            255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 64, 255, 255, 0, 0,
        ];
        let ktx2_a = encode_ktx2_export(&rgba, 2, 2, TextureMode::Rgba).expect("encode ktx2");
        let ktx2_b = encode_ktx2_export(&rgba, 2, 2, TextureMode::Rgba).expect("deterministic");
        assert_eq!(ktx2_a, ktx2_b);

        assert_eq!(&ktx2_a[0..12], &KTX2_IDENTIFIER);
        assert_eq!(
            u32::from_le_bytes(ktx2_a[12..16].try_into().expect("u32")),
            VK_FORMAT_R8G8B8A8_UNORM
        );
        assert_eq!(
            u32::from_le_bytes(ktx2_a[16..20].try_into().expect("u32")),
            1
        );
        assert_eq!(
            u32::from_le_bytes(ktx2_a[20..24].try_into().expect("u32")),
            2
        );
        assert_eq!(
            u32::from_le_bytes(ktx2_a[24..28].try_into().expect("u32")),
            2
        );
        assert_eq!(
            u32::from_le_bytes(ktx2_a[44..48].try_into().expect("u32")),
            SUPERCOMPRESSION_ZLIB
        );

        let probed = probe_ktx2(&ktx2_a).expect("probe ktx2");
        assert_eq!(
            probed,
            ExistingTexture {
                mode: TextureMode::Rgba,
                max_side: 2
            }
        );

        let l0_off = usize::try_from(u64::from_le_bytes(ktx2_a[80..88].try_into().expect("u64")))
            .expect("usize");
        let l0_len = usize::try_from(u64::from_le_bytes(ktx2_a[88..96].try_into().expect("u64")))
            .expect("usize");
        let mut dec = ZlibDecoder::new(&ktx2_a[l0_off..l0_off + l0_len]);
        let mut pixels = Vec::new();
        dec.read_to_end(&mut pixels).expect("inflate");
        assert_eq!(pixels, rgba);
    }

    #[test]
    fn encode_ktx2_export_rgb_forces_opaque_and_resizes_above_512() {
        // 1024x512 -> resized to 512x256 with opaque alpha
        let rgba = [100, 150, 200, 10].repeat(1024 * 512);
        let ktx2 = encode_ktx2_export(&rgba, 1024, 512, TextureMode::Rgb).expect("encode resized");
        let w = u32::from_le_bytes(ktx2[20..24].try_into().expect("u32"));
        let h = u32::from_le_bytes(ktx2[24..28].try_into().expect("u32"));
        assert_eq!((w, h), (512, 256));

        let l0_off = usize::try_from(u64::from_le_bytes(ktx2[80..88].try_into().expect("u64")))
            .expect("usize");
        let l0_len = usize::try_from(u64::from_le_bytes(ktx2[88..96].try_into().expect("u64")))
            .expect("usize");
        let mut dec = ZlibDecoder::new(&ktx2[l0_off..l0_off + l0_len]);
        let mut pixels = Vec::new();
        dec.read_to_end(&mut pixels).expect("inflate");
        assert_eq!(pixels.len(), 512 * 256 * 4);
        assert!(pixels.chunks_exact(4).all(|px| px[3] == 255));
    }

    #[test]
    fn webp_export_preserved_and_probeable() {
        let rgba = [200, 100, 50, 255].repeat(4 * 4);
        let webp_bytes = encode_export(&rgba, 4, 4, TextureMode::Rgb).expect("webp export");
        let probed = probe_webp(&webp_bytes).expect("probe webp");
        assert_eq!(
            probed,
            ExistingTexture {
                mode: TextureMode::Rgb,
                max_side: 4
            }
        );
    }
}
