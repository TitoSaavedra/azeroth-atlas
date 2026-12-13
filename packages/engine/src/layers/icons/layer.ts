/**
 * Icons layer: screen-space instanced map pins drawn in the transparent phase with 150 ms hover/selection tweens,
 * GPU pulse animation (frozen under reduced motion), dirty-range instance uploads, and an immediate procedural
 * fallback atlas.
 */

import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from "../../core/layer.js";
import { parseIconAtlasIndex } from "../../formats/icon-atlas.js";
import { IconsGpu } from "./adapter.js";
import {
  ICON_INSTANCE_FLOATS,
  ICON_UNIFORM_FLOATS,
  IconsPlanner,
  MAX_ICON_INSTANCES,
  type IconPin,
} from "./planner.js";

/** Options of {@link createIconsLayer}. */
export interface IconsLayerOptions {
  /** Unique layer id. Defaults to `"icons"`. */
  readonly id?: string;
  /** Asset path of the icon atlas index JSON. Defaults to `"tiles/ui/icons/index.json"`. */
  readonly atlasIndexPath?: string;
  /** Asset version query value. Defaults to `1`. */
  readonly assetVersion?: number;
}

/** Public interface of the icons layer. */
export interface IconsLayer extends Layer {
  /**
   * Replaces the active set of map pins.
   *
   * @param pins - Map pins to display.
   */
  setPins(pins: readonly IconPin[]): void;
  /**
   * Sets the currently hovered pin id, or `null` to clear hover.
   *
   * @param id - Pin id or `null`.
   */
  setHoveredPin(id: string | null): void;
  /**
   * Sets the currently selected pin id, or `null` to clear selection.
   *
   * @param id - Pin id or `null`.
   */
  setSelectedPin(id: string | null): void;
  /**
   * Resolves a numeric `featureId` returned by GPU picking back to the pin's string id.
   *
   * @param featureId - Numeric feature id from {@link PickResult}.
   * @returns Pin string id, or `null` when unknown.
   */
  pinIdForFeature(featureId: number): string | null;
}

/**
 * Creates an {@link IconsLayer}.
 *
 * @param options - Optional layer id and atlas path configuration.
 * @returns The icons layer instance.
 */
export function createIconsLayer(options: IconsLayerOptions = {}): IconsLayer {
  return new IconsLayerImpl(options);
}

/**
 * Implementation of {@link IconsLayer}, created by {@link createIconsLayer}.
 */
class IconsLayerImpl implements IconsLayer {
  /** Layer id. */
  readonly id: string;

  /** Asset path for `icons/index.json`. */
  private readonly atlasIndexPath: string;
  /** Asset version for cache busting. */
  private readonly assetVersion: number;
  /** Pure pin planner. */
  private readonly planner = new IconsPlanner();
  /** Pre-allocated instance scratch buffer (zero per-frame allocations). */
  private readonly instanceScratch = new Float32Array(MAX_ICON_INSTANCES * ICON_INSTANCE_FLOATS);
  /** Pre-allocated uniform scratch buffer. */
  private readonly uniformScratch = new Float32Array(ICON_UNIFORM_FLOATS);
  /** Active render context. */
  private ctx: LayerContext | undefined;
  /** GPU adapter. */
  private gpu: IconsGpu | undefined;
  /** Abort controller for in-flight atlas requests. */
  private abortController: AbortController | undefined;
  /** Number of instances planned in the last `update`. */
  private instanceCount = 0;
  /** Whether the uniform buffer has been written at least once. */
  private committed = false;

  /**
   * Stores layer configuration. GPU resources are created in `init`.
   *
   * @param options - Layer options.
   */
  constructor(options: IconsLayerOptions) {
    this.id = options.id ?? "icons";
    this.atlasIndexPath = options.atlasIndexPath ?? "tiles/ui/icons/index.json";
    this.assetVersion = options.assetVersion ?? 1;
  }

  /**
   * Replaces the active set of map pins and requests a frame.
   *
   * @param pins - Map pins to display.
   */
  setPins(pins: readonly IconPin[]): void {
    this.planner.setPins(pins);
    this.ctx?.requestFrame();
  }

