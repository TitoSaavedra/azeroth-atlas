/**
 * Frustum plane extraction from a view-projection matrix.
 *
 * Planes are extracted from the rows of the matrix (Gribb and Hartmann), for clip depth in `[0, 1]`. The reversed-Z
 * projection of this engine has no finite far plane; its far test is `w - z >= 0`, which is the camera near plane.
 *
 * This module is pure.
 */

import { type Vec3 } from "./matrix.js";

/** Number of floats per plane: `(nx, ny, nz, d)`. */
const PLANE_FLOATS = 4;

/** Number of planes in a frustum: left, right, bottom, top, near, far. */
const PLANE_COUNT = 6;

/**
 * Normalises one extracted frustum plane, shifts it to world space by `origin`, and writes `(nx, ny, nz, d)` into `out`.
 *
 * @param out - Destination buffer of 24 floats.
 * @param offset - Start index of the plane in `out` (multiple of 4).
 * @param a - Unnormalised plane X coefficient.
 * @param b - Unnormalised plane Y coefficient.
 * @param c - Unnormalised plane Z coefficient.
 * @param e - Unnormalised plane constant term relative to `origin`.
 * @param ox - Origin X in yards.
 * @param oy - Origin Y in yards.
 * @param oz - Origin Z in yards.
 */
function writePlane(
  out: Float64Array,
  offset: number,
  a: number,
  b: number,
  c: number,
  e: number,
  ox: number,
  oy: number,
  oz: number,
): void {
  const length = Math.hypot(a, b, c);
  const scale = length > 0 ? 1 / length : 1;
  const nx = a * scale;
  const ny = b * scale;
  const nz = c * scale;
  out[offset] = nx;
  out[offset + 1] = ny;
  out[offset + 2] = nz;
  out[offset + 3] = e * scale - (nx * ox + ny * oy + nz * oz);
}

/**
 * Extracts the six normalised frustum planes of a view-projection matrix.
 *
 * The matrix is applied to `position - origin`. When `origin` is not zero, the plane offsets are moved so that the
 * returned planes test world positions directly. The eye-relative projection of the camera passes the eye as `origin`.
 *
 * @param viewProjection - Column-major 4 x 4 matrix, float64, that transforms `position - origin` to clip space.
 * @param origin - Point subtracted from the world position before the matrix. Defaults to the world origin.
 * @returns 24 floats in the order left, right, bottom, top, near, far, each as `(nx, ny, nz, d)`. A point `p` is inside a
 * plane when `nx*x + ny*y + nz*z + d >= 0`. Planes with a zero normal are returned unnormalised.
 * @throws {RangeError} When the matrix does not hold 16 elements.
 */
export function extractFrustumPlanes(viewProjection: Float64Array, origin: Vec3 = { x: 0, y: 0, z: 0 }): Float64Array {
  if (viewProjection.length !== 16) {
    throw new RangeError(`view-projection must hold 16 elements, got ${String(viewProjection.length)}`);
  }
  const m = viewProjection;
  const r0x = m[0] as number;
  const r0y = m[4] as number;
  const r0z = m[8] as number;
  const r0w = m[12] as number;
  const r1x = m[1] as number;
  const r1y = m[5] as number;
  const r1z = m[9] as number;
  const r1w = m[13] as number;
  const r2x = m[2] as number;
  const r2y = m[6] as number;
  const r2z = m[10] as number;
  const r2w = m[14] as number;
  const r3x = m[3] as number;
  const r3y = m[7] as number;
  const r3z = m[11] as number;
  const r3w = m[15] as number;
  const ox = origin.x;
  const oy = origin.y;
  const oz = origin.z;

  const out = new Float64Array(PLANE_COUNT * PLANE_FLOATS);
  // Left, right, bottom, top, near (depth >= 0), far (depth <= w; reversed-Z far sits at infinity).
  writePlane(out, 0, r3x + r0x, r3y + r0y, r3z + r0z, r3w + r0w, ox, oy, oz);
  writePlane(out, 4, r3x - r0x, r3y - r0y, r3z - r0z, r3w - r0w, ox, oy, oz);
  writePlane(out, 8, r3x + r1x, r3y + r1y, r3z + r1z, r3w + r1w, ox, oy, oz);
  writePlane(out, 12, r3x - r1x, r3y - r1y, r3z - r1z, r3w - r1w, ox, oy, oz);
  writePlane(out, 16, r2x, r2y, r2z, r2w, ox, oy, oz);
  writePlane(out, 20, r3x - r2x, r3y - r2y, r3z - r2z, r3w - r2w, ox, oy, oz);
  return out;
}
