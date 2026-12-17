/**
 * Class table of the walkability overlay (route design part 05 section 6.2): which overlay class, legend key, colour,
 * alpha and pattern each `WWLK` raster class draws with.
 *
 * This module is pure: no WebGPU, DOM or global reads.
 */

import type { WwlkRasterClass } from "../formats/wwlk.js";

/** Overlay class a raster class belongs to. */
export type WalkOverlayClass = "walkable" | "swim" | "fatigue" | "steep" | "blocked" | "hole" | "link" | "noData";

/** Legend keys, in legend order; the shell keys `options.walkability.legend.<key>` match them. */
export type WalkLegendKey =
  | "walkable"
  | "swim"
  | "fatigue"
  | "steep"
  | "hazard"
  | "impassable"
  | "tooSteep"
  | "obstructed"
  | "hole"
  | "link"
  | "noData";

/**
 * Numeric id of each pattern: its position in the design's list of patterns, from 0. `walkability-layer` puts the id
 * in its 32-entry lookup.
 */
export const WALK_PATTERN_IDS = {
  solid: 0,
  waveHatch: 1,
  hatch45: 2,
  diagonalHatch: 3,
  crossHatch: 4,
  dots: 5,
  outlineHatch: 6,
  arcDiscs: 7,
  noDataHatch: 8,
} as const;

/** Name of a fill pattern. */
export type WalkPattern = keyof typeof WALK_PATTERN_IDS;

/** Colour, alpha and pattern of one drawn style. */
export interface WalkStyle {
  /** CSS colour, `#RRGGBB` or `transparent`. */
  readonly colour: string;
  /** Opacity, 0 to 1. */
  readonly alpha: number;
  /** Fill pattern. */
  readonly pattern: WalkPattern;
}

/** One row of the class table. */
export interface WalkClassEntry extends WalkStyle {
  /** Overlay class, or `null` when the class is never drawn. */
  readonly overlay: WalkOverlayClass | null;
  /** Legend key, or `null` when the class has none. */
  readonly legend: WalkLegendKey | null;
}

/** Alpha of every drawn colour but `noData`. */
const ALPHA = 0.45;

const GROUND_COLOUR = "#34C759";
const BLOCKED_COLOUR = "#E5484D";
const LINK_COLOUR = "#22D3EE";

/**
 * Builds one table row.
 *
 * @param overlay - Overlay class.
 * @param legend - Legend key.
 * @param colour - Colour.
 * @param pattern - Pattern.
 * @returns The row, alpha 0.45.
 */
function entry(overlay: WalkOverlayClass, legend: WalkLegendKey, colour: string, pattern: WalkPattern): WalkClassEntry {
  return { overlay, legend, colour, alpha: ALPHA, pattern };
}

/**
 * Style of each raster class (areas 1 to 8 of part 00 Table 3.1, and 16, 17, 18). Exhaustive over
 * {@link WwlkRasterClass}.
 */
export const WALK_CLASSES = {
  0: { overlay: null, legend: null, colour: "transparent", alpha: 0, pattern: "solid" },
  1: entry("fatigue", "fatigue", "#5B3FD1", "waveHatch"),
  2: entry("swim", "swim", "#2F80ED", "solid"),
  3: entry("walkable", "walkable", GROUND_COLOUR, "solid"),
  4: entry("blocked", "hazard", BLOCKED_COLOUR, "solid"),
  5: entry("blocked", "impassable", BLOCKED_COLOUR, "diagonalHatch"),
  6: entry("link", "link", LINK_COLOUR, "arcDiscs"),
  7: entry("steep", "steep", "#F2A900", "hatch45"),
  8: entry("walkable", "walkable", GROUND_COLOUR, "solid"),
  16: entry("blocked", "tooSteep", BLOCKED_COLOUR, "crossHatch"),
  17: entry("hole", "hole", "#A855F7", "outlineHatch"),
  18: entry("blocked", "obstructed", BLOCKED_COLOUR, "dots"),
} as const satisfies Readonly<Record<WwlkRasterClass, WalkClassEntry>>;

/** A placed cell with no file (204, `failed`, `pending`, unreadable). */
export const NO_DATA_STYLE: WalkStyle = { colour: "#808080", alpha: 0.3, pattern: "noDataHatch" };

/** Off-mesh links. The arc width and the end discs belong to the walkability layer. */
export const LINK_STYLE: WalkStyle = { colour: LINK_COLOUR, alpha: ALPHA, pattern: "arcDiscs" };

/** One legend entry. */
export interface WalkLegendEntry {
  /** Legend key. */
  readonly key: WalkLegendKey;
  /** Colour. */
  readonly colour: string;
  /** Pattern. */
  readonly pattern: WalkPattern;
}

/** The legend, in display order. */
export const WALK_LEGEND: readonly WalkLegendEntry[] = [
  { key: "walkable", colour: GROUND_COLOUR, pattern: "solid" },
  { key: "swim", colour: "#2F80ED", pattern: "solid" },
  { key: "fatigue", colour: "#5B3FD1", pattern: "waveHatch" },
  { key: "steep", colour: "#F2A900", pattern: "hatch45" },
  { key: "hazard", colour: BLOCKED_COLOUR, pattern: "solid" },
  { key: "impassable", colour: BLOCKED_COLOUR, pattern: "diagonalHatch" },
  { key: "tooSteep", colour: BLOCKED_COLOUR, pattern: "crossHatch" },
  { key: "obstructed", colour: BLOCKED_COLOUR, pattern: "dots" },
  { key: "hole", colour: "#A855F7", pattern: "outlineHatch" },
  { key: "link", colour: LINK_COLOUR, pattern: "arcDiscs" },
  { key: "noData", colour: NO_DATA_STYLE.colour, pattern: NO_DATA_STYLE.pattern },
];

/**
 * Overlay class of a raster class.
 *
 * @param rasterClass - A `WWLK` raster class (0 to 8, 16, 17, 18).
 * @returns The overlay class, or `null` for class 0 (never drawn).
 * @throws {RangeError} When the value is not a raster class (reserved).
 */
export function overlayClassOf(rasterClass: number): WalkOverlayClass | null {
  if (!Object.hasOwn(WALK_CLASSES, rasterClass)) {
    throw new RangeError(`reserved raster class ${String(rasterClass)}`);
  }
  const row: WalkClassEntry = WALK_CLASSES[rasterClass as WwlkRasterClass];
  return row.overlay;
}
