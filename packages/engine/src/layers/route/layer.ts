/**
 * Route overlay layer: renders the selected route as colour-coded screen-space ribbons flush on the
 * displayed terrain and on structures in 2D and 2.5D, with an x-ray pass for hidden stretches, rings,
 * lifts, snap stubs, transfer arcs, stop markers, leg picking, 150 ms hover/selection tweens,
 * optional debug height readback, and zero idle GPU submits.
 */

import { tanHalfFovForTilt, tiltFactorFromPitch } from "../../camera/projection.js";
import { computeCameraGeometry } from "../../camera/view.js";
import {
  IDLE_LAYER_ACTIVITY,
  type FrameInfo,
  type Layer,
  type LayerActivity,
  type LayerContext,
  type LayerPassContext,
} from "../../core/layer.js";
import { PRIORITY_BAND_ROUTE, schedulerPriority } from "../../core/scheduler.js";
import type { TerrainSurfaceSource } from "../../core/terrain-surface.js";
import type { DecodeOutcome } from "../../core/workers.js";
import { MapFrameTable } from "../../tiles/client-frame.js";
import { PICK_DEPTH_SOURCE, type PickDepthSource } from "../../tiles/overlay-variants.js";
import { FLAT_PITCH_EPSILON_DEG, TERRAIN_EXAGGERATION } from "../../tiles/terrain-grid.js";
import type { WwlkCellPayload } from "../../tiles/walk-cell.js";
import type { WalkIndex, WalkIndexCell } from "../../tiles/walk-index.js";
import { RouteGpu } from "./adapter.js";
import {
  ROUTE_WALK_CACHE_CELLS,
  RouteWalkCache,
  type RouteClassStats,
  buildCellGrid,
  classifyRoutePlan,
} from "./classify.js";
import {
  MAX_ROUTE_SAMPLES,
  ROUTE_SAMPLE_BYTES,
  ROUTE_SAMPLE_SPACING_YD,
  ROUTE_SEGMENT_BYTES,
  RouteEmphasis,
  SAMPLE_FLAG_STOP_MARKER,
  SAMPLE_FLAG_TERRAIN_CLAMP,
  SAMPLE_KIND_AIR,
  SAMPLE_KIND_MASK,
  SAMPLE_KIND_STRUCTURE,
  SAMPLE_SOURCE_MASK,
  SAMPLE_SOURCE_SHIFT,
  SEGMENT_FLAG_HIGHLIGHT,
  SEGMENT_FLAG_TRANSFER_ARC,
  STOP_LEG_INDEX,
  type RoutePlan,
  type RoutePlanCell,
  buildRoutePlan,
} from "./planner.js";
import { ROUTE_STYLES } from "./styles.js";
import type { RouteMode, RouteOverlayInput, RouteProbeSample, RouteStyle } from "./types.js";

/** Default layer identifier used for registration and pick entries. */
const DEFAULT_LAYER_ID = "route";

/** Maximum bytes written in a single `ctx.uploads` job (`1 MiB`). */
const UPLOAD_CHUNK_BYTES = 1024 * 1024;

/** Maximum `max` argument accepted by {@link RouteLayer.probeSamples}. */
const MAX_PROBE_SAMPLES = 4096;

/** Segment word 1 bit 15: set while the segment's leg is hovered and the segment is inside `highlightRanges`. */
const SEGMENT_FLAG_HOVER_HIGHLIGHT = 1 << 15;

/** Options of {@link createRouteLayer}. */
export interface RouteLayerOptions {
  /** Unique layer id. Defaults to `"route"`. */
  readonly id?: string;
  /** Displayed terrain published by the terrain layer (7.4). */
  readonly terrain: TerrainSurfaceSource;
  /** Base URL of the tiles volume (`/tiles`); the layer reads `walk/v1/{mapId}/index.json` and `WWLK` files under it. */
  readonly tilesBaseUrl: string;
  /** When `true`, allocates the heights readback staging buffer and enables {@link RouteLayer.probeSamples}. Defaults to `false`. */
  readonly debugProbe?: boolean;
  /** Pick depth source variant for the picking pipeline. Defaults to {@link PICK_DEPTH_SOURCE}. */
  readonly pickDepthSource?: PickDepthSource;
}

/** Result of {@link RouteLayer.setRoute}. */
export interface RouteSetResult {
  /** Packed sample count in the planned route. */
  readonly samples: number;
  /** Effective ground sample spacing in yards. */
  readonly spacingYd: number;
  /** Indexes of legs with at least one piece on a map without a frame (2.4). */
  readonly skippedLegs: readonly number[];
}

/** The route overlay layer. */
export interface RouteLayer extends Layer {
  /**
   * Replaces the map frame table and re-plans the current route when one is set.
   *
   * @param frames - Map frames (5.1); replaces the table and re-plans the current route.
   */
  setMapFrames(frames: MapFrameTable): void;
  /**
   * Draws a route, or clears it with `null`.
   *
   * @param route - Route input in frame F, or `null` to clear.
   * @returns Sample count, effective spacing, and indices of legs skipped for missing map frames.
   * @throws {RouteInputError} With every problem listed (see `route-planner`). A map without a frame and an unknown
   *   mode are not errors.
   */
  setRoute(route: RouteOverlayInput | null): RouteSetResult;
  /**
   * Sets the hovered leg index and starts a 150 ms emphasis tween.
   *
   * @param index - Zero-based leg index, or `null` to clear hover.
   */
  setHoveredLeg(index: number | null): void;
  /**
   * Sets the selected leg index and starts a 150 ms emphasis tween.
   *
   * @param index - Zero-based leg index, or `null` to clear selection.
   */
  setSelectedLeg(index: number | null): void;
  /**
   * Resolves a pick feature id back to its route leg index.
   *
   * @param featureId - Feature id returned by the pick service.
   * @returns The leg index of a pick feature id, or `null`.
   */
  legForFeature(featureId: number): number | null;
  /**
   * Returns the engine-plane bounding box of a drawn leg.
   *
   * @param index - Zero-based leg index.
   * @returns Its engine-plane bounds, or `null` when the leg drew nothing.
   */
  legBounds(index: number): {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  } | null;
  /** Styles per mode, for the UI legend. */
  readonly styles: Readonly<Record<RouteMode, RouteStyle>>;
  /**
   * Up to `max` drawn samples projected with the last camera, for the flush probe (8.3) and the live pass.
   *
   * @param max - Maximum number of samples to return (`1..4096`).
   * @returns Screen position (CSS px), kind (`terrain`, `structure`, `air`), source kind (`wmo`, `doodad`, `m2`,
   *   `none`), expected displayed Z (yards), and whether the DEM was clamped or flattened there.
   * @throws {RangeError} When `max` is out of 1 to 4,096.
   */
  probeSamples(max: number): readonly RouteProbeSample[];
}

/** Per-map walk index fetch state. */
interface MapIndexState {
  status: "loading" | "loaded" | "none";
  cellsByKey: Map<string, WalkIndexCell>;
  controller: AbortController | null;
}

/** In-flight `wwlk` cell decode request. */
interface InFlightCell {
  readonly key: string;
  readonly mapId: number;
  readonly wx: number;
  readonly wy: number;
  readonly controller: AbortController;
}

