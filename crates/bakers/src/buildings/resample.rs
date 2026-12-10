//! 8-bit Lanczos resize that follows Pillow's `Image.resize(..., LANCZOS)` for the building texture exports.
//!
//! Pillow resamples with a 3-lobe Lanczos kernel whose weights are rounded to 22-bit fixed point. The horizontal pass runs
//! first and the vertical pass second, and each sum is rounded and clipped to 8 bits. An RGBA image is resampled
//! premultiplied by its alpha, and un-premultiplied afterwards. This module reproduces those steps.

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    reason = "Pillow 8-bit fixed-point Lanczos resampling operates on bounded texture dimensions and clamped 8-bit channels"
)]

/// Bits of fixed-point precision of the 8-bit kernel coefficients (`32 - 8 - 2`).
const PRECISION_BITS: u32 = 22;

/// Lobes of the Lanczos kernel.
const LANCZOS_SUPPORT: f64 = 3.0;

/// Coefficients of one resampling pass along one axis.
struct Coefficients {
    /// Kernel width of each output sample, `2 * ceil(support) + 1`.
    ksize: usize,
    /// First input index of each output sample, and the number of taps it uses.
    bounds: Vec<(usize, usize)>,
    /// Fixed-point weights, `ksize` per output sample.
    kernel: Vec<i32>,
}

/// Normalized sinc: `sin(pi x) / (pi x)`, with `1` at zero.
///
/// # Arguments
///
/// * `x` - The argument.
///
/// # Returns
///
/// The value of the sinc.
fn sinc(x: f64) -> f64 {
    if x == 0.0 {
        return 1.0;
    }
    let scaled = x * std::f64::consts::PI;
    scaled.sin() / scaled
}

/// Lanczos kernel with three lobes.
///
/// # Arguments
///
/// * `x` - Distance from the sample centre, in input samples.
///
/// # Returns
///
/// The weight, `0` outside `[-3, 3)`.
fn lanczos(x: f64) -> f64 {
    if (-LANCZOS_SUPPORT..LANCZOS_SUPPORT).contains(&x) {
        sinc(x) * sinc(x / LANCZOS_SUPPORT)
    } else {
        0.0
    }
}

/// Computes the taps and fixed-point weights of one axis.
///
/// # Arguments
///
/// * `in_size` - Input length along the axis.
/// * `out_size` - Output length along the axis (at least 1).
///
/// # Returns
///
/// The coefficients of every output sample.
fn coefficients(in_size: usize, out_size: usize) -> Coefficients {
    let scale = in_size as f64 / out_size as f64;
    let filter_scale = if scale < 1.0 { 1.0 } else { scale };
    let support = LANCZOS_SUPPORT * filter_scale;
    let ksize = (support.ceil() as usize) * 2 + 1;
    let fixed = f64::from(1_u32 << PRECISION_BITS);
    let mut bounds = Vec::with_capacity(out_size);
    let mut kernel = vec![0_i32; out_size * ksize];
    for out_index in 0..out_size {
        let center = (out_index as f64 + 0.5) * scale;
        let inverse_scale = 1.0 / filter_scale;
        let xmin = ((center - support + 0.5) as i64).max(0);
        let xmax_end = ((center + support + 0.5) as i64).min(in_size as i64);
        let count = (xmax_end - xmin).max(0) as usize;
        let xmin = xmin as usize;
        let mut weights = vec![0.0_f64; count];
        let mut total = 0.0_f64;
        for (tap, weight) in weights.iter_mut().enumerate() {
            let distance = ((tap + xmin) as f64 - center + 0.5) * inverse_scale;
            *weight = lanczos(distance);
            total += *weight;
        }
        if total != 0.0 {
            for weight in &mut weights {
                *weight /= total;
            }
        }
        for (tap, weight) in weights.iter().enumerate() {
            let scaled = *weight * fixed;
            kernel[out_index * ksize + tap] = if *weight < 0.0 {
                (-0.5 + scaled) as i32
            } else {
                (0.5 + scaled) as i32
            };
        }
        bounds.push((xmin, count));
    }
    Coefficients {
        ksize,
        bounds,
        kernel,
    }
}

/// Rounds a fixed-point accumulator to an 8-bit sample: shifts out the precision and clips to `0..=255`.
///
/// # Arguments
///
/// * `accumulator` - The sum with the rounding term already added.
///
/// # Returns
///
/// The 8-bit sample.
fn clip8(accumulator: i32) -> u8 {
    (accumulator >> PRECISION_BITS).clamp(0, 255) as u8
}

