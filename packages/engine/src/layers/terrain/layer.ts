/**
 * Terrain layer: Terrain-RGB heights (`/tiles/dem`) as a displaced grid in 2.5D, flat in 2D. The surface takes its
 * colour from the imagery texture array (passed in as a source), with skirts that hide cracks and normals computed
 * from the heights. It implements the `Layer` contract of `core/layer.ts` and uses only the render context
 * (map-renderer T2 to T4, Y1, A3, F2, F5, F6).
 */
import type { Camera } from "../../core/camera.js";
import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from "../../core/layer.js";
import { PRIORITY_BAND_DEM, schedulerPriority, type ScheduleRequest } from "../../core/scheduler.js";
import type { TerrainSurfaceBatch, TerrainSurfaceSource } from "../../core/terrain-surface.js";
import type { TileId } from "../../core/tiles.js";
import type { DecodeJob, DecodeOutcome } from "../../core/workers.js";
import { DEM_MAX_DATA_ZOOM, OVERZOOM_MAX_LEVELS, tileBoundsYards } from "../../tiles/world-grid.js";
import { planTiles } from "../../tiles/planner.js";
import { tiltFactorFromPitch } from "../../camera/projection.js";
import { parentTileId, tileKey } from "../../tiles/tile-id.js";
import {
  NO_IMAGERY_TEXTURE_BYTES,
  TERRAIN_HEADER_BYTES,
  TERRAIN_INSTANCE_FLOATS,
  MAX_TERRAIN_DRAWS,
  TerrainGpu,
  type TerrainLodBatch,
} from "./adapter.js";
import {
  DEFAULT_TERRAIN_FALLBACK_LEVELS,
  DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
  DEM_SLOT_BYTES,
  DEM_TILE_TEXELS,
  FLAT_PITCH_EPSILON_DEG,
  SKIRT_DEPTH_YARDS,
  TERRAIN_EXAGGERATION,
  TERRAIN_LOD_QUADS,
  TerrainResidency,
  type TerrainDraw,
  type TerrainLodIndex,
  type TerrainRecord,
  type TerrainWanted,
  buildTerrainLodPack,
  effectiveTerrainHeightRange,
  overviewPinMaxZoom,
  planTerrainDraws,
  sunDirection,
} from "./planner.js";

/** Default VRAM budget of the DEM pool in mebibytes (map-renderer F6 starting value). */
const DEFAULT_DEM_BUDGET_MB = 128;

/** Most new DEM requests issued in one frame. */
const MAX_NEW_REQUESTS_PER_FRAME = 16;

/** Default refinement threshold of the DEM quadtree in pixels, matching imagery so 2.5D footprints stay synchronized. */
const DEFAULT_ERROR_THRESHOLD_PX = 1;

/** Root overview DEM tile id (`0/0/0`). */
const ROOT_TILE_ID: TileId = { z: 0, x: 0, y: 0 };

/** Canonical key of {@link ROOT_TILE_ID}. */
const ROOT_TILE_KEY = "0/0/0";

/** Floats in the padded uniform header preceding instance data (`TERRAIN_HEADER_BYTES / 4`). */
const TERRAIN_INSTANCE_START_FLOAT = TERRAIN_HEADER_BYTES / 4;

/** Resolved imagery sample coupled with its terrain draw for single-pass LOD packing. */
interface ResolvedTerrainDraw {
  /** Planned terrain draw. */
  readonly draw: TerrainDraw;
  /** Imagery sample covering the tile, or `null` when unavailable. */
  readonly imagery: {
    readonly layer: number;
    readonly uvOffset: readonly [number, number];
    readonly uvScale: number;
  } | null;
}

/** Sun azimuth in degrees, clockwise from north (the same sun as the buildings, map-renderer Y3). */
const DEFAULT_SUN_AZIMUTH_DEG = 315;

/** Sun elevation in degrees. */
const DEFAULT_SUN_ELEVATION_DEG = 45;

/** Imagery colour source the terrain samples. The imagery layer provides it. */
export interface TerrainImagerySource {
  /** Id of the imagery texture array in the texture pool. */
  readonly textureId: string;
  /**
   * Finds the ready imagery tile that covers a footprint.
   *
   * @param id - The footprint.
   * @returns The layer and UV rectangle, or `null` when no covering tile is ready.
   */
  resolve(
    id: TileId,
  ): { readonly layer: number; readonly uvOffset: readonly [number, number]; readonly uvScale: number } | null;
}

