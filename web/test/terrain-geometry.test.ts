import { describe, expect, it } from "vitest";
import type { MapDto } from "../src/api/types";
import {
  ADT_GRID,
  adtColumnToLng,
  adtRowToLat,
  terrainBounds,
  terrainTileUrlTemplate,
  toRenderableMap,
  type RenderableMap,
} from "../src/map/terrain-geometry";

const complete: MapDto = {
  id: 0,
  internalName: "azeroth",
  build: "1.60.1.71139",
  minZoom: 0,
  maxZoom: 6,
  tileSize: 512,
  adtMinX: 28,
  adtMaxX: 60,
  adtMinY: 22,
  adtMaxY: 51,
  worldX: null,
  worldY: null,
  importedAt: "2026-11-29T16:05:09.123Z",
};

/** The reference latitudes are the Web Mercator values (the grid edges of the world), computed independently. */
const MERCATOR_NORTH = 85.0511287798066;
const MERCATOR_QUARTER_ROW = 66.51326044311186; // row 16 of 64

function renderable(overrides: Partial<RenderableMap> = {}): RenderableMap {
  const map = toRenderableMap(complete);
  if (!map) {
    throw new Error("the fixture map must be renderable");
  }
  return { ...map, ...overrides };
}

describe("toRenderableMap", () => {
  it("keeps the bounds and zooms and adds the import time in epoch milliseconds", () => {
    expect(toRenderableMap(complete)).toMatchObject({
      id: 0,
      internalName: "azeroth",
      minZoom: 0,
      maxZoom: 6,
      tileSize: 512,
      adtMinX: 28,
      adtMaxX: 60,
      adtMinY: 22,
      adtMaxY: 51,
      importedAtMs: Date.parse("2026-11-29T16:05:09.123Z"),
    });
  });

  it.each(["minZoom", "maxZoom", "tileSize", "adtMinX", "adtMaxX", "adtMinY", "adtMaxY"] as const)(
    "returns null when %s is missing, so the view can say the import is incomplete",
    (field) => {
      expect(toRenderableMap({ ...complete, [field]: null })).toBeNull();
    },
  );

  it("returns null when the import time is not a valid date", () => {
    expect(toRenderableMap({ ...complete, importedAt: "yesterday" })).toBeNull();
  });
});

describe("ADT column to longitude", () => {
  it("maps the 64 columns linearly onto -180..180 degrees", () => {
    expect(adtColumnToLng(0)).toBe(-180);
    expect(adtColumnToLng(32)).toBe(0);
    expect(adtColumnToLng(64)).toBe(180);
    expect(adtColumnToLng(33)).toBeCloseTo(5.625, 10);
  });

  it("clamps edges outside the world to its border", () => {
    expect(adtColumnToLng(-5)).toBe(-180);
    expect(adtColumnToLng(100)).toBe(180);
  });
});

describe("ADT row to latitude (Web Mercator)", () => {
  it("puts the north edge at the Mercator limit and the equator in the middle", () => {
    expect(adtRowToLat(0)).toBeCloseTo(MERCATOR_NORTH, 10);
    expect(adtRowToLat(32)).toBeCloseTo(0, 10);
    expect(adtRowToLat(64)).toBeCloseTo(-MERCATOR_NORTH, 10);
  });

  it("follows the Mercator curve, not a linear scale", () => {
    expect(adtRowToLat(16)).toBeCloseTo(MERCATOR_QUARTER_ROW, 10);
  });

  it("decreases from north to south at every row", () => {
    const latitudes = Array.from({ length: ADT_GRID + 1 }, (_, row) => adtRowToLat(row));

    for (let row = 1; row < latitudes.length; row += 1) {
      expect(latitudes[row]).toBeLessThan(latitudes[row - 1] as number);
    }
  });

  it("clamps rows outside the world so the result never leaves the Mercator limit", () => {
    expect(adtRowToLat(-5)).toBeCloseTo(MERCATOR_NORTH, 10);
    expect(adtRowToLat(100)).toBeCloseTo(-MERCATOR_NORTH, 10);
  });
});

describe("terrainBounds", () => {
  it("covers the whole grid when the map spans every ADT", () => {
    const bounds = terrainBounds(renderable({ adtMinX: 0, adtMaxX: 63, adtMinY: 0, adtMaxY: 63 }));

    expect(bounds[0][0]).toBeCloseTo(-180, 10);
    expect(bounds[0][1]).toBeCloseTo(-MERCATOR_NORTH, 10);
    expect(bounds[1][0]).toBeCloseTo(180, 10);
    expect(bounds[1][1]).toBeCloseTo(MERCATOR_NORTH, 10);
  });

  it("runs from the west and south edge of the first ADT to the east and north edge of the last", () => {
    const bounds = terrainBounds(renderable({ adtMinX: 32, adtMaxX: 32, adtMinY: 32, adtMaxY: 32 }));

    expect(bounds[0][0]).toBeCloseTo(0, 10); // west edge of column 32
    expect(bounds[0][1]).toBeCloseTo(-5.615985819155334, 10); // south edge of row 32
    expect(bounds[1][0]).toBeCloseTo(5.625, 10); // east edge of column 32
    expect(bounds[1][1]).toBeCloseTo(0, 10); // north edge of row 32
  });

  it("grows by the padding in ADT units on every side", () => {
    const bounds = terrainBounds(renderable({ adtMinX: 32, adtMaxX: 32, adtMinY: 32, adtMaxY: 32 }), 0.5);

    expect(bounds[0][0]).toBeCloseTo(-2.8125, 10);
    expect(bounds[0][1]).toBeCloseTo(-8.407168163601074, 10);
    expect(bounds[1][0]).toBeCloseTo(8.4375, 10);
    expect(bounds[1][1]).toBeCloseTo(2.8113711933311296, 10);
  });

  it("never pads past the Mercator limit or the antimeridian", () => {
    const bounds = terrainBounds(renderable({ adtMinX: 0, adtMaxX: 63, adtMinY: 0, adtMaxY: 63 }), 2);

    expect(bounds[0][0]).toBeCloseTo(-180, 10);
    expect(bounds[1][0]).toBeCloseTo(180, 10);
    expect(bounds[0][1]).toBeCloseTo(-MERCATOR_NORTH, 10);
    expect(bounds[1][1]).toBeCloseTo(MERCATOR_NORTH, 10);
  });
});

describe("terrainTileUrlTemplate", () => {
  it("points at the terrain folder of the map with the XYZ placeholders", () => {
    const template = terrainTileUrlTemplate(renderable({ importedAtMs: 1_795_982_334_000 }));

    expect(template).toBe("/tiles/terrain/0/{z}/{x}/{y}.webp?v=1795982334000");
  });

  it("changes the cache-busting version when the map is imported again, and nothing else", () => {
    const first = terrainTileUrlTemplate(renderable({ importedAtMs: 1000 }));
    const second = terrainTileUrlTemplate(renderable({ importedAtMs: 2000 }));

    expect(first).not.toBe(second);
    expect(first.split("?")[0]).toBe(second.split("?")[0]);
  });
});
