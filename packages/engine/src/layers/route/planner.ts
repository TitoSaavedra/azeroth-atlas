/**
 * Pure route overlay planner: input validation, frame F conversion, densification, sample cap, terminal blend,
 * transfer-arc height helpers, binary sample/segment packing, leg bounds and hover/selection emphasis tweens
 * (route design part 05 sections 2.4, 4.3, 4.4, 4.6).
 *
 * This module is pure: no WebGPU, DOM or global reads.
 */

import {
  TILE_YD,
  clientToEnginePlane,
  clientZToEngineZ,
  type EnginePlanePoint,
  type MapFrameTable,
} from "../../tiles/client-frame.js";
import { worldYardsToCell } from "../../tiles/world-grid.js";
import { DEFAULT_RING_PX, SNAP_STUB_STYLE, STYLE_INDEX_SNAP_STUB, TRANSFER_ARC_STYLE, routeStyleOf } from "./styles.js";
import {
  RouteInputError,
  type RouteHighlightRange,
  type RouteOverlayInput,
  type RouteOverlayLeg,
  type RouteOverlayPiece,
  type RouteOverlayStop,
  type RouteStyle,
} from "./types.js";

/** Maximum engine-plane spacing between ground, swim and stub samples, in yards. */
export const ROUTE_SAMPLE_SPACING_YD = 2.0;

/** Maximum engine-plane spacing between air and transfer-arc samples, in yards. */
export const AIR_SAMPLE_SPACING_YD = 50;

/** Hard cap on total packed samples in a single {@link RoutePlan}. */
export const MAX_ROUTE_SAMPLES = 65_536;

/** Divisor used when coarsening sample spacing to stay within {@link MAX_ROUTE_SAMPLES}. */
export const COARSEN_TARGET_SAMPLES = 60_000;

/** Arc-length distance in engine-plane yards over which an air end blends to a touching ground sample. */
export const TERMINAL_BLEND_YD = 30;

/** Maximum number of legs accepted in a single {@link RouteOverlayInput}. */
export const MAX_ROUTE_LEGS = 256;

/** Byte size of one packed GPU sample record (eight 32-bit little-endian words). */
export const ROUTE_SAMPLE_BYTES = 32;

/** Byte size of one packed GPU segment record (four 32-bit little-endian words). */
export const ROUTE_SEGMENT_BYTES = 16;

/** Duration of hover and selection emphasis tweens in milliseconds. */
export const ROUTE_EMPHASIS_TWEEN_MS = 150;

/** Leg index sentinel stored in sample word 5 for stop markers and snap stubs. */
export const STOP_LEG_INDEX = 0xffff;

/** Sample kind value for terrain-draped samples (bits 0-1 of sample word 6). */
export const SAMPLE_KIND_TERRAIN = 0;

/** Sample kind value for structure-matched samples (bits 0-1 of sample word 6). */
export const SAMPLE_KIND_STRUCTURE = 1;

/** Sample kind value for air and transfer-arc samples (bits 0-1 of sample word 6). */
export const SAMPLE_KIND_AIR = 2;

/** Bitmask isolating sample kind in bits 0-1 of sample word 6. */
export const SAMPLE_KIND_MASK = 0x3;

/** Bit shift of the 3-bit source kind field in sample word 6 (bits 2-4). */
export const SAMPLE_SOURCE_SHIFT = 2;

/** Bitmask isolating the 3-bit source kind field in sample word 6. */
export const SAMPLE_SOURCE_MASK = 0x7 << SAMPLE_SOURCE_SHIFT;

/** Sample word 6 bit 5: marks the first sample of a piece, ring, stop or stub. */
export const SAMPLE_FLAG_PIECE_START = 1 << 5;

/** Sample word 6 bit 6: marks a stop marker sample. */
export const SAMPLE_FLAG_STOP_MARKER = 1 << 6;

/** Sample word 6 bit 7: marks a terrain clamp candidate (`zEngine <= 0`). */
export const SAMPLE_FLAG_TERRAIN_CLAMP = 1 << 7;

/** Bit shift of the 8-bit style index field in sample word 6 (bits 8-15). */
export const SAMPLE_STYLE_SHIFT = 8;

/** Bitmask isolating the 8-bit style index field in sample word 6. */
export const SAMPLE_STYLE_MASK = 0xff << SAMPLE_STYLE_SHIFT;

/** Sample word 6 bit 16: marks an air sample that blends with a neighbour sample. */
export const SAMPLE_FLAG_BLEND = 1 << 16;

/** Bitmask isolating the 8-bit style index field in segment word 1 (bits 0-7). */
export const SEGMENT_STYLE_MASK = 0xff;

/** Segment word 1 bit 8: dashed stroke pattern. */
export const SEGMENT_FLAG_DASHED = 1 << 8;

/** Segment word 1 bit 9: ground-draped segment (eligible for underground x-ray pass). */
export const SEGMENT_FLAG_GROUND = 1 << 9;

/** Segment word 1 bit 10: cross-map transfer arc segment. */
export const SEGMENT_FLAG_TRANSFER_ARC = 1 << 10;

/** Segment word 1 bit 11: stop snap stub segment. */
export const SEGMENT_FLAG_STUB = 1 << 11;

/** Segment word 1 bit 12: point ring segment (`w0` is the ring's sample index). */
export const SEGMENT_FLAG_RING = 1 << 12;

/** Segment word 1 bit 13: vertical elevator lift segment. */
export const SEGMENT_FLAG_LIFT = 1 << 13;

/** Segment word 1 bit 14: segment falls inside one of its leg's `highlightRanges`. */
export const SEGMENT_FLAG_HIGHLIGHT = 1 << 14;

/** Sentinel stored in `legPointSamples` for points belonging to a skipped (unframed) piece. */
export const SKIPPED_POINT_SAMPLE = 0xffff_ffff;

/** Width multiplier applied to hovered or selected legs. */
const EMPHASIS_WIDTH_FACTOR = 1.6;

/** Brightness multiplier applied to hovered or selected legs (+25%). */
const EMPHASIS_BRIGHTNESS = 1.25;

/** Alpha multiplier applied to non-selected legs while another leg is selected (60%). */
const DIMMED_ALPHA = 0.6;

/** Engine-plane and baked-height bounding box of one route leg. */
export interface RouteLegBounds {
  /** Westmost engine-plane x in yards. */
  readonly minX: number;
  /** Northmost engine-plane y in yards. */
  readonly minY: number;
  /** Eastmost engine-plane x in yards. */
  readonly maxX: number;
  /** Southmost engine-plane y in yards. */
  readonly maxY: number;
  /** Lowest baked-frame height `B` (or `max(zEngine, 0)` for terrain samples), yards. */
  readonly bMin: number;
  /** Highest baked-frame height `B` (or `max(zEngine, 0)` for terrain samples), yards. */
  readonly bMax: number;
}

/** One walk cell touched by the route, ordered by first appearance along the route. */
export interface RoutePlanCell {
  /** Map identifier in frame F. */
  readonly mapId: number;
  /** World-grid column (`0..127`). */
  readonly wx: number;
  /** World-grid row (`0..127`). */
  readonly wy: number;
  /** Zero-based priority order along the route. */
  readonly order: number;
}

