import { describe, expect, it } from "vitest";
import {
  buildAnnotationGeometry,
  resolveUnderneath,
  type PlacedNamedMap,
} from "../src/map/annotation-geometry";
import { cellToLngLat } from "../src/map/world-geometry";

const SIZE = 128;

const easternKingdoms: PlacedNamedMap = {
  id: 0,
  internalName: "azeroth",
  worldX: 56,
  worldY: 23,
  adtMinX: 23,
  adtMaxX: 45,
  adtMinY: 20,
  adtMaxY: 61,
};

const kalimdor: PlacedNamedMap = {
  id: 1,
  internalName: "kalimdor",
  worldX: 26,
  worldY: 36,
  adtMinX: 0,
  adtMaxX: 48,
  adtMinY: 0,
  adtMaxY: 55,
};

describe("buildAnnotationGeometry", () => {
  it("builds a Point geometry and zero-area bbox for pin", () => {
    const pt = cellToLngLat(79.5, 43.25, SIZE);
    const result = buildAnnotationGeometry("pin", [pt], SIZE);

    expect(result.geometry.lngLat).toEqual({
      type: "Point",
      coordinates: pt,
    });
    expect(result.geometry.world.type).toBe("Point");
    if (result.geometry.world.type === "Point") {
      expect(result.geometry.world.coordinates[0]).toBeCloseTo(79.5, 8);
      expect(result.geometry.world.coordinates[1]).toBeCloseTo(43.25, 8);
    }
    expect(result.bbox.lngLat).toEqual([pt[0], pt[1], pt[0], pt[1]]);
    expect(result.bbox.world[0]).toBeCloseTo(79.5, 8);
    expect(result.bbox.world[1]).toBeCloseTo(43.25, 8);
    expect(result.bbox.world[2]).toBeCloseTo(79.5, 8);
    expect(result.bbox.world[3]).toBeCloseTo(43.25, 8);
  });

  it("builds a closed 5-point Polygon ring for rect regardless of corner order", () => {
    const northWest = cellToLngLat(79, 43, SIZE);
    const southEast = cellToLngLat(81, 45, SIZE);

    const result = buildAnnotationGeometry("rect", [southEast, northWest], SIZE);

    expect(result.geometry.lngLat.type).toBe("Polygon");
    expect(result.geometry.world.type).toBe("Polygon");
    if (result.geometry.lngLat.type === "Polygon" && result.geometry.world.type === "Polygon") {
      const lngRing = result.geometry.lngLat.coordinates[0]!;
      const worldRing = result.geometry.world.coordinates[0]!;
      expect(lngRing).toHaveLength(5);
      expect(worldRing).toHaveLength(5);
      expect(lngRing[0]).toEqual(lngRing[4]);
      expect(worldRing[0]).toEqual(worldRing[4]);
      expect(worldRing[0]![0]).toBeCloseTo(79, 8);
      expect(worldRing[0]![1]).toBeCloseTo(43, 8);
      expect(worldRing[2]![0]).toBeCloseTo(81, 8);
      expect(worldRing[2]![1]).toBeCloseTo(45, 8);
    }
    expect(result.bbox.lngLat).toEqual([northWest[0], southEast[1], southEast[0], northWest[1]]);
    expect(result.bbox.world[0]).toBeCloseTo(79, 8);
    expect(result.bbox.world[1]).toBeCloseTo(43, 8);
    expect(result.bbox.world[2]).toBeCloseTo(81, 8);
    expect(result.bbox.world[3]).toBeCloseTo(45, 8);
  });

  it("auto-closes an open polygon ring and preserves an already-closed ring", () => {
    const p1 = cellToLngLat(50, 50, SIZE);
    const p2 = cellToLngLat(54, 50, SIZE);
    const p3 = cellToLngLat(52, 53, SIZE);

    const open = buildAnnotationGeometry("polygon", [p1, p2, p3], SIZE);
    const closed = buildAnnotationGeometry("polygon", [p1, p2, p3, p1], SIZE);

    expect(open.geometry.lngLat).toEqual({
      type: "Polygon",
      coordinates: [[p1, p2, p3, p1]],
    });
    expect(closed.geometry.lngLat).toEqual(open.geometry.lngLat);
    expect(open.bbox.world[0]).toBeCloseTo(50, 8);
    expect(open.bbox.world[1]).toBeCloseTo(50, 8);
    expect(open.bbox.world[2]).toBeCloseTo(54, 8);
    expect(open.bbox.world[3]).toBeCloseTo(53, 8);
  });

  it("builds a directed LineString [tail, head] for arrow", () => {
    const tail = cellToLngLat(60, 60, SIZE);
    const head = cellToLngLat(64, 58, SIZE);

    const result = buildAnnotationGeometry("arrow", [tail, head], SIZE);

    expect(result.geometry.lngLat).toEqual({
      type: "LineString",
      coordinates: [tail, head],
    });
    expect(result.geometry.world.type).toBe("LineString");
    if (result.geometry.world.type === "LineString") {
      expect(result.geometry.world.coordinates[0]![0]).toBeCloseTo(60, 8);
      expect(result.geometry.world.coordinates[0]![1]).toBeCloseTo(60, 8);
      expect(result.geometry.world.coordinates[1]![0]).toBeCloseTo(64, 8);
      expect(result.geometry.world.coordinates[1]![1]).toBeCloseTo(58, 8);
    }
    expect(result.bbox.world[0]).toBeCloseTo(60, 8);
    expect(result.bbox.world[1]).toBeCloseTo(58, 8);
    expect(result.bbox.world[2]).toBeCloseTo(64, 8);
    expect(result.bbox.world[3]).toBeCloseTo(60, 8);
  });

  it("throws when insufficient points or invalid sizeAdt are provided", () => {
    const p1 = cellToLngLat(10, 10, SIZE);
    const p2 = cellToLngLat(12, 12, SIZE);

    expect(() => buildAnnotationGeometry("pin", [], SIZE)).toThrow();
    expect(() => buildAnnotationGeometry("rect", [p1], SIZE)).toThrow();
    expect(() => buildAnnotationGeometry("arrow", [p1], SIZE)).toThrow();
    expect(() => buildAnnotationGeometry("polygon", [p1, p2], SIZE)).toThrow();
    expect(() => buildAnnotationGeometry("pin", [p1], 0)).toThrow();
    expect(() => buildAnnotationGeometry("pin", [[Number.NaN, 0]], SIZE)).toThrow();
  });
});

