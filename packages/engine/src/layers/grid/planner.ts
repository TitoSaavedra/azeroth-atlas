/**
 * Grid planner (pure). Packs the uniform block of the ADT grid: the inverse view-projection (the shader intersects each
 * pixel's ray with the ground), the origin reduced modulo the cell size, the line style and the world bounds.
 *
 * This module is pure: matrices are plain arrays, nothing reads a clock or a global.
 */
import { CELL_SIZE_YARDS, WORLD_EXTENT_YARDS } from "../../tiles/world-grid.js";

/** Edge length of one ADT cell in yards: the grid spacing. */
export const GRID_CELL_YARDS = CELL_SIZE_YARDS;

/** Width of a grid line in device pixels. */
export const GRID_LINE_WIDTH_PX = 1.25;

/** Floats of the uniform block: inverse matrix (16), origin and style (4), colour (4), world bounds (4). */
export const GRID_UNIFORM_FLOATS = 28;

/** Line colour as linear RGBA, `0..1`. */
export const GRID_COLOR: readonly [number, number, number, number] = [0.85, 0.9, 0.8, 0.4];

/**
 * Reads an entry of an array, treating a missing entry as zero.
 *
 * @param values - The array.
 * @param index - The index.
 * @returns The entry, or `0`.
 */
function at(values: ArrayLike<number>, index: number): number {
  return values[index] ?? 0;
}

/**
 * Inverts a 4 x 4 matrix stored column-major, in double precision, writing into `out` when provided to avoid
 * per-frame allocations.
 *
 * @param m - The matrix, sixteen numbers.
 * @param out - Optional 16-element output buffer to reuse.
 * @returns The inverse, sixteen numbers, column-major.
 * @throws {RangeError} When the matrix or output buffer has the wrong size, or the matrix is singular.
 */
export function invertMatrix4(m: ArrayLike<number>, out?: Float64Array): Float64Array {
  if (m.length !== 16) {
    throw new RangeError(`a 4 x 4 matrix has 16 entries, got ${String(m.length)}`);
  }
  if (out !== undefined && out.length < 16) {
    throw new RangeError(`inverse output buffer needs at least 16 entries, got ${String(out.length)}`);
  }
  const a0 = at(m, 0);
  const a1 = at(m, 1);
  const a2 = at(m, 2);
  const a3 = at(m, 3);
  const a4 = at(m, 4);
  const a5 = at(m, 5);
  const a6 = at(m, 6);
  const a7 = at(m, 7);
  const a8 = at(m, 8);
  const a9 = at(m, 9);
  const a10 = at(m, 10);
  const a11 = at(m, 11);
  const a12 = at(m, 12);
  const a13 = at(m, 13);
  const a14 = at(m, 14);
  const a15 = at(m, 15);

  const i0 = a5 * a10 * a15 - a5 * a11 * a14 - a9 * a6 * a15 + a9 * a7 * a14 + a13 * a6 * a11 - a13 * a7 * a10;
  const i4 = -a4 * a10 * a15 + a4 * a11 * a14 + a8 * a6 * a15 - a8 * a7 * a14 - a12 * a6 * a11 + a12 * a7 * a10;
  const i8 = a4 * a9 * a15 - a4 * a11 * a13 - a8 * a5 * a15 + a8 * a7 * a13 + a12 * a5 * a11 - a12 * a7 * a9;
  const i12 = -a4 * a9 * a14 + a4 * a10 * a13 + a8 * a5 * a14 - a8 * a6 * a13 - a12 * a5 * a10 + a12 * a6 * a9;

  const determinant = a0 * i0 + a1 * i4 + a2 * i8 + a3 * i12;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-300) {
    throw new RangeError("matrix is singular");
  }
  const invDet = 1 / determinant;
  const target = out ?? new Float64Array(16);

  target[0] = i0 * invDet;
  target[4] = i4 * invDet;
  target[8] = i8 * invDet;
  target[12] = i12 * invDet;
  target[1] =
    (-a1 * a10 * a15 + a1 * a11 * a14 + a9 * a2 * a15 - a9 * a3 * a14 - a13 * a2 * a11 + a13 * a3 * a10) * invDet;
  target[5] =
    (a0 * a10 * a15 - a0 * a11 * a14 - a8 * a2 * a15 + a8 * a3 * a14 + a12 * a2 * a11 - a12 * a3 * a10) * invDet;
  target[9] =
    (-a0 * a9 * a15 + a0 * a11 * a13 + a8 * a1 * a15 - a8 * a3 * a13 - a12 * a1 * a11 + a12 * a3 * a9) * invDet;
  target[13] =
    (a0 * a9 * a14 - a0 * a10 * a13 - a8 * a1 * a14 + a8 * a2 * a13 + a12 * a1 * a10 - a12 * a2 * a9) * invDet;
  target[2] = (a1 * a6 * a15 - a1 * a7 * a14 - a5 * a2 * a15 + a5 * a3 * a14 + a13 * a2 * a7 - a13 * a3 * a6) * invDet;
  target[6] = (-a0 * a6 * a15 + a0 * a7 * a14 + a4 * a2 * a15 - a4 * a3 * a14 - a12 * a2 * a7 + a12 * a3 * a6) * invDet;
  target[10] = (a0 * a5 * a15 - a0 * a7 * a13 - a4 * a1 * a15 + a4 * a3 * a13 + a12 * a1 * a7 - a12 * a3 * a5) * invDet;
  target[14] =
    (-a0 * a5 * a14 + a0 * a6 * a13 + a4 * a1 * a14 - a4 * a2 * a13 - a12 * a1 * a6 + a12 * a2 * a5) * invDet;
  target[3] = (-a1 * a6 * a11 + a1 * a7 * a10 + a5 * a2 * a11 - a5 * a3 * a10 - a9 * a2 * a7 + a9 * a3 * a6) * invDet;
  target[7] = (a0 * a6 * a11 - a0 * a7 * a10 - a4 * a2 * a11 + a4 * a3 * a10 + a8 * a2 * a7 - a8 * a3 * a6) * invDet;
  target[11] = (-a0 * a5 * a11 + a0 * a7 * a9 + a4 * a1 * a11 - a4 * a3 * a9 - a8 * a1 * a7 + a8 * a3 * a5) * invDet;
  target[15] = (a0 * a5 * a10 - a0 * a6 * a9 - a4 * a1 * a10 + a4 * a2 * a9 + a8 * a1 * a6 - a8 * a2 * a5) * invDet;
  return target;
}

