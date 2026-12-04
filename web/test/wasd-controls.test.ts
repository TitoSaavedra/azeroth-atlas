import { describe, expect, it } from "vitest";
import {
  computeWasdPanDelta,
  DEFAULT_WASD_SPEED_PX_PER_SEC,
  isEditableTarget,
  MAX_WASD_DT_SECONDS,
  WASD_BOOST_MULTIPLIER,
} from "../src/map/wasd-controls";

describe("computeWasdPanDelta", () => {
  it("returns zero when no movement keys are held or dt/speed are non-positive", () => {
    expect(computeWasdPanDelta(new Set(), 0.016)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["Space", "KeyQ"]), 0.016)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["KeyW"]), 0)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["KeyW"]), -0.1)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["KeyW"]), Number.NaN)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["KeyW"]), 0.05, 0)).toEqual([0, 0]);
  });

  it("computes cardinal movement along MapLibre screen axes at default speed", () => {
    const dt = 0.1;
    const expected = DEFAULT_WASD_SPEED_PX_PER_SEC * dt;

    expect(computeWasdPanDelta(new Set(["KeyW"]), dt)).toEqual([0, -expected]);
    expect(computeWasdPanDelta(new Set(["KeyS"]), dt)).toEqual([0, expected]);
    expect(computeWasdPanDelta(new Set(["KeyA"]), dt)).toEqual([-expected, 0]);
    expect(computeWasdPanDelta(new Set(["KeyD"]), dt)).toEqual([expected, 0]);
  });

  it("cancels opposing keys while preserving perpendicular axes", () => {
    expect(computeWasdPanDelta(new Set(["KeyW", "KeyS"]), 0.05)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["KeyA", "KeyD"]), 0.05)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["KeyW", "KeyS", "KeyA", "KeyD"]), 0.05)).toEqual([0, 0]);
    expect(computeWasdPanDelta(new Set(["KeyW", "KeyS", "KeyD"]), 0.1, 500)).toEqual([50, 0]);
  });

  it("normalizes diagonal movement by 1 / Math.SQRT2", () => {
    const dt = 0.1;
    const speed = 1000;
    const expected = (speed * dt) / Math.SQRT2;

    const [dx, dy] = computeWasdPanDelta(new Set(["KeyW", "KeyD"]), dt, speed);
    expect(dx).toBeCloseTo(expected, 10);
    expect(dy).toBeCloseTo(-expected, 10);
    expect(Math.hypot(dx, dy)).toBeCloseTo(speed * dt, 10);
  });

  it("doubles pan speed when Shift boost is active", () => {
    const dt = 0.05;
    const [dx, dy] = computeWasdPanDelta(new Set(["KeyA"]), dt, 650, true);
    expect(dx).toBeCloseTo(-650 * WASD_BOOST_MULTIPLIER * dt, 10);
    expect(dy).toBe(0);
  });

  it("clamps dtSeconds to MAX_WASD_DT_SECONDS so tab switches do not jump", () => {
    const capped = computeWasdPanDelta(new Set(["KeyS"]), MAX_WASD_DT_SECONDS, 650);
    const largeDt = computeWasdPanDelta(new Set(["KeyS"]), 4.5, 650);
    expect(largeDt).toEqual(capped);
    expect(largeDt).toEqual([0, 650 * MAX_WASD_DT_SECONDS]);
  });
});

describe("isEditableTarget", () => {
  it("returns false for null and non-editable targets", () => {
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: false } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: "CANVAS" } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({} as EventTarget)).toBe(false);
  });

  it("returns true for INPUT, TEXTAREA, SELECT, and contentEditable elements", () => {
    expect(isEditableTarget({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "textarea" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "SELECT" } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
  });
});