  /**
   * Sets the hovered pin id and requests a frame.
   *
   * @param id - Pin id or `null`.
   */
  setHoveredPin(id: string | null): void {
    this.planner.setHoveredPin(id);
    this.ctx?.requestFrame();
  }

  /**
   * Sets the selected pin id and requests a frame.
   *
   * @param id - Pin id or `null`.
   */
  setSelectedPin(id: string | null): void {
    this.planner.setSelectedPin(id);
    this.ctx?.requestFrame();
  }

  /**
   * Resolves a numeric `featureId` returned by GPU picking back to the pin's string id.
   *
   * @param featureId - Numeric feature id.
   * @returns Pin string id, or `null` when unknown.
   */
  pinIdForFeature(featureId: number): string | null {
    return this.planner.pinIdForFeature(featureId);
  }

  /**
   * Allocates GPU resources, immediately uploads the procedural fallback icon atlas, and schedules an optional
   * background fetch of `icons/index.json`.
   *
   * @param ctx - Render context of the current device.
   * @returns Resolves once the pipeline and procedural fallback atlas are ready.
   * @throws {Error} When VRAM registration or GPU resource creation fails.
   */
  init(ctx: LayerContext): Promise<void> {
    this.releaseAll();
    this.ctx = ctx;
    this.gpu = new IconsGpu(ctx);
    this.gpu.build();
    this.abortController = new AbortController();
    this.requestAtlasIndex(ctx, this.abortController.signal);
    ctx.logger.info("icons.init", { atlasIndexPath: this.atlasIndexPath });
    return Promise.resolve();
  }

  /**
   * Advances hover/selection tweens, uploads only dirty instance byte ranges, and updates the frame uniform.
   *
   * @param frame - Current frame info.
   * @returns Layer activity: `needsFrame` while tweens are running, `activeAnimation` when pulsing pins are active
   * and `reducedMotion` is `false`.
   */
  update(frame: FrameInfo): LayerActivity {
    const gpu = this.gpu;
    if (this.ctx === undefined || gpu === undefined) {
      return { needsFrame: false, activeAnimation: false };
    }
    gpu.touchOwned();
    const result = this.planner.plan(frame, this.instanceScratch, this.uniformScratch);
    this.instanceCount = result.instanceCount;
    if (gpu.writeUniform(this.uniformScratch)) {
      this.committed = true;
    }
    if (result.dirtyRange !== null) {
      gpu.writeInstancesDirty(this.instanceScratch, result.dirtyRange);
    }
    return {
      needsFrame: result.activeTweens,
      activeAnimation: result.hasPulsingPins && !frame.reducedMotion,
    };
  }

  /**
   * Records the instanced icon draw call in the transparent and picking passes.
   *
   * @param pass - Phase GPU objects.
   */
  encode(pass: LayerPassContext): void {
    if (this.gpu === undefined || !this.committed || this.instanceCount <= 0) {
      return;
    }
    if (pass.phase === "transparent") {
      this.gpu.encode(pass, this.instanceCount);
      return;
    }
    if (pass.phase === "picking" && pass.pick !== undefined) {
      let basePickId = 0;
      for (let i = 0; i < this.instanceCount; i += 1) {
        const pid = pass.pick.register(this.id, this.planner.getFeatureId(i));
        if (i === 0) {
          basePickId = pid;
        }
      }
      if (basePickId > 0) {
        this.gpu.encodePick(pass, this.instanceCount, basePickId);
      }
    }
  }

  /**
   * Cancels pending requests and releases all GPU objects and registry entries.
   */
  dispose(): void {
    this.releaseAll();
  }