/** Options of {@link createTerrainLayer}. */
export interface TerrainLayerOptions {
  /** Layer id, unique in the engine. Defaults to `terrain`. */
  readonly id?: string;
  /** Asset version (`importedAtMs`) that the tile URLs carry. */
  readonly assetVersion: number;
  /** Imagery to colour the surface with. Without it the surface is grey. */
  readonly imagery?: TerrainImagerySource;
  /** VRAM budget of the DEM pool in mebibytes. Defaults to 128. */
  readonly vramBudgetMb?: number;
  /** Ancestors searched for a DEM stand-in. Defaults to 3. */
  readonly maxFallbackLevels?: number;
  /** Refinement threshold in pixels. Defaults to 1. */
  readonly errorThresholdPx?: number;
  /**
   * Lowest and highest heights in yards, used to cull tiles. Defaults to the full Terrain-RGB range, which is always
   * correct; narrowing it needs the real height range of the data.
   */
  readonly heightRangeYards?: { readonly min: number; readonly max: number };
  /** Sun azimuth in degrees, clockwise from north. Defaults to 315. */
  readonly sunAzimuthDeg?: number;
  /** Sun elevation in degrees, between 0 and 90. Defaults to 45. */
  readonly sunElevationDeg?: number;
}

/** One tile as the loading-chunks overlay shows it. */
export interface TerrainChunk {
  /** The DEM tile. */
  readonly id: TileId;
  /** `queued`, `uploading`, `ready` or `failed`. */
  readonly state: "queued" | "uploading" | "ready" | "failed";
}

/** Read access to the DEM tile states, for the loading-chunks overlay. */
export interface TerrainChunks {
  /** Changes whenever a DEM tile changes state. */
  readonly revision: number;
  /**
   * Lists the DEM tiles that are loading or loaded. Missing tiles are not listed.
   *
   * @returns A new array.
   */
  snapshot(): readonly TerrainChunk[];
}

/** The terrain layer. */
export interface TerrainLayer extends Layer {
  /** DEM tile states, for the loading-chunks overlay. */
  readonly chunks: TerrainChunks;
  /** Read-only view of the terrain as drawn, for overlays that sit on it. The same object for the layer's life. */
  readonly surface: TerrainSurfaceSource;
}

/** A decode request in flight. */
interface InFlight {
  /** The record. */
  readonly record: TerrainRecord;
  /** Aborts the decode when the tile is no longer needed. */
  readonly controller: AbortController;
}

/** Decoded DEM tile: RGBA8 pixels, row by row from the top. */
interface DemPixels {
  /** Width in texels. */
  readonly width: number;
  /** Height in texels. */
  readonly height: number;
  /** RGBA8 pixels. */
  readonly data: Uint8Array;
}

/**
 * Creates the terrain layer.
 *
 * @param options - Asset version, imagery source and pool settings.
 * @returns The layer. Add it after the imagery layer so the imagery texture exists when the terrain binds it.
 * @throws {RangeError} When a budget, a depth or a sun angle is not valid.
 */
export function createTerrainLayer(options: TerrainLayerOptions): TerrainLayer {
  return new TerrainLayerImpl(options);
}

/**
 * Builds the URL of a DEM tile without its version query.
 *
 * @param ctx - Layer context that builds asset URLs.
 * @param id - The DEM tile.
 * @param version - Asset version.
 * @returns The URL without the `v` query.
 */
function unversionedUrl(ctx: LayerContext, id: TileId, version: number): string {
  const full = ctx.assetUrl(`tiles/dem/${String(id.z)}/${String(id.x)}/${String(id.y)}.png`, version);
  const suffix = `?v=${encodeURIComponent(String(version))}`;
  return full.endsWith(suffix) ? full.slice(0, -suffix.length) : full;
}

/**
 * Checks that a decode payload is one RGBA8 DEM tile.
 *
 * @param payload - The decode payload.
 * @returns The pixels, or `null` when the payload has another shape.
 */
function demPixels(payload: unknown): DemPixels | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const candidate = payload as { readonly width?: unknown; readonly height?: unknown; readonly data?: unknown };
  if (
    candidate.width !== DEM_TILE_TEXELS ||
    candidate.height !== DEM_TILE_TEXELS ||
    !(candidate.data instanceof Uint8Array) ||
    candidate.data.byteLength !== DEM_SLOT_BYTES
  ) {
    return null;
  }
  return { width: DEM_TILE_TEXELS, height: DEM_TILE_TEXELS, data: candidate.data };
}

