import { describe, expect, it } from "vitest";
import type { MapDto, MapsResponse } from "../src/api/types";
import { CONTINENT_FIT_PADDING_PX, FIT_PADDING_PX } from "../src/map/world-geometry";
import { deriveWorldView, fitPaddingForView, orderedViewIds, parseViewKey, viewKey } from "../src/map/world-view";

const world = {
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

function response(maps: MapDto[], overrides: Partial<MapsResponse["world"]> = {}): MapsResponse {
  return { world: { ...world, ...overrides }, maps };
}

describe("deriveWorldView", () => {
  it("is empty when no map has been imported", () => {
    expect(deriveWorldView(response([], { importedAt: null }))).toEqual({ kind: "empty" });
  });

  it("shows the world with every complete map", () => {
    const view = deriveWorldView(response([easternKingdoms, kalimdor]));

    expect(view.kind).toBe("world");
    if (view.kind !== "world") {
      return;
    }
    expect(view.world.sizeAdt).toBe(128);
    expect(view.maps.map((map) => map.id)).toEqual([0, 1]);
  });

  it("leaves out a map whose layout is missing and keeps the complete ones", () => {
    const beforeLayout: MapDto = { ...easternKingdoms, worldX: null, worldY: null };

    const view = deriveWorldView(response([beforeLayout, kalimdor]));

    expect(view.kind === "world" && view.maps.map((map) => map.id)).toEqual([1]);
  });

  it("is incomplete when no map has its layout, so the owner is told to import again", () => {
    const beforeLayout: MapDto = { ...easternKingdoms, worldX: null, worldY: null };

    expect(deriveWorldView(response([beforeLayout]))).toEqual({ kind: "incomplete", id: 0 });
  });

  it("is incomplete when the world has no import time, even if the maps look complete", () => {
    expect(deriveWorldView(response([easternKingdoms], { importedAt: null }))).toEqual({ kind: "incomplete", id: 0 });
  });
});

describe("view keys", () => {
  it("round-trips the world and every map id through the picker keys", () => {
    expect(viewKey("world")).toBe("world");
    expect(viewKey(1)).toBe("1");
    expect(parseViewKey("world")).toBe("world");
    expect(parseViewKey("0")).toBe(0);
    expect(parseViewKey(viewKey(1))).toBe(1);
  });
});

describe("orderedViewIds", () => {
  it("orders continents west-to-east with world in the middle", () => {
    const view = deriveWorldView(response([easternKingdoms, kalimdor]));
    expect(view.kind).toBe("world");
    if (view.kind !== "world") {
      return;
    }
    expect(orderedViewIds(view.maps)).toEqual([1, "world", 0]);
  });

  it("orders three landmasses west-to-east with world at the midpoint", () => {
    const view = deriveWorldView(response([easternKingdoms, zephrasIsle, kalimdor]));
    expect(view.kind).toBe("world");
    if (view.kind !== "world") {
      return;
    }
    expect(orderedViewIds(view.maps)).toEqual([1, "world", 2991, 0]);
  });

  it("does not mutate the input map array", () => {
    const view = deriveWorldView(response([easternKingdoms, kalimdor]));
    expect(view.kind).toBe("world");
    if (view.kind !== "world") {
      return;
    }
    orderedViewIds(view.maps);
    expect(view.maps.map((map) => map.id)).toEqual([0, 1]);
  });
});

describe("fitPaddingForView", () => {
  it("uses tighter padding for continents and default padding for world", () => {
    expect(fitPaddingForView(1)).toBe(CONTINENT_FIT_PADDING_PX);
    expect(fitPaddingForView(0)).toBe(CONTINENT_FIT_PADDING_PX);
    expect(fitPaddingForView("world")).toBe(FIT_PADDING_PX);
  });
});
