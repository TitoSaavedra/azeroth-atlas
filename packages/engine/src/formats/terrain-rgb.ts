/**
 * Terrain-RGB height encoding of the DEM tiles (`/tiles/dem/{z}/{x}/{y}.png`).
 *
 * A height in yards is stored as an unsigned 24-bit integer `v` split over R, G and B:
 * `height = -10000 + (R * 65536 + G * 256 + B) * 0.1`. The encoder clamps to the representable range and quantises to
 * 0.1 yard, rounding half to even as the Python importer does (`numpy.rint`). The vertex shader performs the same
 * decode on the GPU; this module is the CPU reference used by tests and by CPU sampling.
 *
 * This module is pure.
 */

import { FormatError } from "./format-error.js";

/** Offset of the encoding in yards. */
export const TERRAIN_RGB_OFFSET_YARDS = -10000;

/** Quantisation step in yards. */
export const TERRAIN_RGB_STEP_YARDS = 0.1;

/** Largest encodable code, `2^24 - 1`. */
export const TERRAIN_RGB_MAX_CODE = 0xffffff;

/** Lowest encodable height in yards. */
export const TERRAIN_RGB_MIN_YARDS = TERRAIN_RGB_OFFSET_YARDS;

/** Highest encodable height in yards, `-10000 + (2^24 - 1) * 0.1` (1,667,721.5). */
export const TERRAIN_RGB_MAX_YARDS = TERRAIN_RGB_OFFSET_YARDS + TERRAIN_RGB_MAX_CODE * TERRAIN_RGB_STEP_YARDS;

/** An RGB triple of bytes. */
export type RgbTriple = readonly [number, number, number];

/**
 * Rounds to the nearest integer, ties to the even integer (`numpy.rint`).
 *
 * @param value - Finite value to round.
 * @returns The rounded value.
 */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff < 0.5) {
    return floor;
  }
  if (diff > 0.5) {
    return floor + 1;
  }
  return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * Encodes a height in yards as an RGB triple. Non-finite input is mapped the same way as the importer: NaN becomes `0`,
 * `+Infinity` the highest value and `-Infinity` the lowest. Out-of-range heights are clamped.
 *
 * @param heightYards - Height in yards.
 * @returns The `[R, G, B]` bytes.
 */
export function encodeTerrainRgb(heightYards: number): RgbTriple {
  let height = heightYards;
  if (Number.isNaN(height)) {
    height = 0;
  } else if (height === Number.POSITIVE_INFINITY) {
    height = TERRAIN_RGB_MAX_YARDS;
  } else if (height === Number.NEGATIVE_INFINITY) {
    height = TERRAIN_RGB_MIN_YARDS;
  }
  const clamped = Math.min(TERRAIN_RGB_MAX_YARDS, Math.max(TERRAIN_RGB_MIN_YARDS, height));
  const code = Math.min(
    TERRAIN_RGB_MAX_CODE,
    Math.max(0, roundHalfEven((clamped - TERRAIN_RGB_OFFSET_YARDS) / TERRAIN_RGB_STEP_YARDS)),
  );
  return [(code >>> 16) & 0xff, (code >>> 8) & 0xff, code & 0xff];
}

/**
 * Decodes an RGB triple to a height in yards, computed in float64.
 *
 * @param r - Red byte, `0..255`.
 * @param g - Green byte, `0..255`.
 * @param b - Blue byte, `0..255`.
 * @returns The height in yards.
 * @throws {RangeError} When a channel is not an integer in `0..255`.
 */
export function decodeTerrainRgb(r: number, g: number, b: number): number {
  for (const channel of [r, g, b]) {
    if (!Number.isInteger(channel) || channel < 0 || channel > 255) {
      throw new RangeError(`terrain-rgb channels must be integers in 0..255, got ${channel}`);
    }
  }
  return TERRAIN_RGB_OFFSET_YARDS + (r * 65536 + g * 256 + b) * TERRAIN_RGB_STEP_YARDS;
}

/**
 * Decodes a whole RGBA8 image (4 bytes per pixel, alpha ignored) to heights in yards.
 *
 * @param rgba - Pixel bytes, row by row, `4` bytes per pixel.
 * @returns One float32 height per pixel, in the same order.
 * @throws {FormatError} With code `invalid-field` when the length is not a multiple of 4.
 */
export function decodeTerrainRgbaBuffer(rgba: Uint8Array): Float32Array {
  if (rgba.length % 4 !== 0) {
    throw new FormatError("terrain-rgb", "invalid-field", `RGBA length ${rgba.length} is not a multiple of 4`);
  }
  const pixels = rgba.length / 4;
  const heights = new Float32Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const at = i * 4;
    heights[i] = decodeTerrainRgb(rgba[at] as number, rgba[at + 1] as number, rgba[at + 2] as number);
  }
  return heights;
}
