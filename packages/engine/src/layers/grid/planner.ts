/**
 * Grid planner (pure). Packs the uniform block of the ADT grid: the inverse view-projection (the shader intersects each
 * pixel's ray with the ground), the origin reduced modulo the cell size, the line style and the world bounds.
 *
 * This module is pure: matrices are plain arrays, nothing reads a clock or a global.
 */
import { CELL_SIZE_YARDS, WORLD_EXTENT_YARDS } from '../../tiles/world-grid.js';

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
 * Inverts a 4 x 4 matrix stored column-major, in double precision.
 *
 * @param m - The matrix, sixteen numbers.
 * @returns The inverse, sixteen numbers, column-major.
 * @throws {RangeError} When the matrix has the wrong size or is singular.
 */
export function invertMatrix4(m: ArrayLike<number>): Float64Array {
  if (m.length !== 16) {
    throw new RangeError(`a 4 x 4 matrix has 16 entries, got ${m.length}`);
  }
  const a: number[] = Array.from({ length: 16 }, (_, i) => m[i] ?? 0);
  const inv: number[] = new Array<number>(16).fill(0);
  inv[0] = at(a, 5) * at(a, 10) * at(a, 15) - at(a, 5) * at(a, 11) * at(a, 14) - at(a, 9) * at(a, 6) * at(a, 15) + at(a, 9) * at(a, 7) * at(a, 14) + at(a, 13) * at(a, 6) * at(a, 11) - at(a, 13) * at(a, 7) * at(a, 10);
  inv[4] = -at(a, 4) * at(a, 10) * at(a, 15) + at(a, 4) * at(a, 11) * at(a, 14) + at(a, 8) * at(a, 6) * at(a, 15) - at(a, 8) * at(a, 7) * at(a, 14) - at(a, 12) * at(a, 6) * at(a, 11) + at(a, 12) * at(a, 7) * at(a, 10);
  inv[8] = at(a, 4) * at(a, 9) * at(a, 15) - at(a, 4) * at(a, 11) * at(a, 13) - at(a, 8) * at(a, 5) * at(a, 15) + at(a, 8) * at(a, 7) * at(a, 13) + at(a, 12) * at(a, 5) * at(a, 11) - at(a, 12) * at(a, 7) * at(a, 9);
  inv[12] = -at(a, 4) * at(a, 9) * at(a, 14) + at(a, 4) * at(a, 10) * at(a, 13) + at(a, 8) * at(a, 5) * at(a, 14) - at(a, 8) * at(a, 6) * at(a, 13) - at(a, 12) * at(a, 5) * at(a, 10) + at(a, 12) * at(a, 6) * at(a, 9);
  inv[1] = -at(a, 1) * at(a, 10) * at(a, 15) + at(a, 1) * at(a, 11) * at(a, 14) + at(a, 9) * at(a, 2) * at(a, 15) - at(a, 9) * at(a, 3) * at(a, 14) - at(a, 13) * at(a, 2) * at(a, 11) + at(a, 13) * at(a, 3) * at(a, 10);
  inv[5] = at(a, 0) * at(a, 10) * at(a, 15) - at(a, 0) * at(a, 11) * at(a, 14) - at(a, 8) * at(a, 2) * at(a, 15) + at(a, 8) * at(a, 3) * at(a, 14) + at(a, 12) * at(a, 2) * at(a, 11) - at(a, 12) * at(a, 3) * at(a, 10);
  inv[9] = -at(a, 0) * at(a, 9) * at(a, 15) + at(a, 0) * at(a, 11) * at(a, 13) + at(a, 8) * at(a, 1) * at(a, 15) - at(a, 8) * at(a, 3) * at(a, 13) - at(a, 12) * at(a, 1) * at(a, 11) + at(a, 12) * at(a, 3) * at(a, 9);
  inv[13] = at(a, 0) * at(a, 9) * at(a, 14) - at(a, 0) * at(a, 10) * at(a, 13) - at(a, 8) * at(a, 1) * at(a, 14) + at(a, 8) * at(a, 2) * at(a, 13) + at(a, 12) * at(a, 1) * at(a, 10) - at(a, 12) * at(a, 2) * at(a, 9);
  inv[2] = at(a, 1) * at(a, 6) * at(a, 15) - at(a, 1) * at(a, 7) * at(a, 14) - at(a, 5) * at(a, 2) * at(a, 15) + at(a, 5) * at(a, 3) * at(a, 14) + at(a, 13) * at(a, 2) * at(a, 7) - at(a, 13) * at(a, 3) * at(a, 6);
  inv[6] = -at(a, 0) * at(a, 6) * at(a, 15) + at(a, 0) * at(a, 7) * at(a, 14) + at(a, 4) * at(a, 2) * at(a, 15) - at(a, 4) * at(a, 3) * at(a, 14) - at(a, 12) * at(a, 2) * at(a, 7) + at(a, 12) * at(a, 3) * at(a, 6);
  inv[10] = at(a, 0) * at(a, 5) * at(a, 15) - at(a, 0) * at(a, 7) * at(a, 13) - at(a, 4) * at(a, 1) * at(a, 15) + at(a, 4) * at(a, 3) * at(a, 13) + at(a, 12) * at(a, 1) * at(a, 7) - at(a, 12) * at(a, 3) * at(a, 5);
  inv[14] = -at(a, 0) * at(a, 5) * at(a, 14) + at(a, 0) * at(a, 6) * at(a, 13) + at(a, 4) * at(a, 1) * at(a, 14) - at(a, 4) * at(a, 2) * at(a, 13) - at(a, 12) * at(a, 1) * at(a, 6) + at(a, 12) * at(a, 2) * at(a, 5);
  inv[3] = -at(a, 1) * at(a, 6) * at(a, 11) + at(a, 1) * at(a, 7) * at(a, 10) + at(a, 5) * at(a, 2) * at(a, 11) - at(a, 5) * at(a, 3) * at(a, 10) - at(a, 9) * at(a, 2) * at(a, 7) + at(a, 9) * at(a, 3) * at(a, 6);
  inv[7] = at(a, 0) * at(a, 6) * at(a, 11) - at(a, 0) * at(a, 7) * at(a, 10) - at(a, 4) * at(a, 2) * at(a, 11) + at(a, 4) * at(a, 3) * at(a, 10) + at(a, 8) * at(a, 2) * at(a, 7) - at(a, 8) * at(a, 3) * at(a, 6);
  inv[11] = -at(a, 0) * at(a, 5) * at(a, 11) + at(a, 0) * at(a, 7) * at(a, 9) + at(a, 4) * at(a, 1) * at(a, 11) - at(a, 4) * at(a, 3) * at(a, 9) - at(a, 8) * at(a, 1) * at(a, 7) + at(a, 8) * at(a, 3) * at(a, 5);
  inv[15] = at(a, 0) * at(a, 5) * at(a, 10) - at(a, 0) * at(a, 6) * at(a, 9) - at(a, 4) * at(a, 1) * at(a, 10) + at(a, 4) * at(a, 2) * at(a, 9) + at(a, 8) * at(a, 1) * at(a, 6) - at(a, 8) * at(a, 2) * at(a, 5);

  const determinant = at(a, 0) * at(inv, 0) + at(a, 1) * at(inv, 4) + at(a, 2) * at(inv, 8) + at(a, 3) * at(inv, 12);
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-300) {
    throw new RangeError('matrix is singular');
  }
  for (let i = 0; i < 16; i += 1) {
    inv[i] = at(inv, i) / determinant;
  }
  return Float64Array.from(inv);
}