/** Empty classification counters. */
const ZERO_CLASS_STATS: RouteClassStats = Object.freeze({
  structureSamples: 0,
  structureWithoutPlacement: 0,
  detailSamples: 0,
  samplesWithoutOverlay: 0,
  pending: 0,
});

/**
 * Builds the canonical cache key for one walk cell.
 *
 * @param mapId - Map identifier.
 * @param wx - World column.
 * @param wy - World row.
 * @returns Canonical key string.
 */
function cellCacheKey(mapId: number, wx: number, wy: number): string {
  return `${String(mapId)}:${String(wx)}:${String(wy)}`;
}

/**
 * Builds the index lookup key matching `WalkIndexCell` coordinates.
 *
 * @param wx - World column.
 * @param wy - World row.
 * @returns Coordinate key string.
 */
function indexCellKey(wx: number, wy: number): string {
  return `${String(wx)}_${String(wy)}`;
}

/**
 * Checks whether a decode payload is the `{ error: "hash_mismatch" }` sentinel.
 *
 * @param payload - Raw worker payload.
 * @returns `true` when the payload signals a SHA-256 mismatch.
 */
function isHashMismatch(payload: unknown): payload is { readonly error: "hash_mismatch" } {
  return (
    typeof payload === "object" &&
    payload !== null &&
    (payload as { readonly error?: unknown }).error === "hash_mismatch"
  );
}

/**
 * Checks whether a decode payload has the shape of a {@link WwlkCellPayload}.
 *
 * @param payload - Raw worker payload.
 * @returns `true` when the payload is a valid cell payload object.
 */
function isCellPayload(payload: unknown): payload is WwlkCellPayload {
  if (typeof payload !== "object" || payload === null) {
    return false;
  }
  const candidate = payload as Record<string, unknown>;
  return (
    typeof candidate["mapId"] === "number" &&
    typeof candidate["wx"] === "number" &&
    typeof candidate["wy"] === "number" &&
    typeof candidate["surface"] === "object" &&
    candidate["surface"] !== null
  );
}

/**
 * Normalizes the configured tiles base URL by removing trailing slashes.
 *
 * @param baseUrl - Configured tiles base URL.
 * @returns Normalized base URL.
 * @throws {RangeError} When `baseUrl` is empty or whitespace.
 */
function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) {
    throw new RangeError("tilesBaseUrl must be a non-empty string");
  }
  return trimmed.replace(/\/+$/, "");
}

/**
 * Quantizes brightness in `[1.0, 1.25]` into a 4-bit integer `0..15`.
 *
 * @param brightness - Emphasis brightness multiplier.
 * @returns Quantized 4-bit value.
 */
function quantizeBrightness(brightness: number): number {
  const norm = Math.min(1, Math.max(0, (brightness - 1) / 0.25));
  return Math.round(norm * 15) & 0xf;
}

/**
 * Quantizes alpha in `[0.6, 1.0]` into a 4-bit integer `0..15`.
 *
 * @param alpha - Emphasis alpha multiplier.
 * @returns Quantized 4-bit value.
 */
function quantizeAlpha(alpha: number): number {
  const norm = Math.min(1, Math.max(0, (alpha - 0.6) / 0.4));
  return Math.round(norm * 15) & 0xf;
}

/**
 * Creates the route overlay layer.
 *
 * @param options - Terrain surface source, tiles base URL, and optional debug/pick settings.
 * @returns A {@link RouteLayer} instance.
 * @throws {RangeError} When `tilesBaseUrl` is empty.
 */
export function createRouteLayer(options: RouteLayerOptions): RouteLayer {
  return new RouteLayerImpl(options);
}

/**
 * Implementation of {@link RouteLayer}.
 */
class RouteLayerImpl implements RouteLayer {
  /** Unique layer id. */
  readonly id: string;
  /** Styles per mode, for the UI legend. */
  readonly styles: Readonly<Record<RouteMode, RouteStyle>> = ROUTE_STYLES;

  /** Displayed terrain surface source. */
  private readonly terrain: TerrainSurfaceSource;
  /** Normalized tiles base URL without trailing slash. */
  private readonly baseUrl: string;
  /** Whether the optional heights readback staging buffer is enabled. */
  private readonly debugProbe: boolean;
  /** Pick depth source variant. */
  private readonly pickDepthSource: PickDepthSource;

  /** Active render context, set in `init`. */
  private ctx: LayerContext | undefined;
  /** Active GPU adapter, set in `init`. */
  private gpu: RouteGpu | undefined;
  /** Placed map frames, defaulting to an empty table until `setMapFrames` is called. */
  private frames: MapFrameTable = new MapFrameTable([]);
  /** CPU LRU cache of decoded walk-cell triangle grids (capacity 48). */
  private readonly walkCache = new RouteWalkCache(ROUTE_WALK_CACHE_CELLS);
  /** Walk index state per map id. */
  private readonly mapStates = new Map<number, MapIndexState>();
  /** In-flight `wwlk` cell decode requests keyed by canonical cache key. */
  private readonly inFlightCells = new Map<string, InFlightCell>();
  /** Walk cell keys for the active plan that have not yet settled (cached, decoded, or failed). */
  private readonly pendingPlanCells = new Set<string>();
  /** Cell keys that already triggered a single hash-mismatch index re-read for the current route. */
  private readonly hashMismatchRetried = new Set<string>();
  /** Distinct unknown mode strings already logged by this layer instance. */
  private readonly loggedUnknownModes = new Set<string>();

  /** Last route input passed to `setRoute`, retained for re-planning on `setMapFrames`. */
  private currentInput: RouteOverlayInput | null = null;
  /** Current packed route plan, or `null` when cleared. */
  private plan: RoutePlan | null = null;
  /** Monotonic generation incremented on every route set, clear, or dispose. */
  private routeGeneration = 0;
  /** Monotonic counter producing `route/<n>` upload job IDs. */
  private nextUploadId = 0;
  /** Whether a plan was set before `init` and awaits initial upload/request dispatch. */
  private pendingInitDispatch = false;
  /** Number of `route/` upload jobs currently queued in `ctx.uploads`. */
  private pendingUploadJobs = 0;
  /** Whether classification has completed and sample uploads have been enqueued for the current plan. */
  private samplesDispatched = false;
  /** Timestamp (ms) when the current route was set, for `route.geometry.ready` duration. */
  private routeSetStartMs = 0;
  /** Latest classification counters for the active route. */
  private classStats: RouteClassStats = ZERO_CLASS_STATS;

  /** Emphasis tween controller for the current route's legs. */
  private emphasis = new RouteEmphasis(0);
  /** Current hovered leg index, or `null`. */
  private hoveredLeg: number | null = null;
  /** Current selected leg index, or `null`. */
  private selectedLeg: number | null = null;
  /** Whether emphasis state changed since the last segment scratch sync. */
  private emphasisDirty = false;
  /** Whether the emphasis tween was running on the previous frame. */
  private emphasisWasRunning = false;

