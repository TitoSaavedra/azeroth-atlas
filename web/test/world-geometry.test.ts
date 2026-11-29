import { describe, expect, it } from "vitest";
import type { MapDto, WorldDto } from "../src/api/types";
import {
  boundsForView,
  cellEdgeToLat,
  cellEdgeToLng,
  cellToLngLat,
  continentBounds,
  easeInOutCubic,
  flyDurationMs,
  FLY_DURATION_MS,
  lngLatToCell,
  panLimitBounds,
  PAN_LIMIT_INSET_DEG,
  toPlacedMap,
  toWorldDescriptor,
  worldBounds,
  worldTileUrlTemplate,
  type PlacedMap,
  type WorldDescriptor,
} from "../src/map/world-geometry";

const SIZE = 128;

const world: WorldDto = {
  sizeAdt: 128,
  minZoom: 0,
  maxZoom: 7,
  tileSize: 512,
  importedAt: "2026-11-29T16:05:09.123Z",
};

const easternKingdoms: MapDto = {
  id: 0,
  internalName: "azeroth",
  build: "1.60.1.71139",
  minZoom: 0,
  maxZoom: 7,
  tileSize: 512,
  adtMinX: 23,
  adtMaxX: 45,
  adtMinY: 20,
  adtMaxY: 61,
  worldX: 56,
  worldY: 23,
  importedAt: "2026-11-29T16:05:09.123Z",
};

const kalimdor: MapDto = {
  ...easternKingdoms,
  id: 1,
  internalName: "kalimdor",
  adtMinX: 0,
  adtMaxX: 48,
  adtMinY: 0,
  adtMaxY: 55,
  worldX: 26,
  worldY: 36,
};

/** The reference latitudes are the Web Mercator values (the grid edges of the world), computed independently. */
const MERCATOR_NORTH = 85.0511287798066;
const MERCATOR_QUARTER_ROW = 66.51326044311186; // edge 32 of 128, the same as row 16 of 64

function placed(map: MapDto): PlacedMap {
  const result = toPlacedMap(map);
  if (!result) {
    throw new Error("the fixture map must be placed");
  }
  return result;
}

function descriptor(overrides: Partial<WorldDescriptor> = {}): WorldDescriptor {
  const result = toWorldDescriptor(world);
  if (!result) {
    throw new Error("the fixture world must be renderable");
  }
  return { ...result, ...overrides };
}

describe("toWorldDescriptor", () => {
  it("keeps the pyramid settings and adds the import time in epoch milliseconds", () => {
    expect(toWorldDescriptor(world)).toEqual({
      sizeAdt: 128,
      minZoom: 0,
      maxZoom: 7,
      tileSize: 512,
      importedAtMs: Date.parse("2026-11-29T16:05:09.123Z"),
    });
  });

  it("returns null when nothing has been imported yet", () => {
    expect(toWorldDescriptor({ ...world, importedAt: null })).toBeNull();
  });

  it("returns null when the import time is not a valid date", () => {
    expect(toWorldDescriptor({ ...world, importedAt: "yesterday" })).toBeNull();
  });
});

describe("toPlacedMap", () => {
  it("keeps the offsets and the ADT bounds of a complete map", () => {
    expect(toPlacedMap(easternKingdoms)).toEqual({
      id: 0,
      worldX: 56,
      worldY: 23,
      adtMinX: 23,
      adtMaxX: 45,
      adtMinY: 20,
      adtMaxY: 61,
    });
  });

  it.each(["worldX", "worldY", "adtMinX", "adtMaxX", "adtMinY", "adtMaxY"] as const)(
    "returns null when %s is missing, so the map is left out instead of drawn in the wrong place",
    (field) => {
      expect(toPlacedMap({ ...easternKingdoms, [field]: null })).toBeNull();
    },
  );
});