/**
 * Packs the grid uniform for one camera.
 *
 * @param viewProjection - The view-projection matrix relative to the origin (column-major, sixteen numbers).
 * @param originX - Origin X in yards, the camera centre.
 * @param originY - Origin Y in yards, the camera centre.
 * @param lineWidthPx - Line width in device pixels.
 * @returns The uniform block, {@link GRID_UNIFORM_FLOATS} floats.
 * @throws {RangeError} When the matrix is singular or an origin is not finite.
 */
export function gridUniform(viewProjection: ArrayLike<number>, originX: number, originY: number, lineWidthPx: number): Float32Array {
  if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
    throw new RangeError('grid origin must be finite');
  }
  const inverse = invertMatrix4(viewProjection);
  const data = new Float32Array(GRID_UNIFORM_FLOATS);
  data.set(inverse, 0);
  const cell = GRID_CELL_YARDS;
  data[16] = ((originX % cell) + cell) % cell;
  data[17] = ((originY % cell) + cell) % cell;
  data[18] = cell;
  data[19] = lineWidthPx;
  data.set(GRID_COLOR, 20);
  data[24] = 0 - originX;
  data[25] = 0 - originY;
  data[26] = WORLD_EXTENT_YARDS - originX;
  data[27] = WORLD_EXTENT_YARDS - originY;
  return data;
}