/** Summary of unknown leg mode strings encountered during planning. */
export interface RouteUnknownModes {
  /** Number of legs carrying an unknown mode string. */
  readonly count: number;
  /** Distinct unknown mode strings in first-seen order. */
  readonly modes: readonly string[];
}

/** Packed GPU-ready route plan produced by {@link buildRoutePlan}. */
export interface RoutePlan {
  /** Engine-plane origin: first sample floored to a multiple of {@link TILE_YD}, or `(0, 0)` when empty. */
  readonly origin: EnginePlanePoint;
  /** Packed sample records ({@link ROUTE_SAMPLE_BYTES} bytes each, little-endian). */
  readonly samples: ArrayBuffer;
  /** Number of sample records in `samples`. */
  readonly sampleCount: number;
  /** Packed segment records ({@link ROUTE_SEGMENT_BYTES} bytes each, little-endian), sorted by ascending mean F z. */
  readonly segments: ArrayBuffer;
  /** Number of segment records in `segments`. */
  readonly segmentCount: number;
  /** Effective ground sample spacing in yards (`ROUTE_SAMPLE_SPACING_YD` unless coarsened). */
  readonly spacingYd: number;
  /** Leg indices that had at least one piece dropped because its map had no frame. */
  readonly skippedLegs: readonly number[];
  /** Count and distinct names of unknown leg modes encountered. */
  readonly unknownModes: RouteUnknownModes;
  /** Per-leg engine-plane and height bounds; `null` when the leg produced no samples. */
  readonly legBounds: readonly (RouteLegBounds | null)[];
  /** Per-leg mapping from flattened router point index to packed sample index (`SKIPPED_POINT_SAMPLE` if skipped). */
  readonly legPointSamples: readonly Uint32Array[];
  /** Deduplicated walk cells needed for classification, in route order. */
  readonly cells: readonly RoutePlanCell[];
  /** Per-sample map identifier used by the classifier to look up cells. */
  readonly sampleMapIds: Int32Array;
  /** Per-sample flag (`1` = keep as terrain during classification, e.g. stub requested point with `z === null`). */
  readonly sampleSkipClassify: Uint8Array;
}

/** Per-frame emphasis output returned by {@link RouteEmphasis.step}. */
export interface RouteEmphasisState {
  /** Per-leg width multiplier (`1.0` at rest, `1.6` when hovered or selected). */
  readonly widthFactors: Float32Array;
  /** Per-leg brightness multiplier (`1.0` at rest, `1.25` when hovered or selected). */
  readonly brightnesses: Float32Array;
  /** Per-leg alpha multiplier (`1.0` at rest, `0.6` when another leg is selected). */
  readonly alphas: Float32Array;
  /** `true` while any 150 ms emphasis tween is still in progress. */
  running: boolean;
}

/** Internal converted point in engine plane + both engine Z and raw F Z. */
interface ConvertedPoint {
  readonly x: number;
  readonly y: number;
  readonly zEngine: number;
  readonly zRaw: number;
  readonly flatIndex: number;
}

/** Internal converted piece for one leg. */
interface ConvertedPiece {
  readonly origPieceIndex: number;
  readonly mapId: number;
  readonly points: readonly ConvertedPoint[];
}

/** Internal converted leg ready for sizing and emission. */
interface ConvertedLeg {
  readonly legIndex: number;
  readonly leg: RouteOverlayLeg;
  readonly style: RouteStyle;
  readonly styleIndex: number;
  readonly pieces: readonly ConvertedPiece[];
  readonly totalFlatPoints: number;
}

/** Internal converted stop ready for emission. */
interface ConvertedStop {
  readonly mapId: number;
  readonly snapped: ConvertedPoint;
  readonly requested: ConvertedPoint | null;
  readonly requestedHasNullZ: boolean;
}

/** Internal staging sample before packing into the ArrayBuffer. */
interface StagedSample {
  readonly x: number;
  readonly y: number;
  readonly b: number;
  readonly zEngine: number;
  readonly zRaw: number;
  readonly arc: number;
  readonly legIndex: number;
  neighbourIndex: number;
  flags: number;
  blendWeight: number;
  readonly mapId: number;
  readonly skipClassify: boolean;
}

/** Internal staging segment before mean-F-z sort and packing. */
interface StagedSegment {
  readonly firstSample: number;
  readonly flags: number;
  readonly arcLength: number;
  readonly widthPx: number;
  readonly sortZ: number;
}

/** Air piece metadata recorded so terminal blend can be resolved after all legs emit their samples. */
interface AirPieceRange {
  readonly legIndex: number;
  readonly pieceMapId: number;
  readonly isFirstPiece: boolean;
  readonly isLastPiece: boolean;
  readonly startSample: number;
  readonly endSample: number;
  readonly totalArc: number;
}

/**
 * Computes the baked-frame height `B` of a transfer-arc sample at normalized position `t`.
 *
 * Formula: `lerp(zA, zB, t) + 2 * t * (1 - t) * |zA - zB|`.
 *
 * @param t - Normalized position along the arc in `[0, 1]`.
 * @param zA - Engine Z of the arc's start point, yards.
 * @param zB - Engine Z of the arc's end point, yards.
 * @returns Baked-frame height `B`, yards.
 */
export function transferArcB(t: number, zA: number, zB: number): number {
  const linear = zA + (zB - zA) * t;
  return linear + 2 * t * (1 - t) * Math.abs(zA - zB);
}

/**
 * Computes the pitch-dependent displayed Z raise of a transfer arc at normalized position `t`.
 *
 * Returns `0` when `scale <= 0` (flat 2D view), and peaks at `0.15 * lengthYd` at `t = 0.5` in 3D.
 *
 * @param t - Normalized position along the arc in `[0, 1]`.
 * @param lengthYd - Engine-plane arc length `L` of the transfer arc, yards.
 * @param scale - Displayed height scale `S` (`0` in 2D).
 * @returns Additional displayed Z raise in yards.
 */
export function transferArcRaise(t: number, lengthYd: number, scale: number): number {
  if (scale <= 0) {
    return 0;
  }
  return 0.15 * lengthYd * 4 * t * (1 - t);
}

/**
 * Validates one leg piece and appends every problem found to `problems`.
 *
 * @param legIndex - Zero-based leg index.
 * @param geometry - Leg geometry kind.
 * @param pieceIndex - Zero-based piece index within the leg.
 * @param piece - Piece to validate.
 * @param problems - Output array of problem strings.
 */
function validatePiece(
  legIndex: number,
  geometry: RouteOverlayLeg["geometry"],
  pieceIndex: number,
  piece: RouteOverlayPiece,
  problems: string[],
): void {
  const prefix = `leg ${legIndex} piece ${pieceIndex}`;
  if (!Number.isFinite(piece.mapId)) {
    problems.push(`${prefix}: mapId is not finite`);
  }
  const len = piece.points.length;
  for (let i = 0; i < len; i += 1) {
    const val = piece.points[i] as number;
    if (!Number.isFinite(val)) {
      problems.push(`${prefix}: point coordinate at index ${i} is not finite`);
    }
  }
  if (len % 3 !== 0) {
    problems.push(`${prefix}: coordinate count ${len} is not a multiple of 3`);
    return;
  }
  const pointCount = len / 3;
  if (geometry === "points") {
    if (pointCount !== 1) {
      problems.push(`${prefix}: points geometry requires exactly 1 point, got ${pointCount}`);
    }
  } else if (pointCount < 2) {
    problems.push(`${prefix}: ${geometry} geometry requires at least 2 points, got ${pointCount}`);
  }
}

