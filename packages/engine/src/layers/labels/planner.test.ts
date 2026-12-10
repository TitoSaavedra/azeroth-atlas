import { describe, expect, it } from "vitest";
import { createCamera } from "../../camera/index.js";
import type { CameraPose } from "../../core/camera.js";
import type { FrameInfo } from "../../core/layer.js";
import {
  LABEL_INSTANCE_FLOATS,
  LABEL_UNIFORM_FLOATS,
  LabelsPlanner,
  MAX_LABEL_GLYPHS,
  boxesOverlap,
  createFallbackGlyphAtlasMetrics,
  shapeUtf8Text,
  type MapLabel,
} from "./planner.js";

/**
 * Creates a real test camera with sensible defaults.
 *
 * @param width - Viewport width in pixels.
 * @param height - Viewport height in pixels.
 * @param initial - Optional initial camera pose.
 * @returns Camera instance.
 */
function makeCamera(width = 1280, height = 720, initial: CameraPose = {}) {
  return createCamera({
    viewport: { widthPx: width, heightPx: height },
    initial,
    now: () => 0,
    durationSec: (ms) => ms / 1000,
    wake: () => undefined,
  });
}

/**
 * Builds a minimal {@link FrameInfo} backed by a real camera.
 *
 * @param overrides - Optional fields to override.
 * @returns Frame info.
 */
function makeFrame(overrides: Partial<FrameInfo> = {}): FrameInfo {
  const camera = overrides.camera ?? makeCamera(1280, 720);
  return {
    index: overrides.index ?? 1,
    timeSeconds: overrides.timeSeconds ?? 1.0,
    deltaSeconds: overrides.deltaSeconds ?? 0.016,
    viewportWidth: overrides.viewportWidth ?? 1280,
    viewportHeight: overrides.viewportHeight ?? 720,
    camera,
    reducedMotion: overrides.reducedMotion ?? false,
  };
}

describe("layers/labels/planner", () => {
  it("shapes UTF-8 Spanish and English text accurately and omits spaces from glyph quads", () => {
    const metrics = createFallbackGlyphAtlasMetrics();
    const map = new Map(metrics.glyphs.map((g) => [g.codepoint, g]));
    const shaped = shapeUtf8Text("Villadorada ñáéíóú", 16, metrics.metrics.lineHeight, map, map.get(63));
    // 18 characters total, 1 space -> 17 visible glyph quads.
    expect(shaped.glyphs).toHaveLength(17);
    expect(shaped.widthPx).toBeGreaterThan(0);
    expect(shaped.heightPx).toBeCloseTo(16 * metrics.metrics.lineHeight);
  });

  it("detects 2D AABB overlaps accurately", () => {
    expect(boxesOverlap({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, { minX: 5, minY: 5, maxX: 15, maxY: 15 })).toBe(true);
    expect(boxesOverlap({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, { minX: 10, minY: 0, maxX: 20, maxY: 10 })).toBe(
      false,
    );
  });

  it("culls lower-priority overlapping labels and keeps non-overlapping ones", () => {
    const planner = new LabelsPlanner();
    const cam = makeCamera(1280, 720, { centerX: 1000, centerY: 1000, zoom: 5 });
    const labels: MapLabel[] = [
      { id: "low", text: "Ventormenta", x: 1000, y: 1000, priority: 10 },
      { id: "high", text: "Bosque de Elwynn", x: 1000, y: 1000, priority: 100 },
      { id: "far-apart", text: "Abadía", x: 1400, y: 1300, priority: 20 },
    ];
    planner.setLabels(labels);

    const glyphs = new Float32Array(MAX_LABEL_GLYPHS * LABEL_INSTANCE_FLOATS);
    const uniform = new Float32Array(LABEL_UNIFORM_FLOATS);
    const frame = makeFrame({ camera: cam });

    const first = planner.plan(frame, glyphs, uniform);
    expect(first.changed).toBe(true);
    expect(first.visibleLabelIds).toEqual(["high", "far-apart"]);
    // "Bosque de Elwynn" (14 non-space) + "Abadía" (6) = 20 glyphs.
    expect(first.glyphCount).toBe(20);

    // Stationary frame: cache hit -> changed === false.
    const second = planner.plan(makeFrame({ index: 2, camera: cam }), glyphs, uniform);
    expect(second.changed).toBe(false);
    expect(second.glyphCount).toBe(20);
    expect(second.visibleLabelIds).toEqual(["high", "far-apart"]);

    // Moving camera invalidates cache.
    cam.setState({ centerX: 1010 });
    const third = planner.plan(makeFrame({ index: 3, camera: cam }), glyphs, uniform);
    expect(third.changed).toBe(true);
  });

  it("respects minZoom/maxZoom filters and throws RangeError for undersized scratch buffers", () => {
    const planner = new LabelsPlanner();
    const cam = makeCamera(1280, 720, { centerX: 500, centerY: 500, zoom: 3 });
    planner.setLabels([
      { id: "too-zoomed-out", text: "Town", x: 500, y: 500, priority: 10, minZoom: 5 },
      { id: "too-zoomed-in", text: "Continent", x: 500, y: 500, priority: 10, maxZoom: 2 },
      { id: "just-right", text: "Zone", x: 500, y: 500, priority: 5, minZoom: 2, maxZoom: 4 },
    ]);

    const glyphs = new Float32Array(256 * LABEL_INSTANCE_FLOATS);
    const uniform = new Float32Array(LABEL_UNIFORM_FLOATS);
    const result = planner.plan(makeFrame({ camera: cam }), glyphs, uniform);
    expect(result.visibleLabelIds).toEqual(["just-right"]);
    expect(result.glyphCount).toBe(4);

    expect(() => planner.plan(makeFrame({ camera: cam }), new Float32Array(4), uniform)).toThrow(RangeError);
    expect(() => planner.plan(makeFrame({ camera: cam }), glyphs, new Float32Array(2))).toThrow(RangeError);
  });
});