  /**
   * Schedules a non-blocking fetch of the icon atlas index JSON. Missing (204) or invalid responses keep the
   * procedural fallback atlas active.
   *
   * @param ctx - Render context.
   * @param signal - Abort signal for layer disposal.
   */
  private requestAtlasIndex(ctx: LayerContext, signal: AbortSignal): void {
    const url = unversionedUrl(ctx, this.atlasIndexPath, this.assetVersion);
    ctx.scheduler.request({
      job: { kind: "json", index: "raw", url, version: this.assetVersion },
      priority: 10,
      signal,
      onResult: (outcome) => {
        if (!outcome.ok || outcome.payload === null || outcome.payload === undefined) {
          ctx.logger.debug("icons.atlas-index-unavailable", { url });
          return;
        }
        try {
          const parsed = parseIconAtlasIndex(outcome.payload);
          this.planner.setAtlasIndex(parsed);
          this.requestAtlasTexture(ctx, signal, parsed.atlas.file);
          ctx.requestFrame();
        } catch (error) {
          ctx.logger.warn("icons.atlas-index-invalid", {
            url,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
  }

  /**
   * Optionally fetches the KTX2 icon atlas texture once the atlas index JSON has loaded. Missing (204) or
   * non-RGBA8 payloads keep the procedural fallback atlas active.
   *
   * @param ctx - Render context.
   * @param signal - Abort signal for layer disposal.
   * @param atlasFile - Relative filename from `index.json` (defaults to `"icons.ktx2"`).
   */
  private requestAtlasTexture(ctx: LayerContext, signal: AbortSignal, atlasFile: string): void {
    const dirEnd = this.atlasIndexPath.lastIndexOf("/");
    const dir = dirEnd >= 0 ? this.atlasIndexPath.slice(0, dirEnd + 1) : "";
    const file = atlasFile.length > 0 ? atlasFile : "icons.ktx2";
    const relPath = file.includes("/") ? file : `${dir}${file}`;
    const url = unversionedUrl(ctx, relPath, this.assetVersion);
    ctx.scheduler.request({
      job: { kind: "ktx2", url, version: this.assetVersion, levels: 1 },
      priority: 10,
      signal,
      onResult: (outcome) => {
        if (signal.aborted || this.ctx !== ctx || this.gpu === undefined) {
          return;
        }
        if (!outcome.ok || outcome.payload === null || outcome.payload === undefined) {
          ctx.logger.debug("icons.atlas-texture-unavailable", { url });
          return;
        }
        const rgba = extractRgba8Level0(outcome.payload);
        if (rgba === null) {
          return;
        }
        try {
          this.gpu.uploadAtlasTexture(rgba.width, rgba.height, rgba.bytes, this.assetVersion);
          ctx.requestFrame();
        } catch (error) {
          ctx.logger.warn("icons.atlas-texture-upload-failed", {
            url,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
  }

  /**
   * Releases GPU resources and aborts in-flight requests.
   */
  private releaseAll(): void {
    this.abortController?.abort();
    this.abortController = undefined;
    this.gpu?.dispose();
    this.gpu = undefined;
    this.ctx = undefined;
    this.instanceCount = 0;
    this.committed = false;
  }
}

/**
 * Strips the `?v=<version>` suffix from `ctx.assetUrl` because the worker scheduler appends the version query itself.
 *
 * @param ctx - Render context that builds asset URLs.
 * @param path - Relative asset path.
 * @param version - Asset version.
 * @returns URL without the trailing `v` query parameter.
 */
function unversionedUrl(ctx: LayerContext, path: string, version: number): string {
  const full = ctx.assetUrl(path, version);
  const suffix = `?v=${encodeURIComponent(String(version))}`;
  return full.endsWith(suffix) ? full.slice(0, -suffix.length) : full;
}

/**
 * Extracts level-0 uncompressed RGBA8 pixels from a KTX2 decode payload.
 *
 * @param payload - Decoded KTX2 payload.
 * @returns Width, height and RGBA8 bytes, or `null` when incompatible.
 */
function extractRgba8Level0(
  payload: unknown,
): { readonly width: number; readonly height: number; readonly bytes: Uint8Array } | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const candidate = payload as { readonly images?: unknown };
  if (!Array.isArray(candidate.images) || candidate.images.length === 0) {
    return null;
  }
  const img = candidate.images[0] as {
    readonly width?: unknown;
    readonly height?: unknown;
    readonly bytesPerRow?: unknown;
    readonly blockRows?: unknown;
    readonly bytes?: unknown;
  };
  if (
    typeof img.width !== "number" ||
    typeof img.height !== "number" ||
    img.width <= 0 ||
    img.height <= 0 ||
    img.bytesPerRow !== img.width * 4 ||
    img.blockRows !== img.height ||
    !(img.bytes instanceof Uint8Array) ||
    img.bytes.byteLength !== img.width * img.height * 4
  ) {
    return null;
  }
  return { width: img.width, height: img.height, bytes: img.bytes };
}