/**
 * Validates one stop and appends every problem found to `problems`.
 *
 * @param stopIndex - Zero-based stop index.
 * @param stop - Stop to validate.
 * @param problems - Output array of problem strings.
 */
function validateStop(stopIndex: number, stop: RouteOverlayStop, problems: string[]): void {
  const prefix = `stop ${stopIndex}`;
  if (!Number.isFinite(stop.mapId)) {
    problems.push(`${prefix}: mapId is not finite`);
  }
  if (!Number.isFinite(stop.requested.x)) {
    problems.push(`${prefix}: requested.x is not finite`);
  }
  if (!Number.isFinite(stop.requested.y)) {
    problems.push(`${prefix}: requested.y is not finite`);
  }
  if (stop.requested.z !== null && !Number.isFinite(stop.requested.z)) {
    problems.push(`${prefix}: requested.z is not finite`);
  }
  if (!Number.isFinite(stop.snapped.x)) {
    problems.push(`${prefix}: snapped.x is not finite`);
  }
  if (!Number.isFinite(stop.snapped.y)) {
    problems.push(`${prefix}: snapped.y is not finite`);
  }
  if (!Number.isFinite(stop.snapped.z)) {
    problems.push(`${prefix}: snapped.z is not finite`);
  }
}

/**
 * Validates a {@link RouteOverlayInput} with aggregated fail-fast error reporting.
 *
 * @param input - Route input to validate.
 * @throws {RouteInputError} When one or more validation rules fail; `problems` lists every failure.
 */
function validateRouteInput(input: RouteOverlayInput): void {
  const problems: string[] = [];
  if (input.legs.length > MAX_ROUTE_LEGS) {
    problems.push(`route has ${input.legs.length} legs, exceeding maximum ${MAX_ROUTE_LEGS}`);
  }
  for (let legIndex = 0; legIndex < input.legs.length; legIndex += 1) {
    const leg = input.legs[legIndex] as RouteOverlayLeg;
    for (let pieceIndex = 0; pieceIndex < leg.pieces.length; pieceIndex += 1) {
      validatePiece(legIndex, leg.geometry, pieceIndex, leg.pieces[pieceIndex] as RouteOverlayPiece, problems);
    }
  }
  for (let stopIndex = 0; stopIndex < input.stops.length; stopIndex += 1) {
    validateStop(stopIndex, input.stops[stopIndex] as RouteOverlayStop, problems);
  }
  if (problems.length > 0) {
    throw new RouteInputError(problems);
  }
}

/**
 * Computes the number of densified samples emitted for a polyline of points at a given spacing.
 *
 * @param points - Ordered converted points.
 * @param spacingYd - Maximum engine-plane distance between consecutive samples, yards.
 * @param extraBlendKnots - Extra knots reserved for air terminal blending (0, 1 or 2).
 * @returns Total number of samples emitted for the polyline.
 */
function countPolylineSamples(points: readonly ConvertedPoint[], spacingYd: number, extraBlendKnots: number): number {
  if (points.length === 0) {
    return 0;
  }
  let count = 1;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i] as ConvertedPoint;
    const b = points[i + 1] as ConvertedPoint;
    const dist = Math.hypot(b.x - a.x, b.y - a.y);
    const steps = dist === 0 ? 1 : Math.max(1, Math.ceil(dist / spacingYd));
    count += steps;
  }
  return count + extraBlendKnots;
}

/**
 * Computes the total engine-plane length of a polyline.
 *
 * @param points - Ordered converted points.
 * @returns Total engine-plane length in yards.
 */
function polylineLength(points: readonly ConvertedPoint[]): number {
  let total = 0;
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i] as ConvertedPoint;
    const b = points[i + 1] as ConvertedPoint;
    total += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return total;
}

/**
 * Checks whether a segment between router points `p` and `p + 1` falls inside any highlight range.
 *
 * @param ranges - Leg highlight ranges.
 * @param fromPoint - Flattened router point index at the start of the interval.
 * @param toPoint - Flattened router point index at the end of the interval.
 * @returns `true` when any range covers `[fromPoint, toPoint]`.
 */
