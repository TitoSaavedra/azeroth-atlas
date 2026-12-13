import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COMPENSATION,
  MEGA_WMO_EXTENT_YARDS,
  MIN_BUILDING_Z_YARDS,
  bakedStructureHeight,
  displayedZ,
  type PlacementHeightInputs,
  type StructureSourceKind,
} from "./display-height.js";
import { TERRAIN_EXAGGERATION } from "./terrain-grid.js";

interface VectorCase {
  readonly name: string;
  readonly kind: StructureSourceKind;
  readonly z: number;
  readonly positionZ: number;
  readonly boundsMaxZ: number | null;
  readonly extentYd: number | null;
  readonly baseline: number;
  readonly expectedB: number;
}

const vectors = JSON.parse(readFileSync(new URL("./__fixtures__/display-height-v1.json", import.meta.url), "utf8")) as {
  version: number;
  cases: VectorCase[];
};

/**
 * Builds the placement inputs of a vector case.
 *
 * @param c - Vector case.
 * @returns The placement inputs, `null` read as NaN.
 */
function inputsOf(c: VectorCase): PlacementHeightInputs {
  return {
    kind: c.kind,
    positionZ: c.positionZ,
    boundsMaxZ: c.boundsMaxZ ?? Number.NaN,
    extentYd: c.extentYd ?? Number.NaN,
  };
}

const wmo: PlacementHeightInputs = { kind: "wmo", positionZ: 20, boundsMaxZ: 60, extentYd: 100 };

describe("bakedStructureHeight vectors", () => {
  it("has the vector file at version 1 with at least 10 cases", () => {
    expect(vectors.version).toBe(1);
    expect(vectors.cases.length).toBeGreaterThanOrEqual(10);
  });

  it("holds a case for each branch of the rule", () => {
    const names = vectors.cases.map((c) => c.name);
    const has = (word: string): boolean => names.some((n) => n.includes(word));
    for (const word of [
      "above the anchor",
      "below the anchor",
      "basin rebase",
      "clamp at minus ten",
      "mega wmo above ground",
      "mega wmo basin with rebase",
      "mega wmo basin without rebase",
      "m2",
      "doodad of a mega parent",
      "baseline 200",
    ]) {
      expect(has(word), word).toBe(true);
    }
    expect(vectors.cases.some((c) => c.baseline === 0)).toBe(true);
  });

  it("holds inputs that reach each branch, whatever the case names say", () => {
    const isMega = (c: VectorCase): boolean => c.kind !== "m2" && (c.extentYd ?? Number.NaN) >= MEGA_WMO_EXTENT_YARDS;
    const rebases = (c: VectorCase): boolean => c.positionZ - c.baseline < 0;
    const boundsBelow = (c: VectorCase): boolean => (c.boundsMaxZ ?? Number.NaN) - c.baseline < 0;
    const isPlain = (c: VectorCase): boolean => c.kind !== "m2" && !isMega(c);
    const rebasedZ = (c: VectorCase): number => c.z - c.baseline + Math.max(0, -(c.positionZ - c.baseline));
    const branches: Record<string, (c: VectorCase) => boolean> = {
      "non-mega above anchor": (c) =>
        isPlain(c) && c.positionZ - c.baseline >= 0 && c.z - c.baseline > c.positionZ - c.baseline,
      "non-mega below anchor": (c) =>
        isPlain(c) && c.positionZ - c.baseline >= 0 && c.z - c.baseline <= c.positionZ - c.baseline,
      "non-mega clamp": (c) => isPlain(c) && rebasedZ(c) < MIN_BUILDING_Z_YARDS,
      "non-mega basin rebase": (c) => c.kind !== "m2" && !isMega(c) && rebases(c),
      "mega wmo basin with rebase": (c) => c.kind === "wmo" && isMega(c) && boundsBelow(c) && rebases(c),
      "mega wmo basin without rebase": (c) => c.kind === "wmo" && isMega(c) && rebases(c) && !boundsBelow(c),
      "mega wmo above ground": (c) => c.kind === "wmo" && isMega(c) && !boundsBelow(c),
      m2: (c) => c.kind === "m2",
      "doodad of a mega parent": (c) => c.kind === "doodad" && isMega(c),
      "doodad of a non-mega parent": (c) => c.kind === "doodad" && !isMega(c),
      "non-zero baseline": (c) => c.baseline !== 0,
    };
    for (const [branch, reaches] of Object.entries(branches)) {
      expect(vectors.cases.some(reaches), branch).toBe(true);
    }
  });

  it.each(vectors.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const b = bakedStructureHeight(c.z, inputsOf(c), c.baseline);
    expect(Math.abs(b - c.expectedB)).toBeLessThan(1e-5);
  });

  it("keeps the documented constants", () => {
    expect(MIN_BUILDING_Z_YARDS).toBe(-10);
    expect(COMPENSATION).toBe(0.55);
    expect(MEGA_WMO_EXTENT_YARDS).toBe(250);
  });
});

describe("bakedStructureHeight errors", () => {
  it.each([
    ["z", () => bakedStructureHeight(Number.NaN, wmo, 0)],
    ["positionZ", () => bakedStructureHeight(1, { ...wmo, positionZ: Number.POSITIVE_INFINITY }, 0)],
    ["baseline", () => bakedStructureHeight(1, wmo, Number.NaN)],
    ["wmo extentYd", () => bakedStructureHeight(1, { ...wmo, extentYd: Number.NaN }, 0)],
  ])("throws RangeError for a non-finite %s", (_name, call) => {
    expect(call).toThrow(RangeError);
  });

  it("accepts an m2 row with absent bounds and extent", () => {
    const m2: PlacementHeightInputs = {
      kind: "m2",
      positionZ: 20,
      boundsMaxZ: Number.NaN,
      extentYd: Number.NaN,
    };
    expect(bakedStructureHeight(25.5, m2, 0)).toBeCloseTo(30, 9);
  });
});

describe("displayedZ", () => {
  it("is 0 at pitch 0 and at 0.01 degrees", () => {
    expect(displayedZ(40, 0)).toBe(0);
    expect(displayedZ(40, 0.01)).toBe(0);
    expect(displayedZ(40, -5)).toBe(0);
  });

  it("is 0.55 * B at 60 degrees and above", () => {
    expect(displayedZ(40, 60)).toBeCloseTo(TERRAIN_EXAGGERATION * 40, 12);
    expect(displayedZ(40, 90)).toBeCloseTo(0.55 * 40, 12);
  });

  it("scales linearly with the tilt in between", () => {
    expect(displayedZ(10, 30)).toBeCloseTo(0.55 * 0.5 * 10, 12);
  });

  it("throws RangeError for non-finite input", () => {
    expect(() => displayedZ(Number.NaN, 30)).toThrow(RangeError);
    expect(() => displayedZ(1, Number.NaN)).toThrow(RangeError);
  });
});
