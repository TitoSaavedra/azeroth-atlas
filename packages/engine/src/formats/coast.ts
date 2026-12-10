/**
 * Decoder for `WCST` v1 (`/tiles/world/coast.bin`) and pure 2D Chamfer coastal distance-field fallback.
 *
 * Binary layout (little-endian):
 *
 * | Offset | Size | Field |
 * |---|---|---|
 * | 0 | 4 | magic `WCST` |
 * | 4 | 4 | version (`u32`, must be `1`) |
 * | 8 | 4 | width (`u32`, `> 0`) |
 * | 12 | 4 | height (`u32`, `> 0`) |
 * | 16 | 4 | maxDistCells (`f32`, `> 0` and finite) |
 * | 20 | `width * height` | row-major `Uint8Array` distance bytes (`0` = land, `255` = deep ocean) |
 *
 * This module is pure: it uses only ECMAScript built-ins and touches no WebGPU or DOM globals.
 */

import { type BinaryInput, bytesAt, requireBytes, toDataView } from "./binary.js";
import { FormatError } from "./format-error.js";

/** Format name used in errors. */
const FORMAT = "WCST";

/** Expected magic string at byte offset 0. */
export const WCST_MAGIC = "WCST";

/** The only binary version accepted by {@link parseCoastField}. */
export const WCST_VERSION = 1;

/** Size of the `WCST` v1 binary header in bytes. */
export const WCST_HEADER_BYTES = 20;

/** Default side length in pixels for fallback coastal distance fields. */
export const COAST_FIELD_SIZE = 256;

/** Default maximum falloff distance in pixels on a {@link COAST_FIELD_SIZE} grid (~14 ADT cells). */
export const COAST_MAX_DISTANCE_PX = 28;

/** Minimum alpha channel value (`0..255`) required to classify a pixel as solid land. */
export const LAND_ALPHA_THRESHOLD = 96;

/** Red-channel threshold below which a `liquids.png` pixel is classified as open ocean (`R < 20`). */
export const OCEAN_CATEGORY_THRESHOLD = 20;

/** Sentinel distance used before the Chamfer passes relax each water pixel. */
const INF_DISTANCE = 1e6;

/** Euclidean diagonal step weight for the 8-connected Chamfer transform. */
const DIAGONAL_STEP = 1.41421356;

/** Decoded coastal distance field (`0` = land, `255` = deep ocean at or beyond `maxDistCells`). */
export interface CoastField {
  /** Binary format version (`1`). */
  readonly version: number;
  /** Width of the distance grid in texels (`> 0`). */
  readonly width: number;
  /** Height of the distance grid in texels (`> 0`). */
  readonly height: number;
  /** Falloff radius represented by value `255`, in ADT cells (`> 0`). */
  readonly maxDistCells: number;
  /** Row-major `Uint8Array` of length `width * height`. */
  readonly distances: Uint8Array;
}

/**
 * Decodes and validates a `WCST` v1 coastal distance-field binary (`/tiles/world/coast.bin`).
 *
 * @param input - Binary bytes of the `WCST` file. The returned `distances` view shares this buffer.
 * @returns The validated coastal distance field.
 * @throws {FormatError} With code `bad-magic`, `unsupported-version`, `truncated` or `invalid-field` when the input
 * does not conform to `WCST` v1.
 */
