/**
 * Input, style, probe and error types for the route overlay layer (route design part 05 section 2.5 and part 00
 * section 4.1).
 *
 * This module is pure: no WebGPU, DOM or global reads.
 */

/** The eleven leg modes of part 00 Table 4.1 rows M1 to M11, as the engine styles them. */
export type RouteMode =
  | "walk"
  | "swim"
  | "steep"
  | "flight"
  | "boat"
  | "zeppelin"
  | "tram"
  | "elevator"
  | "portal"
  | "crossing"
  | "hearthstone";

/** Every known mode, in Table 4.1 order; the style table is checked against it. */
export const ROUTE_MODES: readonly RouteMode[] = Object.freeze([
  "walk",
  "swim",
  "steep",
  "flight",
  "boat",
  "zeppelin",
  "tram",
  "elevator",
  "portal",
  "crossing",
  "hearthstone",
] as const);

/** How a leg's points were produced (part 04 `LegGeometry`). */
export type RouteGeometry = "path" | "straight" | "points";

/** Drawing geometry kind assigned to each route style. */
export type RouteGeometryKind = "ground" | "swim" | "air" | "lift" | "rings";

/** Stroke pattern of a route style. */
export type RouteLinePattern = "solid" | "dashed" | "wave";

/** Visual style of a route mode or auxiliary segment. */
export interface RouteStyle {
  /** Geometry kind controlling densification, height source and rendering pass. */
  readonly geometryKind: RouteGeometryKind;
  /** Hex colour string of the stroke or ring. */
  readonly colour: string;
  /** Line stroke width in CSS pixels (`0` for ring-only modes). */
  readonly widthPx: number;
  /** Ring diameter in CSS pixels, or `null` when the mode has no ring. */
  readonly ringPx: number | null;
  /** Stroke pattern. */
  readonly pattern: RouteLinePattern;
}

/** One piece of a leg on one map; `points` is packed x, y, z in frame F, bias-corrected z. */
export interface RouteOverlayPiece {
  /** Map identifier in frame F. */
  readonly mapId: number;
  /** Packed `[x0, y0, z0, x1, y1, z1, ...]` coordinates in frame F, yards. */
  readonly points: Float64Array;
}

/** Point index range over a leg's flattened points to emphasise while hovered. */
export interface RouteHighlightRange {
  /** Inclusive start point index. */
  readonly from: number;
  /** Inclusive end point index. */
  readonly to: number;
}

/** One leg as the overlay draws it. `mode` is any string; an unknown one draws generically (part 00 section 4.2). */
export interface RouteOverlayLeg {
  /** Travel mode string; unknown modes render with the generic ground style. */
  readonly mode: string;
  /** Geometry form of the leg's pieces. */
  readonly geometry: RouteGeometry;
  /** Ordered map pieces belonging to this leg. */
  readonly pieces: readonly RouteOverlayPiece[];
  /** Point index ranges (over the leg's flattened points) to emphasise while the leg is hovered; may be empty. */
  readonly highlightRanges: readonly RouteHighlightRange[];
}

/** A stop and its snap outcome, frame F. */
export interface RouteOverlayStop {
  /** Map identifier of the stop in frame F. */
  readonly mapId: number;
  /** User-requested position in frame F; `z` is `null` for 2D clicks. */
  readonly requested: { readonly x: number; readonly y: number; readonly z: number | null };
  /** Snapped navigable position in frame F. */
  readonly snapped: { readonly x: number; readonly y: number; readonly z: number };
  /** True when C5 returned a stub (moved more than 0.5 yd): draw the dashed stub. */
  readonly stub: boolean;
}

/** The selected variant as drawn by the route overlay. */
export interface RouteOverlayInput {
  /** Ordered legs of the route; a leg's index is its step index and pick feature id. */
  readonly legs: readonly RouteOverlayLeg[];
  /** Ordered stops of the route with their snap outcomes. */
  readonly stops: readonly RouteOverlayStop[];
}

/** Decoded sample probe result for inspection and diagnostics. */
export interface RouteProbeSample {
  /** Screen x coordinate in CSS pixels. */
  readonly x: number;
  /** Screen y coordinate in CSS pixels. */
  readonly y: number;
  /** Classified height source of the sample. */
  readonly kind: "terrain" | "structure" | "air";
  /** Placement source kind of the matched surface triangle. */
  readonly sourceKind: "wmo" | "doodad" | "m2" | "none";
  /** Zero-based leg index of the sample. */
  readonly leg: number;
  /** Expected displayed Z in yards. */
  readonly expectedZ: number;
  /** True when the sample is a terrain clamp candidate (`zEngine <= 0`). */
  readonly clamped: boolean;
}

/** Validation error aggregating every problem found in a {@link RouteOverlayInput}. */
export class RouteInputError extends Error {
  /** Every validation problem collected before throwing. */
  readonly problems: readonly string[];

  /**
   * Builds the error with its message formed by joining all problems with `"; "`.
   *
   * @param problems - Every validation problem found, at least one.
   */
  constructor(problems: readonly string[]) {
    super(problems.join("; "));
    this.name = "RouteInputError";
    this.problems = Object.freeze([...problems]);
  }
}