describe("resolveUnderneath", () => {
  const maps: PlacedNamedMap[] = [easternKingdoms, kalimdor];

  it("resolves single ADT, exact chunk, and z8 tile for a pin", () => {
    // World (79.33, 43.94) -> EK adt (23, 20), chunk cx=floor(0.33*16)=5, cy=floor(0.94*16)=15
    const result = resolveUnderneath("pin", [79.33, 43.94, 79.33, 43.94], SIZE, maps);

    expect(result.maps).toEqual([
      {
        id: 0,
        internalName: "azeroth",
        adts: ["23_20"],
      },
    ]);
    expect(result.chunks).toEqual([{ mapId: 0, adt: "23_20", cx: 5, cy: 15 }]);
    expect(result.z8Tiles).toEqual(["8/158/87"]);
  });

  it("populates chunks for small shapes (<= 1 ADT width and height) and omits chunks for larger shapes", () => {
    // 2x2 chunks inside ADT 23_20: [79.0, 43.0] to [79.125, 43.125] -> cx in 0..1, cy in 0..1
    const smallRect = resolveUnderneath("rect", [79.0, 43.0, 79.125, 43.125], SIZE, maps);
    expect(smallRect.chunks).toEqual([
      { mapId: 0, adt: "23_20", cx: 0, cy: 0 },
      { mapId: 0, adt: "23_20", cx: 0, cy: 1 },
      { mapId: 0, adt: "23_20", cx: 1, cy: 0 },
      { mapId: 0, adt: "23_20", cx: 1, cy: 1 },
    ]);

    // Exactly 1x1 ADT spans 16x16 = 256 chunks and 2x2 z8 tiles
    const oneAdt = resolveUnderneath("rect", [73, 52, 74, 53], SIZE, maps);
    expect(oneAdt.chunks).toHaveLength(256);
    expect(oneAdt.z8Tiles).toEqual(["8/146/104", "8/146/105", "8/147/104", "8/147/105"]);

    // Slightly wider than 1 ADT -> chunks must be empty
    const largeRect = resolveUnderneath("rect", [79.0, 43.0, 80.5, 43.5], SIZE, maps);
    expect(largeRect.maps).toEqual([{ id: 0, internalName: "azeroth", adts: ["23_20", "24_20"] }]);
    expect(largeRect.chunks).toEqual([]);
  });

  it("resolves multiple maps and sorted ADTs when spanning across the Mare Magnum channel", () => {
    // Kalimdor east edge is 26+48=74 (inclusive), EK west edge is 56+23=79 (inclusive)
    const result = resolveUnderneath("rect", [73.5, 43.2, 80.2, 44.5], SIZE, maps);

    expect(result.maps).toEqual([
      { id: 0, internalName: "azeroth", adts: ["23_20", "23_21", "24_20", "24_21"] },
      { id: 1, internalName: "kalimdor", adts: ["47_7", "47_8", "48_7", "48_8"] },
    ]);
    expect(result.chunks).toEqual([]);
  });

  it("returns empty maps and chunks over open sea while still returning z8 tiles", () => {
    const openSea = resolveUnderneath("pin", [76.2, 50.4, 76.2, 50.4], SIZE, maps);

    expect(openSea.maps).toEqual([]);
    expect(openSea.chunks).toEqual([]);
    expect(openSea.z8Tiles).toEqual(["8/152/100"]);
  });

  it("clamps z8 tile coordinates to 0..255 at world borders", () => {
    const nwBorder = resolveUnderneath("pin", [-1, -1, -1, -1], SIZE, maps);
    const seBorder = resolveUnderneath("pin", [128, 128, 128, 128], SIZE, maps);

    expect(nwBorder.z8Tiles).toEqual(["8/0/0"]);
    expect(seBorder.z8Tiles).toEqual(["8/255/255"]);
  });
});
