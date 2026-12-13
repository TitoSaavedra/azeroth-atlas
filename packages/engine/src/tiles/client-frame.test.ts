import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FrameError,
  HALF_MAP_YD,
  MapFrameTable,
  TILE_YD,
  adtOffsetToEnginePlane,
  clientToEnginePlane,
  clientZToEngineZ,
  enginePlaneToClient,
  type MapFrame,
} from "./client-frame.js";

interface Vectors {
  version: number;
  frames: MapFrame[];
  toEngine: { mapId: number; x: number; y: number; z: number; engineX: number; engineY: number; engineZ: number }[];
  offsets: { mapId: number; ax: number; ay: number; south: number; east: number; engineX: number; engineY: number }[];
  toClient: { engineX: number; engineY: number; mapId: number | null; x?: number; y?: number }[];
}

const vectors = JSON.parse(
  readFileSync(new URL("./__fixtures__/client-frame-v1.json", import.meta.url), "utf8"),
) as Vectors;

const TOLERANCE = 1e-9;
const table = new MapFrameTable(vectors.frames);

/**
 * Looks a frame of the vectors up.
 *
 * @param mapId - Map id present in the vectors.
 * @returns Its frame.
 * @throws {Error} When the id is not in the table.
 */
function frameOf(mapId: number): MapFrame {
  const frame = table.get(mapId);
  if (frame === null) {
    throw new Error(`missing frame ${mapId}`);
  }
  return frame;
}

/**
 * Builds a valid frame with overrides.
 *
 * @param overrides - Fields to replace on a valid frame.
 * @returns A frame on the grid.
 */
function frame(overrides: Partial<MapFrame> & { mapId: number }): MapFrame {
  return {
    worldX: 0,
    worldY: 0,
    footprint: { minX: 0, maxX: 3, minY: 0, maxY: 3 },
    displayBaselineZ: 0,
    ...overrides,
  };
}

/**
 * Runs the constructor on a bad input and returns its error.
 *
 * @param frames - Frames to validate.
 * @returns The thrown error.
 * @throws {Error} When no `FrameError` is thrown.
 */