  /** Ordered list of drawn leg indices (legs with non-null `legBounds`). */
  private drawnLegs: number[] = [];
  /** Map from leg index to its 8-bit ordinal in {@link drawnLegs} (`0xff` when not drawn). */
  private readonly legDrawnOrdinal = new Uint8Array(256).fill(0xff);
  /** Whether the current plan contains at least one transfer-arc segment. */
  private hasTransferArcs = false;
  /** Sample index of the first stop marker (or `sampleCount` when none). */
  private firstStopSample = 0;
  /** Number of tail samples starting at {@link firstStopSample} scanned for stop markers. */
  private stopTailCount = 0;

  /** Number of samples currently uploaded to `route/samples`. */
  private uploadedSampleCount = 0;
  /** Number of segments currently uploaded to `route/segments`. */
  private uploadedSegmentCount = 0;
  /** Whether the height compute pass must run on the next frame due to a route/sample upload. */
  private computeDirty = false;
  /** Last terrain surface `generation` used by the height compute pass. */
  private lastComputeSurfaceGen = Number.NaN;
  /** Last tilt factor used by the height compute pass. */
  private lastComputeTilt = Number.NaN;
  /** Whether the last updated frame was flat 2D. */
  private lastIs2d = true;

  /** Preallocated scratch buffer for segment instances (`65,536 * 16 B`). */
  private readonly segmentScratchBuf = new ArrayBuffer(MAX_ROUTE_SAMPLES * ROUTE_SEGMENT_BYTES);
  /** Uint32 view over {@link segmentScratchBuf}. */
  private readonly segmentScratchU32 = new Uint32Array(this.segmentScratchBuf);
  /** Float32 view over {@link segmentScratchBuf}. */
  private readonly segmentScratchF32 = new Float32Array(this.segmentScratchBuf);
  /** Byte view over {@link segmentScratchBuf}. */
  private readonly segmentScratchBytes = new Uint8Array(this.segmentScratchBuf);
  /** Base flags (planner flags + `drawnOrdinal << 24`) per segment. */
  private readonly segmentBaseFlags = new Uint32Array(MAX_ROUTE_SAMPLES);
  /** Base width in CSS px per segment. */
  private readonly segmentBaseWidths = new Float32Array(MAX_ROUTE_SAMPLES);
  /** Leg index of each segment's first sample (`STOP_LEG_INDEX` for stubs). */
  private readonly segmentLegIndices = new Uint16Array(MAX_ROUTE_SAMPLES);

  /** Latest CPU copy of computed heights when `debugProbe: true`, or `null` before first copy. */
  private probeHeights: Float32Array | null = null;
  /** Guard preventing overlapping `mapAsync` probe readbacks. */
  private probeReadbackInFlight = false;
  /** Last RTC view-projection matrix relative to `plan.origin`, for `probeSamples`. */
  private lastVp: Float32Array | null = null;
  /** Last viewport width in CSS/device pixels, for `probeSamples`. */
  private lastViewportW = 0;
  /** Last viewport height in CSS/device pixels, for `probeSamples`. */
  private lastViewportH = 0;
  /** Whether `dispose` has been called. */
  private disposed = false;

  /**
   * Creates the route overlay layer instance.
   *
   * @param options - Layer options.
   * @throws {RangeError} When `tilesBaseUrl` is empty.
   */
  constructor(options: RouteLayerOptions) {
    this.id = options.id ?? DEFAULT_LAYER_ID;
    this.terrain = options.terrain;
    this.baseUrl = normalizeBaseUrl(options.tilesBaseUrl);
    this.debugProbe = options.debugProbe ?? false;
    this.pickDepthSource = options.pickDepthSource ?? PICK_DEPTH_SOURCE;
  }

  /**
   * Replaces the map frame table and re-plans the current route when one is active.
   *
   * @param frames - Validated map frame table.
   */
  setMapFrames(frames: MapFrameTable): void {
    this.frames = frames;
    if (this.currentInput !== null) {
      this.setRoute(this.currentInput);
      return;
    }
    this.ctx?.requestFrame();
  }

  /**
   * Plans and displays a route, or clears the active route when `route` is `null`.
   *
   * @param route - Route overlay input in frame F, or `null` to clear.
   * @returns Sample count, effective spacing, and indices of skipped legs.
   * @throws {RouteInputError} When validation fails; previous route state stays intact.
   */
  setRoute(route: RouteOverlayInput | null): RouteSetResult {
    if (route === null) {
      this.cancelActiveWork();
      this.routeGeneration += 1;
      this.currentInput = null;
      this.plan = null;
      this.pendingInitDispatch = false;
      this.samplesDispatched = false;
      this.classStats = ZERO_CLASS_STATS;
      this.emphasis = new RouteEmphasis(0);
      this.hoveredLeg = null;
      this.selectedLeg = null;
      this.emphasisDirty = false;
      this.emphasisWasRunning = false;
      this.drawnLegs = [];
      this.legDrawnOrdinal.fill(0xff);
      this.hasTransferArcs = false;
      this.firstStopSample = 0;
      this.stopTailCount = 0;
      this.uploadedSampleCount = 0;
      this.uploadedSegmentCount = 0;
      this.computeDirty = false;
      this.probeHeights = null;
      this.updateCounters(0, 0, 0, 0);
      this.ctx?.requestFrame();
      return { samples: 0, spacingYd: ROUTE_SAMPLE_SPACING_YD, skippedLegs: [] };
    }

    // Validate and plan first so invalid inputs throw without mutating existing route state.
    const nextPlan = buildRoutePlan(route, this.frames);

    this.cancelActiveWork();
    this.routeGeneration += 1;
    this.currentInput = route;
    this.plan = nextPlan;
    this.samplesDispatched = false;
    this.classStats = ZERO_CLASS_STATS;
    this.emphasis = new RouteEmphasis(route.legs.length);
    this.hoveredLeg = null;
    this.selectedLeg = null;
    this.emphasisDirty = false;
    this.emphasisWasRunning = false;
    this.uploadedSampleCount = 0;
    this.uploadedSegmentCount = 0;
    this.computeDirty = false;
    this.probeHeights = null;
    this.routeSetStartMs = this.ctx !== undefined ? this.ctx.clock.now() * 1000 : 0;

    this.logRouteMetadata(route, nextPlan);
    this.preparePlanBuffers(nextPlan);
    this.updateCounters(
      route.legs.length,
      nextPlan.sampleCount,
      nextPlan.unknownModes.count,
      nextPlan.skippedLegs.length,
    );

    if (this.ctx !== undefined && !this.disposed) {
      this.pendingInitDispatch = false;
      this.dispatchPlanWork(nextPlan);
      this.ctx.requestFrame();
    } else {
      this.pendingInitDispatch = true;
    }

    return {
      samples: nextPlan.sampleCount,
      spacingYd: nextPlan.spacingYd,
      skippedLegs: nextPlan.skippedLegs,
    };
  }

  /**
   * Sets the hovered leg index and starts a 150 ms emphasis tween.
   *
   * @param index - Zero-based leg index, or `null` to clear hover.
   */
  setHoveredLeg(index: number | null): void {
    const legCount = this.plan !== null ? this.plan.legBounds.length : 0;
    const normalized = index !== null && Number.isInteger(index) && index >= 0 && index < legCount ? index : null;
    if (normalized === this.hoveredLeg) {
      return;
    }
    this.hoveredLeg = normalized;
    this.emphasis.setHovered(normalized);
    this.emphasisDirty = true;
    this.ctx?.requestFrame();
  }