/**
 * Packs the grid uniform for one camera, optionally into reusable scratch buffers for zero per-frame allocations.
 *
 * @param viewProjection - The view-projection matrix relative to the origin (column-major, sixteen numbers).
 * @param originX - Origin X in yards, the camera centre.
 * @param originY - Origin Y in yards, the camera centre.
 * @param lineWidthPx - Line width in device pixels.
 * @param out - Optional reusable output buffer of at least {@link GRID_UNIFORM_FLOATS} floats.
 * @param invScratch - Optional reusable 16-element scratch buffer for matrix inversion.
 * @returns The uniform block, {@link GRID_UNIFORM_FLOATS} floats.
 * @throws {RangeError} When the matrix is singular, an origin is not finite, or `out` is too small.
 */
export function gridUniform(
  viewProjection: ArrayLike<number>,
  originX: number,
  originY: number,
  lineWidthPx: number,
  out?: Float32Array,
  invScratch?: Float64Array,
): Float32Array {
  if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
    throw new RangeError("grid origin must be finite");
  }
  if (out !== undefined && out.length < GRID_UNIFORM_FLOATS) {
    throw new RangeError(
      `grid uniform buffer needs at least ${String(GRID_UNIFORM_FLOATS)} floats, got ${String(out.length)}`,
    );
  }
  const inverse = invertMatrix4(viewProjection, invScratch);
  const data = out ?? new Float32Array(GRID_UNIFORM_FLOATS);
  for (let i = 0; i < 16; i += 1) {
    data[i] = inverse[i] ?? 0;
  }
  const cell = GRID_CELL_YARDS;
  data[16] = ((originX % cell) + cell) % cell;
  data[17] = ((originY % cell) + cell) % cell;
  data[18] = cell;
  data[19] = lineWidthPx;
  data[20] = GRID_COLOR[0];
  data[21] = GRID_COLOR[1];
  data[22] = GRID_COLOR[2];
  data[23] = GRID_COLOR[3];
  data[24] = 0 - originX;
  data[25] = 0 - originY;
  data[26] = WORLD_EXTENT_YARDS - originX;
  data[27] = WORLD_EXTENT_YARDS - originY;
  return data;
}
