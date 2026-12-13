/**
 * Imagery layer: world imagery tiles from the `/tiles/world` pyramid, drawn flat on the ground plane and offered to
 * the terrain layer as a texture source. It implements the `Layer` contract of `core/layer.ts`. Decodes go through the
 * scheduler and the worker pool, writes go through the upload queue with the byte budget, and the frame reports its
 * activity so the loop idles when nothing changes (map-renderer T1, F2, F5, F6, A3).
 */
import { tiltFactorFromPitch } from "../../camera/projection.js";
import type { Camera } from "../../core/camera.js";
import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from "../../core/layer.js";
import {
  PRIORITY_BAND_IMAGERY,
  PRIORITY_BAND_IMAGERY_OVERVIEW,
  schedulerPriority,
  type ScheduleRequest,
} from "../../core/scheduler.js";
import type { TileId } from "../../core/tiles.js";
import type { DecodeJob, DecodeOutcome } from "../../core/workers.js";
import { planTiles } from "../../tiles/planner.js";
import { parentTileId, tileKey } from "../../tiles/tile-id.js";
import {
  IMAGERY_MAX_DATA_ZOOM,
  IMAGERY_TILE_PX,
  OVERZOOM_MAX_LEVELS,
  tileBoundsYards,
} from "../../tiles/world-grid.js";
import { FRAME_HEADER_FLOATS, IMAGERY_TEXTURE_ID, INSTANCE_FLOATS, MAX_IMAGERY_DRAWS, ImageryGpu } from "./adapter.js";
import {
  DEFAULT_MAX_FALLBACK_LEVELS,
  IMAGERY_FADE_SECONDS,
  ImageryResidency,
  type ImageryDraw,
  type ImageryRecord,
  type ImageryWanted,
  type SlotLayout,
  overviewPinMaxZoom,
  planImageryDraws,
  resolveImageryAncestor,
  slotCountFor,
  slotLayoutFor,
} from "./planner.js";

/** Default VRAM budget of the imagery pool in mebibytes (map-renderer F6, starting value). */
const DEFAULT_IMAGERY_BUDGET_MB = 512;

/** Most new decode requests issued in one frame. Keeps the scheduler queue short during fast camera moves. */
const MAX_NEW_REQUESTS_PER_FRAME = 24;

/** Texture format of the WebP path. `copyExternalImageToTexture` needs an RGBA8 destination. */
const WEBP_TEXTURE_FORMAT = "rgba8unorm";

/** Pitch threshold in degrees below which the camera is treated as flat 2D. */
const FLAT_PITCH_EPSILON_DEG = 0.01;

/** Vertical exaggeration matching the terrain layer so 2.5D imagery culling matches terrain bounds. */
const IMAGERY_TERRAIN_EXAGGERATION = 0.55;

/** Root overview tile id (`0/0/0`). */
const ROOT_TILE_ID: TileId = { z: 0, x: 0, y: 0 };

/** Canonical key of {@link ROOT_TILE_ID}. */
const ROOT_TILE_KEY = "0/0/0";

/** Options of {@link createImageryLayer}. */
export interface ImageryLayerOptions {
  /** Layer id, unique in the engine. Defaults to `imagery`. */
  readonly id?: string;
  /**
   * Container of the tiles. `ktx2` (Basis UASTC, transcoded in the worker to the device's compressed format) is the
   * target. `webp` is the fallback and export container, decoded to a bitmap and copied into an RGBA8 array.
   */
  readonly tileFormat: "ktx2" | "webp";
  /** Asset version (`importedAtMs`) that the tile URLs carry. */
  readonly assetVersion: number;
  /** VRAM budget of the tile pool in mebibytes. Defaults to 512 (the imagery class budget). */
  readonly vramBudgetMb?: number;
  /** Ancestors searched for a stand-in while a child loads. Defaults to 3. */
  readonly maxFallbackLevels?: number;
  /** Refinement threshold of the quadtree in pixels. Defaults to 1. */
  readonly errorThresholdPx?: number;
  /**
   * Raw terrain elevation bounds in yards for 2.5D frustum culling so imagery selects the same elevated tiles as
   * terrain. Scaled by vertical exaggeration and tilt in 2.5D; flattened to `{ min: 0, max: 0 }` in 2D.
   */
  readonly heightRangeYards?: { readonly min: number; readonly max: number };
}

