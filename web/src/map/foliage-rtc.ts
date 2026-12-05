/**
 * Camera-relative matrix helper for the foliage instance layer.
 *
 * MapLibre hands custom layers a float32 world-to-clip matrix. Tree instances store positions relative to a tile
 * centre so the GPU never sees a large absolute coordinate twice; this helper folds the camera origin into the
 * matrix in float64 and hands back a float32 matrix for the vertex shader.
 */

/**
 * Multiply a column-major world-to-clip matrix by a translation and return a camera-relative matrix.
 *
 * The input matrix is expected in MapLibre's `defaultProjectionData.mainMatrix` column-major layout. Only the
 * translation column changes: `out = main * T(origin)`. The multiplication is performed in float64 before the
 * result is narrowed to float32, so a large camera origin does not lose sub-yard precision.
 *
 * @param main - Column-major 4x4 world-to-clip matrix (at least 16 finite values).
 * @param origin - Camera origin in world yards as `[x, y, z]`.
 * @returns Column-major float32 matrix ready for `uniformMatrix4fv`.
 * @throws Error when the matrix is shorter than 16 entries or the origin is not finite.
 */
export function cameraRelativeMatrix(
  main: ArrayLike<number>,
  origin: readonly [number, number, number],
): Float32Array {
  if (main.length < 16) {
    throw new Error(`expected a 4x4 column-major matrix, got ${main.length} values`);
  }
  const [originX, originY, originZ] = origin;
  if (![originX, originY, originZ].every(Number.isFinite)) {
    throw new Error("camera origin must be finite");
  }
  const m = (index: number): number => Number(main[index]);
  const out = new Float32Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = m(i);
  }
  out[12] = m(0) * originX + m(4) * originY + m(8) * originZ + m(12);
  out[13] = m(1) * originX + m(5) * originY + m(9) * originZ + m(13);
  out[14] = m(2) * originX + m(6) * originY + m(10) * originZ + m(14);
  out[15] = m(3) * originX + m(7) * originY + m(11) * originZ + m(15);
  return out;
}