/// Resamples one axis of an interleaved 8-bit image.
///
/// `horizontal` selects the axis: a horizontal pass maps columns, a vertical pass maps rows.
///
/// # Arguments
///
/// * `source` - Interleaved samples, `channels` per pixel, row-major.
/// * `channels` - Samples per pixel.
/// * `width` - Width of `source` in pixels.
/// * `height` - Height of `source` in pixels.
/// * `horizontal` - True for a horizontal pass.
/// * `coefficients` - Taps and weights of the axis.
///
/// # Returns
///
/// The resampled image, with the output length along the chosen axis.
fn resample_axis(
    source: &[u8],
    channels: usize,
    width: usize,
    height: usize,
    horizontal: bool,
    coefficients: &Coefficients,
) -> (Vec<u8>, usize, usize) {
    let rounding = 1_i32 << (PRECISION_BITS - 1);
    let out_len = coefficients.bounds.len();
    let (out_width, out_height) = if horizontal {
        (out_len, height)
    } else {
        (width, out_len)
    };
    let mut out = vec![0_u8; out_width * out_height * channels];
    for out_y in 0..out_height {
        for out_x in 0..out_width {
            let index = if horizontal { out_x } else { out_y };
            let (first, count) = coefficients.bounds[index];
            let weights = &coefficients.kernel
                [index * coefficients.ksize..index * coefficients.ksize + count];
            for channel in 0..channels {
                let mut accumulator = rounding;
                for (tap, weight) in weights.iter().enumerate() {
                    let (src_x, src_y) = if horizontal {
                        (first + tap, out_y)
                    } else {
                        (out_x, first + tap)
                    };
                    let sample = source[(src_y * width + src_x) * channels + channel];
                    accumulator += i32::from(sample) * weight;
                }
                out[(out_y * out_width + out_x) * channels + channel] = clip8(accumulator);
            }
        }
    }
    (out, out_width, out_height)
}

/// Resamples an interleaved 8-bit image to a new size, as Pillow's LANCZOS filter does.
///
/// # Arguments
///
/// * `source` - Interleaved samples, `channels` per pixel, row-major.
/// * `channels` - Samples per pixel (3 or 4).
/// * `width` - Width of `source` in pixels.
/// * `height` - Height of `source` in pixels.
/// * `out_width` - Output width in pixels (at least 1).
/// * `out_height` - Output height in pixels (at least 1).
///
/// # Returns
///
/// The resampled samples. A pass whose size does not change is skipped, as in Pillow.
#[must_use]
pub fn resize_lanczos(
    source: &[u8],
    channels: usize,
    width: usize,
    height: usize,
    out_width: usize,
    out_height: usize,
) -> Vec<u8> {
    let mut current = source.to_vec();
    let mut current_width = width;
    let mut current_height = height;
    if out_width != width {
        let coefficients = coefficients(width, out_width);
        let (next, next_width, next_height) = resample_axis(
            &current,
            channels,
            current_width,
            current_height,
            true,
            &coefficients,
        );
        current = next;
        current_width = next_width;
        current_height = next_height;
    }
    if out_height != current_height {
        let coefficients = coefficients(current_height, out_height);
        let (next, _, _) = resample_axis(
            &current,
            channels,
            current_width,
            current_height,
            false,
            &coefficients,
        );
        current = next;
    }
    current
}

/// Multiplies a colour sample by its alpha with Pillow's 8-bit rounding (`MULDIV255`).
///
/// # Arguments
///
/// * `colour` - The colour sample.
/// * `alpha` - The alpha sample.
///
/// # Returns
///
/// The premultiplied sample.
fn premultiply(colour: u8, alpha: u8) -> u8 {
    let temp = u32::from(colour) * u32::from(alpha) + 128;
    (((temp >> 8) + temp) >> 8) as u8
}

/// Reverses [`premultiply`]: divides the colour by its alpha. A fully transparent pixel gets colour `0`.
///
/// # Arguments
///
/// * `colour` - The premultiplied colour sample.
/// * `alpha` - The alpha sample.
///
/// # Returns
///
/// The straight colour sample, clipped to `255`.
fn unpremultiply(colour: u8, alpha: u8) -> u8 {
    if alpha == 0 {
        return 0;
    }
    (255 * u32::from(colour) / u32::from(alpha)).min(255) as u8
}

/// Resamples an RGBA image the way Pillow resizes an `RGBA` image: premultiplied, resampled, then un-premultiplied.
///
/// # Arguments
///
/// * `source` - Interleaved RGBA samples, row-major.
/// * `width` - Width of `source` in pixels.
/// * `height` - Height of `source` in pixels.
/// * `out_width` - Output width in pixels (at least 1).
/// * `out_height` - Output height in pixels (at least 1).
///
/// # Returns
///
/// The resampled RGBA samples.
#[must_use]
pub fn resize_rgba_lanczos(
    source: &[u8],
    width: usize,
    height: usize,
    out_width: usize,
    out_height: usize,
) -> Vec<u8> {
    let mut premultiplied = source.to_vec();
    for pixel in premultiplied.chunks_exact_mut(4) {
        let alpha = pixel[3];
        pixel[0] = premultiply(pixel[0], alpha);
        pixel[1] = premultiply(pixel[1], alpha);
        pixel[2] = premultiply(pixel[2], alpha);
    }
    let mut resized = resize_lanczos(&premultiplied, 4, width, height, out_width, out_height);
    for pixel in resized.chunks_exact_mut(4) {
        let alpha = pixel[3];
        pixel[0] = unpremultiply(pixel[0], alpha);
        pixel[1] = unpremultiply(pixel[1], alpha);
        pixel[2] = unpremultiply(pixel[2], alpha);
    }
    resized
}