  /**
   * Sets the selected leg index and starts a 150 ms emphasis tween.
   *
   * @param index - Zero-based leg index, or `null` to clear selection.
   */
  setSelectedLeg(index: number | null): void {
    const legCount = this.plan !== null ? this.plan.legBounds.length : 0;
    const normalized = index !== null && Number.isInteger(index) && index >= 0 && index < legCount ? index : null;
    if (normalized === this.selectedLeg) {
      return;
    }
    this.selectedLeg = normalized;
    this.emphasis.setSelected(normalized);
    this.emphasisDirty = true;
    this.ctx?.requestFrame();
  }

  /**
   * Resolves a pick feature id back to its route leg index.
   *
   * @param featureId - Feature id returned by the pick service.
   * @returns The leg index when drawn in the active route, else `null`.
   */
  legForFeature(featureId: number): number | null {
    if (this.plan === null) {
      return null;
    }
    if (!Number.isInteger(featureId) || featureId < 0 || featureId >= this.plan.legBounds.length) {
      return null;
    }
    if (this.plan.legBounds[featureId] === null) {
      return null;
    }
    return featureId;
  }

  /**
   * Returns the engine-plane bounding box of a drawn leg, or `null` when it drew nothing.
   *
   * @param index - Zero-based leg index.
   * @returns Engine-plane bounds, or `null`.
   */
  legBounds(index: number): {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  } | null {
    if (this.plan === null) {
      return null;
    }
    if (!Number.isInteger(index) || index < 0 || index >= this.plan.legBounds.length) {
      return null;
    }
    const bounds = this.plan.legBounds[index];
    if (bounds === null || bounds === undefined) {
      return null;
    }
    return {
      minX: bounds.minX,
      minY: bounds.minY,
      maxX: bounds.maxX,
      maxY: bounds.maxY,
    };
  }

  /**
   * Projects up to `max` drawn samples using the last camera and CPU height readback.
   *
   * @param max - Maximum number of samples to return (`1..4096`).
   * @returns Projected probe samples, or `[]` when `debugProbe` is disabled or no copy has landed.
   * @throws {RangeError} When `max` is not an integer in `1..4096`.
   */
  probeSamples(max: number): readonly RouteProbeSample[] {
    if (!Number.isInteger(max) || max < 1 || max > MAX_PROBE_SAMPLES) {
      throw new RangeError(`max must be an integer in 1..${String(MAX_PROBE_SAMPLES)}, got ${String(max)}`);
    }
    if (
      !this.debugProbe ||
      this.plan === null ||
      this.probeHeights === null ||
      this.lastVp === null ||
      this.lastViewportW <= 0 ||
      this.lastViewportH <= 0
    ) {
      return [];
    }

    const plan = this.plan;
    const heights = this.probeHeights;
    const vp = this.lastVp;
    const sampleCount = Math.min(plan.sampleCount, heights.length);
    if (sampleCount === 0) {
      return [];
    }

    const view = new DataView(plan.samples);
    const step = sampleCount > max ? sampleCount / max : 1;
    const out: RouteProbeSample[] = [];
    const legCount = plan.legBounds.length;

    for (let cursor = 0; cursor < sampleCount && out.length < max; cursor += step) {
      const idx = Math.floor(cursor);
      const base = idx * ROUTE_SAMPLE_BYTES;
      const flags = view.getUint32(base + 24, true);
      if ((flags & SAMPLE_FLAG_STOP_MARKER) !== 0) {
        continue;
      }
      const word5 = view.getUint32(base + 20, true);
      const leg = word5 & 0xffff;
      if (leg >= legCount) {
        continue;
      }

      const rx = view.getFloat32(base, true);
      const ry = view.getFloat32(base + 4, true);
      const expectedZ = heights[idx] as number;

      const cx = (vp[0] as number) * rx + (vp[4] as number) * ry + (vp[8] as number) * expectedZ + (vp[12] as number);
      const cy = (vp[1] as number) * rx + (vp[5] as number) * ry + (vp[9] as number) * expectedZ + (vp[13] as number);
      const cw = (vp[3] as number) * rx + (vp[7] as number) * ry + (vp[11] as number) * expectedZ + (vp[15] as number);
      if (cw <= 1e-4) {
        continue;
      }

      const screenX = ((cx / cw) * 0.5 + 0.5) * this.lastViewportW;
      const screenY = (0.5 - (cy / cw) * 0.5) * this.lastViewportH;

      const kindBits = flags & SAMPLE_KIND_MASK;
      const kind: RouteProbeSample["kind"] =
        kindBits === SAMPLE_KIND_STRUCTURE ? "structure" : kindBits === SAMPLE_KIND_AIR ? "air" : "terrain";

      const srcBits = (flags & SAMPLE_SOURCE_MASK) >>> SAMPLE_SOURCE_SHIFT;
      const sourceKind: RouteProbeSample["sourceKind"] =
        srcBits === 1 ? "wmo" : srcBits === 2 ? "doodad" : srcBits === 3 ? "m2" : "none";

      out.push({
        x: screenX,
        y: screenY,
        kind,
        sourceKind,
        leg,
        expectedZ,
        clamped: (flags & SAMPLE_FLAG_TERRAIN_CLAMP) !== 0,
      });
    }

    return out;
  }

  /**
   * Allocates fixed-capacity GPU buffers and builds compute, render, and picking pipelines.
   *
   * @param ctx - Active render context.
   * @returns Resolves when GPU objects are created.
   */
  async init(ctx: LayerContext): Promise<void> {
    this.disposed = false;
    this.ctx = ctx;
    this.gpu = new RouteGpu(ctx, this.debugProbe, this.pickDepthSource);
    this.gpu.build();
    this.lastComputeSurfaceGen = Number.NaN;
    this.lastComputeTilt = Number.NaN;

    if (this.pendingInitDispatch && this.plan !== null) {
      this.pendingInitDispatch = false;
      this.routeSetStartMs = ctx.clock.now() * 1000;
      this.updateCounters(
        this.currentInput?.legs.length ?? 0,
        this.plan.sampleCount,
        this.plan.unknownModes.count,
        this.plan.skippedLegs.length,
      );
      this.dispatchPlanWork(this.plan);
    }

    await Promise.resolve();
  }

