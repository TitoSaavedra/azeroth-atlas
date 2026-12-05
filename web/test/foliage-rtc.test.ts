import { describe, expect, it } from "vitest";
import { cameraRelativeMatrix } from "../src/map/foliage-rtc";

function identity(): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

describe("cameraRelativeMatrix", () => {
  it("folds the camera origin into the translation column", () => {
    const result = cameraRelativeMatrix(identity(), [100, -50, 7.5]);
    expect(Array.from(result.slice(12, 16))).toEqual([100, -50, 7.5, 1]);
  });

  it("multiplies an existing translation in column-major order", () => {
    const main = identity();
    main[12] = 10;
    main[13] = 20;
    main[14] = 30;
    const result = cameraRelativeMatrix(main, [1, 2, 3]);
    expect(Array.from(result.slice(12, 16))).toEqual([11, 22, 33, 1]);
  });

  it("keeps the upper 3x3 unchanged", () => {
    const main = identity();
    main[0] = 2;
    main[5] = 3;
    main[10] = 4;
    const result = cameraRelativeMatrix(main, [1, 2, 3]);
    expect(Array.from(result.slice(0, 3))).toEqual([2, 0, 0]);
    expect(Array.from(result.slice(4, 7))).toEqual([0, 3, 0]);
    expect(Array.from(result.slice(8, 11))).toEqual([0, 0, 4]);
  });

  it("does the origin multiplication in float64 before narrowing", () => {
    const origin = 1_000_000 + 0.25;
    const result = cameraRelativeMatrix(identity(), [origin, 0, 0]);
    expect(Math.abs(result[12]! - origin)).toBeLessThan(1e-4);
  });

  it("rejects short or non-finite inputs", () => {
    expect(() => cameraRelativeMatrix([1, 0, 0], [0, 0, 0])).toThrow(/4x4/);
    expect(() => cameraRelativeMatrix(identity(), [0, Number.NaN, 0])).toThrow(/finite/);
  });
});
