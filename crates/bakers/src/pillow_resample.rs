//! Pillow-exact resampling of 8-bit images, as `Image.resize(size, Image.Resampling.LANCZOS)` does it.
//!
//! The arithmetic follows Pillow's `ImagingResample` for 8-bit images:
//!
//! - Coefficients are computed in `f64` per output pixel from the Lanczos filter (support 3), normalised to sum to one, then
//!   converted to 22-bit fixed point with a half-unit rounding bias (`PRECISION_BITS = 32 - 8 - 2`).
//! - Each pass starts its accumulator at `1 << 21`, sums `sample * weight` and stores `clip8(acc)`, where `clip8` shifts
//!   right by 22 and saturates to `0..=255`.
//! - The horizontal and vertical passes are separable. The order follows Pillow's `ImagingResampleInner`: horizontal first,
//!   unless the height shrinks by more than twice the width's shrink, in which case the vertical pass runs first.
//! - RGBA images are resampled premultiplied, as Pillow's `Image.resize` converts `RGBA` to `RGBa` and back with
//!   `MULDIV255` and the un-premultiply of `Convert.c`. RGB images are resampled directly.
//!
//! The module performs no I/O and no logging. The `libm` sine that the filter uses comes from the platform, as it does in
//! Pillow, so the last bit of a coefficient can differ between platforms.

use std::f64::consts::PI;

use image::{RgbImage, RgbaImage};

use crate::error::EncodeError;

/// Fixed-point precision of the 8-bit coefficients: `32 - 8 - 2 = 22` bits, Pillow's `PRECISION_BITS`.
const PRECISION_BITS: u32 = 32 - 8 - 2;
/// Support of the Lanczos filter in input pixels, Pillow's `LANCZOS` entry (`a = 3`).
const LANCZOS_SUPPORT: f64 = 3.0;

/// Resampling coefficients of one axis: the taps of each output pixel and their fixed-point weights.
struct AxisCoeffs {
    /// Number of taps per output pixel: `ceil(support) * 2 + 1`, with the support scaled by the shrink factor.
    ksize: usize,
    /// For each output pixel, the first input index and the number of taps that carry a weight.
    bounds: Vec<(usize, usize)>,
    /// `bounds.len() * ksize` fixed-point weights, row-major by output pixel. Taps past the count are zero.
    weights: Vec<i32>,
}

/// Resizes an RGB image with Pillow's Lanczos filter.
///
/// An image that already has the requested size is returned unchanged, as Pillow's `resize` returns a copy.
///
/// # Arguments
///
/// * `image` - The source image, with at least one pixel on each side.
/// * `width` - Width of the result in pixels, at least one.
/// * `height` - Height of the result in pixels, at least one.
///
/// # Returns
///
/// The resized image, `width` by `height`.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when a size is zero or the result buffer does not match its size.
pub fn resize_rgb(image: &RgbImage, width: u32, height: u32) -> Result<RgbImage, EncodeError> {
    validate_sizes(image.width(), image.height(), width, height)?;
    if image.width() == width && image.height() == height {
        return Ok(image.clone());
    }
    let data = resample(image.as_raw(), 3, image.width() as usize, image.height() as usize, width as usize, height as usize);
    RgbImage::from_raw(width, height, data)
        .ok_or_else(|| EncodeError::InvalidInput(format!("resampled RGB buffer does not match {width}x{height}")))
}

/// Resizes an RGBA image with Pillow's Lanczos filter, premultiplied as Pillow does for `RGBA` images.
///
/// The pixels are premultiplied with `MULDIV255`, resampled, then un-premultiplied. An image that already has the requested size
/// is returned unchanged.
///
/// # Arguments
///
/// * `image` - The source image, with at least one pixel on each side.
/// * `width` - Width of the result in pixels, at least one.
/// * `height` - Height of the result in pixels, at least one.
///
/// # Returns
///
/// The resized image, `width` by `height`, with straight (not premultiplied) alpha.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when a size is zero or the result buffer does not match its size.
pub fn resize_rgba(image: &RgbaImage, width: u32, height: u32) -> Result<RgbaImage, EncodeError> {
    validate_sizes(image.width(), image.height(), width, height)?;
    if image.width() == width && image.height() == height {
        return Ok(image.clone());
    }
    let premultiplied = premultiply(image.as_raw());
    let resampled = resample(&premultiplied, 4, image.width() as usize, image.height() as usize, width as usize, height as usize);
    let straight = unpremultiply(&resampled);
    RgbaImage::from_raw(width, height, straight)
        .ok_or_else(|| EncodeError::InvalidInput(format!("resampled RGBA buffer does not match {width}x{height}")))
}

