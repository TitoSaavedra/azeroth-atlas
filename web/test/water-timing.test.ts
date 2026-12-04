import { describe, expect, it } from "vitest";
import {
  animationTimeSeconds,
  clampFps,
  frameIntervalMs,
  shouldRenderFrame,
  WATER_DEFAULT_FPS,
  WATER_MAX_FPS,
  WATER_MIN_FPS,
} from "../src/map/water-timing";

describe("clampFps", () => {
  it("keeps the frame rate between 30 and 60", () => {
    expect(clampFps(10)).toBe(WATER_MIN_FPS);
    expect(clampFps(45)).toBe(45);
    expect(clampFps(120)).toBe(WATER_MAX_FPS);
  });

  it("falls back to the default for a value that is not a number", () => {
    expect(WATER_DEFAULT_FPS).toBe(60);
    expect(clampFps(Number.NaN)).toBe(WATER_DEFAULT_FPS);
    expect(clampFps(Number.POSITIVE_INFINITY)).toBe(WATER_DEFAULT_FPS);
  });
});

describe("frameIntervalMs", () => {
  it("is the time between two frames at the clamped rate", () => {
    expect(frameIntervalMs(60)).toBeCloseTo(1000 / 60, 10);
    expect(frameIntervalMs(30)).toBeCloseTo(1000 / 30, 10);
    expect(frameIntervalMs(1000)).toBeCloseTo(1000 / 60, 10);
  });
});

describe("shouldRenderFrame", () => {
  it("draws the first frame", () => {
    expect(shouldRenderFrame(100, null, 20)).toBe(true);
  });

  it("skips the frames that come before the interval has passed", () => {
    expect(shouldRenderFrame(119, 100, 20)).toBe(false);
  });

  it("draws again once the interval has passed", () => {
    expect(shouldRenderFrame(120, 100, 20)).toBe(true);
    expect(shouldRenderFrame(160, 100, 20)).toBe(true);
  });
});

describe("animationTimeSeconds", () => {
  it("counts seconds since the water started", () => {
    expect(animationTimeSeconds(2500, 500, false)).toBeCloseTo(2, 10);
  });

  it("is frozen at zero with reduced motion, so the water renders one static frame", () => {
    expect(animationTimeSeconds(9000, 500, true)).toBe(0);
  });

  it("never goes negative, even before the origin", () => {
    expect(animationTimeSeconds(100, 500, false)).toBe(0);
  });

  it("scales with the speed multiplier", () => {
    expect(animationTimeSeconds(3000, 1000, false, 2)).toBeCloseTo(4, 10);
  });
});