describe("cell edges to lng/lat", () => {
  it("maps the 128 columns linearly onto -180..180 degrees", () => {
    expect(cellEdgeToLng(0, SIZE)).toBe(-180);
    expect(cellEdgeToLng(64, SIZE)).toBe(0);
    expect(cellEdgeToLng(128, SIZE)).toBe(180);
    expect(cellEdgeToLng(65, SIZE)).toBeCloseTo(2.8125, 10);
  });

  it("clamps edges outside the world to its border", () => {
    expect(cellToLngLat(-5, 0, SIZE)[0]).toBe(-180);
    expect(cellToLngLat(200, 0, SIZE)[0]).toBe(180);
  });

  it("puts the north edge at the Mercator limit and the equator in the middle", () => {
    expect(cellEdgeToLat(0, SIZE)).toBeCloseTo(MERCATOR_NORTH, 10);
    expect(cellEdgeToLat(64, SIZE)).toBeCloseTo(0, 10);
    expect(cellEdgeToLat(128, SIZE)).toBeCloseTo(-MERCATOR_NORTH, 10);
  });

  it("follows the Mercator curve, not a linear scale", () => {
    expect(cellEdgeToLat(32, SIZE)).toBeCloseTo(MERCATOR_QUARTER_ROW, 10);
  });

  it("decreases from north to south at every edge", () => {
    for (let edge = 1; edge <= SIZE; edge += 1) {
      expect(cellEdgeToLat(edge, SIZE)).toBeLessThan(cellEdgeToLat(edge - 1, SIZE));
    }
  });

  it("clamps latitudes outside the world so the result never leaves the Mercator limit", () => {
    expect(cellEdgeToLat(-5, SIZE)).toBeCloseTo(MERCATOR_NORTH, 10);
    expect(cellEdgeToLat(300, SIZE)).toBeCloseTo(-MERCATOR_NORTH, 10);
  });
});

describe("world cell to lng/lat and back", () => {
  it("round-trips any point of the world, within the Mercator limit", () => {
    for (const [x, y] of [
      [0.5, 0.5],
      [56, 23],
      [79.25, 43.75],
      [127.9, 100.1],
    ] as const) {
      const [lng, lat] = cellToLngLat(x, y, SIZE);
      const [backX, backY] = lngLatToCell(lng, lat, SIZE);

      expect(backX).toBeCloseTo(x, 8);
      expect(backY).toBeCloseTo(y, 8);
    }
  });

  it("sends the centre of the world to the centre of the grid", () => {
    expect(lngLatToCell(0, 0, SIZE)).toEqual([64, 64]);
  });

  it("clamps a latitude past the Mercator limit to its border", () => {
    const [, y] = lngLatToCell(0, 89, SIZE);

    expect(y).toBeCloseTo(0, 8);
  });
});

describe("worldBounds", () => {
  it("covers the whole world square", () => {
    const bounds = worldBounds(SIZE);

    expect(bounds[0][0]).toBeCloseTo(-180, 10);
    expect(bounds[0][1]).toBeCloseTo(-MERCATOR_NORTH, 10);
    expect(bounds[1][0]).toBeCloseTo(180, 10);
    expect(bounds[1][1]).toBeCloseTo(MERCATOR_NORTH, 10);
  });

  it("adds the margin east and west only, past the antimeridian, and keeps north and south at the limit", () => {
    const bounds = worldBounds(SIZE, 8);

    expect(bounds[0][0]).toBeCloseTo(-180 - 22.5, 10);
    expect(bounds[1][0]).toBeCloseTo(180 + 22.5, 10);
    expect(bounds[0][1]).toBeCloseTo(-MERCATOR_NORTH, 10);
    expect(bounds[1][1]).toBeCloseTo(MERCATOR_NORTH, 10);
  });
});

describe("panLimitBounds", () => {
  it("is the world square inset from the antimeridian, so MapLibre never pins the view to 180 degrees", () => {
    const bounds = panLimitBounds(SIZE);

    expect(bounds[0][0]).toBeCloseTo(-180 + PAN_LIMIT_INSET_DEG, 10);
    expect(bounds[1][0]).toBeCloseTo(180 - PAN_LIMIT_INSET_DEG, 10);
    expect(bounds[1][0] - bounds[0][0]).toBeLessThan(360);
    expect(bounds[0][1]).toBeCloseTo(-MERCATOR_NORTH, 10);
    expect(bounds[1][1]).toBeCloseTo(MERCATOR_NORTH, 10);
  });
});