  /**
   * CPU-only per-frame planning: touches owned buffers, advances hover/selection tweens and writes only
   * dirty segment ranges, refreshes the uniform buffer when dirty, and requests compute only when route,
   * terrain surface generation, or tilt changed.
   *
   * @param frame - Frame info.
   * @returns Layer activity with `activeAnimation: false` and `wantsCompute` only when compute inputs changed.
   */
  update(frame: FrameInfo): LayerActivity {
    const ctx = this.ctx;
    const gpu = this.gpu;
    if (this.disposed || ctx === undefined || gpu === undefined) {
      return IDLE_LAYER_ACTIVITY;
    }

    gpu.touchOwned();

    const plan = this.plan;
    const cameraState = frame.camera.state;
    const tilt = tiltFactorFromPitch(cameraState.pitchDeg);
    const is2d = cameraState.pitchDeg <= FLAT_PITCH_EPSILON_DEG;
    this.lastIs2d = is2d;

    const originX = plan !== null ? plan.origin.x : 0;
    const originY = plan !== null ? plan.origin.y : 0;
    const vp = frame.camera.relativeMatrix(originX, originY);
    this.lastVp = vp;
    this.lastViewportW = frame.viewportWidth;
    this.lastViewportH = frame.viewportHeight;

    const geometry = computeCameraGeometry(cameraState, {
      widthPx: frame.viewportWidth,
      heightPx: frame.viewportHeight,
    });
    const scale = is2d ? 0 : TERRAIN_EXAGGERATION * tilt;
    const p11 = 1 / tanHalfFovForTilt(tilt);

    let tileCount = 0;
    for (const batch of this.terrain.batches) {
      const end = batch.firstRecord + batch.count;
      if (end > tileCount) {
        tileCount = end;
      }
    }

    const terrainOriginX = this.terrain.frameBuffer !== null ? this.terrain.originX : 0;
    const terrainOriginY = this.terrain.frameBuffer !== null ? this.terrain.originY : 0;

    gpu.writeFrameUniformIfDirty({
      vp,
      scale,
      p11,
      viewportWidth: frame.viewportWidth,
      viewportHeight: frame.viewportHeight,
      eyeRtcX: geometry.eye.x - originX,
      eyeRtcY: geometry.eye.y - originY,
      eyeRtcZ: geometry.eye.z,
      is2d: is2d ? 1 : 0,
      originDeltaX: originX - terrainOriginX,
      originDeltaY: originY - terrainOriginY,
      tileCount,
      sampleCount: this.uploadedSampleCount,
      segmentCount: this.uploadedSegmentCount,
      firstStopSample: this.firstStopSample,
    });

    // Advance 150 ms emphasis tween and write only the dirty segment instance range.
    const nowMs = frame.timeSeconds * 1000;
    const emState = this.emphasis.step(nowMs);
    if (this.emphasisDirty || emState.running || this.emphasisWasRunning) {
      this.syncDirtyEmphasisSegments(emState.widthFactors, emState.brightnesses, emState.alphas);
      this.emphasisDirty = false;
      this.emphasisWasRunning = emState.running;
    }

    const surfaceGen = this.terrain.generation;
    const needsCompute =
      this.uploadedSampleCount > 0 &&
      (this.computeDirty || surfaceGen !== this.lastComputeSurfaceGen || tilt !== this.lastComputeTilt);

    if (needsCompute) {
      this.computeDirty = false;
      this.lastComputeSurfaceGen = surfaceGen;
      this.lastComputeTilt = tilt;
    }

    const needsFrame = this.pendingUploadJobs > 0 || emState.running;
    if (needsCompute) {
      return { needsFrame, activeAnimation: false, wantsCompute: true };
    }
    if (needsFrame) {
      return { needsFrame: true, activeAnimation: false };
    }
    return IDLE_LAYER_ACTIVITY;
  }

  /**
   * Records compute, transparent render, or picking commands into the active phase.
   *
   * @param pass - Active phase context.
   */
  encode(pass: LayerPassContext): void {
    const gpu = this.gpu;
    if (this.disposed || gpu === undefined) {
      return;
    }

    if (pass.phase === "compute") {
      if (this.uploadedSampleCount <= 0) {
        return;
      }
      const dispatched = gpu.encodeCompute(
        pass,
        this.terrain,
        this.uploadedSampleCount,
        this.uploadedSegmentCount,
        this.hasTransferArcs,
      );
      if (dispatched && this.debugProbe && !this.probeReadbackInFlight) {
        this.scheduleProbeReadback(this.routeGeneration, this.uploadedSampleCount);
      }
      return;
    }

    if (pass.phase === "transparent") {
      if (this.uploadedSampleCount <= 0) {
        return;
      }
      gpu.encodeTransparent(pass, this.uploadedSegmentCount, this.stopTailCount, this.lastIs2d);
      return;
    }

    if (pass.phase === "picking" && pass.pick !== undefined) {
      if (this.uploadedSegmentCount <= 0 || this.drawnLegs.length === 0) {
        return;
      }
      let pickBaseId = 0;
      for (let i = 0; i < this.drawnLegs.length; i += 1) {
        const legIndex = this.drawnLegs[i] as number;
        const pickId = pass.pick.register(this.id, legIndex);
        if (i === 0) {
          pickBaseId = pickId;
        }
      }
      gpu.encodePick(pass, this.uploadedSegmentCount, pickBaseId);
    }
  }

  /**
   * Aborts all in-flight walk requests, cancels all queued `"route/"` uploads, and releases GPU buffers.
   */
  dispose(): void {
    this.disposed = true;
    this.cancelActiveWork();
    this.routeGeneration += 1;
    this.mapStates.clear();
    this.gpu?.dispose();
    this.gpu = undefined;
    this.ctx = undefined;
    this.probeHeights = null;
    this.probeReadbackInFlight = false;
  }

  /**
   * Aborts all active walk index/cell requests and cancels all queued `route/` upload jobs.
   */
  private cancelActiveWork(): void {
    for (const [mapId, state] of [...this.mapStates]) {
      if (state.controller !== null) {
        state.controller.abort();
        state.controller = null;
        if (state.status === "loading") {
          this.mapStates.delete(mapId);
        }
      }
    }
    for (const inflight of this.inFlightCells.values()) {
      inflight.controller.abort();
      this.walkCache.abort(inflight.key);
    }
    this.inFlightCells.clear();
    this.pendingPlanCells.clear();
    this.hashMismatchRetried.clear();
    this.ctx?.uploads.cancel((job) => job.class === "instance-buffer" && job.id.startsWith("route/"));
    this.pendingUploadJobs = 0;
  }

  /**
   * Emits structured logs for missing map frames, unknown modes, coarsening, and `route.set`.
   *
   * @param route - Original route input.
   * @param plan - Built route plan.
   */
  private logRouteMetadata(route: RouteOverlayInput, plan: RoutePlan): void {
    const logger = this.ctx?.logger;
    if (logger === undefined) {
      return;
    }

    const missingMaps = new Set<number>();
    for (const leg of route.legs) {
      for (const piece of leg.pieces) {
        if (this.frames.get(piece.mapId) === null && !missingMaps.has(piece.mapId)) {
          missingMaps.add(piece.mapId);
          logger.warn("route.frame.missing", { map_id: piece.mapId, reason: "no_placement" });
        }
      }
    }

    for (const mode of plan.unknownModes.modes) {
      if (!this.loggedUnknownModes.has(mode)) {
        this.loggedUnknownModes.add(mode);
        logger.warn("route.mode.unknown", { mode });
      }
    }

    if (plan.spacingYd > ROUTE_SAMPLE_SPACING_YD) {
      logger.info("route.samples.coarsened", {
        samples: plan.sampleCount,
        spacing_yd: plan.spacingYd,
      });
    }

    logger.info("route.set", {
      legs: route.legs.length,
      samples: plan.sampleCount,
      spacing_yd: plan.spacingYd,
      skipped_legs: plan.skippedLegs.length,
    });
  }