/**
 * Computes the scheduler priority of a DEM tile inside the DEM priority band, keeping overview tiles (`z <= 1`) ahead
 * of finer DEM tiles.
 *
 * @param id - The DEM tile id.
 * @param localPriority - Distance or urgency value within the band.
 * @returns Numeric scheduler priority (lower runs first).
 */
function demPriority(id: TileId, localPriority: number): number {
  if (id.z <= 1) {
    const clamped = Number.isFinite(localPriority) ? Math.min(999, Math.max(0, Math.round(localPriority))) : 999;
    return schedulerPriority(PRIORITY_BAND_DEM, id.z * 1000 + clamped);
  }
  const clamped = Number.isFinite(localPriority) ? Math.min(997_999, Math.max(0, Math.round(localPriority))) : 997_999;
  return schedulerPriority(PRIORITY_BAND_DEM, 2000 + clamped);
}

/**
 * Implementation of {@link TerrainLayer}, created by {@link createTerrainLayer}.
 */
class TerrainLayerImpl implements TerrainLayer {
  /** Layer id. */
  readonly id: string;
  /** DEM tile states published to the overlay. */
  readonly chunks: TerrainChunks;
  /** The displayed terrain published to overlays. */
  readonly surface: TerrainSurfaceSource;

  /** Settings. */
  private readonly options: TerrainLayerOptions;
  /** Context of the current device. Replaced on every init. */
  private ctx: LayerContext | undefined;
  /** GPU objects. */
  private gpu: TerrainGpu | undefined;
  /** Residency table. */
  private residency: TerrainResidency | undefined;
  /** Decodes that have not returned, by key. */
  private readonly inFlight = new Map<string, InFlight>();
  /** Pre-allocated scratch buffer for per-frame uniform and tile instance data. */
  private readonly frameScratch = new Float32Array(
    TERRAIN_INSTANCE_START_FLOAT + MAX_TERRAIN_DRAWS * TERRAIN_INSTANCE_FLOATS,
  );
  /** Reusable set of currently needed DEM tile keys to avoid per-frame allocations. */
  private readonly neededKeys = new Set<string>();
  /** Reusable per-LOD draw buckets (`0` = `32x32`, `1` = `16x16`, `2` = `8x8`). */
  private readonly lodBuckets: readonly [ResolvedTerrainDraw[], ResolvedTerrainDraw[], ResolvedTerrainDraw[]] = [
    [],
    [],
    [],
  ];
  /** Precomputed unit sun vector. */
  private readonly sun: readonly [number, number, number];
  /** Active LOD draw batches committed for the current frame. */
  private readonly committedBatches: TerrainLodBatch[] = [];
  /** Total instances committed for the current frame. */
  private committedDraws = 0;
  /** Set once the draw-overflow warning was logged. */
  private overflowLogged = false;
  /** Floats of the frame buffer the last `writeFrame` wrote; `0` when the frame drew nothing. */
  private writtenFloatCount = 0;
  /** Copy of the floats written in the previous frame, compared with the current ones to detect a change. */
  private readonly keptFloats = new Float32Array(
    TERRAIN_INSTANCE_START_FLOAT + MAX_TERRAIN_DRAWS * TERRAIN_INSTANCE_FLOATS,
  );
  /** Float count of {@link TerrainLayerImpl.keptFloats}. */
  private keptFloatCount = 0;
  /** Origin X of the last written frame, engine-plane yards. */
  private surfaceOriginX = 0;
  /** Origin Y of the last written frame, engine-plane yards. */
  private surfaceOriginY = 0;
  /** Origin X of the previous frame. */
  private keptOriginX = 0;
  /** Origin Y of the previous frame. */
  private keptOriginY = 0;
  /** Drawn batches published as `surface.batches`. Replaced only when they change. */
  private surfaceBatches: readonly TerrainSurfaceBatch[] = [];
  /** DEM view and sampler of the previous frame. */
  private keptDem: { readonly view: GPUTextureView; readonly sampler: GPUSampler } | null = null;
  /** Set once a DEM tile was written to the texture; the surface publishes the DEM from then on. */
  private demWritten = false;
  /** Value of `surface.generation`. */
  private surfaceGeneration = 0;