describe("continentBounds", () => {
  it("places the Eastern Kingdoms from its offset and its ADT bounds", () => {
    const [[west, south], [east, north]] = continentBounds(placed(easternKingdoms), SIZE);

    // The ADT edges on the world grid: columns 79..102 (west to east), rows 43..85 (north to south).
    expect(west).toBeCloseTo(cellEdgeToLng(79, SIZE), 10);
    expect(east).toBeCloseTo(cellEdgeToLng(102, SIZE), 10);
    expect(lngLatToCell(west, north, SIZE)[0]).toBeCloseTo(79, 6);
    expect(lngLatToCell(west, north, SIZE)[1]).toBeCloseTo(43, 6);
    expect(lngLatToCell(east, south, SIZE)[0]).toBeCloseTo(102, 6);
    expect(lngLatToCell(east, south, SIZE)[1]).toBeCloseTo(85, 6);
  });

  it("keeps Kalimdor west of the Eastern Kingdoms, with the sea between them", () => {
    const kalimdorBounds = continentBounds(placed(kalimdor), SIZE);
    const easternBounds = continentBounds(placed(easternKingdoms), SIZE);

    expect(kalimdorBounds[1][0]).toBeLessThan(easternBounds[0][0]);
  });
});

describe("boundsForView", () => {
  const maps: PlacedMap[] = [placed(easternKingdoms), placed(kalimdor)];

  it("flies to the continents together for the world view", () => {
    const kalimdorBounds = continentBounds(placed(kalimdor), SIZE);
    const easternBounds = continentBounds(placed(easternKingdoms), SIZE);
    expect(boundsForView("world", SIZE, maps)).toEqual([
      [kalimdorBounds[0][0], Math.min(kalimdorBounds[0][1], easternBounds[0][1])],
      [easternBounds[1][0], Math.max(kalimdorBounds[1][1], easternBounds[1][1])],
    ]);
  });

  it("flies to the bounds of the chosen continent", () => {
    expect(boundsForView(1, SIZE, maps)).toEqual(continentBounds(placed(kalimdor), SIZE));
  });

  it("falls back to the continents together for a continent that is not on the map", () => {
    expect(boundsForView(9, SIZE, maps)).toEqual(boundsForView("world", SIZE, maps));
  });
});

describe("worldTileUrlTemplate", () => {
  it("points at the world pyramid with the XYZ placeholders and the import time", () => {
    expect(worldTileUrlTemplate(descriptor({ importedAtMs: 1_795_982_334_000 }))).toBe(
      "/tiles/world/{z}/{x}/{y}.webp?v=1795982334000",
    );
  });

  it("changes the cache-busting version when the world is imported again, and nothing else", () => {
    const first = worldTileUrlTemplate(descriptor({ importedAtMs: 1000 }));
    const second = worldTileUrlTemplate(descriptor({ importedAtMs: 2000 }));

    expect(first).not.toBe(second);
    expect(first.split("?")[0]).toBe(second.split("?")[0]);
  });
});

describe("camera flight", () => {
  it("flies for the standard duration, or not at all when motion is reduced", () => {
    expect(FLY_DURATION_MS).toBe(1200);
    expect(flyDurationMs(false)).toBe(1200);
    expect(flyDurationMs(true)).toBe(0);
  });

  it("eases in and out between 0 and 1, and is symmetric around the middle", () => {
    expect(easeInOutCubic(0)).toBe(0);
    expect(easeInOutCubic(1)).toBe(1);
    expect(easeInOutCubic(0.5)).toBeCloseTo(0.5, 10);
    expect(easeInOutCubic(0.25)).toBeLessThan(0.25);
    expect(easeInOutCubic(0.75)).toBeGreaterThan(0.75);
    expect(easeInOutCubic(0.25) + easeInOutCubic(0.75)).toBeCloseTo(1, 10);
  });
});
