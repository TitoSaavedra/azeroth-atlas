import { describe, expect, it } from "vitest";
import type { CameraState } from "../../core/camera.js";
import { MapFrameTable, TILE_YD } from "../../tiles/client-frame.js";
import { DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS, effectiveTerrainHeightRange } from "../../tiles/terrain-grid.js";
import type { WwlkCellPayload } from "../../tiles/walk-cell.js";
import { WALK_PATTERN_IDS } from "../../tiles/walk-classes.js";
import {
  ArenaAllocator,
  ThrashDetector,
  WALK_ARENA_ALIGNMENT,
  WALK_CLASS_SLOT_BYTES,
  WALK_STYLE_LINK_INDEX,
  WALK_STYLE_NO_DATA_INDEX,
  buildClassStyleTable,
  computeWalkSlotCount,
  desiredCells,
  discoverMapFootprints,
  packSurfaceGeometry,
  resolveCellLinks,
  walkCellKey,
  walkabilityLegend,
} from "./planner.js";

const VIEWPORT = { widthPx: 1280, heightPx: 720 } as const;

/**
 * Builds a camera state centered on a world cell.
 *
 * @param wx - World column.
 * @param wy - World row.
 * @param zoom - Camera zoom level.
 * @param pitchDeg - Camera pitch in degrees.
 * @returns Camera state.
 */
function cameraAtCell(wx: number, wy: number, zoom: number, pitchDeg = 0): CameraState {
  return {
    centerX: (wx + 0.5) * TILE_YD,
    centerY: (wy + 0.5) * TILE_YD,
    zoom,
    bearingDeg: 0,
    pitchDeg,
  };
}