/// Checks that both source and target sides are positive.
///
/// # Arguments
///
/// * `in_width` - Source width in pixels.
/// * `in_height` - Source height in pixels.
/// * `width` - Target width in pixels.
/// * `height` - Target height in pixels.
///
/// # Returns
///
/// `Ok(())` when every side is at least one pixel.
///
/// # Errors
///
/// Returns [`EncodeError::InvalidInput`] when any side is zero.
fn validate_sizes(in_width: u32, in_height: u32, width: u32, height: u32) -> Result<(), EncodeError> {
    if in_width == 0 || in_height == 0 || width == 0 || height == 0 {
        return Err(EncodeError::InvalidInput(format!(
            "resize needs positive sizes, got {in_width}x{in_height} to {width}x{height}"
        )));
    }
    Ok(())
}

/// Computes the normalised sinc of Pillow's `sinc_filter`: one at zero, `sin(pi x) / (pi x)` elsewhere.
///
/// # Arguments
///
/// * `x` - The distance in filter units.
///
/// # Returns
///
/// The sinc value.
fn sinc(x: f64) -> f64 {
    if x == 0.0 {
        return 1.0;
    }
    let scaled = x * PI;
    scaled.sin() / scaled
}

/// Evaluates Pillow's truncated Lanczos filter of support 3.
///
/// # Arguments
///
/// * `x` - The distance in filter units.
///
/// # Returns
///
/// `sinc(x) * sinc(x / 3)` for `-3 <= x < 3`, zero outside.
fn lanczos(x: f64) -> f64 {
    if (-3.0..3.0).contains(&x) { sinc(x) * sinc(x / 3.0) } else { 0.0 }
}

/// Converts one `f64` coefficient to 22-bit fixed point, rounding half away from zero as Pillow's `normalize_coeffs_8bpc` does.
///
/// # Arguments
///
/// * `value` - The normalised coefficient.
///
/// # Returns
///
/// `value * 2^22`, rounded to the nearest integer with ties away from zero, truncated toward zero by the cast.
fn fixed_point(value: f64) -> i32 {
    let scaled = value * f64::from(1u32 << PRECISION_BITS);
    if value < 0.0 { (-0.5 + scaled) as i32 } else { (0.5 + scaled) as i32 }
}

/// Computes the taps and fixed-point weights of one axis, as Pillow's `precompute_coeffs` with the full input as the box.
///
/// # Arguments
///
/// * `in_size` - Input length of the axis, in pixels.
/// * `out_size` - Output length of the axis, in pixels, at least one.
///
/// # Returns
///
/// The per-output taps and weights.
fn axis_coeffs(in_size: usize, out_size: usize) -> AxisCoeffs {
    let scale = in_size as f64 / out_size as f64;
    let filterscale = if scale < 1.0 { 1.0 } else { scale };
    let support = LANCZOS_SUPPORT * filterscale;
    let ksize = (support.ceil() as usize) * 2 + 1;
    let inverse = 1.0 / filterscale;

    let mut bounds = Vec::with_capacity(out_size);
    let mut weights = vec![0i32; out_size * ksize];
    let mut taps = vec![0f64; ksize];
    for xx in 0..out_size {
        let center = (xx as f64 + 0.5) * scale;
        let xmin = ((center - support + 0.5) as i64).max(0);
        let xmax = ((center + support + 0.5) as i64).min(in_size as i64);
        let count = ((xmax - xmin).max(0) as usize).min(ksize);

        let mut total = 0.0_f64;
        for (x, tap) in taps.iter_mut().enumerate().take(count) {
            let value = lanczos((x as f64 + xmin as f64 - center + 0.5) * inverse);
            *tap = value;
            total += value;
        }
        if total != 0.0 {
            for tap in taps.iter_mut().take(count) {
                *tap /= total;
            }
        }

        let row = &mut weights[xx * ksize..(xx + 1) * ksize];
        for (x, slot) in row.iter_mut().enumerate() {
            *slot = if x < count { fixed_point(taps[x]) } else { 0 };
        }
        bounds.push((xmin as usize, count));
    }
    AxisCoeffs { ksize, bounds, weights }
}