  /**
   * Extracts drawn-leg ordinals, stop-marker tail range, and initial segment scratch buffer from `plan`.
   *
   * @param plan - Newly built route plan.
   */
  private preparePlanBuffers(plan: RoutePlan): void {
    this.drawnLegs = [];
    this.legDrawnOrdinal.fill(0xff);
    for (let i = 0; i < plan.legBounds.length; i += 1) {
      if (plan.legBounds[i] !== null) {
        this.legDrawnOrdinal[i] = this.drawnLegs.length & 0xff;
        this.drawnLegs.push(i);
      }
    }

    const sampleView = new DataView(plan.samples);
    let firstStop = plan.sampleCount;
    for (let i = 0; i < plan.sampleCount; i += 1) {
      const flags = sampleView.getUint32(i * ROUTE_SAMPLE_BYTES + 24, true);
      if ((flags & SAMPLE_FLAG_STOP_MARKER) !== 0) {
        firstStop = i;
        break;
      }
    }
    this.firstStopSample = firstStop;
    this.stopTailCount = plan.sampleCount - firstStop;

    const segView = new DataView(plan.segments);
    const defaultEmphasisBits = (quantizeAlpha(1) << 20) | (quantizeBrightness(1) << 16);
    let hasArcs = false;

    for (let i = 0; i < plan.segmentCount; i += 1) {
      const byteBase = i * ROUTE_SEGMENT_BYTES;
      const wordBase = i * 4;
      const firstSample = segView.getUint32(byteBase, true);
      const rawFlags = segView.getUint32(byteBase + 4, true);
      const arcLength = segView.getFloat32(byteBase + 8, true);
      const widthPx = segView.getFloat32(byteBase + 12, true);

      if ((rawFlags & SEGMENT_FLAG_TRANSFER_ARC) !== 0) {
        hasArcs = true;
      }

      const legIndex = sampleView.getUint32(firstSample * ROUTE_SAMPLE_BYTES + 20, true) & 0xffff;
      const ordinal = legIndex < 256 ? (this.legDrawnOrdinal[legIndex] as number) : 0xff;
      const baseFlags = (rawFlags & 0x7fff) | ((ordinal & 0xff) << 24);
      const packedFlags = (baseFlags | defaultEmphasisBits) >>> 0;

      this.segmentLegIndices[i] = legIndex;
      this.segmentBaseFlags[i] = baseFlags >>> 0;
      this.segmentBaseWidths[i] = widthPx;

      this.segmentScratchU32[wordBase] = firstSample >>> 0;
      this.segmentScratchU32[wordBase + 1] = packedFlags;
      this.segmentScratchF32[wordBase + 2] = arcLength;
      this.segmentScratchF32[wordBase + 3] = widthPx;
    }

    this.hasTransferArcs = hasArcs;
  }

  /**
   * Kicks off segment uploads and walk-cell requests (or immediate classification when all cells are resolved).
   *
   * @param plan - Active route plan.
   */
  private dispatchPlanWork(plan: RoutePlan): void {
    const gen = this.routeGeneration;
    if (plan.segmentCount > 0) {
      this.enqueueBufferUpload(
        "segments",
        this.segmentScratchBytes.subarray(0, plan.segmentCount * ROUTE_SEGMENT_BYTES),
        gen,
        () => {
          this.uploadedSegmentCount = plan.segmentCount;
          this.ctx?.requestFrame();
        },
      );
    }

    if (plan.sampleCount === 0) {
      this.samplesDispatched = true;
      this.ctx?.logger.info("route.geometry.ready", {
        samples: 0,
        structure_samples: 0,
        duration_ms: 0,
      });
      return;
    }

    if (plan.cells.length === 0) {
      this.finalizeClassificationAndUpload(plan);
      return;
    }

    this.requestNeededWalkCells(plan);
    this.tryFinalizeClassification(plan);
  }

  /**
   * Requests walk indexes and `wwlk` cells needed by `plan.cells` that are not yet cached.
   *
   * @param plan - Active route plan.
   */
  private requestNeededWalkCells(plan: RoutePlan): void {
    this.pendingPlanCells.clear();
    for (const cell of plan.cells) {
      this.pendingPlanCells.add(cellCacheKey(cell.mapId, cell.wx, cell.wy));
    }
    const mapsToFetch = new Set<number>();
    for (const cell of plan.cells) {
      const key = cellCacheKey(cell.mapId, cell.wx, cell.wy);
      if (this.walkCache.get(key) !== undefined) {
        this.pendingPlanCells.delete(key);
        continue;
      }
      if (this.inFlightCells.has(key)) {
        continue;
      }
      const mapState = this.mapStates.get(cell.mapId);
      if (mapState === undefined) {
        mapsToFetch.add(cell.mapId);
      } else if (mapState.status === "none") {
        this.walkCache.fail(key);
        this.pendingPlanCells.delete(key);
        this.ctx?.logger.debug("route.walk.missing", {
          map_id: cell.mapId,
          wx: cell.wx,
          wy: cell.wy,
          reason: "no_index",
        });
      } else if (mapState.status === "loaded") {
        this.scheduleCellOrFail(mapState, cell);
      }
    }

    for (const mapId of mapsToFetch) {
      this.requestMapIndex(mapId);
    }
  }

  /**
   * Requests `{tilesBaseUrl}/walk/v1/{mapId}/index.json` at `PRIORITY_BAND_ROUTE` local priority 0.
   *
   * @param mapId - Map identifier.
   */
  private requestMapIndex(mapId: number): void {
    const ctx = this.ctx;
    if (ctx === undefined || this.disposed) {
      return;
    }
    const existing = this.mapStates.get(mapId);
    existing?.controller?.abort();
    const controller = new AbortController();
    const state: MapIndexState = {
      status: "loading",
      cellsByKey: new Map<string, WalkIndexCell>(),
      controller,
    };
    this.mapStates.set(mapId, state);

    const url = `${this.baseUrl}/walk/v1/${String(mapId)}/index.json`;
    const gen = this.routeGeneration;
    ctx.scheduler.request({
      job: { kind: "walk-index", url, mapId },
      priority: schedulerPriority(PRIORITY_BAND_ROUTE, 0),
      signal: controller.signal,
      onResult: (outcome: DecodeOutcome) => {
        this.onMapIndexResult(mapId, gen, controller, outcome);
      },
    });
  }