  /**
   * Stores the options. GPU resources are created in `init`.
   *
   * @param options - Layer options.
   * @throws {RangeError} When a budget is not positive, the fallback depth is not a non-negative integer, a height range is
   * inverted, or a sun angle is not finite.
   */
  constructor(options: TerrainLayerOptions) {
    if (options.vramBudgetMb !== undefined && !(options.vramBudgetMb > 0)) {
      throw new RangeError("terrain VRAM budget must be positive");
    }
    if (
      options.maxFallbackLevels !== undefined &&
      (!Number.isInteger(options.maxFallbackLevels) || options.maxFallbackLevels < 0)
    ) {
      throw new RangeError("terrain fallback levels must be a non-negative integer");
    }
    if (options.heightRangeYards !== undefined && !(options.heightRangeYards.min <= options.heightRangeYards.max)) {
      throw new RangeError("terrain height range is inverted");
    }
    this.id = options.id ?? "terrain";
    this.options = options;
    this.sun = sunDirection(
      options.sunAzimuthDeg ?? DEFAULT_SUN_AZIMUTH_DEG,
      options.sunElevationDeg ?? DEFAULT_SUN_ELEVATION_DEG,
    );
    const revision = (): number => this.residency?.revision ?? 0;
    this.chunks = {
      get revision(): number {
        return revision();
      },
      snapshot: (): readonly TerrainChunk[] => this.snapshotChunks(),
    };
    const frameBuffer = (): GPUBuffer | null => this.gpu?.frameBuffer() ?? null;
    const dem = (): { readonly view: GPUTextureView; readonly sampler: GPUSampler } | null =>
      this.demWritten ? (this.gpu?.demSurface() ?? null) : null;
    const surfaceBatches = (): readonly TerrainSurfaceBatch[] => this.surfaceBatches;
    const surfaceOriginX = (): number => this.surfaceOriginX;
    const surfaceOriginY = (): number => this.surfaceOriginY;
    const generation = (): number => this.surfaceGeneration;
    this.surface = {
      get frameBuffer(): GPUBuffer | null {
        return frameBuffer();
      },
      recordOffsetBytes: TERRAIN_HEADER_BYTES,
      get batches(): readonly TerrainSurfaceBatch[] {
        return surfaceBatches();
      },
      get dem(): { readonly view: GPUTextureView; readonly sampler: GPUSampler } | null {
        return dem();
      },
      get originX(): number {
        return surfaceOriginX();
      },
      get originY(): number {
        return surfaceOriginY();
      },
      get generation(): number {
        return generation();
      },
    };
  }

  /**
   * Builds the DEM texture array, the combined 3-LOD shared grid pack, and the pipeline.
   *
   * @param ctx - Render context of the current device.
   * @returns Resolves once the GPU objects exist.
   * @throws {Error} When the device rejects a resource.
   */
  init(ctx: LayerContext): Promise<void> {
    this.releaseAll();
    const budgetBytes = (this.options.vramBudgetMb ?? DEFAULT_DEM_BUDGET_MB) * 1024 * 1024;
    const slotBudgetBytes = Math.max(0, budgetBytes - NO_IMAGERY_TEXTURE_BYTES);
    const slotCount = Math.max(
      1,
      Math.min(ctx.capabilities.limits.maxTextureArrayLayers, 256, Math.floor(slotBudgetBytes / DEM_SLOT_BYTES)),
    );
    const pack = buildTerrainLodPack();

    this.ctx = ctx;
    this.residency = new TerrainResidency(slotCount);
    this.gpu = new TerrainGpu(ctx, slotCount);
    this.gpu.build(pack, DEM_SLOT_BYTES);
    ctx.logger.info("terrain.init", {
      slots: slotCount,
      lods: TERRAIN_LOD_QUADS,
      vertices: pack.totalVertices,
      indices: pack.totalIndices,
    });
    return Promise.resolve();
  }

  /**
   * Plans one frame: scales the terrain AABB by vertical exaggeration and tilt, requests DEM decodes, and in 2.5D
   * writes per-LOD instances directly to the GPU frame buffer. In 2D (`pitchDeg <= 0.01`), terrain mesh draws are
   * skipped because flat imagery handles 2D cheaply.
   *
   * @param frame - The frame.
   * @returns The activity: `needsFrame` while additional wanted DEM requests were capped for a later frame.
   */
  update(frame: FrameInfo): LayerActivity {
    const activity = this.planFrame(frame);
    this.refreshSurface();
    return activity;
  }