/// Clips a fixed-point accumulator to a byte, as Pillow's `clip8`: shift right by 22, then saturate to `0..=255`.
///
/// # Arguments
///
/// * `accumulator` - The fixed-point sum, with the rounding bias already added.
///
/// # Returns
///
/// The clipped byte.
fn clip8(accumulator: i64) -> u8 {
    (accumulator >> PRECISION_BITS).clamp(0, 255) as u8
}

/// Runs the horizontal pass over every row of an 8-bit image with `channels` interleaved bands.
///
/// # Arguments
///
/// * `source` - The image, row-major, `channels` bytes per pixel.
/// * `channels` - Number of bands per pixel, 3 or 4.
/// * `in_width` - Width of the source in pixels.
/// * `rows` - Number of rows of the source.
/// * `coeffs` - Coefficients of the horizontal axis.
///
/// # Returns
///
/// The resized rows, `coeffs.bounds.len()` pixels wide.
fn horizontal_pass(source: &[u8], channels: usize, in_width: usize, rows: usize, coeffs: &AxisCoeffs) -> Vec<u8> {
    let out_width = coeffs.bounds.len();
    let in_stride = in_width * channels;
    let out_stride = out_width * channels;
    let mut out = vec![0u8; rows * out_stride];
    for y in 0..rows {
        let line = &source[y * in_stride..(y + 1) * in_stride];
        for (xx, &(xmin, count)) in coeffs.bounds.iter().enumerate() {
            let taps = &coeffs.weights[xx * coeffs.ksize..(xx + 1) * coeffs.ksize];
            for band in 0..channels {
                let mut accumulator = 1i64 << (PRECISION_BITS - 1);
                for (tap, weight) in taps.iter().enumerate().take(count) {
                    let sample = line[(xmin + tap) * channels + band];
                    accumulator += i64::from(sample) * i64::from(*weight);
                }
                out[y * out_stride + xx * channels + band] = clip8(accumulator);
            }
        }
    }
    out
}

/// Runs the vertical pass over every column of an 8-bit image with `channels` interleaved bands.
///
/// # Arguments
///
/// * `source` - The image, row-major, `channels` bytes per pixel.
/// * `channels` - Number of bands per pixel, 3 or 4.
/// * `width` - Width of the source in pixels.
/// * `coeffs` - Coefficients of the vertical axis.
///
/// # Returns
///
/// The resized image, `coeffs.bounds.len()` rows high.
fn vertical_pass(source: &[u8], channels: usize, width: usize, coeffs: &AxisCoeffs) -> Vec<u8> {
    let out_height = coeffs.bounds.len();
    let stride = width * channels;
    let mut out = vec![0u8; out_height * stride];
    for (yy, &(ymin, count)) in coeffs.bounds.iter().enumerate() {
        let taps = &coeffs.weights[yy * coeffs.ksize..(yy + 1) * coeffs.ksize];
        for column in 0..stride {
            let mut accumulator = 1i64 << (PRECISION_BITS - 1);
            for (tap, weight) in taps.iter().enumerate().take(count) {
                let sample = source[(ymin + tap) * stride + column];
                accumulator += i64::from(sample) * i64::from(*weight);
            }
            out[yy * stride + column] = clip8(accumulator);
        }
    }
    out
}

