import { describe, expect, it } from "vitest";
import {
  summarizeFlush,
  type FlushPickInput,
  type FlushProbeSampleInput,
  type FlushSamplePick,
  type RouteFlushReport,
  type RouteFlushRow,
} from "./route-flush";

/**
 * Builds one synthetic probe sample with sensible defaults.
 *
 * @param overrides - Fields overriding the defaults.
 * @returns Probe sample input.
 */
function makeSample(overrides: Partial<FlushProbeSampleInput> = {}): FlushProbeSampleInput {
  return {
    x: overrides.x ?? 100,
    y: overrides.y ?? 200,
    kind: overrides.kind ?? "terrain",
    sourceKind: overrides.sourceKind ?? "none",
    leg: overrides.leg ?? 0,
    expectedZ: overrides.expectedZ ?? 10,
    clamped: overrides.clamped ?? false,
  };
}

/**
 * Builds one synthetic pick result with a 3D surface point.
 *
 * @param layerId - Picked layer identifier.
 * @param displayedZ - Picked surface displayed Z in yards.
 * @param x - Engine-plane X in yards.
 * @param y - Engine-plane Y in yards.
 * @returns Pick input.
 */
function makePick(layerId: string, displayedZ: number, x = 1000, y = 2000): FlushPickInput {
  return {
    layerId,
    worldX: x,
    worldY: y,
    surface: { x, y, displayedZ },
  };
}

/**
 * Builds a pick pair separated by `yardsPerPixel` horizontally on the engine plane.
 *
 * @param layerId - Picked layer identifier.
 * @param displayedZ - Picked surface displayed Z in yards.
 * @param yardsPerPixel - Horizontal spacing between center and right picks.
 * @returns Pick pair.
 */
function makePair(layerId: string, displayedZ: number, yardsPerPixel = 0): FlushSamplePick {
  return {
    center: makePick(layerId, displayedZ, 1000, 2000),
    right: yardsPerPixel > 0 ? makePick(layerId, displayedZ, 1000 + yardsPerPixel, 2000) : null,
  };
}

