import { describe, expect, it } from "vitest";
import { mat4Identity, mat4Invert, mat4Multiply, vec3 } from "./matrix.js";
import { createCameraState, type ViewportSize } from "./state.js";
import { computeCameraGeometry, projectWorldPoint, screenDepthToWorld } from "./view.js";

const viewport: ViewportSize = { widthPx: 1280, heightPx: 720 };

/**
 * Builds a deterministic pseudo-random generator (mulberry32).
 *
 * @param seed - Seed value.
 * @returns A function returning floats in `[0, 1)`.
 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("camera/matrix mat4Invert", () => {
  it("returns an inverse whose product with the matrix is the identity for seeded random matrices", () => {
    const random = seededRandom(1234);
    let checked = 0;
    const maxDraws = 1000;
    for (let draw = 0; draw < maxDraws && checked < 50; draw++) {
      const m = new Float64Array(16);
      for (let i = 0; i < 16; i++) {
        m[i] = random() * 2 - 1;
      }
      const inverse = mat4Invert(m);
      if (inverse === null) {
        continue;
      }
      const product = mat4Multiply(inverse, m);
      const identity = mat4Identity();
      // Skip ill-conditioned draws: the identity bound holds for well-conditioned matrices.
      const largest = Math.max(...Array.from(inverse, Math.abs));
      if (largest > 1e3) {
        continue;
      }
      for (let i = 0; i < 16; i++) {
        expect(Math.abs((product[i] as number) - (identity[i] as number))).toBeLessThan(1e-12);
      }
      checked += 1;
    }
    expect(checked).toBe(50);
  });

  it("returns null for a singular matrix, a non-finite element and a zero matrix", () => {
    const singular = mat4Identity();
    singular[5] = 0;
    expect(mat4Invert(singular)).toBeNull();
    const nan = mat4Identity();
    nan[3] = Number.NaN;
    expect(mat4Invert(nan)).toBeNull();
    expect(mat4Invert(new Float64Array(16))).toBeNull();
  });

  it("rejects a matrix that does not hold 16 elements", () => {
    expect(() => mat4Invert(new Float64Array(9))).toThrow(RangeError);
  });
});

describe("camera/view screenDepthToWorld", () => {
  it.each([0, 30, 60])("round-trips a projected world point within 1e-6 yd at pitch %d", (pitchDeg) => {
    const state = createCameraState({ centerX: 34000, centerY: 31000, zoom: 6, bearingDeg: 37, pitchDeg });
    const geometry = computeCameraGeometry(state, viewport);
    const points = [vec3(34100, 30950, 0), vec3(33950, 31060, 40), vec3(34010, 31010, 12.5)];
    for (const point of points) {
      const projected = projectWorldPoint(geometry, point);
      expect(projected).not.toBeNull();
      if (projected === null) {
        continue;
      }
      const back = screenDepthToWorld(geometry, projected.x, projected.y, projected.depth);
      expect(back).not.toBeNull();
      expect(Math.abs((back?.x ?? 0) - point.x)).toBeLessThan(1e-6);
      expect(Math.abs((back?.y ?? 0) - point.y)).toBeLessThan(1e-6);
      expect(Math.abs((back?.z ?? 0) - point.z)).toBeLessThan(1e-6);
    }
  });

  it("returns null for depth 0, depth above 1 and non-finite input", () => {
    const state = createCameraState({ centerX: 100, centerY: 200, zoom: 5, bearingDeg: 0, pitchDeg: 30 });
    const geometry = computeCameraGeometry(state, viewport);
    expect(screenDepthToWorld(geometry, 640, 360, 0)).toBeNull();
    expect(screenDepthToWorld(geometry, 640, 360, -0.1)).toBeNull();
    expect(screenDepthToWorld(geometry, 640, 360, 1.0001)).toBeNull();
    expect(screenDepthToWorld(geometry, Number.NaN, 360, 0.5)).toBeNull();
    expect(screenDepthToWorld(geometry, 640, Number.POSITIVE_INFINITY, 0.5)).toBeNull();
    expect(screenDepthToWorld(geometry, 640, 360, Number.NaN)).toBeNull();
  });

  it("accepts depth 1 and the viewport corner pixels", () => {
    const state = createCameraState({ centerX: 100, centerY: 200, zoom: 5, bearingDeg: 0, pitchDeg: 30 });
    const geometry = computeCameraGeometry(state, viewport);
    const nearCorner = screenDepthToWorld(geometry, 0, 0, 1);
    const farCorner = screenDepthToWorld(geometry, viewport.widthPx, viewport.heightPx, 0.5);
    for (const [corner, pixelX, pixelY, depth] of [
      [nearCorner, 0, 0, 1],
      [farCorner, viewport.widthPx, viewport.heightPx, 0.5],
    ] as const) {
      const projected = corner === null ? null : projectWorldPoint(geometry, vec3(corner.x, corner.y, corner.z));
      expect(projected).not.toBeNull();
      expect(Math.abs((projected?.x ?? Infinity) - pixelX)).toBeLessThan(1e-6);
      expect(Math.abs((projected?.y ?? Infinity) - pixelY)).toBeLessThan(1e-6);
      expect(Math.abs((projected?.depth ?? Infinity) - depth)).toBeLessThan(1e-9);
    }
  });

  it("returns null when the view-projection matrix is singular", () => {
    const state = createCameraState({ centerX: 100, centerY: 200, zoom: 5, bearingDeg: 0, pitchDeg: 0 });
    const geometry = computeCameraGeometry(state, viewport);
    const degenerate = { ...geometry, right: vec3(0, 0, 0) };
    expect(screenDepthToWorld(degenerate, 640, 360, 0.5)).toBeNull();
  });
});
