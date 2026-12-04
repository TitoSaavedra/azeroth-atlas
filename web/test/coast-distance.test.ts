import { describe, expect, it } from "vitest";
import {
  COAST_FIELD_SIZE,
  COAST_MAX_DISTANCE_PX,
  computeCoastDistanceField,
  LAND_ALPHA_THRESHOLD,
} from "../src/map/coast-distance";

function makeRgba(width: number, height: number): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height * 4);
}

function setAlpha(rgba: Uint8ClampedArray, width: number, x: number, y: number, alpha: number): void {
  rgba[(y * width + x) * 4 + 3] = alpha;
}

describe("computeCoastDistanceField", () => {
  it("exports the expected grid constants", () => {
    expect(COAST_FIELD_SIZE).toBe(256);
    expect(COAST_MAX_DISTANCE_PX).toBe(28);
    expect(LAND_ALPHA_THRESHOLD).toBe(96);
  });

  it("marks solid land pixels as 0 and pixels below threshold as water", () => {
    const width = 5;
    const height = 5;
    const rgba = makeRgba(width, height);
    setAlpha(rgba, width, 2, 2, 255);
    setAlpha(rgba, width, 0, 0, LAND_ALPHA_THRESHOLD - 1);

    const field = computeCoastDistanceField(rgba, width, height, 4);

    expect(field[2 * width + 2]).toBe(0);
    expect(field[0]).toBeGreaterThan(0);
  });

  it("grows monotonically with distance from land and saturates at 255 beyond maxDistPx", () => {
    const width = 20;
    const height = 1;
    const maxDistPx = 6;
    const rgba = makeRgba(width, height);
    setAlpha(rgba, width, 0, 0, 255);

    const field = computeCoastDistanceField(rgba, width, height, maxDistPx);

    expect(field[0]).toBe(0);
    for (let x = 1; x < width; x++) {
      expect(field[x]).toBeGreaterThanOrEqual(field[x - 1]!);
    }
    for (let x = 1; x <= maxDistPx; x++) {
      expect(field[x]).toBe(Math.round((x / maxDistPx) * 255));
    }
    for (let x = maxDistPx; x < width; x++) {
      expect(field[x]).toBe(255);
    }
  });

  it("approximates isotropic distance across both orthogonal and diagonal axes", () => {
    const size = 17;
    const rgba = makeRgba(size, size);
    const center = 8;
    setAlpha(rgba, size, center, center, 255);

    const field = computeCoastDistanceField(rgba, size, size, 10);

    // Distance along cardinal axis (4 px away) vs diagonal (3, 3 => ~4.24 px away).
    expect(field[center * size + center]).toBe(0);
    expect(field[center * size + (center + 4)]).toBe(Math.round((4 / 10) * 255));
    expect(field[(center + 3) * size + (center + 3)]).toBe(Math.round(((3 * Math.SQRT2) / 10) * 255));
    expect(field[0]).toBe(255);
  });

  it("returns all 255 for a completely transparent image with no land", () => {
    const width = 16;
    const height = 16;
    const rgba = makeRgba(width, height);

    const field = computeCoastDistanceField(rgba, width, height);

    expect(field).toHaveLength(width * height);
    expect(field.every((value) => value === 255)).toBe(true);
  });

  it("handles empty dimensions and rejects invalid maxDistPx", () => {
    expect(computeCoastDistanceField(new Uint8ClampedArray(0), 0, 0)).toHaveLength(0);
    expect(() => computeCoastDistanceField(makeRgba(2, 2), 2, 2, 0)).toThrow(RangeError);
  });
});