describe("summarizeFlush", () => {
  it("returns zero counts and exact RouteFlushReport and RouteFlushRow key sets on empty input", () => {
    const report: RouteFlushReport = summarizeFlush([], [], 0);
    expect(Object.keys(report).sort()).toEqual([
      "air",
      "detail",
      "samples",
      "skipped",
      "structure",
      "terrain",
      "terrainClamped",
    ]);

    const expectedRowKeys = ["count", "excessMaxYd", "excessP50Yd", "excessP95Yd", "gapMaxYd", "gapP50Yd", "gapP95Yd"];
    const zeroRow: RouteFlushRow = {
      count: 0,
      gapP50Yd: 0,
      gapP95Yd: 0,
      gapMaxYd: 0,
      excessP50Yd: 0,
      excessP95Yd: 0,
      excessMaxYd: 0,
    };

    for (const row of [report.terrain, report.terrainClamped, report.structure, report.detail]) {
      expect(Object.keys(row).sort()).toEqual(expectedRowKeys);
      expect(row).toEqual(zeroRow);
    }
    expect(report.skipped).toBe(0);
    expect(report.air).toBe(0);
    expect(report.samples).toEqual([]);
  });

  it("assigns every kind, sourceKind, clamped flag and picked layer to the documented row", () => {
    const samples: FlushProbeSampleInput[] = [
      makeSample({ leg: 0, kind: "terrain", sourceKind: "none", clamped: false, expectedZ: 10.2 }),
      makeSample({ leg: 0, kind: "terrain", sourceKind: "none", clamped: true, expectedZ: 10.6 }),
      makeSample({ leg: 1, kind: "structure", sourceKind: "wmo", expectedZ: 20.5 }),
      makeSample({ leg: 1, kind: "structure", sourceKind: "wmo", expectedZ: 20.4 }),
      makeSample({ leg: 2, kind: "structure", sourceKind: "m2", expectedZ: 30.8 }),
      makeSample({ leg: 2, kind: "structure", sourceKind: "m2", expectedZ: 30.3 }),
      makeSample({ leg: 3, kind: "structure", sourceKind: "doodad", expectedZ: 40.7 }),
      makeSample({ leg: 3, kind: "structure", sourceKind: "doodad", expectedZ: 40.9 }),
      makeSample({ leg: 4, kind: "air", sourceKind: "none", expectedZ: 100 }),
      makeSample({ leg: 5, kind: "terrain", sourceKind: "none", expectedZ: 10 }),
      makeSample({ leg: 5, kind: "terrain", sourceKind: "none", expectedZ: 10 }),
      makeSample({ leg: 5, kind: "terrain", sourceKind: "none", expectedZ: 10 }),
    ];

    const picks: (FlushSamplePick | null)[] = [
      makePair("terrain", 10.0),
      makePair("terrain", 10.0),
      makePair("buildings", 20.0),
      makePair("terrain", 20.0),
      makePair("buildings", 30.0),
      makePair("terrain", 30.0),
      makePair("buildings", 40.0),
      makePair("terrain", 40.0),
      makePair("terrain", 50.0),
      makePair("icons", 10.0),
      { center: null, right: null },
      { center: { layerId: "terrain", worldX: 10, worldY: 20, surface: null }, right: null },
    ];

    const report = summarizeFlush(samples, picks, 0);

    // Terrain row holds both clamped and unclamped terrain samples; terrainClamped holds only the clamped one.
    expect(report.terrain.count).toBe(2);
    expect(report.terrainClamped.count).toBe(1);
    expect(report.terrainClamped.gapMaxYd).toBeCloseTo(0.6, 6);

    // Structure row holds wmo (any surface layer) and m2 picking buildings.
    expect(report.structure.count).toBe(3);

    // Detail row holds m2 picking terrain and all doodad samples.
    expect(report.detail.count).toBe(3);

    expect(report.air).toBe(1);
    expect(report.skipped).toBe(3);
    expect(report.samples).toHaveLength(samples.length);

    expect(report.samples[8]).toEqual({
      leg: 4,
      index: 8,
      kind: "air",
      sourceKind: "none",
      clamped: false,
      pickedLayer: null,
      gapYd: null,
      excessYd: null,
    });
    expect(report.samples[9]?.pickedLayer).toBe("icons");
    expect(report.samples[9]?.gapYd).toBeNull();
    expect(report.samples[10]?.pickedLayer).toBeNull();
    expect(report.samples[11]?.pickedLayer).toBe("terrain");
    expect(report.samples[11]?.gapYd).toBeNull();
  });

  it("applies pixel slack at pitch 0 (S = 0) and pitch 55 deg with excess = max(0, gap - slack)", () => {
    const samples = [makeSample({ expectedZ: 12.0 }), makeSample({ expectedZ: 10.2 }), makeSample({ expectedZ: 9.5 })];
    const picks = [makePair("terrain", 10.0, 2.0), makePair("terrain", 10.0, 2.0), makePair("terrain", 10.0, 2.0)];

    // At pitch 0, S = 0 so slack = 0 and excess = max(0, gap).
    const flat = summarizeFlush(samples, picks, 0);
    expect(flat.samples[0]?.gapYd).toBeCloseTo(2.0, 6);
    expect(flat.samples[0]?.excessYd).toBeCloseTo(2.0, 6);
    expect(flat.samples[1]?.excessYd).toBeCloseTo(0.2, 6);
    expect(flat.samples[2]?.gapYd).toBeCloseTo(-0.5, 6);
    expect(flat.samples[2]?.excessYd).toBe(0);

    // At pitch 55 deg, S = 55 / 60 and slack = 0.5 * 2.0 * tan(50 deg) * (55 / 60).
    const expectedSlack = 0.5 * 2.0 * Math.tan((50 * Math.PI) / 180) * (55 / 60);
    const tilted = summarizeFlush(samples, picks, 55);
    expect(tilted.samples[0]?.gapYd).toBeCloseTo(2.0, 6);
    expect(tilted.samples[0]?.excessYd).toBeCloseTo(Math.max(0, 2.0 - expectedSlack), 6);
    expect(tilted.samples[1]?.excessYd).toBe(0);
    expect(tilted.samples[2]?.excessYd).toBe(0);
  });

  it("computes p50, p95 and max accurately on known vectors", () => {
    const values = [0.01, 0.02, 0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1, 0.5];
    const samples = values.map((gap, index) => makeSample({ leg: index, expectedZ: 100 + gap }));
    const picks = values.map(() => makePair("terrain", 100, 0));

    const report = summarizeFlush(samples, picks, 0);
    expect(report.terrain.count).toBe(11);
    expect(report.terrain.gapP50Yd).toBeCloseTo(0.06, 6);
    // rank = 0.95 * 10 = 9.5 -> midpoint between index 9 (0.10) and index 10 (0.50) = 0.30.
    expect(report.terrain.gapP95Yd).toBeCloseTo(0.3, 6);
    expect(report.terrain.gapMaxYd).toBeCloseTo(0.5, 6);
    expect(report.terrain.excessP50Yd).toBeCloseTo(0.06, 6);
    expect(report.terrain.excessP95Yd).toBeCloseTo(0.3, 6);
    expect(report.terrain.excessMaxYd).toBeCloseTo(0.5, 6);
  });

  it("rejects non-finite pitch values with RangeError", () => {
    expect(() => summarizeFlush([], [], Number.NaN)).toThrow(RangeError);
    expect(() => summarizeFlush([], [], Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