  /**
   * Plans and writes one frame (see {@link TerrainLayerImpl.update}).
   *
   * @param frame - The frame.
   * @returns The activity of the frame.
   */
  private planFrame(frame: FrameInfo): LayerActivity {
    const ctx = this.ctx;
    const gpu = this.gpu;
    const residency = this.residency;
    if (ctx === undefined || gpu === undefined || residency === undefined) {
      return { needsFrame: false, activeAnimation: false };
    }
    gpu.touchOwned();
    residency.beginFrame();
    residency.expireFailures(frame.timeSeconds);

    const pitchDeg = frame.camera.state.pitchDeg;
    const rawRange = this.options.heightRangeYards ?? DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS;
    const scaledRange = effectiveTerrainHeightRange(rawRange, pitchDeg);

    const selection = planTiles(
      frame.camera.state,
      { widthPx: frame.viewportWidth, heightPx: frame.viewportHeight },
      {
        errorThresholdPx: this.options.errorThresholdPx ?? DEFAULT_ERROR_THRESHOLD_PX,
        dataMaxZoom: DEM_MAX_DATA_ZOOM,
        overzoomLevels: OVERZOOM_MAX_LEVELS,
        heightRangeYards: scaledRange,
      },
    );
    const plan = planTerrainDraws(
      selection.tiles,
      this.options.maxFallbackLevels ?? DEFAULT_TERRAIN_FALLBACK_LEVELS,
      (id) => residency.record(id),
      (z, x, y) => residency.recordByCoords(z, x, y),
    );

    const pinMaxZoom = overviewPinMaxZoom(residency.slotCount);
    if (pinMaxZoom >= 0) {
      for (const record of residency.pinnedOverviewRecords()) {
        if (record.state === "ready" || record.state === "uploading") {
          residency.touch(record.key);
        }
      }
    }

    const needed = this.neededKeys;
    needed.clear();
    for (const tile of selection.tiles) {
      needed.add(tileKey(tile.dataId));
      const parent = parentTileId(tile.dataId);
      if (parent !== null) {
        needed.add(tileKey(parent));
      }
    }

    const wanted: TerrainWanted[] = [];
    if (pinMaxZoom >= 0) {
      needed.add(ROOT_TILE_KEY);
      if (residency.recordByCoords(0, 0, 0) === undefined) {
        wanted.push({ id: ROOT_TILE_ID, priority: 0 });
      }
    }
    for (const entry of plan.wanted) {
      wanted.push(entry);
    }

    for (const key of residency.uploadingKeys()) {
      const record = residency.recordByKey(key);
      const isPinnedOverview = record !== undefined && record.id.z <= pinMaxZoom;
      if (needed.has(key) || isPinnedOverview) {
        residency.touch(key);
      } else {
        ctx.uploads.cancel((job) => job.class === "dem" && job.id === key);
        residency.cancelUploading(key);
      }
    }

    if (pitchDeg <= FLAT_PITCH_EPSILON_DEG) {
      const hasMoreWanted = this.requestTiles(wanted, needed, pinMaxZoom, frame.timeSeconds, ctx);
      this.committedBatches.length = 0;
      this.committedDraws = 0;
      this.writtenFloatCount = 0;
      return { needsFrame: hasMoreWanted, activeAnimation: false };
    }

    let draws: readonly TerrainDraw[] = plan.draws;
    if (draws.length > MAX_TERRAIN_DRAWS) {
      if (!this.overflowLogged) {
        this.overflowLogged = true;
        ctx.logger.warn("terrain.draw-overflow", { draws: draws.length, limit: MAX_TERRAIN_DRAWS });
      }
      draws = draws.slice(0, MAX_TERRAIN_DRAWS);
    }
    for (const draw of draws) {
      if (draw.source !== null) {
        residency.touch(tileKey(draw.source));
      }
    }

    const hasMoreWanted = this.requestTiles(wanted, needed, pinMaxZoom, frame.timeSeconds, ctx);
    this.writeFrame(gpu, frame.camera, draws);

    return { needsFrame: hasMoreWanted, activeAnimation: false };
  }

