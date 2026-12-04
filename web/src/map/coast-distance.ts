/**
 * Pure 2D coastal distance-field calculation from a world-level RGBA image.
 *
 * No DOM or WebGL dependencies so it can be unit-tested in isolation and run against any pixel buffer.
 */

/** Width and height in pixels of the coastal distance texture uploaded to the water shader. */
export const COAST_FIELD_SIZE = 256;

/**
 * Maximum coastal falloff distance in pixels on the `COAST_FIELD_SIZE` grid (roughly 14 ADTs from shoreline to
 * deep abyssal ocean).
 */
export const COAST_MAX_DISTANCE_PX = 28;

/** Minimum alpha channel value (`0..255`) required to classify a pixel as solid land rather than water. */
export const LAND_ALPHA_THRESHOLD = 96;

const INF_DISTANCE = 1e6;
const DIAGONAL_STEP = 1.41421356;

/**
 * Compute a normalised `0..255` Euclidean-approximated distance field from land pixels using a two-pass Chamfer
 * distance transform.
 *
 * Pixels with alpha `>= LAND_ALPHA_THRESHOLD` are treated as land (`0`), and transparent pixels as water whose value
 * grows monotonically with distance to the nearest land pixel until saturating at `255` at `maxDistPx`. If the buffer
 * contains no land pixels at all, every pixel saturates to `255` (deep ocean everywhere).
 *
 * @param rgba - Interleaved RGBA pixel buffer with at least `width * height * 4` bytes.
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @param maxDistPx - Distance in pixels that maps to `255`. Defaults to {@link COAST_MAX_DISTANCE_PX}.
 * @returns A `Uint8Array` of length `width * height` (`0` on land, `255` at or beyond `maxDistPx`).
 * @throws RangeError when `maxDistPx` is not a positive finite number.
 */
export function computeCoastDistanceField(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maxDistPx: number = COAST_MAX_DISTANCE_PX,
): Uint8Array {
  if (!Number.isFinite(maxDistPx) || maxDistPx <= 0) {
    throw new RangeError("maxDistPx must be a positive finite number");
  }
  if (width <= 0 || height <= 0) {
    return new Uint8Array(0);
  }

  const total = width * height;
  const dist = new Float32Array(total);
  let hasLand = false;

  for (let i = 0; i < total; i++) {
    const alpha = rgba[i * 4 + 3] ?? 0;
    if (alpha >= LAND_ALPHA_THRESHOLD) {
      dist[i] = 0;
      hasLand = true;
    } else {
      dist[i] = INF_DISTANCE;
    }
  }

  if (!hasLand) {
    return new Uint8Array(total).fill(255);
  }

  // Pass 1: top-left to bottom-right.
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      let best = dist[idx] ?? INF_DISTANCE;
      if (best === 0) {
        continue;
      }
      if (x > 0) {
        const left = (dist[idx - 1] ?? INF_DISTANCE) + 1.0;
        if (left < best) best = left;
      }
      if (y > 0) {
        const up = (dist[idx - width] ?? INF_DISTANCE) + 1.0;
        if (up < best) best = up;
        if (x > 0) {
          const upLeft = (dist[idx - width - 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (upLeft < best) best = upLeft;
        }
        if (x + 1 < width) {
          const upRight = (dist[idx - width + 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (upRight < best) best = upRight;
        }
      }
      dist[idx] = best;
    }
  }

  // Pass 2: bottom-right to top-left.
  for (let y = height - 1; y >= 0; y--) {
    const row = y * width;
    for (let x = width - 1; x >= 0; x--) {
      const idx = row + x;
      let best = dist[idx] ?? INF_DISTANCE;
      if (best === 0) {
        continue;
      }
      if (x + 1 < width) {
        const right = (dist[idx + 1] ?? INF_DISTANCE) + 1.0;
        if (right < best) best = right;
      }
      if (y + 1 < height) {
        const down = (dist[idx + width] ?? INF_DISTANCE) + 1.0;
        if (down < best) best = down;
        if (x + 1 < width) {
          const downRight = (dist[idx + width + 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (downRight < best) best = downRight;
        }
        if (x > 0) {
          const downLeft = (dist[idx + width - 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (downLeft < best) best = downLeft;
        }
      }
      dist[idx] = best;
    }
  }

  const out = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const d = dist[i] ?? INF_DISTANCE;
    out[i] = Math.round(Math.min(1, d / maxDistPx) * 255);
  }
  return out;
}
