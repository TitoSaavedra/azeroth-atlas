import { describe, expect, it } from "vitest";
import { vec3 } from "./matrix.js";
import { pixelsPerYardForZoom, screenToWorld } from "./projection.js";
import { createCameraState, type ViewportSize } from "./state.js";
import { computeCameraGeometry, projectWorldPoint } from "./view.js";

describe("camera/projection screenToWorld", () => {
  const viewport: ViewportSize = { widthPx: 1280, heightPx: 720 };

  it("maps centre and offset pixels accurately in 2D (pitch = 0, bearing = 0)", () => {
    const state = createCameraState({ centerX: 10000, centerY: 20000, zoom: 4, bearingDeg: 0, pitchDeg: 0 });
    const center = screenToWorld(state, viewport, viewport.widthPx / 2, viewport.heightPx / 2);
    expect(center).not.toBeNull();
    expect(center?.x).toBeCloseTo(10000, 5);
    expect(center?.y).toBeCloseTo(20000, 5);

    const ppy = pixelsPerYardForZoom(state.zoom);
    const eastOffsetPx = 100;
    const southOffsetPx = 50;
    const shifted = screenToWorld(
      state,
      viewport,
      viewport.widthPx / 2 + eastOffsetPx,
      viewport.heightPx / 2 + southOffsetPx,
    );
    expect(shifted).not.toBeNull();
    expect(shifted?.x).toBeCloseTo(10000 + eastOffsetPx / ppy, 2);
    expect(shifted?.y).toBeCloseTo(20000 + southOffsetPx / ppy, 2);
  });

  it("round-trips ground points in tilted 2.5D view", () => {
    const state = createCameraState({ centerX: 34000, centerY: 31000, zoom: 6, bearingDeg: 0, pitchDeg: 45 });
    const geometry = computeCameraGeometry(state, viewport);

    const target = vec3(34120, 30910, 0);
    const projected = projectWorldPoint(geometry, target);
    expect(projected).not.toBeNull();
    if (projected === null) {
      return;
    }

    const unprojected = screenToWorld(state, viewport, projected.x, projected.y);
    expect(unprojected).not.toBeNull();
    expect(unprojected?.x).toBeCloseTo(target.x, 5);
    expect(unprojected?.y).toBeCloseTo(target.y, 5);
  });

  it("round-trips ground points with rotated bearing and tilt", () => {
    const state = createCameraState({ centerX: 18500, centerY: 42300, zoom: 5, bearingDeg: 135, pitchDeg: 55 });
    const geometry = computeCameraGeometry(state, viewport);

    const target = vec3(18350, 42480, 0);
    const projected = projectWorldPoint(geometry, target);
    expect(projected).not.toBeNull();
    if (projected === null) {
      return;
    }

    const unprojected = screenToWorld(state, viewport, projected.x, projected.y);
    expect(unprojected).not.toBeNull();
    expect(unprojected?.x).toBeCloseTo(target.x, 5);
    expect(unprojected?.y).toBeCloseTo(target.y, 5);
  });

  it("returns null for rays above the horizon and non-finite screen coordinates", () => {
    const state = createCameraState({ centerX: 34000, centerY: 34000, zoom: 6, bearingDeg: 0, pitchDeg: 60 });
    // Pixel far above the top of the viewport points above the horizon at max tilt (60 deg).
    const aboveHorizon = screenToWorld(state, viewport, viewport.widthPx / 2, -2000);
    expect(aboveHorizon).toBeNull();

    expect(screenToWorld(state, viewport, Number.NaN, 100)).toBeNull();
    expect(screenToWorld(state, viewport, 100, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("throws RangeError for invalid viewport or non-finite camera state", () => {
    const state = createCameraState();
    expect(() => screenToWorld(state, { widthPx: 0, heightPx: 720 }, 10, 10)).toThrow(RangeError);
    expect(() =>
      screenToWorld({ centerX: Number.NaN, centerY: 0, zoom: 0, bearingDeg: 0, pitchDeg: 0 }, viewport, 10, 10),
    ).toThrow(RangeError);
  });
});
