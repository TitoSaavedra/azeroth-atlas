import { describe, expect, it } from "vitest";
import { createCamera } from "../../camera/index.js";
import type { CameraPose } from "../../core/camera.js";
import type { FrameInfo } from "../../core/layer.js";
import {
  DEFAULT_ICON_SIZE_PX,
  HOVER_TWEEN_DURATION_MS,
  ICON_INSTANCE_BYTES,
  ICON_INSTANCE_FLOATS,
  ICON_UNIFORM_FLOATS,
  IconsPlanner,
  MAX_ICON_INSTANCES,
  createFallbackIconAtlasIndex,
  type IconPin,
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
 * Builds a minimal {@link FrameInfo} for planner unit tests.
 *
 * @param overrides - Optional fields to override.
 * @returns Frame info backed by a real camera.
 */
function makeFrame(overrides: Partial<FrameInfo> = {}): FrameInfo {
  const camera = overrides.camera ?? makeCamera(1280, 720);
  return {
    index: overrides.index ?? 1,
    timeSeconds: overrides.timeSeconds ?? 1.0,
    deltaSeconds: overrides.deltaSeconds ?? 0.05,
    viewportWidth: overrides.viewportWidth ?? 1280,
    viewportHeight: overrides.viewportHeight ?? 720,
    camera,
    reducedMotion: overrides.reducedMotion ?? false,
  };
}

describe("layers/icons/planner", () => {
  it("packs pins into scratch buffers and reports full dirty range on first plan, then null when idle", () => {
    const planner = new IconsPlanner();
    const pins: IconPin[] = [
      { id: "p1", x: 100, y: 200, sprite: "vendor" },
      { id: "p2", x: 150, y: 250, z: 12, sprite: "default", sizePx: 36, color: [1, 0.5, 0.25, 0.9], pulse: true },
    ];
    planner.setPins(pins);
    expect(planner.pinCount).toBe(2);

    const instances = new Float32Array(MAX_ICON_INSTANCES * ICON_INSTANCE_FLOATS);
    const uniform = new Float32Array(ICON_UNIFORM_FLOATS);
    const frame = makeFrame();

    const first = planner.plan(frame, instances, uniform);
    expect(first.instanceCount).toBe(2);
    expect(first.dirtyRange).toEqual({
      startInstance: 0,
      instanceCount: 2,
      byteOffset: 0,
      byteLength: 2 * ICON_INSTANCE_BYTES,
    });
    expect(first.activeTweens).toBe(false);
    expect(first.hasPulsingPins).toBe(true);
    expect(instances[3]).toBe(DEFAULT_ICON_SIZE_PX);
    expect(instances[ICON_INSTANCE_FLOATS + 2]).toBe(12);
    expect(instances[ICON_INSTANCE_FLOATS + 3]).toBe(36);
    expect(instances[ICON_INSTANCE_FLOATS + 14]).toBe(1);

    const second = planner.plan(makeFrame({ index: 2, timeSeconds: 1.05 }), instances, uniform);
    expect(second.dirtyRange).toBeNull();
    expect(second.activeTweens).toBe(false);
  });

  it("tweens hover and selection over 150 ms and emits minimal dirty ranges", () => {
    const planner = new IconsPlanner();
    planner.setPins([
      { id: "a", x: 0, y: 0, sprite: "default" },
      { id: "b", x: 10, y: 0, sprite: "default" },
      { id: "c", x: 20, y: 0, sprite: "default" },
      { id: "d", x: 30, y: 0, sprite: "default" },
    ]);
    const instances = new Float32Array(16 * ICON_INSTANCE_FLOATS);
    const uniform = new Float32Array(ICON_UNIFORM_FLOATS);

    planner.plan(makeFrame({ deltaSeconds: 0.016 }), instances, uniform);

    // Hover pin index 2 only -> only instance 2 should be dirty.
    planner.setHoveredPin("c");
    const mid = planner.plan(makeFrame({ deltaSeconds: HOVER_TWEEN_DURATION_MS / 2000 }), instances, uniform);
    expect(mid.activeTweens).toBe(true);
    expect(mid.dirtyRange).toEqual({
      startInstance: 2,
      instanceCount: 1,
      byteOffset: 2 * ICON_INSTANCE_BYTES,
      byteLength: ICON_INSTANCE_BYTES,
    });
    expect(instances[2 * ICON_INSTANCE_FLOATS + 12]).toBeGreaterThan(0);
    expect(instances[2 * ICON_INSTANCE_FLOATS + 12]).toBeLessThan(1);

    // Finish tween.
    const done = planner.plan(makeFrame({ deltaSeconds: HOVER_TWEEN_DURATION_MS / 1000 }), instances, uniform);
    expect(done.activeTweens).toBe(false);
    expect(instances[2 * ICON_INSTANCE_FLOATS + 12]).toBe(1);

    // Next frame has no dirty range.
    const idle = planner.plan(makeFrame({ deltaSeconds: 0.016 }), instances, uniform);
    expect(idle.dirtyRange).toBeNull();
  });

  it("completes hover and selection tweens instantaneously under reducedMotion", () => {
    const planner = new IconsPlanner();
    planner.setPins([{ id: "a", x: 0, y: 0, sprite: "default" }]);
    const instances = new Float32Array(4 * ICON_INSTANCE_FLOATS);
    const uniform = new Float32Array(ICON_UNIFORM_FLOATS);

    planner.plan(makeFrame({ reducedMotion: true }), instances, uniform);
    planner.setHoveredPin("a");
    planner.setSelectedPin("a");

    const result = planner.plan(makeFrame({ deltaSeconds: 0.001, reducedMotion: true }), instances, uniform);
    expect(result.activeTweens).toBe(false);
    expect(instances[12]).toBe(1);
    expect(instances[13]).toBe(1);
    expect(uniform[19]).toBe(1);
  });

  it("resolves sprite UVs from a custom atlas index and rebases RTC origin on large camera jump", () => {
    const planner = new IconsPlanner(createFallbackIconAtlasIndex());
    planner.setAtlasIndex({
      version: 1,
      atlas: { width: 512, height: 512, file: "icons.ktx2" },
      sprites: {
        vendor: { x: 64, y: 128, w: 64, h: 64, anchorX: 0.5, anchorY: 1.0 },
        default: { x: 0, y: 0, w: 64, h: 64 },
      },
    });
    planner.setPins([{ id: "v", x: 500, y: 600, sprite: "vendor" }]);

    const instances = new Float32Array(4 * ICON_INSTANCE_FLOATS);
    const uniform = new Float32Array(ICON_UNIFORM_FLOATS);
    const cam = makeCamera(800, 600, { centerX: 500, centerY: 600 });

    planner.plan(makeFrame({ camera: cam }), instances, uniform);
    expect(instances[4]).toBeCloseTo(64 / 512);
    expect(instances[5]).toBeCloseTo(128 / 512);
    expect(instances[6]).toBeCloseTo(128 / 512);
    expect(instances[7]).toBeCloseTo(192 / 512);
    expect(instances[15]).toBe(1.0);

    // Jump camera > 4096 yards to trigger RTC origin rebase.
    cam.setState({ centerX: 12000, centerY: 12000 });
    const rebased = planner.plan(makeFrame({ camera: cam }), instances, uniform);
    expect(rebased.dirtyRange).not.toBeNull();
    expect(rebased.originX).toBe(12000);
    expect(instances[0]).toBeCloseTo(500 - 12000);
  });

  it("throws RangeError if scratch buffers are too small", () => {
    const planner = new IconsPlanner();
    planner.setPins([{ id: "a", x: 0, y: 0, sprite: "default" }]);
    expect(() => planner.plan(makeFrame(), new Float32Array(4), new Float32Array(ICON_UNIFORM_FLOATS))).toThrow(
      RangeError,
    );
    expect(() => planner.plan(makeFrame(), new Float32Array(ICON_INSTANCE_FLOATS), new Float32Array(4))).toThrow(
      RangeError,
    );
  });

  it("filters pins by minZoom and keeps dirtyRange null on stationary frames", () => {
    const planner = new IconsPlanner();
    planner.setPins([
      { id: "flight", x: 500, y: 500, sprite: "default", minZoom: 0 },
      { id: "bank", x: 510, y: 500, sprite: "default", minZoom: 4.5 },
      { id: "vendor", x: 520, y: 500, sprite: "default", minZoom: 6 },
    ]);

    const instances = new Float32Array(16 * ICON_INSTANCE_FLOATS);
    const uniform = new Float32Array(ICON_UNIFORM_FLOATS);
    const cam = makeCamera(1280, 720, { centerX: 500, centerY: 500, zoom: 3 });

    const z3 = planner.plan(makeFrame({ camera: cam, index: 1 }), instances, uniform);
    expect(z3.instanceCount).toBe(1);
    expect(z3.dirtyRange).not.toBeNull();
    expect(planner.pinIdForFeature(planner.getFeatureId(0))).toBe("flight");

    // Stationary frame at zoom 3 -> zero GPU uploads.
    const z3Idle = planner.plan(makeFrame({ camera: cam, index: 2 }), instances, uniform);
    expect(z3Idle.instanceCount).toBe(1);
    expect(z3Idle.dirtyRange).toBeNull();

    // Zoom to 5 -> flight + bank visible.
    cam.setState({ zoom: 5 });
    const z5 = planner.plan(makeFrame({ camera: cam, index: 3 }), instances, uniform);
    expect(z5.instanceCount).toBe(2);
    expect(z5.dirtyRange).not.toBeNull();
    expect(planner.pinIdForFeature(planner.getFeatureId(1))).toBe("bank");

    // Zoom to 6 -> all 3 visible.
    cam.setState({ zoom: 6 });
    const z6 = planner.plan(makeFrame({ camera: cam, index: 4 }), instances, uniform);
    expect(z6.instanceCount).toBe(3);
    expect(z6.dirtyRange).not.toBeNull();
    expect(planner.pinIdForFeature(planner.getFeatureId(2))).toBe("vendor");
  });

  it("culls off-screen pins before the 4096 cap and preserves GPU picking feature IDs", () => {
    const planner = new IconsPlanner();
    const pins: IconPin[] = [];
    // Place 4150 pins far outside the zoomed-in viewport.
    for (let i = 0; i < 4150; i += 1) {
      pins.push({ id: `offscreen-${String(i)}`, x: 100 + (i % 50), y: 100, sprite: "default" });
    }
    // Place 25 pins at the camera center (beyond index 4096 in the source list).
    for (let i = 0; i < 25; i += 1) {
      pins.push({ id: `visible-${String(i)}`, x: 30000 + i * 2, y: 30000, sprite: "default" });
    }
    planner.setPins(pins);
    expect(planner.pinCount).toBe(4175);

    const instances = new Float32Array(MAX_ICON_INSTANCES * ICON_INSTANCE_FLOATS);
    const uniform = new Float32Array(ICON_UNIFORM_FLOATS);
    const cam = makeCamera(1280, 720, { centerX: 30000, centerY: 30000, zoom: 8 });

    const res = planner.plan(makeFrame({ camera: cam }), instances, uniform);
    expect(res.instanceCount).toBe(25);
    expect(res.dirtyRange).toEqual({
      startInstance: 0,
      instanceCount: 25,
      byteOffset: 0,
      byteLength: 25 * ICON_INSTANCE_BYTES,
    });
    for (let slot = 0; slot < 25; slot += 1) {
      const fid = planner.getFeatureId(slot);
      expect(planner.pinIdForFeature(fid)).toBe(`visible-${String(slot)}`);
    }

    // Stationary frame stays idle.
    const idle = planner.plan(makeFrame({ camera: cam, index: 2 }), instances, uniform);
    expect(idle.dirtyRange).toBeNull();
  });
});
