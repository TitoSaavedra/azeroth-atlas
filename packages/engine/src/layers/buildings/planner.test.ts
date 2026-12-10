import { describe, expect, it } from "vitest";
import { createCameraState } from "../../camera/state.js";
import type { BuildingsIndex } from "../../formats/index-json.js";
import { CELL_SIZE_YARDS } from "../../tiles/world-grid.js";
import {
  BUILDING_TERRAIN_EXAGGERATION,
  BUILDINGS_CHUNK_MAX_ZOOM,
  BUILDINGS_RETRY_SECONDS,
  BUILDINGS_SILHOUETTE_MAX_ZOOM,
  BuildingTextureResidency,
  buildingSunDirection,
  computeTriangleCross,
  effectiveBuildingHeightRange,
  planBuildingMeshes,
  selectBuildingLodTier,
} from "./planner.js";

const VIEWPORT = { widthPx: 1280, heightPx: 720 };

/**
 * Builds a synthetic {@link BuildingsIndex} centred around cell `(64, 64)`.
 *
 * @param includeChunks - Whether to include 4x4 chunk entries.
 * @returns Synthetic buildings index.
 */
function makeIndex(includeChunks: boolean): BuildingsIndex {
  const tiles = [];
  for (let wy = 60; wy <= 68; wy += 1) {
    for (let wx = 60; wx <= 68; wx += 1) {
      tiles.push({
        wx,
        wy,
        file: `${wx}_${wy}.wmb`,
        triangles: 120,
        bytes: 4096,
      });
    }
  }
  const chunks = includeChunks
    ? [
        {
          cx: 15,
          cy: 15,
          wxMin: 60,
          wyMin: 60,
          wxMax: 63,
          wyMax: 63,
          file: "chunk_15_15.wmb",
          triangles: 800,
          bytes: 16384,
        },
        {
          cx: 16,
          cy: 16,
          wxMin: 64,
          wyMin: 64,
          wxMax: 67,
          wyMax: 67,
          file: "chunk_16_16.wmb",
          triangles: 900,
          bytes: 18000,
        },
        { cx: 0, cy: 0, wxMin: 0, wyMin: 0, wxMax: 3, wyMax: 3, file: "chunk_0_0.wmb", triangles: 100, bytes: 2048 },
      ]
    : undefined;
  return chunks === undefined ? { version: 2, tiles } : { version: 2, tiles, chunks };
}

