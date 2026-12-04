import { describe, expect, it } from "vitest";
import type { MapDto, WorldDto } from "../src/api/types";
import {
  boundsForView,
  cameraTargetForRect,
  cellEdgeToLat,
  cellEdgeToLng,
  cellToLngLat,
  CONTINENT_FIT_PADDING_PX,
  continentBounds,
  continentCellRect,
  continentsBounds,
  continentsCellRect,
  demTileUrlTemplate,
  easeInOutCubic,
  FIT_PADDING_PX,
  fitZoomForRect,
  flyDurationMs,
  FLY_DURATION_MS,
  lngLatToCell,
  lngLatToWorldYards,
  panLimitBounds,
  panLimitBoundsForViewport,
  PAN_LIMIT_INSET_DEG,
  PAN_MARGIN_ADT,
  rectForView,
  toPlacedMap,
  toWorldDescriptor,
  WORLD_EXTENT_YARDS,
  worldBounds,
  worldTileUrlTemplate,
  worldYardsToLngLat,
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

describe("continentCellRect", () => {
  it("clips Kalimdor to its mainland ADT bounds so remote islands do not skew framing", () => {
    // Raw Kalimdor footprint is 0..48 x 0..55 at (26, 36); mainland clip 22..48 x 7..55 yields 48..75 x 43..92.
    expect(continentCellRect(placed(kalimdor))).toEqual({
      west: 48,
      east: 75,
      north: 43,
      south: 92,
    });
  });

  it("falls back to the original ADT bounds when the mainland clip intersection is empty", () => {
    const disjointKalimdor = placed({
      ...kalimdor,
      adtMinX: 0,
      adtMaxX: 5,
      adtMinY: 0,
      adtMaxY: 5,
    });
    expect(continentCellRect(disjointKalimdor)).toEqual({
      west: 26,
      east: 32,
      north: 36,
      south: 42,
    });
  });

  it("keeps maps without a mainland clip untouched", () => {
    expect(continentCellRect(placed(easternKingdoms))).toEqual({
      west: 79,
      east: 102,
      north: 43,
      south: 85,
    });
  });
});

describe("continentsCellRect", () => {
  it("returns the bounding cell rectangle of all placed continents' mainlands", () => {
    expect(continentsCellRect([placed(easternKingdoms), placed(kalimdor)], SIZE)).toEqual({
      west: 48,
      east: 102,
      north: 43,
      south: 92,
    });
  });

  it("falls back to the full world square when no maps are placed", () => {
    expect(continentsCellRect([], SIZE)).toEqual({
      west: 0,
      east: SIZE,
      north: 0,
      south: SIZE,
    });
  });
});

describe("fitZoomForRect", () => {
  const rect = continentsCellRect([placed(easternKingdoms), placed(kalimdor)], SIZE);

  it("fits the continents cleanly inside a 16:9 (1920x1080) viewport with padding", () => {
    const viewport = { width: 1920, height: 1080 };
    const zoom = fitZoomForRect(rect, viewport, SIZE, world.tileSize, FIT_PADDING_PX);
    const pxPerAdt = (world.tileSize / SIZE) * Math.pow(2, zoom);
    const renderedW = (rect.east - rect.west) * pxPerAdt;
    const renderedH = (rect.south - rect.north) * pxPerAdt;

    expect(zoom).toBeGreaterThan(0);
    expect(renderedW).toBeLessThanOrEqual(viewport.width - 2 * FIT_PADDING_PX + 1e-9);
    expect(renderedH).toBeCloseTo(viewport.height - 2 * FIT_PADDING_PX, 6);
  });

  it("fits the continents cleanly inside an ultrawide 21:9 (2560x1080) viewport", () => {
    const viewport = { width: 2560, height: 1080 };
    const zoom = fitZoomForRect(rect, viewport, SIZE, world.tileSize, FIT_PADDING_PX);
    const zoom16by9 = fitZoomForRect(rect, { width: 1920, height: 1080 }, SIZE, world.tileSize, FIT_PADDING_PX);
    const pxPerAdt = (world.tileSize / SIZE) * Math.pow(2, zoom);
    const renderedW = (rect.east - rect.west) * pxPerAdt;
    const renderedH = (rect.south - rect.north) * pxPerAdt;

    // Height is the constraining axis on both 16:9 and 21:9 for this 54x49 rect.
    expect(zoom).toBeCloseTo(zoom16by9, 10);
    expect(renderedW).toBeLessThan(viewport.width - 2 * FIT_PADDING_PX);
    expect(renderedH).toBeCloseTo(viewport.height - 2 * FIT_PADDING_PX, 6);
  });

  it("returns 0 when the viewport or rectangle is empty", () => {
    expect(fitZoomForRect(rect, { width: 0, height: 1080 }, SIZE, world.tileSize)).toBe(0);
    expect(fitZoomForRect(rect, { width: 1920, height: 0 }, SIZE, world.tileSize)).toBe(0);
    expect(fitZoomForRect({ west: 50, east: 50, north: 40, south: 80 }, { width: 1920, height: 1080 }, SIZE, world.tileSize)).toBe(0);
    expect(fitZoomForRect({ west: 50, east: 80, north: 40, south: 40 }, { width: 1920, height: 1080 }, SIZE, world.tileSize)).toBe(0);
  });
});

describe("panLimitBoundsForViewport", () => {
  const maps: PlacedMap[] = [placed(easternKingdoms), placed(kalimdor)];

  it("hugs the continents vertically and spans the inset antimeridian range horizontally when multiple continents exist", () => {
    const viewport = { width: 1920, height: 1080 };
    const rect = continentsCellRect(maps, SIZE);
    const minZoom = fitZoomForRect(rect, viewport, SIZE, world.tileSize, FIT_PADDING_PX);
    const [[westLng, southLat], [eastLng, northLat]] = panLimitBoundsForViewport(
      maps,
      viewport,
      minZoom,
      SIZE,
      world.tileSize,
      PAN_MARGIN_ADT,
    );

    expect(southLat).toBeGreaterThan(-MERCATOR_NORTH + 10);
    expect(northLat).toBeLessThan(MERCATOR_NORTH - 10);
    expect(westLng).toBeCloseTo(-180 + PAN_LIMIT_INSET_DEG, 10);
    expect(eastLng).toBeCloseTo(180 - PAN_LIMIT_INSET_DEG, 10);
    expect(eastLng - westLng).toBeCloseTo(360 - 2 * PAN_LIMIT_INSET_DEG, 10);
  });

  it("centres horizontally around a single continent when its viewport footprint fits inside the inset bounds", () => {
    const singleMap: PlacedMap[] = [placed(kalimdor)];
    const viewport = { width: 1920, height: 1080 };
    const rect = continentsCellRect(singleMap, SIZE);
    const minZoom = fitZoomForRect(rect, viewport, SIZE, world.tileSize, FIT_PADDING_PX);
    const [[westLng, southLat], [eastLng, northLat]] = panLimitBoundsForViewport(
      singleMap,
      viewport,
      minZoom,
      SIZE,
      world.tileSize,
      PAN_MARGIN_ADT,
    );

    expect(southLat).toBeGreaterThan(-MERCATOR_NORTH + 10);
    expect(northLat).toBeLessThan(MERCATOR_NORTH - 10);
    expect(westLng).toBeGreaterThanOrEqual(-180 + PAN_LIMIT_INSET_DEG);
    expect(eastLng).toBeLessThanOrEqual(180 - PAN_LIMIT_INSET_DEG);

    const expectedCenterLng = cellEdgeToLng((rect.west + rect.east) / 2, SIZE);
    expect((westLng + eastLng) / 2).toBeCloseTo(expectedCenterLng, 6);
  });

  it("clamps the horizontal span under 360 degrees without inverting on ultrawide 21:9 (2560x1080)", () => {
    const viewport = { width: 2560, height: 1080 };
    const rect = continentsCellRect(maps, SIZE);
    const minZoom = fitZoomForRect(rect, viewport, SIZE, world.tileSize, FIT_PADDING_PX);
    const [[westLng, southLat], [eastLng, northLat]] = panLimitBoundsForViewport(
      maps,
      viewport,
      minZoom,
      SIZE,
      world.tileSize,
    );

    expect(westLng).toBeGreaterThanOrEqual(-180 + PAN_LIMIT_INSET_DEG);
    expect(eastLng).toBeLessThanOrEqual(180 - PAN_LIMIT_INSET_DEG);
    expect(eastLng).toBeGreaterThan(westLng);
    expect(eastLng - westLng).toBeLessThanOrEqual(360 - 2 * PAN_LIMIT_INSET_DEG + 1e-9);
    expect(northLat).toBeGreaterThan(southLat);
  });
});

describe("cameraTargetForRect", () => {
  const kalimdorRect = { west: 26, east: 53, north: 43, south: 92 };
  const easternRect = { west: 79, east: 102, north: 43, south: 85 };
  const worldRect = { west: 26, east: 102, north: 43, south: 92 };
  const insetCells = (PAN_LIMIT_INSET_DEG / 360) * SIZE;

  it("zooms in enough on ultrawide 21:9 (2560x1080) so Kalimdor and Eastern Kingdoms centre exactly without hitting maxBounds", () => {
    const viewport = { width: 2560, height: 1080 };
    const worldFitZoom = fitZoomForRect(worldRect, viewport, SIZE, world.tileSize, FIT_PADDING_PX);
    const maxZoom = world.maxZoom + 2;

    for (const [rect, expectedCenterX] of [
      [kalimdorRect, 39.5],
      [easternRect, 90.5],
    ] as const) {
      const target = cameraTargetForRect(
        rect,
        viewport,
        SIZE,
        world.tileSize,
        CONTINENT_FIT_PADDING_PX,
        worldFitZoom,
        maxZoom,
      );
      const [centerX, centerY] = lngLatToCell(target.center[0], target.center[1], SIZE);
      const pxPerAdt = (world.tileSize / SIZE) * Math.pow(2, target.zoom);
      const halfViewW = viewport.width / (2 * pxPerAdt);

      expect(target.zoom).toBeGreaterThan(worldFitZoom);
      expect(centerX).toBeCloseTo(expectedCenterX, 8);
      expect(centerY).toBeCloseTo((rect.north + rect.south) / 2, 8);
      expect(centerX - halfViewW).toBeGreaterThanOrEqual(insetCells - 1e-9);
      expect(centerX + halfViewW).toBeLessThanOrEqual(SIZE - insetCells + 1e-9);
    }
  });

  it("zooms back out to show both continents centred at x=64 for the World view", () => {
    const maxZoom = world.maxZoom + 2;
    const viewport16by9 = { width: 1920, height: 1080 };
    const worldFit16by9 = fitZoomForRect(worldRect, viewport16by9, SIZE, world.tileSize, FIT_PADDING_PX);
    const target16by9 = cameraTargetForRect(
      worldRect,
      viewport16by9,
      SIZE,
      world.tileSize,
      FIT_PADDING_PX,
      worldFit16by9,
      maxZoom,
    );
    const [centerX16] = lngLatToCell(target16by9.center[0], target16by9.center[1], SIZE);

    expect(centerX16).toBeCloseTo(64, 8);
    expect(target16by9.zoom).toBeCloseTo(worldFit16by9, 10);

    const viewport21by9 = { width: 2560, height: 1080 };
    const worldFit21by9 = fitZoomForRect(worldRect, viewport21by9, SIZE, world.tileSize, FIT_PADDING_PX);
    const kalimdorTarget = cameraTargetForRect(
      kalimdorRect,
      viewport21by9,
      SIZE,
      world.tileSize,
      CONTINENT_FIT_PADDING_PX,
      worldFit21by9,
      maxZoom,
    );
    const worldTarget = cameraTargetForRect(
      worldRect,
      viewport21by9,
      SIZE,
      world.tileSize,
      FIT_PADDING_PX,
      worldFit21by9,
      maxZoom,
    );
    const [centerX21] = lngLatToCell(worldTarget.center[0], worldTarget.center[1], SIZE);
    const pxPerAdt = (world.tileSize / SIZE) * Math.pow(2, worldTarget.zoom);
    const halfViewW = viewport21by9.width / (2 * pxPerAdt);

    expect(centerX21).toBeCloseTo(64, 8);
    expect(worldTarget.zoom).toBeLessThan(kalimdorTarget.zoom);
    expect(centerX21 - halfViewW).toBeGreaterThanOrEqual(insetCells - 1e-9);
    expect(centerX21 + halfViewW).toBeLessThanOrEqual(SIZE - insetCells + 1e-9);
  });

  it("clamps zoom to [minZoom, maxZoom] and handles non-positive viewport widths", () => {
    const clampedMin = cameraTargetForRect(worldRect, { width: 0, height: 0 }, SIZE, world.tileSize, 32, 1.5, 9);
    expect(clampedMin.zoom).toBe(1.5);

    const clampedMax = cameraTargetForRect(
      { west: 63, east: 65, north: 63, south: 65 },
      { width: 2560, height: 1080 },
      SIZE,
      world.tileSize,
      0,
      0,
      4,
    );
    expect(clampedMax.zoom).toBe(4);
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

  it("places Kalimdor from its clipped mainland footprint, excluding GM Island", () => {
    const [[west, south], [east, north]] = continentBounds(placed(kalimdor), SIZE);

    // Mainland edges on the world grid: columns 48..75 (west to east), rows 43..92 (north to south).
    expect(west).toBeCloseTo(cellEdgeToLng(48, SIZE), 10);
    expect(east).toBeCloseTo(cellEdgeToLng(75, SIZE), 10);
    expect(lngLatToCell(west, north, SIZE)[0]).toBeCloseTo(48, 6);
    expect(lngLatToCell(west, north, SIZE)[1]).toBeCloseTo(43, 6);
    expect(lngLatToCell(east, south, SIZE)[0]).toBeCloseTo(75, 6);
    expect(lngLatToCell(east, south, SIZE)[1]).toBeCloseTo(92, 6);
  });

  it("keeps Kalimdor west of the Eastern Kingdoms, with the sea between them", () => {
    const kalimdorBounds = continentBounds(placed(kalimdor), SIZE);
    const easternBounds = continentBounds(placed(easternKingdoms), SIZE);

    expect(kalimdorBounds[1][0]).toBeLessThan(easternBounds[0][0]);
  });

  it("matches continentsBounds when combining all placed maps", () => {
    const kalimdorBounds = continentBounds(placed(kalimdor), SIZE);
    const easternBounds = continentBounds(placed(easternKingdoms), SIZE);
    expect(continentsBounds([placed(easternKingdoms), placed(kalimdor)], SIZE)).toEqual([
      [kalimdorBounds[0][0], Math.min(kalimdorBounds[0][1], easternBounds[0][1])],
      [easternBounds[1][0], Math.max(kalimdorBounds[1][1], easternBounds[1][1])],
    ]);
  });
});

describe("rectForView", () => {
  const maps: PlacedMap[] = [placed(easternKingdoms), placed(kalimdor)];

  it("returns the combined continents rect for the world view", () => {
    expect(rectForView("world", SIZE, maps)).toEqual(continentsCellRect(maps, SIZE));
  });

  it("returns the rect of the chosen continent", () => {
    expect(rectForView(1, SIZE, maps)).toEqual(continentCellRect(placed(kalimdor)));
  });

  it("falls back to the continents together for an unknown continent id", () => {
    expect(rectForView(9, SIZE, maps)).toEqual(continentsCellRect(maps, SIZE));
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

describe("demTileUrlTemplate", () => {
  it("points at the DEM PNG pyramid with the import version", () => {
    expect(demTileUrlTemplate(descriptor({ importedAtMs: 1_795_982_334_000 }))).toBe(
      "/tiles/dem/{z}/{x}/{y}.png?v=1795982334000",
    );
  });

  it("omits the version query parameter when importedAtMs is null or non-finite", () => {
    expect(demTileUrlTemplate({ importedAtMs: null })).toBe("/tiles/dem/{z}/{x}/{y}.png");
    expect(demTileUrlTemplate({ importedAtMs: Number.NaN })).toBe("/tiles/dem/{z}/{x}/{y}.png");
  });
});

describe("planar world yard conversion", () => {
  it("defines WORLD_EXTENT_YARDS as 128 ADTs of 1600/3 yards", () => {
    expect(WORLD_EXTENT_YARDS).toBeCloseTo(128 * (1600 / 3), 10);
  });

  it("maps north-west to [0, WORLD_EXTENT_YARDS], south-east to [WORLD_EXTENT_YARDS, 0], and centre to midpoints", () => {
    const nw = lngLatToWorldYards(-180, MERCATOR_NORTH, SIZE);
    expect(nw[0]).toBeCloseTo(0, 6);
    expect(nw[1]).toBeCloseTo(WORLD_EXTENT_YARDS, 6);

    const se = lngLatToWorldYards(180, -MERCATOR_NORTH, SIZE);
    expect(se[0]).toBeCloseTo(WORLD_EXTENT_YARDS, 6);
    expect(se[1]).toBeCloseTo(0, 6);

    const mid = lngLatToWorldYards(0, 0, SIZE);
    expect(mid[0]).toBeCloseTo(WORLD_EXTENT_YARDS / 2, 6);
    expect(mid[1]).toBeCloseTo(WORLD_EXTENT_YARDS / 2, 6);
  });

  it("round-trips between [lng, lat] and planar world yards across the map", () => {
    for (const [cellX, cellY] of [
      [0.5, 0.5],
      [48, 43],
      [79.25, 63.75],
      [101.9, 84.9],
    ] as const) {
      const [lng, lat] = cellToLngLat(cellX, cellY, SIZE);
      const [xYards, yYards] = lngLatToWorldYards(lng, lat, SIZE);
      const [backLng, backLat] = worldYardsToLngLat(xYards, yYards, SIZE);

      expect(xYards).toBeCloseTo(cellX * (1600 / 3), 6);
      expect(yYards).toBeCloseTo((SIZE - cellY) * (1600 / 3), 6);
      expect(backLng).toBeCloseTo(lng, 8);
      expect(backLat).toBeCloseTo(lat, 8);
    }
  });

  it("throws RangeError when sizeAdt is not positive and finite", () => {
    expect(() => lngLatToWorldYards(0, 0, 0)).toThrow(RangeError);
    expect(() => worldYardsToLngLat(0, 0, -1)).toThrow(RangeError);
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
