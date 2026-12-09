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
    throw new RangeError(`view-projection must hold 16 elements, got ${viewProjection.length}`);
  }
  const m = viewProjection;
  const row = (i: number): [number, number, number, number] => [
    m[i] as number,
    m[4 + i] as number,
    m[8 + i] as number,
    m[12 + i] as number,
  ];
  const r0 = row(0);
  const r1 = row(1);
  const r2 = row(2);
  const r3 = row(3);
  const combine = (a: number[], b: number[], sign: number): number[] =>
    a.map((value, index) => value + sign * (b[index] as number));

  const raw = [
    combine(r3, r0, 1), // left
    combine(r3, r0, -1), // right
    combine(r3, r1, 1), // bottom
    combine(r3, r1, -1), // top
    r2, // near (depth >= 0)
    combine(r3, r2, -1), // far (depth <= w); the reversed-Z far plane sits at infinity
  ];

  const out = new Float64Array(PLANE_COUNT * PLANE_FLOATS);
  raw.forEach((plane, index) => {
    const [a, b, c, e] = plane as [number, number, number, number];
    const length = Math.hypot(a, b, c);
    const scale = length > 0 ? 1 / length : 1;
    const nx = a * scale;
    const ny = b * scale;
    const nz = c * scale;
    const d = e * scale - (nx * origin.x + ny * origin.y + nz * origin.z);
    const offset = index * PLANE_FLOATS;
    out[offset] = nx;
    out[offset + 1] = ny;
    out[offset + 2] = nz;
    out[offset + 3] = d;
  });
  return out;
}