  /**
   * Records the terrain draws of the opaque and picking phases in 2.5D. Skips drawing entirely in 2D
   * (`pitchDeg <= 0.01`).
   *
   * @param pass - Phase objects. Only the `"opaque"` and `"picking"` phases record draws.
   * @param frame - The frame being encoded.
   */
  encode(pass: LayerPassContext, frame: FrameInfo): void {
    if (this.gpu === undefined || this.committedDraws === 0 || frame.camera.state.pitchDeg <= FLAT_PITCH_EPSILON_DEG) {
      return;
    }
    if (pass.phase === "opaque") {
      const imagery = this.imageryTexture();
      this.gpu.encode(pass, this.committedBatches, imagery);
      return;
    }
    if (pass.phase === "picking" && pass.pick !== undefined) {
      const pickId = pass.pick.register(this.id, 0);
      const imagery = this.imageryTexture();
      this.gpu.encodePick(pass, this.committedBatches, imagery, pickId);
    }
  }

  /**
   * Aborts every decode and releases the GPU objects. Safe after a failed init and after a device loss.
   */
  dispose(): void {
    this.releaseAll();
  }

  /**
   * Returns the imagery texture object when an imagery source is configured.
   *
   * @returns The texture, or `undefined` to use the stand-in.
   */
  private imageryTexture(): GPUTexture | undefined {
    const ctx = this.ctx;
    const source = this.options.imagery;
    if (ctx === undefined || source === undefined) {
      return undefined;
    }
    return ctx.textures.get(source.textureId);
  }

  /**
   * Starts the decodes of wanted DEM tiles, and aborts decodes of tiles no longer needed.
   *
   * @param wanted - Tiles without a record.
   * @param needed - Keys of the tiles the selection still needs.
   * @param pinMaxZoom - Maximum overview zoom protected from abort.
   * @param nowSeconds - Engine time in seconds.
   * @param ctx - Render context of the current device.
   * @returns `true` when additional wanted tiles remained capped for a later frame.
   */
  private requestTiles(
    wanted: readonly TerrainWanted[],
    needed: ReadonlySet<string>,
    pinMaxZoom: number,
    nowSeconds: number,
    ctx: LayerContext,
  ): boolean {
    const residency = this.residency;
    if (residency === undefined) {
      return false;
    }
    for (const [key, flight] of this.inFlight) {
      if (!needed.has(key) && flight.record.id.z > pinMaxZoom) {
        flight.controller.abort();
        this.inFlight.delete(key);
        residency.forget(key);
      }
    }

    let issued = 0;
    let deferred = false;
    for (const entry of wanted) {
      if (residency.record(entry.id) !== undefined) {
        continue;
      }
      if (!residency.canReserveSlot()) {
        break;
      }
      if (issued >= MAX_NEW_REQUESTS_PER_FRAME) {
        deferred = true;
        break;
      }
      const record = residency.markQueued(entry.id);
      const controller = new AbortController();
      this.inFlight.set(record.key, { record, controller });
      const job: DecodeJob = {
        kind: "png-terrain",
        url: unversionedUrl(ctx, entry.id, this.options.assetVersion),
        version: this.options.assetVersion,
      };
      const request: ScheduleRequest = {
        job,
        priority: demPriority(entry.id, entry.priority),
        signal: controller.signal,
        onResult: (outcome: DecodeOutcome) => {
          this.onDecoded(record, outcome, nowSeconds);
        },
      };
      ctx.scheduler.request(request);
      issued += 1;
    }
    return deferred;
  }