/** A tile as the terrain layer samples it: the texture-array layer and the UV rectangle of the footprint. */
export interface ImagerySample {
  /** Texture-array layer. */
  readonly layer: number;
  /** UV offset of the footprint inside the layer. */
  readonly uvOffset: readonly [number, number];
  /** UV scale of the footprint inside the layer. */
  readonly uvScale: number;
}

/** The texture array the terrain layer samples. The imagery layer publishes it; the terrain layer receives it. */
export interface ImageryAtlas {
  /** Id of the texture in the texture pool. */
  readonly textureId: string;
  /**
   * Finds the ready tile that covers a footprint: the tile itself or its nearest ready ancestor. The tile is touched so
   * the LRU keeps it for this frame.
   *
   * @param id - The footprint.
   * @returns The sample, or `null` when no covering tile is ready.
   */
  resolve(id: TileId): ImagerySample | null;
}

/** One tile as the loading-chunks overlay shows it. */
export interface ImageryChunk {
  /** The tile. */
  readonly id: TileId;
  /** `queued` (requested), `uploading` (decoded, waiting for the budget), `ready` or `failed`. */
  readonly state: "queued" | "uploading" | "ready" | "failed";
}

/** Read access to the tile states, for the loading-chunks overlay. */
export interface ImageryChunks {
  /** Changes whenever a tile changes state. Compare it with the value read last time. */
  readonly revision: number;
  /**
   * Lists the tiles that are loading or loaded. Missing tiles are not listed.
   *
   * @returns A new array.
   */
  snapshot(): readonly ImageryChunk[];
}

/** The imagery layer. */
export interface ImageryLayer extends Layer {
  /** The texture array, for the terrain layer. */
  readonly atlas: ImageryAtlas;
  /** Tile states, for the loading-chunks overlay. */
  readonly chunks: ImageryChunks;
}

/** Source of one tile write: KTX2 level-0 bytes, or a decoded WebP bitmap. */
type TileSource =
  | { readonly kind: "bytes"; readonly bytes: Uint8Array; readonly bytesPerRow: number; readonly blockRows: number }
  | { readonly kind: "bitmap"; readonly bitmap: ImageBitmap };

/** A decode request in flight. */
interface InFlight {
  /** The record the decode belongs to. */
  readonly record: ImageryRecord;
  /** Aborts the decode when the tile is no longer needed. */
  readonly controller: AbortController;
}

/**
 * Creates the imagery layer.
 *
 * @param options - Tile format, asset version and pool settings.
 * @returns The layer. Add it with `engine.addLayer`.
 * @throws {RangeError} When the budget or the fallback depth is not valid.
 */
export function createImageryLayer(options: ImageryLayerOptions): ImageryLayer {
  return new ImageryLayerImpl(options);
}

/**
 * Builds the URL of a tile without its version query. The decode job adds the version itself.
 *
 * @param ctx - Layer context that builds asset URLs.
 * @param path - Path relative to the asset base.
 * @param version - Asset version.
 * @returns The URL without the `v` query.
 */
function unversionedUrl(ctx: LayerContext, path: string, version: number): string {
  const full = ctx.assetUrl(path, version);
  const suffix = `?v=${encodeURIComponent(String(version))}`;
  return full.endsWith(suffix) ? full.slice(0, -suffix.length) : full;
}

/**
 * Reads the level-0, layer-0 image of a KTX2 decode result and checks its row layout against the pool.
 *
 * @param payload - The decode payload (the transcoder result).
 * @param layout - The expected layout of one tile.
 * @returns The write source, or `null` when the payload does not describe one tile of the pool format.
 */
