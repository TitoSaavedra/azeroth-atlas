import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ROUTE_BENCH_CELLS,
  buildBenchWalkIndex,
  evaluateRouteGates,
  flattenRouteFlush,
  parseArgs,
  patchWwlkAddressing,
} from "./bench.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WWLK_FIXTURE_PATH = resolve(
  HERE,
  "..",
  "..",
  "..",
  "crates",
  "bakers",
  "tests",
  "fixtures",
  "wwlk",
  "synthetic-v1.wwlk",
);
const WWLK_FIXTURE = new Uint8Array(readFileSync(WWLK_FIXTURE_PATH));

/**
 * Builds a complete passing synthetic bench result for `evaluateRouteGates`.
 *
 * @returns Synthetic passing result object.
 */
function makePassingRouteResult() {
  return {
    route: {
      readyMs: 1200,
      maxRafCpuMs: 4.5,
      counters: {
        "route.legs": 9,
        "route.structureWithoutPlacement": 0,
        "route.unknownModes": 0,
      },
    },
    walkability: {
      counters: {
        "walkability.thrash": 0,
        "walkability.evictedWhileDesired": 0,
        "walkability.arenaWaits": 0,
      },
    },
    routeIdle: {
      windows: [
        { name: "routeOnly", seconds: 5, rafFrames: 0, gpuSubmits: 0 },
        { name: "routeAndWalkability", seconds: 5, rafFrames: 0, gpuSubmits: 0 },
        { name: "walkabilityOffPanelClosed", seconds: 5, rafFrames: 0, gpuSubmits: 0 },
      ],
    },
    routeFlush: {
      terrainExcessP95Yd: 0.02,
      structureExcessP95Yd: 0.08,
    },
    lazyClearWarnings: [],
    routePersistence: {
      panelOpen: true,
      counters: {
        "route.legs": 9,
      },
    },
  };
}

describe("patchWwlkAddressing", () => {
  it("writes only bytes 8..17 on a copy and leaves all other bytes equal to the golden fixture", () => {
    const before = new Uint8Array(WWLK_FIXTURE);
    const patched = patchWwlkAddressing(WWLK_FIXTURE, {
      mapId: 0,
      ax: 41,
      ay: 42,
      wx: 97,
      wy: 74,
    });

    expect(patched).not.toBe(WWLK_FIXTURE);
    expect(WWLK_FIXTURE).toEqual(before);
    expect(patched.byteLength).toBe(WWLK_FIXTURE.byteLength);

    const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);
    expect(view.getUint32(8, true)).toBe(0);
    expect(view.getUint8(12)).toBe(41);
    expect(view.getUint8(13)).toBe(42);
    expect(view.getUint16(14, true)).toBe(97);
    expect(view.getUint16(16, true)).toBe(74);

    for (let i = 0; i < patched.byteLength; i += 1) {
      if (i >= 8 && i <= 17) {
        continue;
      }
      expect(patched[i]).toBe(WWLK_FIXTURE[i]);
    }
  });

  it("throws RangeError on short buffer, wrong magic, or out-of-range addressing fields", () => {
    const valid = { mapId: 0, ax: 40, ay: 40, wx: 96, wy: 72 };
    expect(() => patchWwlkAddressing(new Uint8Array(63), valid)).toThrow(RangeError);
    expect(() => patchWwlkAddressing(/** @type {any} */ (null), valid)).toThrow(RangeError);

    const badMagic = new Uint8Array(WWLK_FIXTURE);
    badMagic[0] = 0x58;
    expect(() => patchWwlkAddressing(badMagic, valid)).toThrow(RangeError);

    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, mapId: -1 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, mapId: 0x1_0000_0000 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, mapId: 1.5 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, ax: -1 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, ax: 256 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, ay: 256 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, wx: -1 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, wx: 0x10000 })).toThrow(RangeError);
    expect(() => patchWwlkAddressing(WWLK_FIXTURE, { ...valid, wy: 0x10000 })).toThrow(RangeError);
  });
});

describe("buildBenchWalkIndex", () => {
  it("lists 9 cells sorted by (wy, wx) with sha256 of patched bytes and {wx}_{wy}-{hex16}.wwlk file names", () => {
    const reversed = [...ROUTE_BENCH_CELLS].reverse();
    const { index, files } = buildBenchWalkIndex(0, reversed, WWLK_FIXTURE);

    expect(index.version).toBe(1);
    expect(index.format).toBe("wwlk");
    expect(index.mapId).toBe(0);
    expect(index.cells).toHaveLength(9);
    expect(files.size).toBe(9);

    for (let i = 0; i < index.cells.length; i += 1) {
      const cell = index.cells[i];
      if (i > 0) {
        const prev = index.cells[i - 1];
        expect(cell.wy > prev.wy || (cell.wy === prev.wy && cell.wx > prev.wx)).toBe(true);
      }
      const patched = files.get(cell.file);
      expect(patched).toBeInstanceOf(Uint8Array);
      const expectedSha = createHash("sha256").update(patched).digest("hex");
      expect(cell.sha256).toBe(expectedSha);
      expect(cell.file).toBe(`${String(cell.wx)}_${String(cell.wy)}-${expectedSha.slice(0, 16)}.wwlk`);
      expect(cell.bytes).toBe(patched.byteLength);
      expect(cell.status).toBe("baked");
    }
  });

  it("throws RangeError on invalid mapId or non-array cells", () => {
    expect(() => buildBenchWalkIndex(-1, ROUTE_BENCH_CELLS, WWLK_FIXTURE)).toThrow(RangeError);
    expect(() => buildBenchWalkIndex(0, /** @type {any} */ (null), WWLK_FIXTURE)).toThrow(RangeError);
  });
});

