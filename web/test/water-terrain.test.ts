import { describe, expect, it } from "vitest";
import { terrainTileInverseMatrix } from "../src/map/water-layer";

function transformNdc(matrix: Float32Array, x: number, y: number): [number, number] {
  const wx = (matrix[0] ?? 0) * x + (matrix[3] ?? 0) * y + (matrix[6] ?? 0);
  const wy = (matrix[1] ?? 0) * x + (matrix[4] ?? 0) * y + (matrix[7] ?? 0);
  const wz = (matrix[2] ?? 0) * x + (matrix[5] ?? 0) * y + (matrix[8] ?? 0);
  return [wx / wz, wy / wz];
}

describe("terrainTileInverseMatrix", () => {
  it("maps z0 clip space (-1,-1)..(1,1) onto the full [0..1]x[0..1] world square", () => {
    const out = new Float32Array(9);
    terrainTileInverseMatrix(0, 0, 0, out);

    // (-1, -1) is south-west (x = 0, y = 1); (1, 1) is north-east (x = 1, y = 0).
    expect(transformNdc(out, -1, -1)).toEqual([0, 1]);
    expect(transformNdc(out, 1, 1)).toEqual([1, 0]);
    expect(transformNdc(out, 0, 0)).toEqual([0.5, 0.5]);
  });

  it("maps an interior z7 tile to its exact [x/128..(x+1)/128, y/128..(y+1)/128] slice", () => {
    const out = new Float32Array(9);
    terrainTileInverseMatrix(7, 79, 43, out);

    const [swX, swY] = transformNdc(out, -1, -1);
    const [neX, neY] = transformNdc(out, 1, 1);

    expect(swX).toBeCloseTo(79 / 128, 12);
    expect(swY).toBeCloseTo(44 / 128, 12);
    expect(neX).toBeCloseTo(80 / 128, 12);
    expect(neY).toBeCloseTo(43 / 128, 12);
  });
});
