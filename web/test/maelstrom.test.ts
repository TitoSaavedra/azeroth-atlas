import { describe, expect, it } from "vitest";
import type { MapDto } from "../src/api/types";
import {
  continentCellRect,
  MAELSTROM_CENTER_ADT,
  MAELSTROM_RADIUS_ADT,
  toPlacedMap,
  type CellRect,
  type PlacedMap,
} from "../src/map/world-geometry";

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
  worldY: 18,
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
  worldX: 4,
  worldY: 32,
};

const zephrasIsle: MapDto = {
  ...easternKingdoms,
  id: 2991,
  internalName: "zephras",
  adtMinX: 25,
  adtMaxX: 33,
  adtMinY: 22,
  adtMaxY: 29,
  worldX: 36,
  worldY: 17,
};

function placed(map: MapDto): PlacedMap {
  const result = toPlacedMap(map);
  if (!result) {
    throw new Error("the fixture map must be placed");
  }
  return result;
}

function distanceToRect(x: number, y: number, rect: CellRect): number {
  const nearestX = Math.min(rect.east, Math.max(rect.west, x));
  const nearestY = Math.min(rect.south, Math.max(rect.north, y));
  return Math.hypot(x - nearestX, y - nearestY);
}

describe("The Maelstrom geometry", () => {
  const [centerX, centerY] = MAELSTROM_CENTER_ADT;

  it("places the Maelstrom centre inside the Mare Magnum channel", () => {
    expect(centerX).toBeGreaterThanOrEqual(53);
    expect(centerX).toBeLessThanOrEqual(78);
    expect(centerY).toBeGreaterThanOrEqual(38);
    expect(centerY).toBeLessThanOrEqual(88);
  });

  it("keeps the full influence disc within the Mare Magnum channel without overlapping either continent", () => {
    expect(MAELSTROM_RADIUS_ADT).toBeGreaterThan(0);

    // Horizontal span stays strictly inside the 53..78 sea channel (Kalimdor ends at x=52, EK starts at x=79).
    expect(centerX - MAELSTROM_RADIUS_ADT).toBeGreaterThan(52);
    expect(centerX + MAELSTROM_RADIUS_ADT).toBeLessThan(79);

    const kalimdorRect = continentCellRect(placed(kalimdor));
    const easternRect = continentCellRect(placed(easternKingdoms));

    expect(kalimdorRect).toEqual({ west: 26, east: 53, north: 39, south: 88 });
    expect(easternRect).toEqual({ west: 79, east: 102, north: 38, south: 80 });

    expect(distanceToRect(centerX, centerY, kalimdorRect)).toBeGreaterThan(MAELSTROM_RADIUS_ADT);
    expect(distanceToRect(centerX, centerY, easternRect)).toBeGreaterThan(MAELSTROM_RADIUS_ADT);
  });

  it("keeps the full influence disc clear of Zephras Isle in the upper-centre Mare Magnum", () => {
    const zephrasRect = continentCellRect(placed(zephrasIsle));

    expect(zephrasRect).toEqual({ west: 61, east: 70, north: 39, south: 47 });
    expect(distanceToRect(centerX, centerY, zephrasRect)).toBeGreaterThan(MAELSTROM_RADIUS_ADT);
  });
});