describe("flattenRouteFlush", () => {
  it("flattens RouteFlushReport rows into routeFlush.<row><Stat>, skipped and air keys", () => {
    const row = (n) => ({
      count: n,
      gapP50Yd: n * 0.1,
      gapP95Yd: n * 0.2,
      gapMaxYd: n * 0.3,
      excessP50Yd: n * 0.01,
      excessP95Yd: n * 0.02,
      excessMaxYd: n * 0.03,
    });
    const flat = flattenRouteFlush({
      terrain: row(10),
      terrainClamped: row(2),
      structure: row(3),
      detail: row(4),
      skipped: 1,
      air: 5,
      samples: [],
    });
    expect(flat.terrainCount).toBe(10);
    expect(flat.terrainExcessP95Yd).toBeCloseTo(0.2, 6);
    expect(flat.terrainClampedCount).toBe(2);
    expect(flat.structureExcessP95Yd).toBeCloseTo(0.06, 6);
    expect(flat.detailGapMaxYd).toBeCloseTo(1.2, 6);
    expect(flat.skipped).toBe(1);
    expect(flat.air).toBe(5);
  });

  it("returns null on a nullish report and keeps missing fields null so route.terrainFlush fails", () => {
    expect(flattenRouteFlush(null)).toBeNull();
    expect(flattenRouteFlush(undefined)).toBeNull();

    const partial = flattenRouteFlush({});
    expect(partial).not.toBeNull();
    expect(partial.terrainExcessP95Yd).toBeNull();

    const missingResult = makePassingRouteResult();
    missingResult.routeFlush = flattenRouteFlush(null);
    const missingChecks = evaluateRouteGates(missingResult);
    expect(missingChecks.filter((c) => !c.passed).map((c) => c.name)).toEqual(["route.terrainFlush"]);

    const partialResult = makePassingRouteResult();
    partialResult.routeFlush = partial;
    const partialChecks = evaluateRouteGates(partialResult);
    expect(partialChecks.filter((c) => !c.passed).map((c) => c.name)).toEqual(["route.terrainFlush"]);
  });
});

describe("evaluateRouteGates", () => {
  it("passes all 9 gates on a valid synthetic result", () => {
    const checks = evaluateRouteGates(makePassingRouteResult());
    expect(checks).toHaveLength(9);
    expect(checks.every((check) => check.passed)).toBe(true);
  });

  it.each([
    [
      "route.drawn (missing counter)",
      "route.drawn",
      (r) => {
        delete r.route.counters["route.legs"];
      },
    ],
    [
      "walkability.residency (missing thrash counter)",
      "walkability.residency",
      (r) => {
        delete r.walkability.counters["walkability.thrash"];
      },
    ],
    [
      "route.idle (non-zero GPU submit in one idle window)",
      "route.idle",
      (r) => {
        r.routeIdle.windows[1].gpuSubmits = 1;
      },
    ],
    [
      "route.terrainFlush (excess p95 above 0.05 yd)",
      "route.terrainFlush",
      (r) => {
        r.routeFlush.terrainExcessP95Yd = 0.06;
      },
    ],
    [
      "route.placementCoverage (structureWithoutPlacement > 0)",
      "route.placementCoverage",
      (r) => {
        r.route.counters["route.structureWithoutPlacement"] = 1;
      },
    ],
    [
      "route.unknownModes (unknownModes > 0)",
      "route.unknownModes",
      (r) => {
        r.route.counters["route.unknownModes"] = 1;
      },
    ],
    [
      "startup.lazyClearWarnings (1 warning)",
      "startup.lazyClearWarnings",
      (r) => {
        r.lazyClearWarnings.push("Dawn lazy-clear");
      },
    ],
    [
      "route.mainThread (rAF task over 8 ms)",
      "route.mainThread",
      (r) => {
        r.route.maxRafCpuMs = 8.1;
      },
    ],
    [
      "route.persistence (panel closed after reload)",
      "route.persistence",
      (r) => {
        r.routePersistence.panelOpen = false;
      },
    ],
  ])("fails only %s when that single gate regresses", (_label, expectedFailedName, mutate) => {
    const candidate = makePassingRouteResult();
    mutate(candidate);
    const checks = evaluateRouteGates(candidate);
    const failed = checks.filter((check) => !check.passed).map((check) => check.name);
    expect(failed).toEqual([expectedFailedName]);
  });
});

describe("parseArgs --probe", () => {
  it("parses --probe drape and --probe pick-depth and rejects unknown probe names", () => {
    expect(parseArgs(["--probe", "drape"]).probe).toBe("drape");
    expect(parseArgs(["--probe", "pick-depth"]).probe).toBe("pick-depth");
    expect(() => parseArgs(["--probe", "invalid"])).toThrow("--probe requires 'drape' or 'pick-depth'");
  });
});