function ktx2Level0(payload: unknown, layout: SlotLayout): TileSource | null {
  if (typeof payload !== "object" || payload === null || !("images" in payload) || !Array.isArray(payload.images)) {
    return null;
  }
  for (const candidate of payload.images as readonly unknown[]) {
    if (typeof candidate !== "object" || candidate === null) {
      continue;
    }
    const image = candidate as {
      readonly level?: unknown;
      readonly layer?: unknown;
      readonly bytes?: unknown;
      readonly bytesPerRow?: unknown;
      readonly blockRows?: unknown;
    };
    if (image.level !== 0 || image.layer !== 0) {
      continue;
    }
    if (
      !(image.bytes instanceof Uint8Array) ||
      image.bytesPerRow !== layout.bytesPerRow ||
      image.blockRows !== layout.blockRows
    ) {
      return null;
    }
    return { kind: "bytes", bytes: image.bytes, bytesPerRow: layout.bytesPerRow, blockRows: layout.blockRows };
  }
  return null;
}

/**
 * Releases the bitmap of a source that will not be written. Bytes need no release.
 *
 * @param source - The source of a tile that is dropped.
 */
function closeSource(source: TileSource): void {
  if (source.kind === "bitmap") {
    source.bitmap.close();
  }
}

/**
 * Releases a decode payload when it exposes an `ImageBitmap`-compatible `close()` method.
 *
 * @param payload - Raw decode outcome payload.
 */
function closePayloadIfBitmap(payload: unknown): void {
  if (
    typeof payload === "object" &&
    payload !== null &&
    "close" in payload &&
    typeof (payload as { readonly close: unknown }).close === "function"
  ) {
    (payload as { close(): void }).close();
  }
}

/**
 * Computes the scheduler priority of an imagery tile, placing overview tiles (`z <= 1`) ahead of regular imagery.
 *
 * @param id - The imagery tile id.
 * @param localPriority - Distance or urgency value within the band.
 * @returns Numeric scheduler priority (lower runs first).
 */
function imageryPriority(id: TileId, localPriority: number): number {
  if (id.z <= 1) {
    const clamped = Number.isFinite(localPriority) ? Math.min(999, Math.max(0, Math.round(localPriority))) : 999;
    return schedulerPriority(PRIORITY_BAND_IMAGERY_OVERVIEW, id.z * 1000 + clamped);
  }
  const rounded = Number.isFinite(localPriority) ? Math.round(localPriority) : Number.POSITIVE_INFINITY;
  return schedulerPriority(PRIORITY_BAND_IMAGERY, rounded);
}

/**
 * Implementation of {@link ImageryLayer}, created by {@link createImageryLayer}.
 */
class ImageryLayerImpl implements ImageryLayer {
  /** Layer id. */
  readonly id: string;
  /** Texture array published to the terrain layer. */
  readonly atlas: ImageryAtlas;
  /** Tile states published to the overlay. */
  readonly chunks: ImageryChunks;

  /** Settings of the layer. */
  private readonly options: ImageryLayerOptions;
  /** Context of the current device. Replaced on every init. */
  private ctx: LayerContext | undefined;
  /** GPU objects. */
  private gpu: ImageryGpu | undefined;
  /** Residency table. */
  private residency: ImageryResidency | undefined;
  /** Row layout of one tile in the pool format. */
  private layout: SlotLayout | undefined;
  /** Decodes that have not returned, by tile key. */
  private readonly inFlight = new Map<string, InFlight>();
  /** Decoded tile sources waiting in the upload queue, keyed by tile key for bitmap cleanup on cancel/evict/dispose. */
  private readonly pendingSources = new Map<string, TileSource>();
  /** Uncovered footprints requested by terrain via `atlas.resolve()` during the previous frame. */
  private readonly pendingTerrainNeeds = new Map<string, TileId>();
  /** Pre-allocated scratch buffer for per-frame camera uniform and tile instance data. */
  private readonly frameScratch = new Float32Array(FRAME_HEADER_FLOATS + MAX_IMAGERY_DRAWS * INSTANCE_FLOATS);
  /** Reusable set of currently needed tile keys to avoid per-frame allocations. */
  private readonly neededKeys = new Set<string>();
  /** Instances committed to the device for the current frame. */
  private committedDraws = 0;
  /** Engine time of the frame being updated, in seconds. Upload jobs stamp the ready time with it. */
  private now = 0;
  /** Set during an update when at least one tile is still fading in. */
  private fading = false;
  /** Set once the draw-overflow warning was logged. */
  private overflowLogged = false;
  /** Set when another layer (terrain) sampled `atlas.resolve()` during the current frame. */
  private atlasSampledThisFrame = false;
  /** Count of `atlas.resolve()` calls that resolved to a ready tile during the current frame. */
  private atlasResolvedThisFrame = 0;
  /** Set once the `first-imagery-frame` milestone has been recorded. */
  private firstImageryFrameMarked = false;