  /**
   * Handles a decode result: reserves a slot and queues the write, or records the failure or the absence of the tile.
   *
   * @param record - The record.
   * @param outcome - The decode outcome.
   * @param nowSeconds - Engine time of the delivering frame, in seconds.
   */
  private onDecoded(record: TerrainRecord, outcome: DecodeOutcome, nowSeconds: number): void {
    const ctx = this.ctx;
    const residency = this.residency;
    if (ctx === undefined || residency === undefined) {
      return;
    }
    if (this.inFlight.get(record.key)?.record === record) {
      this.inFlight.delete(record.key);
    }
    if (residency.record(record.id) !== record) {
      return;
    }
    if (!outcome.ok) {
      residency.markFailed(record, nowSeconds);
      ctx.logger.error("terrain.tile-failed", outcome.error, { tile: record.key });
      return;
    }
    if (outcome.payload === null || outcome.payload === undefined) {
      residency.markMissing(record);
      ctx.logger.debug("terrain.tile-missing", { tile: record.key });
      return;
    }
    const pixels = demPixels(outcome.payload);
    if (pixels === null) {
      residency.markFailed(record, nowSeconds);
      ctx.logger.error("terrain.tile-shape", new Error("DEM tile is not 512 x 512 RGBA8"), { tile: record.key });
      return;
    }
    const reserved = residency.reserveSlot(record, (evicted) => {
      if (evicted.state === "uploading") {
        ctx.uploads.cancel((job) => job.class === "dem" && job.id === evicted.key);
      }
    });
    if (!reserved) {
      residency.forget(record.key);
      ctx.logger.debug("terrain.tile-deferred", { tile: record.key, reason: "no-free-slot" });
      return;
    }

    const gpu = this.gpu;
    const texture = gpu?.demTexture();
    const slot = record.slot.index;
    ctx.uploads.enqueue({
      id: record.key,
      class: "dem",
      bytes: DEM_SLOT_BYTES,
      onCancel: () => {
        if (this.residency === residency && residency.record(record.id) === record && record.state === "uploading") {
          residency.cancelUploading(record.key);
        }
      },
      run: () => {
        const current = this.ctx;
        if (
          current === undefined ||
          this.gpu === undefined ||
          texture === undefined ||
          residency.record(record.id) !== record ||
          record.state !== "uploading" ||
          record.slot.index !== slot
        ) {
          return false;
        }
        if (this.gpu.writeDemSlot(texture, slot, pixels.data)) {
          residency.markReady(record);
          this.demWritten = true;
          current.requestFrame();
          current.logger.debug("terrain.tile-ready", { tile: record.key, slot });
          return true;
        }
        residency.releaseSlot(record);
        residency.forget(record.key);
        return false;
      },
    });
  }

  /**
   * Buckets terrain draws by LOD (`32x32`, `16x16`, `8x8`), packs the uniform and instances into the reusable scratch
   * buffer, and writes directly to the GPU queue bypassing the FIFO tile texture upload queue.
   *
   * @param gpu - GPU objects.
   * @param camera - The camera, for the origin-relative matrix and the tilt.
   * @param draws - Draws of this frame, already capped.
   */
  private writeFrame(gpu: TerrainGpu, camera: Camera, draws: readonly TerrainDraw[]): void {
    const [b0, b1, b2] = this.lodBuckets;
    b0.length = 0;
    b1.length = 0;
    b2.length = 0;

    const imagery = this.options.imagery;
    for (const draw of draws) {
      const sample = imagery?.resolve(draw.target) ?? null;
      if (imagery !== undefined && draw.layer < 0 && sample === null) {
        continue;
      }
      this.lodBuckets[draw.lod].push({ draw, imagery: sample });
    }

    const totalCount = b0.length + b1.length + b2.length;
    this.committedBatches.length = 0;
    this.writtenFloatCount = 0;
    if (totalCount === 0) {
      this.committedDraws = 0;
      return;
    }

    const originX = camera.state.centerX;
    const originY = camera.state.centerY;
    const data = this.frameScratch;
    data.set(camera.relativeMatrix(originX, originY), 0);
    data[16] = TERRAIN_EXAGGERATION;
    data[17] = tiltFactorFromPitch(camera.state.pitchDeg);
    data[18] = SKIRT_DEPTH_YARDS;
    data[19] = 0;
    data[20] = this.sun[0];
    data[21] = this.sun[1];
    data[22] = this.sun[2];
    data[23] = 0;

    let instanceIndex = 0;
    for (let lodIdx = 0; lodIdx < 3; lodIdx += 1) {
      const bucket = this.lodBuckets[lodIdx];
      if (bucket === undefined || bucket.length === 0) {
        continue;
      }
      const firstInstance = instanceIndex;
      for (const entry of bucket) {
        const { draw, imagery: sample } = entry;
        const bounds = tileBoundsYards(draw.target.z, draw.target.x, draw.target.y);
        const base = TERRAIN_INSTANCE_START_FLOAT + instanceIndex * TERRAIN_INSTANCE_FLOATS;
        data[base] = bounds.minX - originX;
        data[base + 1] = bounds.minY - originY;
        data[base + 2] = bounds.maxX - bounds.minX;
        data[base + 3] = TERRAIN_LOD_QUADS[lodIdx as TerrainLodIndex];
        data[base + 4] = draw.uvOffset[0];
        data[base + 5] = draw.uvOffset[1];
        data[base + 6] = draw.uvScale;
        data[base + 7] = draw.layer;
        data[base + 8] = sample?.uvOffset[0] ?? 0;
        data[base + 9] = sample?.uvOffset[1] ?? 0;
        data[base + 10] = sample?.uvScale ?? 1;
        data[base + 11] = sample?.layer ?? -1;
        instanceIndex += 1;
      }
      this.committedBatches.push({
        lod: lodIdx as TerrainLodIndex,
        firstInstance,
        instanceCount: bucket.length,
      });
    }

    const floatCount = TERRAIN_INSTANCE_START_FLOAT + instanceIndex * TERRAIN_INSTANCE_FLOATS;
    if (gpu.writeFrame(data, floatCount)) {
      this.committedDraws = instanceIndex;
      this.writtenFloatCount = floatCount;
      this.surfaceOriginX = originX;
      this.surfaceOriginY = originY;
    } else {
      this.committedBatches.length = 0;
      this.committedDraws = 0;
    }
  }