function isIntervalHighlighted(ranges: readonly RouteHighlightRange[], fromPoint: number, toPoint: number): boolean {
  for (const range of ranges) {
    if (fromPoint >= range.from && toPoint <= range.to) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a single point (ring) falls inside any highlight range.
 *
 * @param ranges - Leg highlight ranges.
 * @param pointIndex - Flattened router point index.
 * @returns `true` when any range covers `pointIndex`.
 */
function isPointHighlighted(ranges: readonly RouteHighlightRange[], pointIndex: number): boolean {
  for (const range of ranges) {
    if (pointIndex >= range.from && pointIndex <= range.to) {
      return true;
    }
  }
  return false;
}

/**
 * Builds the list of normalized blend-knot arc distances for an air piece.
 *
 * @param totalArc - Total engine-plane length of the air piece, yards.
 * @param blendStart - Whether the start touches a ground sample.
 * @param blendEnd - Whether the end touches a ground sample.
 * @returns Sorted arc distances strictly inside `(0, totalArc)` where blend knots must exist.
 */
function blendKnotArcs(totalArc: number, blendStart: boolean, blendEnd: boolean): number[] {
  const knots: number[] = [];
  if (blendStart && totalArc > TERMINAL_BLEND_YD) {
    knots.push(TERMINAL_BLEND_YD);
  }
  if (blendEnd && totalArc > TERMINAL_BLEND_YD) {
    const endKnot = totalArc - TERMINAL_BLEND_YD;
    if (knots.length === 0 || Math.abs(endKnot - (knots[0] as number)) > 1e-6) {
      knots.push(endKnot);
    }
  }
  knots.sort((a, b) => a - b);
  return knots;
}

/**
 * Estimates total sample count and total densifiable engine-plane length for the converted route.
 *
 * @param legs - Converted legs.
 * @param stops - Converted stops.
 * @param groundSpacing - Ground spacing in yards.
 * @param airSpacing - Air spacing in yards.
 * @returns Estimated sample count and total densifiable length in yards.
 */
function estimateRouteSize(
  legs: readonly ConvertedLeg[],
  stops: readonly ConvertedStop[],
  groundSpacing: number,
  airSpacing: number,
): { readonly sampleCount: number; readonly totalLength: number } {
  let sampleCount = 0;
  let totalLength = 0;

  for (const leg of legs) {
    const { geometry } = leg.leg;
    const { geometryKind } = leg.style;
    if (geometry === "points") {
      sampleCount += leg.pieces.length;
      if (geometryKind !== "rings") {
        for (let p = 0; p < leg.pieces.length - 1; p += 1) {
          const pieceA = leg.pieces[p] as ConvertedPiece;
          const pieceB = leg.pieces[p + 1] as ConvertedPiece;
          if (pieceB.origPieceIndex !== pieceA.origPieceIndex + 1) {
            continue;
          }
          const a = pieceA.points[0] as ConvertedPoint;
          const b = pieceB.points[0] as ConvertedPoint;
          const dist = Math.hypot(b.x - a.x, b.y - a.y);
          totalLength += dist;
          const knots = blendKnotArcs(dist, true, true).length;
          sampleCount += countPolylineSamples([a, b], airSpacing, knots);
        }
      }
      continue;
    }

    if (geometryKind === "lift") {
      for (const piece of leg.pieces) {
        sampleCount += piece.points.length;
      }
      continue;
    }

    const isAir = geometryKind === "air";
    const spacing = isAir ? airSpacing : groundSpacing;
    for (const piece of leg.pieces) {
      const len = polylineLength(piece.points);
      totalLength += len;
      const extraKnots = isAir ? 2 : 0;
      sampleCount += countPolylineSamples(piece.points, spacing, extraKnots);
    }
  }

  for (const stop of stops) {
    sampleCount += 1;
    if (stop.requested !== null) {
      const dist = Math.hypot(stop.snapped.x - stop.requested.x, stop.snapped.y - stop.requested.y);
      totalLength += dist;
      sampleCount += countPolylineSamples([stop.requested, stop.snapped], groundSpacing, 0);
    }
  }

  return { sampleCount, totalLength };
}

/**
 * Chooses ground and air sample spacings that keep total samples at or below {@link MAX_ROUTE_SAMPLES}.
 *
 * @param legs - Converted legs.
 * @param stops - Converted stops.
 * @returns Effective ground and air spacings in yards.
 */
function resolveSpacings(
  legs: readonly ConvertedLeg[],
  stops: readonly ConvertedStop[],
): { readonly groundSpacing: number; readonly airSpacing: number } {
  let groundSpacing = ROUTE_SAMPLE_SPACING_YD;
  let airSpacing = AIR_SAMPLE_SPACING_YD;
  let estimate = estimateRouteSize(legs, stops, groundSpacing, airSpacing);
  if (estimate.sampleCount <= MAX_ROUTE_SAMPLES) {
    return { groundSpacing, airSpacing };
  }

  const coarsened = estimate.totalLength / COARSEN_TARGET_SAMPLES;
  groundSpacing = Math.max(ROUTE_SAMPLE_SPACING_YD, coarsened);
  airSpacing = Math.max(AIR_SAMPLE_SPACING_YD, groundSpacing);
  estimate = estimateRouteSize(legs, stops, groundSpacing, airSpacing);

  let guard = 0;
  while (estimate.sampleCount > MAX_ROUTE_SAMPLES && guard < 32) {
    const ratio = estimate.sampleCount / COARSEN_TARGET_SAMPLES;
    groundSpacing *= Math.max(1.1, ratio);
    airSpacing = Math.max(airSpacing, groundSpacing);
    estimate = estimateRouteSize(legs, stops, groundSpacing, airSpacing);
    guard += 1;
  }

  return { groundSpacing, airSpacing };
}

/**
 * Converts a {@link RouteOverlayInput} from frame F into a packed, GPU-ready {@link RoutePlan}.
 *
 * Validates all inputs up front, converts coordinates in `float64`, densifies ground and air pieces while enforcing
 * {@link MAX_ROUTE_SAMPLES}, resolves air terminal blending and transfer-arc profiles, sorts segments by ascending
 * mean frame-F z, and records leg bounds and route-ordered walk cells.
 *
 * @param input - Route overlay legs and stops in frame F.
 * @param frames - Validated map frame table.
 * @returns The packed route plan.
 * @throws {RouteInputError} When the input has non-finite values, invalid point counts or more than 256 legs.
 */
export function buildRoutePlan(input: RouteOverlayInput, frames: MapFrameTable): RoutePlan {
  validateRouteInput(input);

  const skippedLegs: number[] = [];
  const unknownModeSet = new Set<string>();
  const unknownModeList: string[] = [];
  let unknownModeCount = 0;
  const convertedLegs: ConvertedLeg[] = [];

  for (let legIndex = 0; legIndex < input.legs.length; legIndex += 1) {
    const leg = input.legs[legIndex] as RouteOverlayLeg;
    const styleLookup = routeStyleOf(leg.mode);
    if (!styleLookup.known) {
      unknownModeCount += 1;
      if (!unknownModeSet.has(leg.mode)) {
        unknownModeSet.add(leg.mode);
        unknownModeList.push(leg.mode);
      }
    }

    const pieces: ConvertedPiece[] = [];
    let legSkipped = false;
    let flatIndex = 0;
    for (let pieceIndex = 0; pieceIndex < leg.pieces.length; pieceIndex += 1) {
      const piece = leg.pieces[pieceIndex] as RouteOverlayPiece;
      const pointCount = piece.points.length / 3;
      const frame = frames.get(piece.mapId);
      if (frame === null) {
        legSkipped = true;
        flatIndex += pointCount;
        continue;
      }
      const points: ConvertedPoint[] = [];
      for (let p = 0; p < pointCount; p += 1) {
        const fx = piece.points[p * 3] as number;
        const fy = piece.points[p * 3 + 1] as number;
        const fz = piece.points[p * 3 + 2] as number;
        const plane = clientToEnginePlane(frame, fx, fy);
        const zEngine = clientZToEngineZ(frame, fz);
        points.push({ x: plane.x, y: plane.y, zEngine, zRaw: fz, flatIndex });
        flatIndex += 1;
      }
      pieces.push({ origPieceIndex: pieceIndex, mapId: piece.mapId, points });
    }
    if (legSkipped) {
      skippedLegs.push(legIndex);
    }
    convertedLegs.push({
      legIndex,
      leg,
      style: styleLookup.style,
      styleIndex: styleLookup.index,
      pieces,
      totalFlatPoints: flatIndex,
    });
  }

  const convertedStops: ConvertedStop[] = [];
  for (const stop of input.stops) {
    const frame = frames.get(stop.mapId);
    if (frame === null) {
      continue;
    }
    const snappedPlane = clientToEnginePlane(frame, stop.snapped.x, stop.snapped.y);
    const snappedZEngine = clientZToEngineZ(frame, stop.snapped.z);
    const snapped: ConvertedPoint = {
      x: snappedPlane.x,
      y: snappedPlane.y,
      zEngine: snappedZEngine,
      zRaw: stop.snapped.z,
      flatIndex: 0,
    };
    let requested: ConvertedPoint | null = null;
    const requestedHasNullZ = stop.requested.z === null;
    if (stop.stub) {
      const reqPlane = clientToEnginePlane(frame, stop.requested.x, stop.requested.y);
      const reqZRaw = stop.requested.z ?? stop.snapped.z;
      const reqZEngine = stop.requested.z !== null ? clientZToEngineZ(frame, stop.requested.z) : snappedZEngine;
      requested = {
        x: reqPlane.x,
        y: reqPlane.y,
        zEngine: reqZEngine,
        zRaw: reqZRaw,
        flatIndex: 0,
      };
    }
    convertedStops.push({ mapId: stop.mapId, snapped, requested, requestedHasNullZ });
  }

  const { groundSpacing, airSpacing } = resolveSpacings(convertedLegs, convertedStops);

  const samples: StagedSample[] = [];
  const segments: StagedSegment[] = [];
  const legPointSamples: Uint32Array[] = [];
  const legFirstGround: (number | null)[] = new Array<number | null>(convertedLegs.length).fill(null);
  const legLastGround: (number | null)[] = new Array<number | null>(convertedLegs.length).fill(null);
  const legFirstMap: (number | null)[] = new Array<number | null>(convertedLegs.length).fill(null);
  const legLastMap: (number | null)[] = new Array<number | null>(convertedLegs.length).fill(null);
  const airPieces: AirPieceRange[] = [];

  for (const cleg of convertedLegs) {
    const { legIndex, leg, style, styleIndex, pieces, totalFlatPoints } = cleg;
    const pointMap = new Uint32Array(totalFlatPoints).fill(SKIPPED_POINT_SAMPLE);
    legPointSamples.push(pointMap);

    const isDashed = style.pattern === "dashed";
    const dashFlag = isDashed ? SEGMENT_FLAG_DASHED : 0;

    if (leg.geometry === "points") {
      const ringWidth = style.ringPx ?? DEFAULT_RING_PX;
      const ringSampleIndices: number[] = [];

      for (const piece of pieces) {
        const pt = piece.points[0] as ConvertedPoint;
        const sampleIdx = samples.length;
        const clampFlag = pt.zEngine <= 0 ? SAMPLE_FLAG_TERRAIN_CLAMP : 0;
        samples.push({
          x: pt.x,
          y: pt.y,
          b: 0,
          zEngine: pt.zEngine,
          zRaw: pt.zRaw,
          arc: 0,
          legIndex,
          neighbourIndex: 0,
          flags:
            SAMPLE_KIND_TERRAIN | SAMPLE_FLAG_PIECE_START | clampFlag | ((styleIndex & 0xff) << SAMPLE_STYLE_SHIFT),
          blendWeight: 1,
          mapId: piece.mapId,
          skipClassify: false,
        });
        pointMap[pt.flatIndex] = sampleIdx;
        ringSampleIndices.push(sampleIdx);
        if (legFirstGround[legIndex] === null) {
          legFirstGround[legIndex] = sampleIdx;
          legFirstMap[legIndex] = piece.mapId;
        }
        legLastGround[legIndex] = sampleIdx;
        legLastMap[legIndex] = piece.mapId;

        const hlFlag = isPointHighlighted(leg.highlightRanges, pt.flatIndex) ? SEGMENT_FLAG_HIGHLIGHT : 0;
        segments.push({
          firstSample: sampleIdx,
          flags: (styleIndex & SEGMENT_STYLE_MASK) | SEGMENT_FLAG_RING | hlFlag,
          arcLength: 0,
          widthPx: ringWidth,
          sortZ: pt.zRaw,
        });
      }

      if (style.geometryKind !== "rings") {
        for (let p = 0; p < pieces.length - 1; p += 1) {
          const pieceA = pieces[p] as ConvertedPiece;
          const pieceB = pieces[p + 1] as ConvertedPiece;
          if (pieceB.origPieceIndex !== pieceA.origPieceIndex + 1) {
            continue;
          }
          const ptA = pieceA.points[0] as ConvertedPoint;
          const ptB = pieceB.points[0] as ConvertedPoint;
          const ringA = ringSampleIndices[p] as number;
          const ringB = ringSampleIndices[p + 1] as number;
          const totalArc = Math.hypot(ptB.x - ptA.x, ptB.y - ptA.y);
          const steps = totalArc === 0 ? 1 : Math.max(1, Math.ceil(totalArc / airSpacing));
          const knots = blendKnotArcs(totalArc, true, true);
          const arcValues: number[] = [];
          for (let k = 0; k <= steps; k += 1) {
            arcValues.push(totalArc === 0 ? 0 : (totalArc * k) / steps);
          }
          for (const knot of knots) {
            if (!arcValues.some((v) => Math.abs(v - knot) < 1e-6)) {
              arcValues.push(knot);
            }
          }
          arcValues.sort((a, b) => a - b);

          const hlFlag = isIntervalHighlighted(leg.highlightRanges, ptA.flatIndex, ptB.flatIndex)
            ? SEGMENT_FLAG_HIGHLIGHT
            : 0;

          for (let s = 0; s < arcValues.length; s += 1) {
            const arc = arcValues[s] as number;
            const t = totalArc === 0 ? (s === 0 ? 0 : 1) : arc / totalArc;
            const x = ptA.x + (ptB.x - ptA.x) * t;
            const y = ptA.y + (ptB.y - ptA.y) * t;
            const zEngine = ptA.zEngine + (ptB.zEngine - ptA.zEngine) * t;
            const zRaw = ptA.zRaw + (ptB.zRaw - ptA.zRaw) * t;
            const b = transferArcB(t, ptA.zEngine, ptB.zEngine);

            const distStart = arc;
            const distEnd = totalArc - arc;
            let blendFlag = 0;
            let blendWeight = 1;
            let neighbourIndex = 0;
            if (distStart < TERMINAL_BLEND_YD || distEnd < TERMINAL_BLEND_YD) {
              blendFlag = SAMPLE_FLAG_BLEND;
              if (distStart <= distEnd) {
                blendWeight = distStart / TERMINAL_BLEND_YD;
                neighbourIndex = ringA;
              } else {
                blendWeight = distEnd / TERMINAL_BLEND_YD;
                neighbourIndex = ringB;
              }
            }

            const startFlag = s === 0 ? SAMPLE_FLAG_PIECE_START : 0;
            const sampleIdx = samples.length;
            samples.push({
              x,
              y,
              b,
              zEngine,
              zRaw,
              arc,
              legIndex,
              neighbourIndex,
              flags: SAMPLE_KIND_AIR | startFlag | ((styleIndex & 0xff) << SAMPLE_STYLE_SHIFT) | blendFlag,
              blendWeight,
              mapId: pieceA.mapId,
              skipClassify: false,
            });

            if (s > 0) {
              const prevIdx = sampleIdx - 1;
              const prevSample = samples[prevIdx] as StagedSample;
              segments.push({
                firstSample: prevIdx,
                flags: (styleIndex & SEGMENT_STYLE_MASK) | SEGMENT_FLAG_TRANSFER_ARC | SEGMENT_FLAG_DASHED | hlFlag,
                arcLength: totalArc,
                widthPx: TRANSFER_ARC_STYLE.widthPx,
                sortZ: (prevSample.zRaw + zRaw) * 0.5,
              });
            }
          }
        }
      }
      continue;
    }

    if (style.geometryKind === "lift") {
      for (const piece of pieces) {
        let cumulativeArc = 0;
        for (let p = 0; p < piece.points.length; p += 1) {
          const pt = piece.points[p] as ConvertedPoint;
          if (p > 0) {
            const prevPt = piece.points[p - 1] as ConvertedPoint;
            cumulativeArc += Math.hypot(pt.x - prevPt.x, pt.y - prevPt.y);
          }
          const sampleIdx = samples.length;
          const startFlag = p === 0 ? SAMPLE_FLAG_PIECE_START : 0;
          const clampFlag = pt.zEngine <= 0 ? SAMPLE_FLAG_TERRAIN_CLAMP : 0;
          samples.push({
            x: pt.x,
            y: pt.y,
            b: 0,
            zEngine: pt.zEngine,
            zRaw: pt.zRaw,
            arc: cumulativeArc,
            legIndex,
            neighbourIndex: 0,
            flags: SAMPLE_KIND_TERRAIN | startFlag | clampFlag | ((styleIndex & 0xff) << SAMPLE_STYLE_SHIFT),
            blendWeight: 1,
            mapId: piece.mapId,
            skipClassify: false,
          });
          pointMap[pt.flatIndex] = sampleIdx;
          if (legFirstGround[legIndex] === null) {
            legFirstGround[legIndex] = sampleIdx;
            legFirstMap[legIndex] = piece.mapId;
          }
          legLastGround[legIndex] = sampleIdx;
          legLastMap[legIndex] = piece.mapId;

          if (p > 0) {
            const prevPt = piece.points[p - 1] as ConvertedPoint;
            const prevIdx = sampleIdx - 1;
            const hlFlag = isIntervalHighlighted(leg.highlightRanges, prevPt.flatIndex, pt.flatIndex)
              ? SEGMENT_FLAG_HIGHLIGHT
              : 0;
            segments.push({
              firstSample: prevIdx,
              flags: (styleIndex & SEGMENT_STYLE_MASK) | SEGMENT_FLAG_LIFT | dashFlag | hlFlag,
              arcLength: 0,
              widthPx: style.widthPx,
              sortZ: (prevPt.zRaw + pt.zRaw) * 0.5,
            });
          }
        }
      }
      continue;
    }

    const isAir = style.geometryKind === "air";
    const spacing = isAir ? airSpacing : groundSpacing;
    const sampleKind = isAir ? SAMPLE_KIND_AIR : SAMPLE_KIND_TERRAIN;
    const groundSegFlag = isAir ? 0 : SEGMENT_FLAG_GROUND;

    for (let pieceIdx = 0; pieceIdx < pieces.length; pieceIdx += 1) {
      const piece = pieces[pieceIdx] as ConvertedPiece;
      const pts = piece.points;
      const totalPieceArc = polylineLength(pts);
      const isFirstPiece = pieceIdx === 0;
      const isLastPiece = pieceIdx === pieces.length - 1;

      const knots = isAir ? blendKnotArcs(totalPieceArc, isFirstPiece, isLastPiece) : [];
      const pieceStartSample = samples.length;

      let cumulativeArc = 0;
      const firstPt = pts[0] as ConvertedPoint;
      const firstClamp = !isAir && firstPt.zEngine <= 0 ? SAMPLE_FLAG_TERRAIN_CLAMP : 0;
      samples.push({
        x: firstPt.x,
        y: firstPt.y,
        b: isAir ? firstPt.zEngine : 0,
        zEngine: firstPt.zEngine,
        zRaw: firstPt.zRaw,
        arc: 0,
        legIndex,
        neighbourIndex: 0,
        flags: sampleKind | SAMPLE_FLAG_PIECE_START | firstClamp | ((styleIndex & 0xff) << SAMPLE_STYLE_SHIFT),
        blendWeight: 1,
        mapId: piece.mapId,
        skipClassify: false,
      });
      pointMap[firstPt.flatIndex] = pieceStartSample;
      if (!isAir) {
        if (legFirstGround[legIndex] === null) {
          legFirstGround[legIndex] = pieceStartSample;
          legFirstMap[legIndex] = piece.mapId;
        }
        legLastGround[legIndex] = pieceStartSample;
        legLastMap[legIndex] = piece.mapId;
      }

      for (let i = 0; i < pts.length - 1; i += 1) {
        const ptA = pts[i] as ConvertedPoint;
        const ptB = pts[i + 1] as ConvertedPoint;
        const segDist = Math.hypot(ptB.x - ptA.x, ptB.y - ptA.y);
        const steps = segDist === 0 ? 1 : Math.max(1, Math.ceil(segDist / spacing));
        const hlFlag = isIntervalHighlighted(leg.highlightRanges, ptA.flatIndex, ptB.flatIndex)
          ? SEGMENT_FLAG_HIGHLIGHT
          : 0;

        const fracValues: number[] = [];
        for (let k = 1; k <= steps; k += 1) {
          fracValues.push(k / steps);
        }
        if (segDist > 0 && knots.length > 0) {
          for (const knot of knots) {
            if (knot > cumulativeArc + 1e-6 && knot < cumulativeArc + segDist - 1e-6) {
              const frac = (knot - cumulativeArc) / segDist;
              if (!fracValues.some((v) => Math.abs(v - frac) < 1e-6)) {
                fracValues.push(frac);
              }
            }
          }
          fracValues.sort((a, b) => a - b);
        }

        for (let s = 0; s < fracValues.length; s += 1) {
          const frac = fracValues[s] as number;
          const x = ptA.x + (ptB.x - ptA.x) * frac;
          const y = ptA.y + (ptB.y - ptA.y) * frac;
          const zEngine = ptA.zEngine + (ptB.zEngine - ptA.zEngine) * frac;
          const zRaw = ptA.zRaw + (ptB.zRaw - ptA.zRaw) * frac;
          const arc = cumulativeArc + segDist * frac;
          const clampFlag = !isAir && zEngine <= 0 ? SAMPLE_FLAG_TERRAIN_CLAMP : 0;

          const prevIdx = samples.length - 1;
          const prevSample = samples[prevIdx] as StagedSample;
          samples.push({
            x,
            y,
            b: isAir ? zEngine : 0,
            zEngine,
            zRaw,
            arc,
            legIndex,
            neighbourIndex: 0,
            flags: sampleKind | clampFlag | ((styleIndex & 0xff) << SAMPLE_STYLE_SHIFT),
            blendWeight: 1,
            mapId: piece.mapId,
            skipClassify: false,
          });
          segments.push({
            firstSample: prevIdx,
            flags: (styleIndex & SEGMENT_STYLE_MASK) | groundSegFlag | dashFlag | hlFlag,
            arcLength: 0,
            widthPx: style.widthPx,
            sortZ: (prevSample.zRaw + zRaw) * 0.5,
          });
        }

        const endIdx = samples.length - 1;
        pointMap[ptB.flatIndex] = endIdx;
        if (!isAir) {
          legLastGround[legIndex] = endIdx;
          legLastMap[legIndex] = piece.mapId;
        }
        cumulativeArc += segDist;
      }

      if (isAir) {
        airPieces.push({
          legIndex,
          pieceMapId: piece.mapId,
          isFirstPiece,
          isLastPiece,
          startSample: pieceStartSample,
          endSample: samples.length - 1,
          totalArc: totalPieceArc,
        });
      }
    }
  }

  // Resolve terminal blending for air legs touching adjacent ground-like legs on the same map.
  for (const air of airPieces) {
    const prevLeg = air.legIndex - 1;
    const nextLeg = air.legIndex + 1;
    const prevNeighbour =
      air.isFirstPiece && prevLeg >= 0 && legLastMap[prevLeg] === air.pieceMapId
        ? (legLastGround[prevLeg] ?? null)
        : null;
    const nextNeighbour =
      air.isLastPiece && nextLeg < convertedLegs.length && legFirstMap[nextLeg] === air.pieceMapId
        ? (legFirstGround[nextLeg] ?? null)
        : null;

    if (prevNeighbour === null && nextNeighbour === null) {
      continue;
    }

    for (let idx = air.startSample; idx <= air.endSample; idx += 1) {
      const sample = samples[idx] as StagedSample;
      const distStart = sample.arc;
      const distEnd = air.totalArc - sample.arc;
      const hasStart = prevNeighbour !== null && distStart < TERMINAL_BLEND_YD;
      const hasEnd = nextNeighbour !== null && distEnd < TERMINAL_BLEND_YD;
      if (!hasStart && !hasEnd) {
        continue;
      }
      sample.flags |= SAMPLE_FLAG_BLEND;
      if (hasStart && (!hasEnd || distStart <= distEnd)) {
        sample.blendWeight = distStart / TERMINAL_BLEND_YD;
        sample.neighbourIndex = prevNeighbour;
      } else if (nextNeighbour !== null) {
        sample.blendWeight = distEnd / TERMINAL_BLEND_YD;
        sample.neighbourIndex = nextNeighbour;
      }
    }
  }

  // Emit stop markers and snap stubs.
  for (const stop of convertedStops) {
    const markerClamp = stop.snapped.zEngine <= 0 ? SAMPLE_FLAG_TERRAIN_CLAMP : 0;
    samples.push({
      x: stop.snapped.x,
      y: stop.snapped.y,
      b: 0,
      zEngine: stop.snapped.zEngine,
      zRaw: stop.snapped.zRaw,
      arc: 0,
      legIndex: STOP_LEG_INDEX,
      neighbourIndex: 0,
      flags:
        SAMPLE_KIND_TERRAIN |
        SAMPLE_FLAG_PIECE_START |
        SAMPLE_FLAG_STOP_MARKER |
        markerClamp |
        (STYLE_INDEX_SNAP_STUB << SAMPLE_STYLE_SHIFT),
      blendWeight: 1,
      mapId: stop.mapId,
      skipClassify: false,
    });

    if (stop.requested !== null) {
      const req = stop.requested;
      const snap = stop.snapped;
      const dist = Math.hypot(snap.x - req.x, snap.y - req.y);
      const steps = dist === 0 ? 1 : Math.max(1, Math.ceil(dist / groundSpacing));
      for (let k = 0; k <= steps; k += 1) {
        const frac = k / steps;
        const x = req.x + (snap.x - req.x) * frac;
        const y = req.y + (snap.y - req.y) * frac;
        const zEngine = req.zEngine + (snap.zEngine - req.zEngine) * frac;
        const zRaw = req.zRaw + (snap.zRaw - req.zRaw) * frac;
        const arc = dist * frac;
        const startFlag = k === 0 ? SAMPLE_FLAG_PIECE_START : 0;
        const clampFlag = zEngine <= 0 ? SAMPLE_FLAG_TERRAIN_CLAMP : 0;
        const sampleIdx = samples.length;
        samples.push({
          x,
          y,
          b: 0,
          zEngine,
          zRaw,
          arc,
          legIndex: STOP_LEG_INDEX,
          neighbourIndex: 0,
          flags: SAMPLE_KIND_TERRAIN | startFlag | clampFlag | (STYLE_INDEX_SNAP_STUB << SAMPLE_STYLE_SHIFT),
          blendWeight: 1,
          mapId: stop.mapId,
          skipClassify: k === 0 && stop.requestedHasNullZ,
        });
        if (k > 0) {
          const prevIdx = sampleIdx - 1;
          const prevSample = samples[prevIdx] as StagedSample;
          segments.push({
            firstSample: prevIdx,
            flags: STYLE_INDEX_SNAP_STUB | SEGMENT_FLAG_STUB | SEGMENT_FLAG_DASHED | SEGMENT_FLAG_GROUND,
            arcLength: 0,
            widthPx: SNAP_STUB_STYLE.widthPx,
            sortZ: (prevSample.zRaw + zRaw) * 0.5,
          });
        }
      }
    }
  }

  // Compute route origin from the first sample, floored to a multiple of TILE_YD.
  const firstSample = samples[0];
  const origin: EnginePlanePoint =
    firstSample !== undefined
      ? {
          x: Math.floor(firstSample.x / TILE_YD) * TILE_YD,
          y: Math.floor(firstSample.y / TILE_YD) * TILE_YD,
        }
      : { x: 0, y: 0 };

  // Pack sample records and compute leg bounds + deduplicated route-ordered cells.
  const sampleCount = samples.length;
  const sampleBuffer = new ArrayBuffer(sampleCount * ROUTE_SAMPLE_BYTES);
  const sampleView = new DataView(sampleBuffer);
  const sampleMapIds = new Int32Array(sampleCount);
  const sampleSkipClassify = new Uint8Array(sampleCount);

  interface MutableBounds {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    bMin: number;
    bMax: number;
  }
  const mutableBounds: (MutableBounds | null)[] = new Array<MutableBounds | null>(convertedLegs.length).fill(null);
  const cellSeen = new Set<string>();
  const cells: RoutePlanCell[] = [];

  for (let i = 0; i < sampleCount; i += 1) {
    const s = samples[i] as StagedSample;
    const base = i * ROUTE_SAMPLE_BYTES;
    sampleView.setFloat32(base, s.x - origin.x, true);
    sampleView.setFloat32(base + 4, s.y - origin.y, true);
    sampleView.setFloat32(base + 8, s.b, true);
    sampleView.setFloat32(base + 12, s.zEngine, true);
    sampleView.setFloat32(base + 16, s.arc, true);
    const word5 = ((s.neighbourIndex & 0xffff) << 16) | (s.legIndex & 0xffff);
    sampleView.setUint32(base + 20, word5 >>> 0, true);
    sampleView.setUint32(base + 24, s.flags >>> 0, true);
    sampleView.setFloat32(base + 28, s.blendWeight, true);

    sampleMapIds[i] = s.mapId;
    sampleSkipClassify[i] = s.skipClassify ? 1 : 0;

    const kind = s.flags & SAMPLE_KIND_MASK;
    if (s.legIndex < convertedLegs.length) {
      const boundB = kind === SAMPLE_KIND_TERRAIN ? Math.max(s.zEngine, 0) : s.b;
      const existing = mutableBounds[s.legIndex];
      if (existing === null || existing === undefined) {
        mutableBounds[s.legIndex] = {
          minX: s.x,
          minY: s.y,
          maxX: s.x,
          maxY: s.y,
          bMin: boundB,
          bMax: boundB,
        };
      } else {
        existing.minX = Math.min(existing.minX, s.x);
        existing.minY = Math.min(existing.minY, s.y);
        existing.maxX = Math.max(existing.maxX, s.x);
        existing.maxY = Math.max(existing.maxY, s.y);
        existing.bMin = Math.min(existing.bMin, boundB);
        existing.bMax = Math.max(existing.bMax, boundB);
      }
    }

    if (kind !== SAMPLE_KIND_AIR && !s.skipClassify) {
      const { wx, wy } = worldYardsToCell(s.x, s.y);
      const key = `${s.mapId}:${wx}:${wy}`;
      if (!cellSeen.has(key)) {
        cellSeen.add(key);
        cells.push({ mapId: s.mapId, wx, wy, order: cells.length });
      }
    }
  }

  // Sort segments by ascending mean F z (JS Array.prototype.sort is stable, preserving route order on ties).
  segments.sort((a, b) => a.sortZ - b.sortZ);

  const segmentCount = segments.length;
  const segmentBuffer = new ArrayBuffer(segmentCount * ROUTE_SEGMENT_BYTES);
  const segmentView = new DataView(segmentBuffer);
  for (let i = 0; i < segmentCount; i += 1) {
    const seg = segments[i] as StagedSegment;
    const base = i * ROUTE_SEGMENT_BYTES;
    segmentView.setUint32(base, seg.firstSample >>> 0, true);
    segmentView.setUint32(base + 4, seg.flags >>> 0, true);
    segmentView.setFloat32(base + 8, seg.arcLength, true);
    segmentView.setFloat32(base + 12, seg.widthPx, true);
  }

  return {
    origin,
    samples: sampleBuffer,
    sampleCount,
    segments: segmentBuffer,
    segmentCount,
    spacingYd: groundSpacing,
    skippedLegs,
    unknownModes: {
      count: unknownModeCount,
      modes: unknownModeList,
    },
    legBounds: mutableBounds,
    legPointSamples,
    cells,
    sampleMapIds,
    sampleSkipClassify,
  };
}

/**
 * Allocation-free per-leg hover and selection emphasis tween state (150 ms linear transitions).
 *
 * Hovered or selected legs animate to `1.6x` width and `1.25x` brightness; when a leg is selected,
 * all other legs fade to `0.6` alpha. The clock is injected via `nowMs` parameters.
 */
export class RouteEmphasis {
  private readonly legCount: number;
  private hovered: number | null = null;
  private selected: number | null = null;
  private startMs = 0;
  private pendingStart = false;
  private running = false;

  private readonly fromWidth: Float32Array;
  private readonly toWidth: Float32Array;
  private readonly fromBrightness: Float32Array;
  private readonly toBrightness: Float32Array;
  private readonly fromAlpha: Float32Array;
  private readonly toAlpha: Float32Array;

  private readonly outWidth: Float32Array;
  private readonly outBrightness: Float32Array;
  private readonly outAlpha: Float32Array;
  private readonly state: RouteEmphasisState;

  /**
   * Creates an emphasis tween controller for a fixed number of route legs.
   *
   * @param legCount - Number of legs in the current route (non-negative integer).
   * @throws {RangeError} When `legCount` is not a non-negative integer.
   */
  constructor(legCount: number) {
    if (!Number.isInteger(legCount) || legCount < 0) {
      throw new RangeError(`legCount must be a non-negative integer, got ${legCount}`);
    }
    this.legCount = legCount;
    this.fromWidth = new Float32Array(legCount).fill(1);
    this.toWidth = new Float32Array(legCount).fill(1);
    this.fromBrightness = new Float32Array(legCount).fill(1);
    this.toBrightness = new Float32Array(legCount).fill(1);
    this.fromAlpha = new Float32Array(legCount).fill(1);
    this.toAlpha = new Float32Array(legCount).fill(1);

    this.outWidth = new Float32Array(legCount).fill(1);
    this.outBrightness = new Float32Array(legCount).fill(1);
    this.outAlpha = new Float32Array(legCount).fill(1);
    this.state = {
      widthFactors: this.outWidth,
      brightnesses: this.outBrightness,
      alphas: this.outAlpha,
      running: false,
    };
  }

  /**
   * Updates the hovered leg index and starts a 150 ms tween if the target state changes.
   *
   * @param legIndex - Zero-based leg index, or `null` to clear hover.
   * @param nowMs - Optional current timestamp in milliseconds; if omitted, the tween starts on the next `step`.
   */
  setHovered(legIndex: number | null, nowMs?: number): void {
    const normalized = legIndex !== null && legIndex >= 0 && legIndex < this.legCount ? legIndex : null;
    if (normalized === this.hovered) {
      return;
    }
    this.hovered = normalized;
    this.beginTween(nowMs);
  }

  /**
   * Updates the selected leg index and starts a 150 ms tween if the target state changes.
   *
   * @param legIndex - Zero-based leg index, or `null` to clear selection.
   * @param nowMs - Optional current timestamp in milliseconds; if omitted, the tween starts on the next `step`.
   */
  setSelected(legIndex: number | null, nowMs?: number): void {
    const normalized = legIndex !== null && legIndex >= 0 && legIndex < this.legCount ? legIndex : null;
    if (normalized === this.selected) {
      return;
    }
    this.selected = normalized;
    this.beginTween(nowMs);
  }

  /**
   * Advances the tween to `nowMs` and returns the reusable per-leg emphasis state without allocating.
   *
   * @param nowMs - Current timestamp in milliseconds.
   * @returns Reusable {@link RouteEmphasisState} containing per-leg factors and whether a tween is active.
   */
  step(nowMs: number): RouteEmphasisState {
    if (!this.running) {
      this.state.running = false;
      return this.state;
    }
    if (this.pendingStart) {
      this.startMs = nowMs;
      this.pendingStart = false;
    }
    const elapsed = Math.max(0, nowMs - this.startMs);
    const t = Math.min(1, elapsed / ROUTE_EMPHASIS_TWEEN_MS);
    for (let i = 0; i < this.legCount; i += 1) {
      const fw = this.fromWidth[i] as number;
      const tw = this.toWidth[i] as number;
      this.outWidth[i] = fw + (tw - fw) * t;

      const fb = this.fromBrightness[i] as number;
      const tb = this.toBrightness[i] as number;
      this.outBrightness[i] = fb + (tb - fb) * t;

      const fa = this.fromAlpha[i] as number;
      const ta = this.toAlpha[i] as number;
      this.outAlpha[i] = fa + (ta - fa) * t;
    }
    if (t >= 1) {
      this.running = false;
    }
    this.state.running = this.running;
    return this.state;
  }

  /**
   * Snapshots current values as tween start, computes new target values and arms the 150 ms tween.
   *
   * @param nowMs - Optional start timestamp in milliseconds.
   */
  private beginTween(nowMs?: number): void {
    if (nowMs !== undefined && this.running) {
      this.step(nowMs);
    }
    let changed = false;
    for (let i = 0; i < this.legCount; i += 1) {
      const curW = this.outWidth[i] as number;
      const curB = this.outBrightness[i] as number;
      const curA = this.outAlpha[i] as number;
      this.fromWidth[i] = curW;
      this.fromBrightness[i] = curB;
      this.fromAlpha[i] = curA;

      const isEmphasised = i === this.hovered || i === this.selected;
      const targetW = isEmphasised ? EMPHASIS_WIDTH_FACTOR : 1;
      const targetB = isEmphasised ? EMPHASIS_BRIGHTNESS : 1;
      const targetA = this.selected !== null && i !== this.selected ? DIMMED_ALPHA : 1;

      this.toWidth[i] = targetW;
      this.toBrightness[i] = targetB;
      this.toAlpha[i] = targetA;

      if (curW !== targetW || curB !== targetB || curA !== targetA) {
        changed = true;
      }
    }
    if (!changed) {
      this.running = false;
      this.pendingStart = false;
      this.state.running = false;
      return;
    }
    this.running = true;
    this.state.running = true;
    if (nowMs !== undefined) {
      this.startMs = nowMs;
      this.pendingStart = false;
    } else {
      this.pendingStart = true;
    }
  }
}