  /**
   * Stores the options. GPU resources are created in `init`.
   *
   * @param options - Layer options.
   * @throws {RangeError} When the budget is not positive, the fallback depth is not a non-negative integer, or the
   * height range is inverted.
   */
  constructor(options: ImageryLayerOptions) {
    if (options.vramBudgetMb !== undefined && !(options.vramBudgetMb > 0)) {
      throw new RangeError("imagery VRAM budget must be positive");
    }
    if (
      options.maxFallbackLevels !== undefined &&
      (!Number.isInteger(options.maxFallbackLevels) || options.maxFallbackLevels < 0)
    ) {
      throw new RangeError("imagery fallback levels must be a non-negative integer");
    }
    if (options.heightRangeYards !== undefined && !(options.heightRangeYards.min <= options.heightRangeYards.max)) {
      throw new RangeError("imagery height range is inverted");
    }
    this.id = options.id ?? "imagery";
    this.options = options;
    this.atlas = {
      textureId: IMAGERY_TEXTURE_ID,
      resolve: (id: TileId): ImagerySample | null => this.resolve(id),
    };
    const revision = (): number => this.residency?.revision ?? 0;
    this.chunks = {
      get revision(): number {
        return revision();
      },
      snapshot: (): readonly ImageryChunk[] => this.snapshotChunks(),
    };
  }

  /**
   * Builds the texture array and the frame buffer, and queues the fill of every slot.
   *
   * @param ctx - The render context of the current device.
   * @returns Resolves once the GPU objects exist. The fill finishes over the following frames.
   * @throws {RangeError} When the texture format has no tile layout.
   * @throws {Error} When the device rejects a resource.
   */
  init(ctx: LayerContext): Promise<void> {
    this.releaseAll();
    const textureFormat = this.options.tileFormat === "ktx2" ? ctx.capabilities.textureFormat : WEBP_TEXTURE_FORMAT;
    const layout = slotLayoutFor(textureFormat);
    const budgetBytes = (this.options.vramBudgetMb ?? DEFAULT_IMAGERY_BUDGET_MB) * 1024 * 1024;
    const slotCount = slotCountFor(budgetBytes, layout.slotBytes, ctx.capabilities.limits.maxTextureArrayLayers);

    this.ctx = ctx;
    this.layout = layout;
    this.residency = new ImageryResidency(slotCount, layout.slotBytes);
    this.gpu = new ImageryGpu(ctx, textureFormat, slotCount, slotCount * layout.slotBytes);
    this.gpu.build();
    ctx.logger.info("imagery.init", {
      format: this.options.tileFormat,
      textureFormat,
      slots: slotCount,
      slotBytes: layout.slotBytes,
    });
    return Promise.resolve();
  }

