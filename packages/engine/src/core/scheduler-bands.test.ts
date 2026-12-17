import { describe, expect, it } from "vitest";
import { PRIORITY_BAND_DEM, PRIORITY_BAND_ROUTE, PRIORITY_BAND_WALKABILITY, schedulerPriority } from "./scheduler.js";

describe("overlay priority bands", () => {
  it("places the route and walkability bands at 6M and 7M", () => {
    expect(PRIORITY_BAND_ROUTE).toBe(6_000_000);
    expect(PRIORITY_BAND_WALKABILITY).toBe(7_000_000);
  });

  it.each([
    ["route", PRIORITY_BAND_ROUTE],
    ["walkability", PRIORITY_BAND_WALKABILITY],
  ])("keeps every %s priority inside its band and below imagery and dem work", (_name, band) => {
    for (const local of [0, 999_999]) {
      const priority = schedulerPriority(band, local);
      expect(priority).toBeGreaterThanOrEqual(band);
      expect(priority).toBeLessThanOrEqual(band + 999_999);
      expect(priority).toBeGreaterThan(PRIORITY_BAND_DEM + 999_999);
    }
  });

  it("clamps out-of-range local priorities into the band", () => {
    expect(schedulerPriority(PRIORITY_BAND_ROUTE, -5)).toBe(PRIORITY_BAND_ROUTE);
    expect(schedulerPriority(PRIORITY_BAND_WALKABILITY, 5_000_000)).toBe(PRIORITY_BAND_WALKABILITY + 999_999);
    expect(schedulerPriority(PRIORITY_BAND_WALKABILITY, Number.NaN)).toBe(PRIORITY_BAND_WALKABILITY + 999_999);
  });
});