describe("layers/walkability/planner", () => {
  describe("computeWalkSlotCount", () => {
    it("returns 256 at the default 256-layer device limit and 64 MiB budget", () => {
      expect(computeWalkSlotCount(256)).toBe(256);
    });

    it("caps at maxTextureArrayLayers when the device limit is below 256", () => {
      expect(computeWalkSlotCount(64)).toBe(64);
    });

    it("caps at the 64 MiB budget when the device allows more than 256 layers", () => {
      expect(computeWalkSlotCount(2048)).toBe(256);
    });

    it("rejects non-positive layer limits and budgets smaller than one slot", () => {
      expect(() => computeWalkSlotCount(0)).toThrow(RangeError);
      expect(() => computeWalkSlotCount(-4)).toThrow(RangeError);
      expect(() => computeWalkSlotCount(256, WALK_CLASS_SLOT_BYTES - 1)).toThrow(RangeError);
    });
  });

  describe("desiredCells", () => {
    it("caps demand at slotCount nearest first and sets partial when capped", () => {
      const result = desiredCells({
        camera: cameraAtCell(64, 64, 2, 0),
        viewport: VIEWPORT,
        slotCount: 12,
      });
      expect(result.cells).toHaveLength(12);
      expect(result.partial).toBe(true);
      for (let i = 1; i < result.cells.length; i += 1) {
        const prev = result.cells[i - 1];
        const curr = result.cells[i];
        expect(prev).toBeDefined();
        expect(curr).toBeDefined();
        if (prev !== undefined && curr !== undefined) {
          expect(curr.distanceYards).toBeGreaterThanOrEqual(prev.distanceYards);
        }
      }
    });

    it("sets partial to false when visible count equals exactly slotCount", () => {
      const uncapped = desiredCells({
        camera: cameraAtCell(64, 64, 7, 0),
        viewport: VIEWPORT,
        slotCount: 256,
      });
      expect(uncapped.cells.length).toBeGreaterThan(0);
      const exact = desiredCells({
        camera: cameraAtCell(64, 64, 7, 0),
        viewport: VIEWPORT,
        slotCount: uncapped.cells.length,
      });
      expect(exact.cells).toHaveLength(uncapped.cells.length);
      expect(exact.partial).toBe(false);
    });

    it("matches effectiveTerrainHeightRange at pitch 0, 30, and 60 degrees", () => {
      for (const pitchDeg of [0, 30, 60]) {
        const result = desiredCells({
          camera: cameraAtCell(64, 64, 7, pitchDeg),
          viewport: VIEWPORT,
          slotCount: 256,
          heightRangeYards: DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
        });
        expect(result.heightRange).toEqual(effectiveTerrainHeightRange(DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS, pitchDeg));
        if (pitchDeg === 0) {
          expect(result.heightRange).toEqual({ min: 0, max: 0 });
        }
      }
    });

    it("refines culling for resident cells using [S * bMin, S * bMax]", () => {
      const base = desiredCells({
        camera: cameraAtCell(64, 64, 7, 45),
        viewport: VIEWPORT,
        slotCount: 256,
      });
      expect(base.cells.length).toBeGreaterThan(0);
      const target = base.cells[0];
      expect(target).toBeDefined();
      if (target === undefined) {
        return;
      }
      const residentBounds = new Map([[target.key, { bMin: 100_000, bMax: 100_010 }]]);
      const refined = desiredCells({
        camera: cameraAtCell(64, 64, 7, 45),
        viewport: VIEWPORT,
        slotCount: 256,
        residentBounds,
      });
      expect(refined.cells.some((c) => c.key === target.key)).toBe(false);
    });

    it("rejects non-positive slotCount", () => {
      expect(() =>
        desiredCells({
          camera: cameraAtCell(64, 64, 7, 0),
          viewport: VIEWPORT,
          slotCount: 0,
        }),
      ).toThrow(RangeError);
    });
  });

  describe("ArenaAllocator", () => {
    it("allocates first-fit 256-byte-aligned ranges, frees, coalesces, and reuses space", () => {
      const arena = new ArenaAllocator(1024);
      const a = arena.alloc(1);
      const b = arena.alloc(257);
      expect(a).toEqual({ offset: 0, size: 256 });
      expect(b).toEqual({ offset: 256, size: 512 });
      expect(arena.usedBytes()).toBe(768);
      expect(arena.freeBytes()).toBe(256);

      // Exact free-space boundary succeeds.
      const c = arena.alloc(256);
      expect(c).toEqual({ offset: 768, size: 256 });
      expect(arena.freeBytes()).toBe(0);

      // Full arena reports null (wait).
      expect(arena.alloc(1)).toBeNull();

      // Free first and last, then middle -> coalesces back to full 1024.
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      expect(c).not.toBeNull();
      if (a === null || b === null || c === null) {
        return;
      }
      arena.free(a);
      arena.free(c);
      expect(arena.largestFreeBlock()).toBe(256);
      arena.free(b);
      expect(arena.usedBytes()).toBe(0);
      expect(arena.largestFreeBlock()).toBe(1024);

      const full = arena.alloc(1024);
      expect(full).toEqual({ offset: 0, size: 1024 });
    });

    it("treats zero-byte allocations and frees as empty no-ops", () => {
      const arena = new ArenaAllocator(512);
      const empty = arena.alloc(0);
      expect(empty).toEqual({ offset: 0, size: 0 });
      expect(arena.usedBytes()).toBe(0);
      if (empty !== null) {
        expect(() => {
          arena.free(empty);
        }).not.toThrow();
      }
    });

    it("rejects invalid sizes, double frees, and misaligned ranges", () => {
      expect(() => new ArenaAllocator(100)).toThrow(RangeError);
      const arena = new ArenaAllocator(WALK_ARENA_ALIGNMENT * 4);
      expect(() => arena.alloc(-1)).toThrow(RangeError);
      expect(() => arena.alloc(Number.NaN)).toThrow(RangeError);
      const r = arena.alloc(256);
      expect(r).not.toBeNull();
      if (r === null) {
        return;
      }
      arena.free(r);
      expect(() => {
        arena.free(r);
      }).toThrow(RangeError);
      expect(() => {
        arena.free({ offset: 1, size: 256 });
      }).toThrow(RangeError);
    });
  });

  describe("ThrashDetector", () => {
    it("counts evictedWhileDesired and thrash on re-request within 2 s while continuously desired", () => {
      let now = 1000;
      const detector = new ThrashDetector(() => now);
      expect(detector.recordEviction("10_10", true)).toBe(true);
      expect(detector.evictedWhileDesired).toBe(1);
      expect(detector.thrash).toBe(0);

      now = 2500;
      expect(detector.recordRequest("10_10")).toBe(true);
      expect(detector.thrash).toBe(1);
    });

    it("does not count thrash when cell was not desired, left desired set, or elapsed > 2 s", () => {
      let now = 0;
      const detector = new ThrashDetector(() => now);

      // Evicted while not desired.
      expect(detector.recordEviction("1_1", false)).toBe(false);
      expect(detector.evictedWhileDesired).toBe(0);
      expect(detector.recordRequest("1_1")).toBe(false);
      expect(detector.thrash).toBe(0);

      // Evicted while desired, then left desired set before re-request.
      detector.recordEviction("2_2", true);
      detector.onDesiredSet(new Set(["3_3"]));
      expect(detector.recordRequest("2_2")).toBe(false);
      expect(detector.thrash).toBe(0);

      // Evicted while desired, re-requested after 2001 ms.
      detector.recordEviction("4_4", true);
      now = 2001;
      expect(detector.recordRequest("4_4")).toBe(false);
      expect(detector.thrash).toBe(0);
    });
  });

  describe("legend, style table, surface packing, links, and footprints", () => {
    it("exposes the 11 legend keys in section 6.2 order", () => {
      const legend = walkabilityLegend();
      expect(legend.map((e) => e.key)).toEqual([
        "walkable",
        "swim",
        "fatigue",
        "steep",
        "hazard",
        "impassable",
        "tooSteep",
        "obstructed",
        "hole",
        "link",
        "noData",
      ]);
    });

    it("encodes pattern ids from WALK_PATTERN_IDS into the 32-entry style table", () => {
      const table = buildClassStyleTable();
      expect(table.length).toBe(32 * 8);
      // Class 1 = fatigue (waveHatch), class 17 = hole (outlineHatch), 30 = link, 31 = noData.
      expect(table[1 * 8 + 4]).toBe(WALK_PATTERN_IDS.waveHatch);
      expect(table[17 * 8 + 4]).toBe(WALK_PATTERN_IDS.outlineHatch);
      expect(table[WALK_STYLE_LINK_INDEX * 8 + 4]).toBe(WALK_PATTERN_IDS.arcDiscs);
      expect(table[WALK_STYLE_NO_DATA_INDEX * 8 + 4]).toBe(WALK_PATTERN_IDS.noDataHatch);
    });

    it("returns null from packSurfaceGeometry for an empty cell", () => {
      const packed = packSurfaceGeometry({
        positions: new Float32Array(0),
        indices: new Uint32Array(0),
        classes: new Uint8Array(0),
        sourceKinds: new Uint8Array(0),
      });
      expect(packed).toBeNull();
    });

    it("packs surface triangles sorted by ascending B with 256-byte aligned u32 index offset", () => {
      const packed = packSurfaceGeometry({
        // Two triangles: triangle 0 at B=20 (class 3), triangle 1 at B=5 (class 7).
        positions: new Float32Array([0, 0, 20, 20, 1, 0, 20, 20, 0, 1, 20, 20, 2, 0, 5, 5, 3, 0, 5, 5, 2, 1, 5, 5]),
        indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
        classes: new Uint8Array([3, 7]),
        sourceKinds: new Uint8Array([1, 1]),
      });
      expect(packed).not.toBeNull();
      if (packed === null) {
        return;
      }
      expect(packed.indexOffsetBytes % WALK_ARENA_ALIGNMENT).toBe(0);
      expect(packed.totalBytes % WALK_ARENA_ALIGNMENT).toBe(0);
      // First emitted triangle should be the lower-B (B=5, class 7) triangle.
      const firstVertexIdx = packed.indices[0] ?? 0;
      expect(packed.vertices[firstVertexIdx * 4 + 2]).toBe(5);
      expect(packed.vertices[firstVertexIdx * 4 + 3]).toBe(7);
    });

    it("resolves link endpoints to matched surface B or zEngine fallback", () => {
      const payload: WwlkCellPayload = {
        mapId: 0,
        wx: 10,
        wy: 20,
        raster: null,
        surface: {
          positions: new Float32Array([5, 6, 42, 40]),
          indices: new Uint32Array(0),
          classes: new Uint8Array(0),
          sourceKinds: new Uint8Array(0),
        },
        links: new Float32Array([5.5, 6.2, 10, 100, 100, 12]),
        linkIds: new Uint32Array([99]),
        linkBidirectional: new Uint8Array([1]),
        bMin: 42,
        bMax: 42,
        withoutPlacement: 0,
      };
      const links = resolveCellLinks(payload);
      expect(links).toHaveLength(1);
      const firstLink = links[0];
      expect(firstLink).toBeDefined();
      if (firstLink !== undefined) {
        expect(firstLink.az).toBe(42);
        expect(firstLink.bz).toBe(12);
        expect(firstLink.bidirectional).toBe(1);
      }
      expect(walkCellKey(10, 20)).toBe("10_20");
    });

    it("discovers all placed map footprints from a MapFrameTable", () => {
      const table = new MapFrameTable([
        {
          mapId: 0,
          worldX: 10,
          worldY: 20,
          footprint: { minX: 0, maxX: 5, minY: 0, maxY: 4 },
          displayBaselineZ: 0,
        },
        {
          mapId: 1,
          worldX: 70,
          worldY: 10,
          footprint: { minX: 1, maxX: 3, minY: 2, maxY: 6 },
          displayBaselineZ: 0,
        },
      ]);
      const footprints = discoverMapFootprints(table);
      expect(
        footprints.map((f) => ({ id: f.mapId, minWx: f.minWx, maxWx: f.maxWx, minWy: f.minWy, maxWy: f.maxWy })),
      ).toEqual([
        { id: 0, minWx: 10, maxWx: 15, minWy: 20, maxWy: 24 },
        { id: 1, minWx: 71, maxWx: 73, minWy: 12, maxWy: 16 },
      ]);
    });
  });
});
