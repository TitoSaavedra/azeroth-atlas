import { describe, expect, it } from "vitest";
import {
  LINK_STYLE,
  NO_DATA_STYLE,
  WALK_CLASSES,
  WALK_LEGEND,
  WALK_PATTERN_IDS,
  overlayClassOf,
  type WalkLegendKey,
} from "./walk-classes.js";

const SOLID = WALK_PATTERN_IDS.solid;

describe("WALK_CLASSES", () => {
  const rows: readonly [number, string | null, WalkLegendKey | null, string, number][] = [
    [0, null, null, "transparent", SOLID],
    [1, "fatigue", "fatigue", "#5B3FD1", WALK_PATTERN_IDS.waveHatch],
    [2, "swim", "swim", "#2F80ED", SOLID],
    [3, "walkable", "walkable", "#34C759", SOLID],
    [4, "blocked", "hazard", "#E5484D", SOLID],
    [5, "blocked", "impassable", "#E5484D", WALK_PATTERN_IDS.diagonalHatch],
    [6, "link", "link", "#22D3EE", WALK_PATTERN_IDS.arcDiscs],
    [7, "steep", "steep", "#F2A900", WALK_PATTERN_IDS.hatch45],
    [8, "walkable", "walkable", "#34C759", SOLID],
    [16, "blocked", "tooSteep", "#E5484D", WALK_PATTERN_IDS.crossHatch],
    [17, "hole", "hole", "#A855F7", WALK_PATTERN_IDS.outlineHatch],
    [18, "blocked", "obstructed", "#E5484D", WALK_PATTERN_IDS.dots],
  ];

  it.each(rows)(
    "class %i gives overlay %s, legend %s, colour %s and pattern id %i",
    (id, overlay, legend, colour, pattern) => {
      const row = WALK_CLASSES[id as keyof typeof WALK_CLASSES];
      expect(row.overlay).toBe(overlay);
      expect(row.legend).toBe(legend);
      expect(row.colour).toBe(colour);
      expect(WALK_PATTERN_IDS[row.pattern]).toBe(pattern);
      expect(row.alpha).toBe(id === 0 ? 0 : 0.45);
    },
  );

  it("has exactly the raster classes", () => {
    expect(Object.keys(WALK_CLASSES).map(Number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 16, 17, 18]);
  });
});

describe("overlayClassOf", () => {
  it("maps raster classes to overlay classes, null for void", () => {
    expect(overlayClassOf(0)).toBeNull();
    expect(overlayClassOf(8)).toBe("walkable");
    expect(overlayClassOf(16)).toBe("blocked");
    expect(overlayClassOf(17)).toBe("hole");
  });

  it.each([9, 15, 19, 255, -1, 1.5])("throws RangeError on reserved class %s", (value) => {
    expect(() => overlayClassOf(value)).toThrow(RangeError);
  });
});

describe("WALK_LEGEND and styles", () => {
  it("lists the 11 keys in legend order", () => {
    expect(WALK_LEGEND.map((entry) => entry.key)).toEqual([
      "walkable",
      "swim",
      "fatigue",
      "steep",
      "hazard",
      "impassable",
      "tooSteep",
      "obstructed",
      "hole",
      "link",
      "noData",
    ]);
  });

  it("gives the noData and link styles their design values", () => {
    expect(NO_DATA_STYLE).toEqual({ colour: "#808080", alpha: 0.3, pattern: "noDataHatch" });
    expect(LINK_STYLE).toEqual({ colour: "#22D3EE", alpha: 0.45, pattern: "arcDiscs" });
  });

  it("numbers the patterns by their position in the design list", () => {
    expect(Object.values(WALK_PATTERN_IDS)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
});