  /**
   * Handles a `walk-index` decode result and schedules or fails cells belonging to `mapId`.
   *
   * @param mapId - Map identifier.
   * @param gen - Route generation at request time.
   * @param controller - Request abort controller.
   * @param outcome - Decode outcome.
   */
  private onMapIndexResult(mapId: number, gen: number, controller: AbortController, outcome: DecodeOutcome): void {
    if (this.disposed || this.ctx === undefined || gen !== this.routeGeneration) {
      return;
    }
    const state = this.mapStates.get(mapId);
    if (state === undefined || state.controller !== controller) {
      return;
    }
    state.controller = null;

    const plan = this.plan;
    if (!outcome.ok || outcome.payload === null) {
      state.status = "none";
      state.cellsByKey.clear();
      if (plan !== null) {
        for (const cell of plan.cells) {
          if (cell.mapId !== mapId) {
            continue;
          }
          const key = cellCacheKey(cell.mapId, cell.wx, cell.wy);
          if (!this.pendingPlanCells.has(key)) {
            continue;
          }
          if (this.walkCache.get(key) !== undefined) {
            this.pendingPlanCells.delete(key);
            continue;
          }
          if (!this.inFlightCells.has(key)) {
            this.walkCache.fail(key);
            this.pendingPlanCells.delete(key);
            this.ctx.logger.debug("route.walk.missing", {
              map_id: cell.mapId,
              wx: cell.wx,
              wy: cell.wy,
              reason: "no_index",
            });
          }
        }
        this.tryFinalizeClassification(plan);
      }
      this.ctx.requestFrame();
      return;
    }

    const index = outcome.payload as WalkIndex;
    const cellsByKey = new Map<string, WalkIndexCell>();
    for (const entry of index.cells) {
      cellsByKey.set(indexCellKey(entry.wx, entry.wy), entry);
    }
    state.status = "loaded";
    state.cellsByKey = cellsByKey;

    if (plan !== null) {
      for (const cell of plan.cells) {
        if (cell.mapId !== mapId) {
          continue;
        }
        const key = cellCacheKey(cell.mapId, cell.wx, cell.wy);
        if (!this.pendingPlanCells.has(key)) {
          continue;
        }
        if (this.walkCache.get(key) !== undefined) {
          this.pendingPlanCells.delete(key);
          continue;
        }
        if (this.inFlightCells.has(key)) {
          continue;
        }
        this.scheduleCellOrFail(state, cell);
      }
      this.tryFinalizeClassification(plan);
    }
    this.ctx.requestFrame();
  }

  /**
   * Schedules a `wwlk` (`structuresOnly: true`) decode job for `cell`, or marks it absent when unavailable.
   *
   * @param mapState - Loaded index state for the cell's map.
   * @param cell - Route plan cell to fetch.
   */
  private scheduleCellOrFail(mapState: MapIndexState, cell: RoutePlanCell): void {
    const ctx = this.ctx;
    if (ctx === undefined || this.disposed) {
      return;
    }
    const key = cellCacheKey(cell.mapId, cell.wx, cell.wy);
    const indexCell = mapState.cellsByKey.get(indexCellKey(cell.wx, cell.wy));
    if (
      indexCell === undefined ||
      indexCell.status === "failed" ||
      indexCell.status === "pending" ||
      indexCell.file === null ||
      indexCell.sha256 === null
    ) {
      const reason = indexCell === undefined ? "absent" : indexCell.status;
      this.walkCache.fail(key);
      this.pendingPlanCells.delete(key);
      ctx.logger.debug("route.walk.missing", {
        map_id: cell.mapId,
        wx: cell.wx,
        wy: cell.wy,
        reason,
      });
      return;
    }

    const frame = this.frames.get(cell.mapId);
    if (frame === null) {
      this.walkCache.fail(key);
      this.pendingPlanCells.delete(key);
      ctx.logger.debug("route.walk.missing", {
        map_id: cell.mapId,
        wx: cell.wx,
        wy: cell.wy,
        reason: "no_frame",
      });
      return;
    }

    const controller = new AbortController();
    const inflight: InFlightCell = {
      key,
      mapId: cell.mapId,
      wx: cell.wx,
      wy: cell.wy,
      controller,
    };
    this.inFlightCells.set(key, inflight);
    this.walkCache.begin(key);

    const url = `${this.baseUrl}/walk/v1/${String(cell.mapId)}/${indexCell.file}`;
    const gen = this.routeGeneration;
    ctx.scheduler.request({
      job: {
        kind: "wwlk",
        url,
        cell: { ...indexCell, mapId: cell.mapId },
        frame,
        structuresOnly: true,
      },
      priority: schedulerPriority(PRIORITY_BAND_ROUTE, cell.order),
      signal: controller.signal,
      onResult: (outcome: DecodeOutcome) => {
        this.onCellResult(inflight, gen, outcome);
      },
    });
  }

  /**
   * Handles a `wwlk` cell decode outcome, retrying index once on `hash_mismatch` before failing the cell.
   *
   * @param inflight - In-flight cell record.
   * @param gen - Route generation at request time.
   * @param outcome - Decode outcome.
   */
  private onCellResult(inflight: InFlightCell, gen: number, outcome: DecodeOutcome): void {
    if (this.disposed || this.ctx === undefined || gen !== this.routeGeneration) {
      return;
    }
    const active = this.inFlightCells.get(inflight.key);
    if (active !== inflight) {
      return;
    }
    this.inFlightCells.delete(inflight.key);

    if (outcome.ok && isHashMismatch(outcome.payload)) {
      if (!this.hashMismatchRetried.has(inflight.key)) {
        this.hashMismatchRetried.add(inflight.key);
        this.walkCache.abort(inflight.key);
        this.mapStates.delete(inflight.mapId);
        this.requestMapIndex(inflight.mapId);
        return;
      }
      this.walkCache.fail(inflight.key);
      this.pendingPlanCells.delete(inflight.key);
      this.ctx.logger.debug("route.walk.missing", {
        map_id: inflight.mapId,
        wx: inflight.wx,
        wy: inflight.wy,
        reason: "hash_mismatch",
      });
    } else if (!outcome.ok || outcome.payload === null || !isCellPayload(outcome.payload)) {
      this.walkCache.fail(inflight.key);
      this.pendingPlanCells.delete(inflight.key);
      this.ctx.logger.debug("route.walk.missing", {
        map_id: inflight.mapId,
        wx: inflight.wx,
        wy: inflight.wy,
        reason: outcome.ok ? "missing" : "failed",
      });
    } else {
      const grid = buildCellGrid(outcome.payload);
      this.walkCache.put(inflight.key, grid);
      this.pendingPlanCells.delete(inflight.key);
    }

    if (this.plan !== null) {
      this.tryFinalizeClassification(this.plan);
    }
    this.ctx.requestFrame();
  }

  /**
   * Runs classification and enqueues sample uploads once every needed cell in `plan.cells` has arrived or failed.
   *
   * @param plan - Active route plan.
   */
  private tryFinalizeClassification(plan: RoutePlan): void {
    if (this.samplesDispatched || this.plan !== plan || this.pendingPlanCells.size > 0) {
      return;
    }
    this.finalizeClassificationAndUpload(plan);
  }

  /**
   * Classifies all route samples against the walk cache, updates counters, logs `route.geometry.ready`,
   * and enqueues chunked sample buffer uploads.
   *
   * @param plan - Active route plan.
   */
  private finalizeClassificationAndUpload(plan: RoutePlan): void {
    this.samplesDispatched = true;
    const stats = classifyRoutePlan(plan, (mapId, wx, wy) => this.walkCache.get(cellCacheKey(mapId, wx, wy)) ?? null);
    this.classStats = stats;

    this.updateCounters(
      this.currentInput?.legs.length ?? 0,
      plan.sampleCount,
      plan.unknownModes.count,
      plan.skippedLegs.length,
    );

    const nowMs = this.ctx !== undefined ? this.ctx.clock.now() * 1000 : 0;
    const durationMs = Math.max(0, nowMs - this.routeSetStartMs);
    this.ctx?.logger.info("route.geometry.ready", {
      samples: plan.sampleCount,
      structure_samples: stats.structureSamples,
      duration_ms: durationMs,
    });

    const gen = this.routeGeneration;
    const sampleBytes = new Uint8Array(plan.samples, 0, plan.sampleCount * ROUTE_SAMPLE_BYTES);
    this.enqueueBufferUpload("samples", sampleBytes, gen, () => {
      this.uploadedSampleCount = plan.sampleCount;
      this.computeDirty = true;
      this.ctx?.requestFrame();
    });
  }