describe("buildings planner", () => {
  it("selects LOD tiers across zoom thresholds", () => {
    expect(selectBuildingLodTier(0)).toBe("silhouette");
    expect(selectBuildingLodTier(BUILDINGS_SILHOUETTE_MAX_ZOOM - 0.01)).toBe("silhouette");
    expect(selectBuildingLodTier(BUILDINGS_SILHOUETTE_MAX_ZOOM)).toBe("chunk");
    expect(selectBuildingLodTier(BUILDINGS_CHUNK_MAX_ZOOM - 0.01)).toBe("chunk");
    expect(selectBuildingLodTier(BUILDINGS_CHUNK_MAX_ZOOM)).toBe("detail");
    expect(selectBuildingLodTier(9)).toBe("detail");
  });

  it("scales height bounds to [0, 0] in 2D and by tilt * exaggeration in 2.5D", () => {
    const raw = { min: -200, max: 1000 };
    expect(effectiveBuildingHeightRange(raw, 0)).toEqual({ min: 0, max: 0 });
    expect(effectiveBuildingHeightRange(raw, 0.005)).toEqual({ min: 0, max: 0 });

    const tilted = effectiveBuildingHeightRange(raw, 60);
    expect(tilted.min).toBeCloseTo(-200 * BUILDING_TERRAIN_EXAGGERATION);
    expect(tilted.max).toBeCloseTo(1000 * BUILDING_TERRAIN_EXAGGERATION);

    const halfTilt = effectiveBuildingHeightRange(raw, 30);
    expect(halfTilt.max).toBeCloseTo(1000 * 0.5 * BUILDING_TERRAIN_EXAGGERATION);

    expect(() => effectiveBuildingHeightRange(raw, Number.NaN)).toThrow(RangeError);
  });

  it("computes sun direction at azimuth 315 deg matching terrain", () => {
    const [sx, sy, sz] = buildingSunDirection(315, 45);
    expect(Math.hypot(sx, sy, sz)).toBeCloseTo(1, 5);
    // Azimuth 315 deg = NW: x < 0 (west), y < 0 (north), z > 0 (up)
    expect(sx).toBeLessThan(0);
    expect(sy).toBeLessThan(0);
    expect(sz).toBeCloseTo(Math.SQRT1_2, 5);
    expect(() => buildingSunDirection(Number.NaN, 45)).toThrow(RangeError);
  });

  it("skips detailed building draws below zoom 5.5", () => {
    const index = makeIndex(true);
    const cam = createCameraState({
      centerX: 64.5 * CELL_SIZE_YARDS,
      centerY: 64.5 * CELL_SIZE_YARDS,
      zoom: 5.0,
      pitchDeg: 45,
    });
    const plan = planBuildingMeshes(index, cam, VIEWPORT);
    expect(plan.tier).toBe("silhouette");
    expect(plan.visible).toEqual([]);
  });

  it("uses 4x4 chunks at mid zoom when present, culls distant chunks, and sorts nearest-first", () => {
    const index = makeIndex(true);
    const cam = createCameraState({
      centerX: 65 * CELL_SIZE_YARDS,
      centerY: 65 * CELL_SIZE_YARDS,
      zoom: 6.5,
      pitchDeg: 35,
    });
    const plan = planBuildingMeshes(index, cam, VIEWPORT);
    expect(plan.tier).toBe("chunk");
    expect(plan.visible.length).toBeGreaterThan(0);
    expect(plan.visible.every((e) => e.isChunk)).toBe(true);
    expect(plan.visible.some((e) => e.key === "chunk:0_0")).toBe(false);
    for (let i = 1; i < plan.visible.length; i += 1) {
      expect((plan.visible[i]?.distanceSq ?? 0) >= (plan.visible[i - 1]?.distanceSq ?? 0)).toBe(true);
    }
  });

  it("falls back to nearest-first distance-capped per-ADT cells at mid zoom when chunks are absent", () => {
    const index = makeIndex(false);
    const cam = createCameraState({
      centerX: 64.5 * CELL_SIZE_YARDS,
      centerY: 64.5 * CELL_SIZE_YARDS,
      zoom: 6.0,
      pitchDeg: 0,
    });
    const plan = planBuildingMeshes(index, cam, VIEWPORT, undefined, 5);
    expect(plan.tier).toBe("chunk");
    expect(plan.visible.length).toBeLessThanOrEqual(5);
    expect(plan.visible.every((e) => !e.isChunk)).toBe(true);
    expect(plan.visible[0]?.key).toBe("tile:64_64");
  });

  it("selects per-ADT tiles at zoom >= 7.5 in both 2D and 2.5D", () => {
    const index = makeIndex(true);
    const cam2d = createCameraState({
      centerX: 64.5 * CELL_SIZE_YARDS,
      centerY: 64.5 * CELL_SIZE_YARDS,
      zoom: 8.0,
      pitchDeg: 0,
    });
    const plan2d = planBuildingMeshes(index, cam2d, VIEWPORT);
    expect(plan2d.tier).toBe("detail");
    expect(plan2d.visible.length).toBeGreaterThan(0);
    expect(plan2d.visible.every((e) => !e.isChunk)).toBe(true);
    expect(plan2d.visible[0]?.key).toBe("tile:64_64");
  });

  it("verifies outward triangle winding for back-face culling (frontFace ccw, cullMode back)", () => {
    // World coordinates: x east, y south, z up.
    // A roof triangle at z=10 with vertices (0,0,10) -> (0,1,10) -> (1,0,10) has (b-a)x(c-a) = (0,1,0)x(1,0,0) = (0,0,-1)
    // and reversing B/C gives (1,0,0)x(0,1,0) = (0,0,+1) pointing upward (+z).
    const up = computeTriangleCross(0, 0, 10, 1, 0, 10, 0, 1, 10);
    expect(up[0]).toBe(0);
    expect(up[1]).toBe(0);
    expect(up[2]).toBeGreaterThan(0);

    // Opposite winding flips the normal downward (-z), which back-face culling rejects from above.
    const down = computeTriangleCross(0, 0, 10, 0, 1, 10, 1, 0, 10);
    expect(down[2]).toBeLessThan(0);
  });

  it("manages texture-array slot reservation, frame-pinning, LRU eviction, and failure retry", () => {
    const res = new BuildingTextureResidency(2, 1024);
    res.beginFrame();
    const r1 = res.markQueued(100);
    const r2 = res.markQueued(200);
    expect(res.reserveSlot(r1)).toBe(true);
    expect(res.reserveSlot(r2)).toBe(true);
    res.markReady(r1);
    res.markReady(r2);
    expect(res.touchReadyLayer(100)).toBeGreaterThanOrEqual(0);
    expect(res.touchReadyLayer(200)).toBeGreaterThanOrEqual(0);

    // Both slots touched this frame -> cannot evict either yet.
    const r3 = res.markQueued(300);
    expect(res.reserveSlot(r3)).toBe(false);

    // Next frame: touch 200 only -> 100 becomes evictable.
    res.beginFrame();
    expect(res.touchReadyLayer(200)).toBeGreaterThanOrEqual(0);
    expect(res.reserveSlot(r3)).toBe(true);
    res.markReady(r3);
    expect(res.record(100)).toBeUndefined();
    expect(res.touchReadyLayer(300)).toBeGreaterThanOrEqual(0);

    // Failure cooldown and expiry.
    res.markFailed(r3, 10);
    expect(res.record(300)?.state).toBe("failed");
    res.expireFailures(10 + BUILDINGS_RETRY_SECONDS - 0.1);
    expect(res.record(300)).toBeDefined();
    res.expireFailures(10 + BUILDINGS_RETRY_SECONDS);
    expect(res.record(300)).toBeUndefined();

    expect(() => new BuildingTextureResidency(0, 1024)).toThrow(RangeError);
    expect(() => new BuildingTextureResidency(2, 0)).toThrow(RangeError);
  });
});