  /**
   * Plans one frame: the tiles to draw, the decodes to request, and the direct frame buffer write.
   *
   * @param frame - The frame.
   * @returns The activity of the layer: `needsFrame` while work is pending, `activeAnimation` while a tile fades.
   */
  update(frame: FrameInfo): LayerActivity {
    const ctx = this.ctx;
    const gpu = this.gpu;
    const residency = this.residency;
    if (ctx === undefined || gpu === undefined || residency === undefined) {
      return { needsFrame: false, activeAnimation: false };
    }
    this.now = frame.timeSeconds;
    this.atlasSampledThisFrame = false;
    this.atlasResolvedThisFrame = 0;
    gpu.touchOwned();
    residency.beginFrame();
    residency.expireFailures(frame.timeSeconds);

    const rawRange = this.options.heightRangeYards;
    let scaledRange: { readonly min: number; readonly max: number } | undefined;
    if (rawRange !== undefined) {
      const scale = IMAGERY_TERRAIN_EXAGGERATION * tiltFactorFromPitch(frame.camera.state.pitchDeg);
      scaledRange = scale <= 0 ? { min: 0, max: 0 } : { min: rawRange.min * scale, max: rawRange.max * scale };
    }

    const selection = planTiles(
      frame.camera.state,
      { widthPx: frame.viewportWidth, heightPx: frame.viewportHeight },
      {
        errorThresholdPx: this.options.errorThresholdPx ?? 1,
        dataMaxZoom: IMAGERY_MAX_DATA_ZOOM,
        overzoomLevels: OVERZOOM_MAX_LEVELS,
        ...(scaledRange === undefined ? {} : { heightRangeYards: scaledRange }),
      },
    );
    this.fading = false;
    const plan = planImageryDraws({
      selection: selection.tiles,
      maxFallbackLevels: this.options.maxFallbackLevels ?? DEFAULT_MAX_FALLBACK_LEVELS,
      lookup: (id: TileId) => residency.record(id),
      lookupByCoords: (z: number, x: number, y: number) => residency.recordByCoords(z, x, y),
      alphaOf: (record: ImageryRecord) => this.alphaOf(record, frame.reducedMotion),
    });

    let draws = plan.draws;
    if (draws.length > MAX_IMAGERY_DRAWS) {
      if (!this.overflowLogged) {
        this.overflowLogged = true;
        ctx.logger.warn("imagery.draw-overflow", { draws: draws.length, limit: MAX_IMAGERY_DRAWS });
      }
      draws = draws.slice(0, MAX_IMAGERY_DRAWS);
    }
    for (const draw of draws) {
      residency.touch(tileKey(draw.source));
    }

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

    const wanted: ImageryWanted[] = [];
    if (pinMaxZoom >= 0) {
      needed.add(ROOT_TILE_KEY);
      if (residency.recordByCoords(0, 0, 0) === undefined) {
        wanted.push({ id: ROOT_TILE_ID, priority: 0 });
      }
    }
    for (const entry of plan.wanted) {
      wanted.push(entry);
    }
    if (this.pendingTerrainNeeds.size > 0) {
      for (const [key, id] of this.pendingTerrainNeeds) {
        const covered = resolveImageryAncestor(id, IMAGERY_MAX_DATA_ZOOM, (z, x, y) =>
          residency.recordByCoords(z, x, y),
        );
        if (covered === null) {
          needed.add(key);
          if (residency.record(id) === undefined) {
            wanted.push({ id, priority: 0 });
          }
        }
      }
      this.pendingTerrainNeeds.clear();
    }

    for (const key of residency.uploadingKeys()) {
      const record = residency.recordByKey(key);
      const isPinnedOverview = record !== undefined && record.id.z <= pinMaxZoom;
      if (needed.has(key) || isPinnedOverview) {
        residency.touch(key);
      } else {
        ctx.uploads.cancel((job) => job.class === "imagery" && job.id === key);
        this.dropPendingSource(key);
        residency.cancelUploading(key);
      }
    }

    const hasMoreWanted = this.requestTiles(wanted, needed, pinMaxZoom, frame.timeSeconds, ctx);
    this.writeFrame(gpu, frame.camera, draws);

    const needsFrame = hasMoreWanted || this.fading;
    return { needsFrame, activeAnimation: this.fading };
  }

  /**
   * Records the imagery draws of the opaque phase. One bind group serves every tile of the frame.
   * Skips flat ground quads in 2.5D when terrain is actively sampling and resolving the imagery atlas, avoiding
   * 100% overdraw while never blanking if terrain resolved zero imagery tiles.
   *
   * @param pass - Phase objects. Only the opaque phase records draws.
   * @param frame - The frame being encoded.
   */
  encode(pass: LayerPassContext, frame: FrameInfo): void {
    if (pass.phase !== "opaque" || this.gpu === undefined) {
      return;
    }
    if (!this.firstImageryFrameMarked && this.committedDraws > 0 && this.ctx !== undefined) {
      this.firstImageryFrameMarked = true;
      this.ctx.stats.markMilestone("first-imagery-frame");
    }
    if (
      frame.camera.state.pitchDeg > FLAT_PITCH_EPSILON_DEG &&
      this.atlasSampledThisFrame &&
      (this.atlasResolvedThisFrame > 0 || this.committedDraws === 0)
    ) {
      return;
    }
    this.gpu.encode(pass, this.committedDraws);
  }