  /**
   * Publishes the frame to `surface`: raises `generation` by one when the written floats, the drawn batches, the DEM
   * view or sampler, or the origin differ from the previous frame, and leaves it unchanged otherwise. Keeps a copy of
   * the written floats for the comparison, so a stationary frame costs one pass over them and no allocation.
   */
  private refreshSurface(): void {
    const gpu = this.gpu;
    if (gpu === undefined) {
      return;
    }
    const floatCount = this.writtenFloatCount;
    const data = this.frameScratch;
    const kept = this.keptFloats;
    let changed = floatCount !== this.keptFloatCount;
    for (let index = 0; index < floatCount; index += 1) {
      const value = data[index] ?? 0;
      if (!Object.is(value, kept[index])) {
        changed = true;
        kept[index] = value;
      }
    }
    this.keptFloatCount = floatCount;

    if (this.batchesDiffer()) {
      changed = true;
      this.surfaceBatches = this.committedBatches.map((batch) => ({
        firstRecord: batch.firstInstance,
        count: batch.instanceCount,
        quads: TERRAIN_LOD_QUADS[batch.lod],
      }));
    }

    const dem = this.demWritten ? gpu.demSurface() : null;
    if (dem !== this.keptDem) {
      changed = true;
      this.keptDem = dem;
    }
    if (this.surfaceOriginX !== this.keptOriginX || this.surfaceOriginY !== this.keptOriginY) {
      changed = true;
      this.keptOriginX = this.surfaceOriginX;
      this.keptOriginY = this.surfaceOriginY;
    }
    if (changed) {
      this.surfaceGeneration += 1;
    }
  }

  /**
   * Compares the committed batches with the published ones.
   *
   * @returns `true` when the list, or any run in it, differs.
   */
  private batchesDiffer(): boolean {
    const published = this.surfaceBatches;
    if (published.length !== this.committedBatches.length) {
      return true;
    }
    for (let index = 0; index < published.length; index += 1) {
      const run = published[index];
      const batch = this.committedBatches[index];
      const isSameRun =
        run !== undefined &&
        batch !== undefined &&
        run.firstRecord === batch.firstInstance &&
        run.count === batch.instanceCount &&
        run.quads === TERRAIN_LOD_QUADS[batch.lod];
      if (!isSameRun) {
        return true;
      }
    }
    return false;
  }

  /**
   * Lists the DEM tiles that are loading or loaded, for the overlay.
   *
   * @returns A new array; empty before init.
   */
  private snapshotChunks(): readonly TerrainChunk[] {
    const residency = this.residency;
    if (residency === undefined) {
      return [];
    }
    return residency
      .all()
      .filter((record) => record.state !== "missing")
      .map((record) => ({ id: record.id, state: record.state === "missing" ? "failed" : record.state }));
  }

  /**
   * Aborts every decode, cancels pending DEM uploads, and releases the GPU objects.
   */
  private releaseAll(): void {
    for (const flight of this.inFlight.values()) {
      flight.controller.abort();
    }
    this.inFlight.clear();
    if (this.ctx !== undefined) {
      this.ctx.uploads.cancel((job) => job.class === "dem");
    }
    const hadGpu = this.gpu !== undefined;
    this.gpu?.dispose();
    this.gpu = undefined;
    this.residency = undefined;
    this.ctx = undefined;
    this.committedBatches.length = 0;
    this.committedDraws = 0;
    this.writtenFloatCount = 0;
    this.keptFloatCount = 0;
    this.keptDem = null;
    this.demWritten = false;
    this.surfaceBatches = [];
    this.surfaceOriginX = 0;
    this.surfaceOriginY = 0;
    this.keptOriginX = 0;
    this.keptOriginY = 0;
    if (hadGpu) {
      this.surfaceGeneration += 1;
    }
  }
}
