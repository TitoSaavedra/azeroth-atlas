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
   * Records the instanced icon draw call in the transparent pass.
   *
   * @param pass - Phase GPU objects.
   */
  encode(pass: LayerPassContext): void {
    if (pass.phase !== "transparent" || this.gpu === undefined || !this.committed || this.instanceCount <= 0) {
      return;
    }
    this.gpu.encode(pass, this.instanceCount);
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
    const url = ctx.assetUrl(this.atlasIndexPath, this.assetVersion);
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