  /**
   * Aborts every decode and releases the GPU objects. Safe after a failed init and after a device loss.
   */
  dispose(): void {
    this.releaseAll();
  }

  /**
   * Starts the decodes of wanted tiles, and aborts decodes of tiles that are no longer needed.
   *
   * @param wanted - Tiles without a record, with their priorities.
   * @param needed - Keys of the tiles the current selection still needs.
   * @param pinMaxZoom - Maximum overview zoom protected from abort.
   * @param nowSeconds - Engine time in seconds.
   * @param ctx - Render context of the current device.
   * @returns `true` when additional wanted tiles remained capped for a later frame.
   */
  private requestTiles(
    wanted: readonly ImageryWanted[],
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
      const { z, x, y } = entry.id;
      const extension = this.options.tileFormat === "ktx2" ? "ktx2" : "webp";
      const url = unversionedUrl(
        ctx,
        `tiles/world/${String(z)}/${String(x)}/${String(y)}.${extension}`,
        this.options.assetVersion,
      );
      const job: DecodeJob =
        this.options.tileFormat === "ktx2"
          ? { kind: "ktx2", url, version: this.options.assetVersion, levels: 1 }
          : { kind: "webp", url, version: this.options.assetVersion };
      const request: ScheduleRequest = {
        job,
        priority: imageryPriority(entry.id, entry.priority),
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
   * @param record - The record of the tile.
   * @param outcome - The decode outcome.
   * @param nowSeconds - Engine time of the frame that delivers the result, in seconds.
   */
  private onDecoded(record: ImageryRecord, outcome: DecodeOutcome, nowSeconds: number): void {
    const ctx = this.ctx;
    const residency = this.residency;
    const layout = this.layout;
    if (ctx === undefined || residency === undefined || layout === undefined) {
      if (outcome.ok) {
        closePayloadIfBitmap(outcome.payload);
      }
      return;
    }
    if (this.inFlight.get(record.key)?.record === record) {
      this.inFlight.delete(record.key);
    }
    if (residency.record(record.id) !== record) {
      if (outcome.ok) {
        closePayloadIfBitmap(outcome.payload);
      }
      return;
    }
    if (!outcome.ok) {
      residency.markFailed(record, nowSeconds);
      ctx.logger.error("imagery.tile-failed", outcome.error, { tile: record.key });
      return;
    }
    if (outcome.payload === null || outcome.payload === undefined) {
      residency.markMissing(record);
      ctx.logger.debug("imagery.tile-missing", { tile: record.key });
      return;
    }

    let source: TileSource | null;
    if (this.options.tileFormat === "ktx2") {
      source = ktx2Level0(outcome.payload, layout);
      if (source === null) {
        closePayloadIfBitmap(outcome.payload);
      }
    } else if (
      outcome.payload instanceof ImageBitmap &&
      outcome.payload.width === IMAGERY_TILE_PX &&
      outcome.payload.height === IMAGERY_TILE_PX
    ) {
      source = { kind: "bitmap", bitmap: outcome.payload };
    } else {
      closePayloadIfBitmap(outcome.payload);
      source = null;
    }
    if (source === null) {
      residency.markFailed(record, nowSeconds);
      ctx.logger.error("imagery.tile-shape", new Error("decoded tile does not match the pool layout"), {
        tile: record.key,
      });
      return;
    }
    this.queueTileWrite(record, layout.slotBytes, source, ctx);
  }

  /**
   * Reserves a slot and queues the write of one decoded tile. When the write runs it checks that the record still owns
   * its slot and that the texture object is the same, so a tile evicted or aborted meanwhile is never written over
   * another tile.
   *
   * @param record - The record in state `queued`.
   * @param bytes - Bytes charged against the upload budget.
   * @param source - The decoded tile.
   * @param ctx - Render context of the current device.
   */
  private queueTileWrite(record: ImageryRecord, bytes: number, source: TileSource, ctx: LayerContext): void {
    const residency = this.residency;
    const gpu = this.gpu;
    if (residency === undefined || gpu === undefined) {
      closeSource(source);
      return;
    }
    const reserved = residency.reserveSlot(record, bytes, (evicted) => {
      if (evicted.state === "uploading") {
        ctx.uploads.cancel((job) => job.class === "imagery" && job.id === evicted.key);
        this.dropPendingSource(evicted.key);
      }
    });
    if (!reserved) {
      residency.forget(record.key);
      closeSource(source);
      ctx.logger.debug("imagery.tile-deferred", { tile: record.key, reason: "no-free-slot" });
      return;
    }
    this.dropPendingSource(record.key);
    this.pendingSources.set(record.key, source);
    const texture = gpu.texture();
    const slot = record.slot.index;
    ctx.uploads.enqueue({
      id: record.key,
      class: "imagery",
      bytes,
      onCancel: () => {
        if (this.pendingSources.get(record.key) === source) {
          this.pendingSources.delete(record.key);
          closeSource(source);
        }
        if (this.residency === residency && residency.record(record.id) === record && record.state === "uploading") {
          residency.cancelUploading(record.key);
        }
      },
      run: () => {
        if (this.pendingSources.get(record.key) === source) {
          this.pendingSources.delete(record.key);
        }
        const current = this.ctx;
        const currentGpu = this.gpu;
        const target = currentGpu?.texture();
        if (
          current === undefined ||
          currentGpu === undefined ||
          target === undefined ||
          target !== texture ||
          residency.record(record.id) !== record ||
          record.state !== "uploading" ||
          record.slot.index !== slot
        ) {
          closeSource(source);
          return false;
        }
        const extent = { width: IMAGERY_TILE_PX, height: IMAGERY_TILE_PX, depthOrArrayLayers: 1 };
        if (source.kind === "bitmap") {
          current.gpu.queue.copyExternalImageToTexture(
            { source: source.bitmap },
            { texture: target, origin: { x: 0, y: 0, z: slot } },
            extent,
          );
          source.bitmap.close();
        } else {
          current.gpu.queue.writeTexture(
            { texture: target, mipLevel: 0, origin: { x: 0, y: 0, z: slot } },
            source.bytes.buffer,
            { offset: source.bytes.byteOffset, bytesPerRow: source.bytesPerRow, rowsPerImage: source.blockRows },
            extent,
          );
        }
        residency.markReady(record, this.now);
        current.requestFrame();
        current.logger.debug("imagery.tile-ready", { tile: record.key, slot });
        return true;
      },
    });
  }

  /**
   * Packs the frame buffer (view-projection and one instance per draw) into the reusable scratch array and writes it
   * directly to the GPU queue, bypassing the FIFO tile texture upload queue.
   *
   * @param gpu - GPU objects.
   * @param camera - The camera, for the origin-relative matrix.
   * @param draws - Draws of this frame, already capped.
   */
  private writeFrame(gpu: ImageryGpu, camera: Camera, draws: readonly ImageryDraw[]): void {
    const count = draws.length;
    if (count === 0) {
      this.committedDraws = 0;
      return;
    }
    const originX = camera.state.centerX;
    const originY = camera.state.centerY;
    const data = this.frameScratch;
    data.set(camera.relativeMatrix(originX, originY), 0);
    for (let index = 0; index < count; index += 1) {
      const draw = draws[index];
      if (draw === undefined) {
        continue;
      }
      const bounds = tileBoundsYards(draw.target.z, draw.target.x, draw.target.y);
      const base = FRAME_HEADER_FLOATS + index * INSTANCE_FLOATS;
      data[base] = bounds.minX - originX;
      data[base + 1] = bounds.minY - originY;
      data[base + 2] = bounds.maxX - bounds.minX;
      data[base + 3] = 0;
      data[base + 4] = draw.uvOffset[0];
      data[base + 5] = draw.uvOffset[1];
      data[base + 6] = draw.uvScale;
      data[base + 7] = draw.layer;
      data[base + 8] = draw.alpha;
      data[base + 9] = 0;
      data[base + 10] = 0;
      data[base + 11] = 0;
    }

    const floatCount = FRAME_HEADER_FLOATS + count * INSTANCE_FLOATS;
    if (gpu.writeFrame(data, floatCount)) {
      this.committedDraws = count;
    } else {
      this.committedDraws = 0;
    }
  }

  /**
   * Opacity of a ready tile at the engine time of the frame being updated. Marks the layer as fading while it is
   * below one.
   *
   * @param record - The record.
   * @param reducedMotion - When `true` tiles appear at once.
   * @returns `0..1`; `0` for a tile that is not ready.
   */
  private alphaOf(record: ImageryRecord, reducedMotion: boolean): number {
    if (record.state !== "ready") {
      return 0;
    }
    if (reducedMotion) {
      return 1;
    }
    const alpha = Math.min(1, Math.max(0, (this.now - record.readyAtSeconds) / IMAGERY_FADE_SECONDS));
    if (alpha < 1) {
      this.fading = true;
    }
    return alpha;
  }

  /**
   * Finds the ready tile that covers a footprint via allocation-free arithmetic ancestor walk, and touches it for LRU.
   * Uncovered footprints are recorded so the next imagery update prioritizes them even if callers use differing quadtree
   * thresholds.
   *
   * @param id - The footprint.
   * @returns The sample, or `null` when no covering tile is ready.
   */
  private resolve(id: TileId): ImagerySample | null {
    this.atlasSampledThisFrame = true;
    const residency = this.residency;
    if (residency === undefined) {
      return null;
    }
    const resolved = resolveImageryAncestor(id, IMAGERY_MAX_DATA_ZOOM, (z, x, y) => residency.recordByCoords(z, x, y));
    if (resolved === null) {
      let z = id.z;
      let x = id.x;
      let y = id.y;
      while (z > IMAGERY_MAX_DATA_ZOOM) {
        z -= 1;
        x = Math.floor(x / 2);
        y = Math.floor(y / 2);
      }
      const key = `${String(z)}/${String(x)}/${String(y)}`;
      if (!this.pendingTerrainNeeds.has(key)) {
        this.pendingTerrainNeeds.set(key, { z, x, y });
      }
      return null;
    }
    this.atlasResolvedThisFrame += 1;
    residency.touch(resolved.record.key);
    return {
      layer: resolved.record.slot.index,
      uvOffset: resolved.uvOffset,
      uvScale: resolved.uvScale,
    };
  }

  /**
   * Removes and closes any queued tile source associated with `key`.
   *
   * @param key - Canonical tile key.
   */
  private dropPendingSource(key: string): void {
    const pending = this.pendingSources.get(key);
    if (pending !== undefined) {
      this.pendingSources.delete(key);
      closeSource(pending);
    }
  }

  /**
   * Lists the tiles that are loading or loaded, for the overlay.
   *
   * @returns A new array; empty before init.
   */
  private snapshotChunks(): readonly ImageryChunk[] {
    const residency = this.residency;
    if (residency === undefined) {
      return [];
    }
    const chunks: ImageryChunk[] = [];
    for (const record of residency.all()) {
      if (record.state === "missing") {
        continue;
      }
      chunks.push({ id: record.id, state: record.state });
    }
    return chunks;
  }

  /**
   * Aborts every decode, cancels pending imagery uploads, closes queued bitmaps, releases the GPU objects and forgets
   * the residency. Used by dispose and by a re-init.
   */
  private releaseAll(): void {
    for (const flight of this.inFlight.values()) {
      flight.controller.abort();
    }
    this.inFlight.clear();
    if (this.ctx !== undefined) {
      this.ctx.uploads.cancel((job) => job.class === "imagery");
    }
    for (const source of this.pendingSources.values()) {
      closeSource(source);
    }
    this.pendingSources.clear();
    this.pendingTerrainNeeds.clear();
    this.gpu?.dispose();
    this.gpu = undefined;
    this.residency = undefined;
    this.layout = undefined;
    this.ctx = undefined;
    this.committedDraws = 0;
    this.atlasSampledThisFrame = false;
    this.atlasResolvedThisFrame = 0;
    this.firstImageryFrameMarked = false;
  }
}
