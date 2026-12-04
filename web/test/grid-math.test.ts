import { describe, expect, it } from "vitest";
import { gridStepForZoom, resolveCursorCell } from "../src/map/grid-math";
import { cellToLngLat, type PlacedMap } from "../src/map/world-geometry";

const SIZE = 128;

const easternKingdoms: PlacedMap = {
  id: 0,
  worldX: 56,
  worldY: 23,
  adtMinX: 23,
  adtMaxX: 45,
  adtMinY: 20,
  adtMaxY: 61,
};

const kalimdor: PlacedMap = {
  id: 1,
  worldX: 26,
  worldY: 36,
  adtMinX: 0,
  adtMaxX: 48,
  adtMinY: 0,
  adtMaxY: 55,
};

const MAPS: readonly PlacedMap[] = [easternKingdoms, kalimdor];

describe("gridStepForZoom", () => {
  it("returns 8 below zoom 3.2", () => {
    expect(gridStepForZoom(0)).toBe(8);
    expect(gridStepForZoom(2.5)).toBe(8);
    expect(gridStepForZoom(3.19)).toBe(8);
  });

  it("returns 4 from zoom 3.2 up to just below 5", () => {
    expect(gridStepForZoom(3.2)).toBe(4);
    expect(gridStepForZoom(4)).toBe(4);
    expect(gridStepForZoom(4.99)).toBe(4);
  });

  it("returns 1 at zoom 5 and above", () => {
    expect(gridStepForZoom(5)).toBe(1);
    expect(gridStepForZoom(7)).toBe(1);
    expect(gridStepForZoom(9)).toBe(1);
  });
});

describe("resolveCursorCell", () => {
  it("resolves world and local ADT coordinates inside Kalimdor", () => {
    const [lng, lat] = cellToLngLat(61.4, 67.8, SIZE);
    const info = resolveCursorCell(lng, lat, SIZE, MAPS);
    expect(info).not.toBeNull();
    expect(info?.worldX).toBeCloseTo(61.4, 6);
    expect(info?.worldY).toBeCloseTo(67.8, 6);
    expect(info?.mapId).toBe(1);
    expect(info?.adtX).toBe(35);
    expect(info?.adtY).toBe(31);
  });

  it("uses full map footprint including remote islands on Kalimdor", () => {
    // GM Island sits at ADT (0, 0) on Kalimdor -> world cell (26, 36).
    const [lng, lat] = cellToLngLat(26.5, 36.5, SIZE);
    const info = resolveCursorCell(lng, lat, SIZE, MAPS);
    expect(info).toEqual({
      worldX: expect.closeTo(26.5, 6),
      worldY: expect.closeTo(36.5, 6),
      mapId: 1,
      adtX: 0,
      adtY: 0,
    });
  });

  it("resolves world and local ADT coordinates inside Eastern Kingdoms", () => {
    const [lng, lat] = cellToLngLat(88.25, 63.75, SIZE);
    const info = resolveCursorCell(lng, lat, SIZE, MAPS);
    expect(info).not.toBeNull();
    expect(info?.worldX).toBeCloseTo(88.25, 6);
    expect(info?.worldY).toBeCloseTo(63.75, 6);
    expect(info?.mapId).toBe(0);
    expect(info?.adtX).toBe(32);
    expect(info?.adtY).toBe(40);
  });

  it("returns null mapId/adtX/adtY over open sea in the Mare Magnum", () => {
    // Between Kalimdor (max worldX = 26 + 48 = 74) and Eastern Kingdoms (min worldX = 56 + 23 = 79),
    // e.g. worldX = 76.5, worldY = 50.25 is outside both footprints.
    const [lng, lat] = cellToLngLat(76.5, 50.25, SIZE);
    const info = resolveCursorCell(lng, lat, SIZE, MAPS);
    expect(info).not.toBeNull();
    expect(info?.worldX).toBeCloseTo(76.5, 6);
    expect(info?.worldY).toBeCloseTo(50.25, 6);
    expect(info?.mapId).toBeNull();
    expect(info?.adtX).toBeNull();
    expect(info?.adtY).toBeNull();
  });

  it("returns null when cursor falls outside 0..sizeAdt", () => {
    expect(resolveCursorCell(-185, 0, SIZE, MAPS)).toBeNull();
    expect(resolveCursorCell(185, 0, SIZE, MAPS)).toBeNull();
    expect(resolveCursorCell(0, 0, 0, MAPS)).toBeNull();
  });
});