  /**
   * Splits a buffer upload into `<= 1 MiB` jobs queued in `ctx.uploads` under class `"instance-buffer"`
   * with IDs `route/<n>`.
   *
   * @param target - Which GPU buffer to write (`"samples"` or `"segments"`).
   * @param bytes - Full source byte slice.
   * @param gen - Route generation guard against stale execution.
   * @param onComplete - Invoked once the final chunk writes successfully.
   */
  private enqueueBufferUpload(
    target: "samples" | "segments",
    bytes: Uint8Array,
    gen: number,
    onComplete: () => void,
  ): void {
    const ctx = this.ctx;
    if (ctx === undefined || bytes.byteLength === 0) {
      return;
    }

    const totalBytes = bytes.byteLength;
    const chunkCount = Math.ceil(totalBytes / UPLOAD_CHUNK_BYTES);
    for (let c = 0; c < chunkCount; c += 1) {
      const offset = c * UPLOAD_CHUNK_BYTES;
      const end = Math.min(totalBytes, offset + UPLOAD_CHUNK_BYTES);
      const slice = bytes.subarray(offset, end);
      const isLast = c === chunkCount - 1;
      const jobId = `route/${String(++this.nextUploadId)}`;
      let settled = false;

      this.pendingUploadJobs += 1;
      ctx.uploads.enqueue({
        id: jobId,
        class: "instance-buffer",
        bytes: slice.byteLength,
        run: () => {
          if (!settled) {
            settled = true;
            this.pendingUploadJobs = Math.max(0, this.pendingUploadJobs - 1);
          }
          if (this.disposed || gen !== this.routeGeneration || this.gpu === undefined) {
            return false;
          }
          const wrote =
            target === "samples" ? this.gpu.writeSampleSlice(offset, slice) : this.gpu.writeSegmentSlice(offset, slice);
          if (wrote && isLast) {
            onComplete();
          }
          return wrote;
        },
        onCancel: () => {
          if (!settled) {
            settled = true;
            this.pendingUploadJobs = Math.max(0, this.pendingUploadJobs - 1);
          }
        },
      });
    }
  }

  /**
   * Updates segment emphasis fields in the scratch buffer and writes only the contiguous dirty byte range
   * via `queue.writeBuffer`.
   *
   * @param widthFactors - Per-leg width multipliers.
   * @param brightnesses - Per-leg brightness multipliers.
   * @param alphas - Per-leg alpha multipliers.
   */
  private syncDirtyEmphasisSegments(
    widthFactors: Float32Array,
    brightnesses: Float32Array,
    alphas: Float32Array,
  ): void {
    const plan = this.plan;
    const gpu = this.gpu;
    if (plan === null || gpu === undefined || plan.segmentCount === 0) {
      return;
    }

    let minDirty = Number.POSITIVE_INFINITY;
    let maxDirty = -1;

    for (let i = 0; i < plan.segmentCount; i += 1) {
      const legIndex = this.segmentLegIndices[i] as number;
      if (legIndex === STOP_LEG_INDEX || legIndex >= widthFactors.length) {
        continue;
      }

      const baseFlags = this.segmentBaseFlags[i] as number;
      const baseWidth = this.segmentBaseWidths[i] as number;
      const isHighlightHover = legIndex === this.hoveredLeg && (baseFlags & SEGMENT_FLAG_HIGHLIGHT) !== 0;

      const widthFactor = widthFactors[legIndex] as number;
      const brightness = brightnesses[legIndex] as number;
      const alpha = alphas[legIndex] as number;

      const nextWidth = Math.fround(isHighlightHover ? baseWidth * 2 : baseWidth * widthFactor);
      const hlBit = isHighlightHover ? SEGMENT_FLAG_HOVER_HIGHLIGHT : 0;
      const bBits = quantizeBrightness(brightness) << 16;
      const aBits = quantizeAlpha(alpha) << 20;
      const nextFlags = (baseFlags | hlBit | bBits | aBits) >>> 0;

      const wordBase = i * 4;
      if (this.segmentScratchU32[wordBase + 1] !== nextFlags || this.segmentScratchF32[wordBase + 3] !== nextWidth) {
        this.segmentScratchU32[wordBase + 1] = nextFlags;
        this.segmentScratchF32[wordBase + 3] = nextWidth;
        if (i < minDirty) {
          minDirty = i;
        }
        if (i > maxDirty) {
          maxDirty = i;
        }
      }
    }

    if (minDirty <= maxDirty && this.uploadedSegmentCount > 0) {
      const startByte = minDirty * ROUTE_SEGMENT_BYTES;
      const endByte = (maxDirty + 1) * ROUTE_SEGMENT_BYTES;
      gpu.writeSegmentSlice(startByte, this.segmentScratchBytes.subarray(startByte, endByte));
    }
  }

  /**
   * Schedules an asynchronous GPU readback of the heights buffer after the frame's compute pass submits.
   *
   * @param gen - Route generation at dispatch time.
   * @param sampleCount - Number of height floats to read back.
   */
  private scheduleProbeReadback(gen: number, sampleCount: number): void {
    this.probeReadbackInFlight = true;
    queueMicrotask(() => {
      if (this.disposed || this.gpu === undefined || gen !== this.routeGeneration) {
        this.probeReadbackInFlight = false;
        return;
      }
      void this.gpu.readbackProbeHeights(sampleCount).then(
        (heights) => {
          this.probeReadbackInFlight = false;
          if (!this.disposed && gen === this.routeGeneration && heights !== null) {
            this.probeHeights = heights;
          }
        },
        () => {
          this.probeReadbackInFlight = false;
        },
      );
    });
  }

  /**
   * Publishes all 8 route counters through `ctx.stats.setCounter`.
   *
   * @param legs - Number of legs in the active route.
   * @param samples - Number of samples in the active route.
   * @param unknownModes - Number of legs with unknown modes.
   * @param skippedLegs - Number of skipped legs.
   */
  private updateCounters(legs: number, samples: number, unknownModes: number, skippedLegs: number): void {
    const stats = this.ctx?.stats;
    if (stats === undefined) {
      return;
    }
    stats.setCounter("route.legs", legs);
    stats.setCounter("route.samples", samples);
    stats.setCounter("route.structureSamples", this.classStats.structureSamples);
    stats.setCounter("route.structureWithoutPlacement", this.classStats.structureWithoutPlacement);
    stats.setCounter("route.detailSamples", this.classStats.detailSamples);
    stats.setCounter("route.samplesWithoutOverlay", this.classStats.samplesWithoutOverlay);
    stats.setCounter("route.unknownModes", unknownModes);
    stats.setCounter("route.skippedLegs", skippedLegs);
  }
}