export function parseCoastField(input: BinaryInput): CoastField {
  const view = toDataView(input);
  requireBytes(FORMAT, view, 0, WCST_HEADER_BYTES);

  const magic = readAscii(view, 0, 4);
  if (magic !== WCST_MAGIC) {
    throw new FormatError(FORMAT, "bad-magic", `invalid magic "${magic}"`, 0);
  }

  const version = view.getUint32(4, true);
  if (version !== WCST_VERSION) {
    throw new FormatError(
      FORMAT,
      "unsupported-version",
      `version ${String(version)}, expected ${String(WCST_VERSION)}`,
      4,
    );
  }

  const width = view.getUint32(8, true);
  if (width === 0) {
    throw new FormatError(FORMAT, "invalid-field", "width must be greater than zero", 8);
  }

  const height = view.getUint32(12, true);
  if (height === 0) {
    throw new FormatError(FORMAT, "invalid-field", "height must be greater than zero", 12);
  }

  const maxDistCells = view.getFloat32(16, true);
  if (!Number.isFinite(maxDistCells) || maxDistCells <= 0) {
    throw new FormatError(
      FORMAT,
      "invalid-field",
      `maxDistCells must be positive and finite, got ${String(maxDistCells)}`,
      16,
    );
  }

  const pixelCount = width * height;
  if (!Number.isSafeInteger(pixelCount)) {
    throw new FormatError(FORMAT, "invalid-field", "dimensions overflow safe integer range", 8);
  }

  requireBytes(FORMAT, view, WCST_HEADER_BYTES, pixelCount);
  const expectedLength = WCST_HEADER_BYTES + pixelCount;
  if (view.byteLength !== expectedLength) {
    throw new FormatError(
      FORMAT,
      "invalid-field",
      `length ${String(view.byteLength)}, expected ${String(expectedLength)}`,
      expectedLength,
    );
  }

  const distances = bytesAt(view, WCST_HEADER_BYTES, pixelCount);
  return {
    version,
    width,
    height,
    maxDistCells,
    distances,
  };
}

/**
 * Computes a normalised `0..255` Euclidean-approximated distance field from land pixels using a two-pass Chamfer
 * distance transform.
 *
 * Pixels with alpha `>= LAND_ALPHA_THRESHOLD` (`96`) are treated as land (`0`), and transparent pixels as water whose
 * value grows monotonically with distance to the nearest land pixel until saturating at `255` at `maxDistPx`. If the
 * buffer contains no land pixels, every pixel saturates to `255` (deep ocean everywhere).
 *
 * @param rgba - Interleaved RGBA pixel buffer with at least `width * height * 4` bytes.
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @param maxDistPx - Distance in pixels that maps to `255`. Defaults to {@link COAST_MAX_DISTANCE_PX}.
 * @returns A `Uint8Array` of length `width * height` (`0` on land, `255` at or beyond `maxDistPx`).
 * @throws {RangeError} When `maxDistPx` is not a positive finite number.
 */
