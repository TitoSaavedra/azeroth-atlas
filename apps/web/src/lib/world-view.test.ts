import { describe, expect, it } from "vitest";
import { ADT_SIZE_YARDS, MAX_WEB_MERCATOR_LAT, lngLatToWorldYards, worldYardsToAdtCell } from "./world-view";

describe("lngLatToWorldYards", () => {
  const sizeAdt = 128;
  const extent = sizeAdt * ADT_SIZE_YARDS;

  it("maps (0, 0) to the exact center of the world grid", () => {
    const [x, y] = lngLatToWorldYards(0, 0, sizeAdt);
    expect(x).toBeCloseTo(extent / 2, 6);
    expect(y).toBeCloseTo(extent / 2, 6);
  });

  it("maps north-west and south-east Mercator corners to world bounds", () => {
    const [nwX, nwY] = lngLatToWorldYards(-180, MAX_WEB_MERCATOR_LAT, sizeAdt);
    expect(nwX).toBeCloseTo(0, 6);
    expect(nwY).toBeCloseTo(0, 3);

    const [seX, seY] = lngLatToWorldYards(180, -MAX_WEB_MERCATOR_LAT, sizeAdt);
    expect(seX).toBeCloseTo(extent, 6);
    expect(seY).toBeCloseTo(extent, 3);
  });

  it("clamps latitudes beyond the Web Mercator poles without producing NaN or Infinity", () => {
    const [xNorth, yNorth] = lngLatToWorldYards(0, 90, sizeAdt);
    const [xClampedNorth, yClampedNorth] = lngLatToWorldYards(0, MAX_WEB_MERCATOR_LAT, sizeAdt);
    expect(Number.isFinite(xNorth)).toBe(true);
    expect(Number.isFinite(yNorth)).toBe(true);
    expect(yNorth).toBeCloseTo(yClampedNorth, 6);
    expect(xNorth).toBeCloseTo(xClampedNorth, 6);

    const [, ySouth] = lngLatToWorldYards(0, -90, sizeAdt);
    const [, yClampedSouth] = lngLatToWorldYards(0, -MAX_WEB_MERCATOR_LAT, sizeAdt);
    expect(ySouth).toBeCloseTo(yClampedSouth, 6);
  });

  it("converts world yards to integer ADT cell indices", () => {
    const cell = worldYardsToAdtCell(89.5 * ADT_SIZE_YARDS, 69.25 * ADT_SIZE_YARDS);
    expect(cell).toEqual({ wx: 89, wy: 69 });
  });
});