/// Resamples an 8-bit image with separable Lanczos passes, in Pillow's pass order.
///
/// An axis whose length does not change is skipped. The horizontal pass runs first unless the height shrinks by more than twice
/// the width's shrink, as Pillow's `ImagingResampleInner` decides.
///
/// # Arguments
///
/// * `source` - The image, row-major, `channels` bytes per pixel.
/// * `channels` - Number of bands per pixel, 3 or 4.
/// * `in_width` - Source width in pixels, at least one.
/// * `in_height` - Source height in pixels, at least one.
/// * `out_width` - Target width in pixels, at least one.
/// * `out_height` - Target height in pixels, at least one.
///
/// # Returns
///
/// The resampled image, `out_width` by `out_height`, with `channels` bytes per pixel.
fn resample(
    source: &[u8],
    channels: usize,
    in_width: usize,
    in_height: usize,
    out_width: usize,
    out_height: usize,
) -> Vec<u8> {
    let need_horizontal = out_width != in_width;
    let need_vertical = out_height != in_height;
    let shrink_y = in_height as i64 - out_height as i64;
    let shrink_x = in_width as i64 - out_width as i64;
    let horizontal_first = !(shrink_y > 0 && shrink_y > shrink_x * 2);
    let horizontal = need_horizontal.then(|| axis_coeffs(in_width, out_width));
    let vertical = need_vertical.then(|| axis_coeffs(in_height, out_height));

    let mut data = source.to_vec();
    let mut width = in_width;
    let mut height = in_height;
    let order = if horizontal_first { [true, false] } else { [false, true] };
    for run_horizontal in order {
        if run_horizontal {
            if let Some(coeffs) = &horizontal {
                data = horizontal_pass(&data, channels, width, height, coeffs);
                width = out_width;
            }
        } else if let Some(coeffs) = &vertical {
            data = vertical_pass(&data, channels, width, coeffs);
            height = out_height;
        }
    }
    data
}

/// Premultiplies straight RGBA pixels as Pillow's `RGBA` to `RGBa` conversion does.
///
/// # Arguments
///
/// * `rgba` - Straight RGBA bytes, four per pixel.
///
/// # Returns
///
/// Premultiplied bytes of the same length, with the alpha copied unchanged.
fn premultiply(rgba: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rgba.len());
    for pixel in rgba.chunks_exact(4) {
        let alpha = pixel[3];
        out.push(muldiv255(pixel[0], alpha));
        out.push(muldiv255(pixel[1], alpha));
        out.push(muldiv255(pixel[2], alpha));
        out.push(alpha);
    }
    out
}

/// Straightens premultiplied RGBA pixels as Pillow's `RGBa` to `RGBA` conversion does.
///
/// Colour is kept as it is where alpha is zero or full. Elsewhere each colour is `255 * colour / alpha`, truncated and clipped.
///
/// # Arguments
///
/// * `rgba` - Premultiplied RGBA bytes, four per pixel.
///
/// # Returns
///
/// Straight bytes of the same length, with the alpha copied unchanged.
fn unpremultiply(rgba: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(rgba.len());
    for pixel in rgba.chunks_exact(4) {
        let alpha = pixel[3];
        if alpha == 0 || alpha == 255 {
            out.extend_from_slice(&pixel[..3]);
        } else {
            for &colour in &pixel[..3] {
                out.push((255 * u32::from(colour) / u32::from(alpha)).min(255) as u8);
            }
        }
        out.push(alpha);
    }
    out
}

/// Multiplies a colour by an alpha and rounds to the nearest byte, as Pillow's `MULDIV255` macro does.
///
/// # Arguments
///
/// * `value` - The colour channel, `0..=255`.
/// * `alpha` - The alpha, `0..=255`.
///
/// # Returns
///
/// `round(value * alpha / 255)` computed as `((t >> 8) + t) >> 8` with `t = value * alpha + 128`.
fn muldiv255(value: u8, alpha: u8) -> u8 {
    let product = u32::from(value) * u32::from(alpha) + 128;
    (((product >> 8) + product) >> 8) as u8
}