export function computeCoastDistanceField(
  rgba: Uint8ClampedArray | Uint8Array,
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

  for (let i = 0; i < total; i += 1) {
    const alpha = rgba[i * 4 + 3] ?? 0;
    if (alpha >= LAND_ALPHA_THRESHOLD) {
      dist[i] = 0;
      hasLand = true;
    } else {
      dist[i] = INF_DISTANCE;
    }
  }

  if (!hasLand) {
    const deep = new Uint8Array(total);
    deep.fill(255);
    return deep;
  }

  // Pass 1: top-left to bottom-right.
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const idx = row + x;
      let best = dist[idx] ?? INF_DISTANCE;
      if (best === 0) {
        continue;
      }
      if (x > 0) {
        const left = (dist[idx - 1] ?? INF_DISTANCE) + 1.0;
        if (left < best) {
          best = left;
        }
      }
      if (y > 0) {
        const up = (dist[idx - width] ?? INF_DISTANCE) + 1.0;
        if (up < best) {
          best = up;
        }
        if (x > 0) {
          const upLeft = (dist[idx - width - 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (upLeft < best) {
            best = upLeft;
          }
        }
        if (x + 1 < width) {
          const upRight = (dist[idx - width + 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (upRight < best) {
            best = upRight;
          }
        }
      }
      dist[idx] = best;
    }
  }

  // Pass 2: bottom-right to top-left.
  for (let y = height - 1; y >= 0; y -= 1) {
    const row = y * width;
    for (let x = width - 1; x >= 0; x -= 1) {
      const idx = row + x;
      let best = dist[idx] ?? INF_DISTANCE;
      if (best === 0) {
        continue;
      }
      if (x + 1 < width) {
        const right = (dist[idx + 1] ?? INF_DISTANCE) + 1.0;
        if (right < best) {
          best = right;
        }
      }
      if (y + 1 < height) {
        const down = (dist[idx + width] ?? INF_DISTANCE) + 1.0;
        if (down < best) {
          best = down;
        }
        if (x + 1 < width) {
          const downRight = (dist[idx + width + 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (downRight < best) {
            best = downRight;
          }
        }
        if (x > 0) {
          const downLeft = (dist[idx + width - 1] ?? INF_DISTANCE) + DIAGONAL_STEP;
          if (downLeft < best) {
            best = downLeft;
          }
        }
      }
      dist[idx] = best;
    }
  }

  const out = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const d = dist[i] ?? INF_DISTANCE;
    out[i] = Math.round(Math.min(1, d / maxDistPx) * 255);
  }
  return out;
}

/**
 * Derives a fallback coastal distance field from a `liquids.png` RGBA8 buffer when `/tiles/world/coast.bin` is absent.
 *
 * Pixels with `R < OCEAN_CATEGORY_THRESHOLD` (`20`) are treated as open ocean (water), while non-ocean pixels
 * (`R >= 20`) act as land/inland boundaries (`0` distance). Large source textures are downsampled to at most
 * `targetSize` along each axis so the Chamfer pass stays fast and compact.
 *
 * @param rgba - Interleaved RGBA8 pixel buffer of `liquids.png`.
 * @param width - Source image width in pixels (`> 0`).
 * @param height - Source image height in pixels (`> 0`).
 * @param targetSize - Maximum side length of the output distance field in texels. Defaults to {@link COAST_FIELD_SIZE}.
 * @param maxDistPx - Distance in output texels that maps to `255`. Defaults to {@link COAST_MAX_DISTANCE_PX}.
 * @returns The derived {@link CoastField}.
 * @throws {RangeError} When `width`, `height`, `targetSize` or `maxDistPx` is not positive and finite.
 */
export function computeCoastFieldFromLiquids(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  targetSize: number = COAST_FIELD_SIZE,
  maxDistPx: number = COAST_MAX_DISTANCE_PX,
): CoastField {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`liquids dimensions must be positive integers, got ${String(width)}x${String(height)}`);
  }
  if (!Number.isInteger(targetSize) || targetSize <= 0) {
    throw new RangeError(`targetSize must be a positive integer, got ${String(targetSize)}`);
  }
  if (!Number.isFinite(maxDistPx) || maxDistPx <= 0) {
    throw new RangeError("maxDistPx must be a positive finite number");
  }

  const outWidth = Math.min(width, targetSize);
  const outHeight = Math.min(height, targetSize);
  const mask = new Uint8Array(outWidth * outHeight * 4);

  for (let y = 0; y < outHeight; y += 1) {
    const srcY = Math.min(height - 1, Math.floor(((y + 0.5) * height) / outHeight));
    const srcRow = srcY * width;
    const dstRow = y * outWidth;
    for (let x = 0; x < outWidth; x += 1) {
      const srcX = Math.min(width - 1, Math.floor(((x + 0.5) * width) / outWidth));
      const r = rgba[(srcRow + srcX) * 4] ?? 0;
      const isOcean = r < OCEAN_CATEGORY_THRESHOLD;
      mask[(dstRow + x) * 4 + 3] = isOcean ? 0 : 255;
    }
  }

  const scaledMaxDistPx = Math.max(1, (maxDistPx * Math.min(outWidth, outHeight)) / COAST_FIELD_SIZE);
  const distances = computeCoastDistanceField(mask, outWidth, outHeight, scaledMaxDistPx);
  const maxDistCells = (scaledMaxDistPx / Math.max(outWidth, outHeight)) * 128;

  return {
    version: WCST_VERSION,
    width: outWidth,
    height: outHeight,
    maxDistCells,
    distances,
  };
}

/**
 * Derives a fallback coastal distance field from an RGBA8 world overview image (such as `/tiles/world/0/0/0.webp`)
 * when `/tiles/world/coast.bin` is absent.
 *
 * Pixels with alpha `>= LAND_ALPHA_THRESHOLD` (`96`) are treated as solid land (`0` distance), while transparent
 * pixels (`alpha < 96`) are treated as water whose distance grows monotonically toward `255`. Large source textures
 * are downsampled to at most `targetSize` along each axis so the Chamfer pass stays fast and compact.
 *
 * @param rgba - Interleaved RGBA8 pixel buffer with at least `width * height * 4` bytes.
 * @param width - Source image width in pixels (`> 0`).
 * @param height - Source image height in pixels (`> 0`).
 * @param targetSize - Maximum side length of the output distance field in texels. Defaults to {@link COAST_FIELD_SIZE}.
 * @param maxDistPx - Distance in output texels that maps to `255`. Defaults to {@link COAST_MAX_DISTANCE_PX}.
 * @returns The derived {@link CoastField}.
 * @throws {RangeError} When `width`, `height`, `targetSize` or `maxDistPx` is not positive and finite, or
 * `rgba.byteLength` is smaller than `width * height * 4`.
 */
export function computeCoastFieldFromRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  targetSize: number = COAST_FIELD_SIZE,
  maxDistPx: number = COAST_MAX_DISTANCE_PX,
): CoastField {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`RGBA dimensions must be positive integers, got ${String(width)}x${String(height)}`);
  }
  if (!Number.isInteger(targetSize) || targetSize <= 0) {
    throw new RangeError(`targetSize must be a positive integer, got ${String(targetSize)}`);
  }
  if (!Number.isFinite(maxDistPx) || maxDistPx <= 0) {
    throw new RangeError("maxDistPx must be a positive finite number");
  }
  const requiredBytes = width * height * 4;
  if (rgba.byteLength < requiredBytes) {
    throw new RangeError(
      `RGBA buffer too short: expected at least ${String(requiredBytes)} bytes, got ${String(rgba.byteLength)}`,
    );
  }

  const outWidth = Math.min(width, targetSize);
  const outHeight = Math.min(height, targetSize);
  const mask = new Uint8Array(outWidth * outHeight * 4);

  for (let y = 0; y < outHeight; y += 1) {
    const srcY = Math.min(height - 1, Math.floor(((y + 0.5) * height) / outHeight));
    const srcRow = srcY * width;
    const dstRow = y * outWidth;
    for (let x = 0; x < outWidth; x += 1) {
      const srcX = Math.min(width - 1, Math.floor(((x + 0.5) * width) / outWidth));
      const alpha = rgba[(srcRow + srcX) * 4 + 3] ?? 0;
      mask[(dstRow + x) * 4 + 3] = alpha >= LAND_ALPHA_THRESHOLD ? 255 : 0;
    }
  }

  const scaledMaxDistPx = Math.max(1, (maxDistPx * Math.min(outWidth, outHeight)) / COAST_FIELD_SIZE);
  const distances = computeCoastDistanceField(mask, outWidth, outHeight, scaledMaxDistPx);
  const maxDistCells = (scaledMaxDistPx / Math.max(outWidth, outHeight)) * 128;

  return {
    version: WCST_VERSION,
    width: outWidth,
    height: outHeight,
    maxDistCells,
    distances,
  };
}

/**
 * Reads an ASCII string of fixed length from a `DataView`.
 *
 * @param view - Source view.
 * @param offset - Start offset in bytes.
 * @param length - Number of ASCII bytes to read.
 * @returns The decoded ASCII string.
 */
function readAscii(view: DataView, offset: number, length: number): string {
  let text = "";
  for (let i = 0; i < length; i += 1) {
    text += String.fromCharCode(view.getUint8(offset + i));
  }
  return text;
}