function failure(frames: MapFrame[]): FrameError {
  try {
    new MapFrameTable(frames);
  } catch (error) {
    if (error instanceof FrameError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a FrameError");
}

/**
 * Seeded generator (mulberry32).
 *
 * @param seed - 32-bit seed.
 * @returns Function giving values in [0, 1).
 */
function rng(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("constants", () => {
  it("pins TILE_YD and HALF_MAP_YD to the frame definition", () => {
    expect(TILE_YD).toBe(1600 / 3);
    expect(HALF_MAP_YD).toBe(32 * TILE_YD);
  });
});

describe("vectors", () => {
  it("is version 1", () => {
    expect(vectors.version).toBe(1);
  });

  it("converts F to the engine plane and Z", () => {
    for (const v of vectors.toEngine) {
      const f = frameOf(v.mapId);
      const p = clientToEnginePlane(f, v.x, v.y);
      expect(Math.abs(p.x - v.engineX)).toBeLessThan(TOLERANCE);
      expect(Math.abs(p.y - v.engineY)).toBeLessThan(TOLERANCE);
      expect(Math.abs(clientZToEngineZ(f, v.z) - v.engineZ)).toBeLessThan(TOLERANCE);
    }
  });

  it("converts ADT offsets", () => {
    for (const v of vectors.offsets) {
      const p = adtOffsetToEnginePlane(frameOf(v.mapId), v.ax, v.ay, v.south, v.east);
      expect(Math.abs(p.x - v.engineX)).toBeLessThan(TOLERANCE);
      expect(Math.abs(p.y - v.engineY)).toBeLessThan(TOLERANCE);
    }
  });

  it("converts the engine plane back to F, or null outside every footprint", () => {
    for (const v of vectors.toClient) {
      const c = enginePlaneToClient(table, v.engineX, v.engineY);
      if (v.mapId === null) {
        expect(c).toBeNull();
        continue;
      }
      expect(c?.mapId).toBe(v.mapId);
      expect(Math.abs((c?.x ?? Number.NaN) - (v.x ?? 0))).toBeLessThan(TOLERANCE);
      expect(Math.abs((c?.y ?? Number.NaN) - (v.y ?? 0))).toBeLessThan(TOLERANCE);
    }
  });

  it("does not clamp engine Z", () => {
    expect(clientZToEngineZ(frameOf(9002), -1000)).toBe(-1200);
  });
});

describe("round trip", () => {
  it("returns the input F point for random points inside the footprints", () => {
    const next = rng(20240607);
    for (const f of [frameOf(9001), frameOf(9002)]) {
      const { footprint } = f;
      for (let i = 0; i < 200; i += 1) {
        const ax = footprint.minX + next() * (footprint.maxX - footprint.minX + 1);
        const ay = footprint.minY + next() * (footprint.maxY - footprint.minY + 1);
        const x = (32 - ay) * TILE_YD;
        const y = (32 - ax) * TILE_YD;
        const p = clientToEnginePlane(f, x, y);
        const back = enginePlaneToClient(table, p.x, p.y);
        expect(back?.mapId).toBe(f.mapId);
        expect(Math.abs((back?.x ?? Number.NaN) - x)).toBeLessThan(1e-8);
        expect(Math.abs((back?.y ?? Number.NaN) - y)).toBeLessThan(1e-8);
      }
    }
  });
});

describe("MapFrameTable", () => {
  it("looks frames up by id", () => {
    expect(table.get(9001)?.mapId).toBe(9001);
    expect(table.get(1)).toBeNull();
  });

  it("holds footprint edges: first cell inside, one past the last cell outside", () => {
    const f = frameOf(9001);
    const minX = (f.footprint.minX + f.worldX) * TILE_YD;
    const maxX = (f.footprint.maxX + f.worldX + 1) * TILE_YD;
    const minY = (f.footprint.minY + f.worldY) * TILE_YD;
    const midY = minY + 10;
    expect(table.mapAt(minX, midY)?.mapId).toBe(9001);
    expect(table.mapAt(minX - 1e-6, midY)).toBeNull();
    expect(table.mapAt(maxX - 1e-6, midY)?.mapId).toBe(9001);
    expect(table.mapAt(maxX, midY)).toBeNull();
  });

  it("holds the y footprint edges too", () => {
    const f = frameOf(9001);
    const midX = (f.footprint.minX + f.worldX) * TILE_YD + 10;
    const minY = (f.footprint.minY + f.worldY) * TILE_YD;
    const maxY = (f.footprint.maxY + f.worldY + 1) * TILE_YD;
    expect(table.mapAt(midX, minY)?.mapId).toBe(9001);
    expect(table.mapAt(midX, minY - 1e-6)).toBeNull();
    expect(table.mapAt(midX, maxY - 1e-6)?.mapId).toBe(9001);
    expect(table.mapAt(midX, maxY)).toBeNull();
  });

  it("copies and freezes the frames it is given", () => {
    const source = frame({ mapId: 77, worldX: 10, worldY: 10 });
    const own = new MapFrameTable([source]);
    (source as { worldX: number }).worldX = 99;
    expect(own.get(77)?.worldX).toBe(10);
    const held = own.get(77) as { worldX: number };
    expect(() => {
      held.worldX = 5;
    }).toThrow(TypeError);
    const originalMinX = own.get(77)?.footprint.minX;
    (source.footprint as { minX: number }).minX = 2;
    expect(own.get(77)?.footprint.minX).toBe(originalMinX);
    const heldFootprint = (own.get(77) as { footprint: { minX: number } }).footprint;
    expect(() => {
      heldFootprint.minX = 2;
    }).toThrow(TypeError);
  });

  it("returns null for non-finite points", () => {
    expect(table.mapAt(Number.NaN, 0)).toBeNull();
  });

  it("accepts a footprint that touches the grid edge", () => {
    const edge = frame({ mapId: 1, worldX: 124, worldY: 124 });
    expect(() => new MapFrameTable([edge])).not.toThrow();
  });

  it("reports every problem of one bad input in one error", () => {
    const error = failure([
      frame({ mapId: 1 }),
      frame({ mapId: 1 }),
      frame({ mapId: 2, worldX: Number.NaN }),
      frame({ mapId: 3, footprint: { minX: 5, maxX: 1, minY: 0, maxY: 1 } }),
      frame({ mapId: 4, worldX: 126 }),
      frame({ mapId: 5, worldY: -1 }),
      frame({ mapId: 6, worldX: 50, worldY: 50 }),
      frame({ mapId: 7, worldX: 52, worldY: 52 }),
      frame({ mapId: 8, displayBaselineZ: Number.POSITIVE_INFINITY }),
    ]);
    expect(error.code).toBe("invalid-frame");
    expect(error.problems).toHaveLength(7);
    const text = error.problems.join("\n");
    expect(text).toContain("map 1: duplicate id");
    expect(text).toContain("map 2: worldX is not finite");
    expect(text).toContain("map 3: footprint is inverted");
    expect(text).toContain("map 4: footprint leaves");
    expect(text).toContain("map 5: footprint leaves");
    expect(text).toContain("maps 6 and 7: footprints overlap");
    expect(text).toContain("map 8: displayBaselineZ is not finite");
    expect(error.message).toContain("invalid-frame");
  });

  it("reports footprints that share one cell", () => {
    const error = failure([frame({ mapId: 1 }), frame({ mapId: 2, worldX: 3 })]);
    expect(error.problems.join("\n")).toContain("maps 1 and 2: footprints overlap");
  });

  it("does not overlap-report footprints that only touch", () => {
    const a = frame({ mapId: 1 });
    const b = frame({ mapId: 2, worldX: 4 });
    expect(() => new MapFrameTable([a, b])).not.toThrow();
  });
});

describe("errors of the conversions", () => {
  it("throws non-finite for NaN and infinite inputs", () => {
    const f = frameOf(9001);
    const nonFinite: unknown = expect.objectContaining({ code: "non-finite" });
    expect(() => clientToEnginePlane(f, Number.NaN, 0)).toThrow(nonFinite);
    expect(() => clientToEnginePlane(f, 0, Number.POSITIVE_INFINITY)).toThrow(nonFinite);
    expect(() => clientZToEngineZ(f, Number.NaN)).toThrow(FrameError);
    expect(() => adtOffsetToEnginePlane(f, 11, 14, Number.NaN, 0)).toThrow(nonFinite);
    expect(() => adtOffsetToEnginePlane(f, Number.NaN, 14, 0, 0)).toThrow(nonFinite);
    expect(() => adtOffsetToEnginePlane(f, 10, Number.POSITIVE_INFINITY, 0, 0)).toThrow(nonFinite);
    expect(() => adtOffsetToEnginePlane(f, 10, 14, 0, Number.NaN)).toThrow(nonFinite);
    expect(() => clientZToEngineZ(f, Number.NaN)).toThrow(nonFinite);
  });

  it("refuses an ADT outside the footprint, accepts the corners", () => {
    const f = frameOf(9001);
    for (const [ax, ay] of [
      [9, 14],
      [21, 14],
      [11, 11],
      [11, 21],
    ] as const) {
      expect(() => adtOffsetToEnginePlane(f, ax, ay, 0, 0)).toThrow(FrameError);
    }
    expect(() => adtOffsetToEnginePlane(f, 10, 12, 0, 0)).not.toThrow();
    expect(() => adtOffsetToEnginePlane(f, 20, 20, 0, 0)).not.toThrow();
  });
});
