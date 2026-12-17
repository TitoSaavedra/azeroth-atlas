/**
 * Float64 vector and matrix helpers for the camera.
 *
 * Matrices are column-major `Float64Array(16)`, the layout WGSL and WebGPU use: element `(row, col)` is at
 * `col * 4 + row`. Vectors are plain `{ x, y, z }` objects. The camera keeps everything in float64; a matrix is cast to
 * float32 only at the upload boundary (see {@link mat4ToFloat32}).
 *
 * This module is pure.
 */

/** A 3-component float64 vector. */
export interface Vec3 {
  /** X component. */
  readonly x: number;
  /** Y component. */
  readonly y: number;
  /** Z component. */
  readonly z: number;
}

/**
 * Creates a vector.
 *
 * @param x - X component.
 * @param y - Y component.
 * @param z - Z component.
 * @returns The vector.
 */
export function vec3(x: number, y: number, z: number): Vec3 {
  return { x, y, z };
}

/**
 * Adds two vectors.
 *
 * @param a - Left operand.
 * @param b - Right operand.
 * @returns `a + b`.
 */
export function vec3Add(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

/**
 * Subtracts two vectors.
 *
 * @param a - Left operand.
 * @param b - Right operand.
 * @returns `a - b`.
 */
export function vec3Sub(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

/**
 * Multiplies a vector by a scalar.
 *
 * @param a - Vector.
 * @param s - Scalar factor.
 * @returns `a * s`.
 */
export function vec3Scale(a: Vec3, s: number): Vec3 {
  return { x: a.x * s, y: a.y * s, z: a.z * s };
}

/**
 * Computes the dot product of two vectors.
 *
 * @param a - Left operand.
 * @param b - Right operand.
 * @returns `a . b`.
 */
export function vec3Dot(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

/**
 * Computes the cross product of two vectors.
 *
 * @param a - Left operand.
 * @param b - Right operand.
 * @returns `a x b`.
 */
export function vec3Cross(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

/**
 * Returns the length of a vector.
 *
 * @param a - Vector.
 * @returns `|a|`.
 */
export function vec3Length(a: Vec3): number {
  return Math.hypot(a.x, a.y, a.z);
}

/**
 * Returns the unit vector with the same direction.
 *
 * @param a - Vector to normalise.
 * @returns `a / |a|`.
 * @throws {RangeError} When the vector has zero or non-finite length.
 */
export function vec3Normalize(a: Vec3): Vec3 {
  const length = vec3Length(a);
  if (!Number.isFinite(length) || length === 0) {
    throw new RangeError("cannot normalise a zero-length or non-finite vector");
  }
  return vec3Scale(a, 1 / length);
}

/**
 * Creates a 4 x 4 identity matrix.
 *
 * @returns A new column-major identity matrix.
 */
export function mat4Identity(): Float64Array {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

/**
 * Multiplies two 4 x 4 matrices, `a * b`, in column-major layout.
 *
 * @param a - Left matrix.
 * @param b - Right matrix.
 * @returns A new matrix holding the product.
 * @throws {RangeError} When either matrix does not hold 16 elements.
 */
export function mat4Multiply(a: Float64Array, b: Float64Array): Float64Array {
  assertMat4(a, "a");
  assertMat4(b, "b");
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += (a[k * 4 + row] as number) * (b[col * 4 + k] as number);
      }
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/**
 * Inverts a 4 x 4 matrix by Gauss-Jordan elimination with partial pivoting, in float64.
 *
 * @param m - Column-major 4 x 4 matrix.
 * @returns A new column-major inverse, or `null` when `|det| < 1e-300` or an element is not finite.
 * @throws {RangeError} When the matrix does not hold 16 elements.
 */
export function mat4Invert(m: Float64Array): Float64Array | null {
  assertMat4(m, "m");
  // Row-major augmented working copy: `a` starts as `m` and ends as the identity, `inv` ends as the inverse.
  const a: number[][] = [];
  const inv: number[][] = [];
  for (let row = 0; row < 4; row++) {
    const aRow: number[] = [];
    const invRow: number[] = [];
    for (let col = 0; col < 4; col++) {
      const value = m[col * 4 + row] as number;
      if (!Number.isFinite(value)) {
        return null;
      }
      aRow.push(value);
      invRow.push(row === col ? 1 : 0);
    }
    a.push(aRow);
    inv.push(invRow);
  }

  let det = 1;
  for (let col = 0; col < 4; col++) {
    let pivotRow = col;
    for (let row = col + 1; row < 4; row++) {
      const isLarger =
        Math.abs((a[row] as number[])[col] as number) > Math.abs((a[pivotRow] as number[])[col] as number);
      if (isLarger) {
        pivotRow = row;
      }
    }
    if (pivotRow !== col) {
      [a[col], a[pivotRow]] = [a[pivotRow] as number[], a[col] as number[]];
      [inv[col], inv[pivotRow]] = [inv[pivotRow] as number[], inv[col] as number[]];
      det = -det;
    }
    const pivotA = a[col] as number[];
    const pivotInv = inv[col] as number[];
    const pivot = pivotA[col] as number;
    det *= pivot;
    if (!(Math.abs(det) >= 1e-300) || pivot === 0) {
      return null;
    }
    for (let k = 0; k < 4; k++) {
      pivotA[k] = (pivotA[k] as number) / pivot;
      pivotInv[k] = (pivotInv[k] as number) / pivot;
    }
    for (let row = 0; row < 4; row++) {
      if (row === col) {
        continue;
      }
      const rowA = a[row] as number[];
      const rowInv = inv[row] as number[];
      const factor = rowA[col] as number;
      for (let k = 0; k < 4; k++) {
        rowA[k] = (rowA[k] as number) - factor * (pivotA[k] as number);
        rowInv[k] = (rowInv[k] as number) - factor * (pivotInv[k] as number);
      }
    }
  }

  const out = new Float64Array(16);
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const value = (inv[row] as number[])[col] as number;
      if (!Number.isFinite(value)) {
        return null;
      }
      out[col * 4 + row] = value;
    }
  }
  return out;
}

/**
 * Builds a rotation matrix from three orthonormal basis vectors. Row `i` of the result is basis vector `i`, so the
 * matrix maps a world direction to view coordinates. The translation is zero.
 *
 * @param x - First row: the camera right axis in world coordinates.
 * @param y - Second row: the camera up axis in world coordinates.
 * @param z - Third row: the camera back axis (points toward the viewer) in world coordinates.
 * @returns A column-major 4 x 4 rotation matrix.
 */
export function mat4FromBasisRows(x: Vec3, y: Vec3, z: Vec3): Float64Array {
  const m = new Float64Array(16);
  m[0] = x.x;
  m[4] = x.y;
  m[8] = x.z;
  m[1] = y.x;
  m[5] = y.y;
  m[9] = y.z;
  m[2] = z.x;
  m[6] = z.y;
  m[10] = z.z;
  m[15] = 1;
  return m;
}

/**
 * Builds a reversed-Z perspective projection with an infinite far plane, for WebGPU clip depth in `[0, 1]`.
 *
 * The depth of a point at view distance `d` (with `d >= near`) is `near / d`: 1 on the near plane and approaching 0 far
 * away. A depth buffer cleared to 0 and compared with `greater` keeps the nearest surface.
 *
 * @param fovYRad - Vertical field of view in radians, `0 < fovYRad < pi`.
 * @param aspect - Viewport width divided by height, positive.
 * @param nearYards - Near plane distance in yards, positive.
 * @returns A column-major 4 x 4 projection matrix.
 * @throws {RangeError} When a parameter is out of range.
 */
export function mat4ReversedZPerspective(fovYRad: number, aspect: number, nearYards: number): Float64Array {
  if (!(fovYRad > 0 && fovYRad < Math.PI)) {
    throw new RangeError(`fovYRad must be in (0, pi), got ${String(fovYRad)}`);
  }
  if (!(aspect > 0) || !Number.isFinite(aspect)) {
    throw new RangeError(`aspect must be positive and finite, got ${String(aspect)}`);
  }
  if (!(nearYards > 0) || !Number.isFinite(nearYards)) {
    throw new RangeError(`nearYards must be positive and finite, got ${String(nearYards)}`);
  }
  const f = 1 / Math.tan(fovYRad / 2);
  const m = new Float64Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[11] = -1;
  m[14] = nearYards;
  return m;
}

/**
 * Transforms a point by a 4 x 4 matrix, treating it as `(x, y, z, 1)`. The homogeneous `w` is returned unchanged in the
 * result; the caller divides when needed.
 *
 * @param m - Column-major 4 x 4 matrix.
 * @param p - Point.
 * @returns The homogeneous result `{ x, y, z, w }`.
 * @throws {RangeError} When the matrix does not hold 16 elements.
 */
export function mat4TransformPoint(m: Float64Array, p: Vec3): { x: number; y: number; z: number; w: number } {
  assertMat4(m, "m");
  return {
    x: (m[0] as number) * p.x + (m[4] as number) * p.y + (m[8] as number) * p.z + (m[12] as number),
    y: (m[1] as number) * p.x + (m[5] as number) * p.y + (m[9] as number) * p.z + (m[13] as number),
    z: (m[2] as number) * p.x + (m[6] as number) * p.y + (m[10] as number) * p.z + (m[14] as number),
    w: (m[3] as number) * p.x + (m[7] as number) * p.y + (m[11] as number) * p.z + (m[15] as number),
  };
}

/**
 * Casts a float64 matrix to float32 for upload. This is the only place where camera precision is reduced.
 *
 * @param m - Column-major 4 x 4 matrix.
 * @returns A new `Float32Array(16)` with the same layout.
 * @throws {RangeError} When the matrix does not hold 16 elements.
 */
export function mat4ToFloat32(m: Float64Array): Float32Array {
  assertMat4(m, "m");
  return new Float32Array(m);
}

/**
 * Checks that a matrix holds 16 elements.
 *
 * @param m - Matrix to check.
 * @param name - Parameter name for the error message.
 * @throws {RangeError} When the length is not 16.
 */
function assertMat4(m: Float64Array, name: string): void {
  if (m.length !== 16) {
    throw new RangeError(`${name} must hold 16 elements, got ${String(m.length)}`);
  }
}
