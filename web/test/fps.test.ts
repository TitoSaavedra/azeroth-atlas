import { describe, expect, it } from "vitest";
import { computeFps, fpsTone } from "../src/components/fps";

describe("computeFps", () => {
  it("computes rounded integer FPS for valid windows", () => {
    expect(computeFps(30, 500)).toBe(60);
    expect(computeFps(15, 500)).toBe(30);
    expect(computeFps(29, 505)).toBe(57);
    expect(computeFps(0, 500)).toBe(0);
  });

  it("returns null for non-positive elapsed time or invalid inputs", () => {
    expect(computeFps(10, 0)).toBeNull();
    expect(computeFps(10, -100)).toBeNull();
    expect(computeFps(-1, 500)).toBeNull();
    expect(computeFps(Number.NaN, 500)).toBeNull();
    expect(computeFps(10, Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("fpsTone", () => {
  it("maps thresholds to good, warn, and low", () => {
    expect(fpsTone(60)).toBe("good");
    expect(fpsTone(45)).toBe("good");
    expect(fpsTone(44)).toBe("warn");
    expect(fpsTone(25)).toBe("warn");
    expect(fpsTone(24)).toBe("low");
    expect(fpsTone(0)).toBe("low");
  });
});
