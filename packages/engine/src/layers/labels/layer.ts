/**
 * MSDF labels layer: pure UTF-8 glyph shaping + priority-sorted screen-space 2D AABB collision culling,
 * rendered in one instanced draw per batch in the transparent phase with an immediate procedural MSDF fallback atlas.
 */

import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from "../../core/layer.js";
import { parseGlyphAtlasMetrics } from "../../formats/glyph-atlas.js";
import { LabelsGpu } from "./adapter.js";
import {
  LABEL_INSTANCE_FLOATS,
  LABEL_UNIFORM_FLOATS,
  LabelsPlanner,
  MAX_LABEL_GLYPHS,
  type MapLabel,
} from "./planner.js";

/** Options of {@link createLabelsLayer}. */
export interface LabelsLayerOptions {
  /** Unique layer id. Defaults to `"labels"`. */
  readonly id?: string;
  /** Asset path of the glyph atlas metrics JSON. Defaults to `"tiles/ui/glyphs/metrics.json"`. */
  readonly atlasMetricsPath?: string;
  /** Asset version query value. Defaults to `1`. */
  readonly assetVersion?: number;
}

/** Public interface of the labels layer. */
export interface LabelsLayer extends Layer {
  /**
   * Replaces the active set of map labels.
   *
   * @param labels - Map labels to display.
   */
  setLabels(labels: readonly MapLabel[]): void;
}

/**
 * Creates a {@link LabelsLayer}.
 *
 * @param options - Optional layer id and atlas metrics path.
 * @returns The labels layer instance.
 */
export function createLabelsLayer(options: LabelsLayerOptions = {}): LabelsLayer {
  return new LabelsLayerImpl(options);
}

/**
 * Implementation of {@link LabelsLayer}, created by {@link createLabelsLayer}.
 */
class LabelsLayerImpl implements LabelsLayer {
  /** Layer id. */
  readonly id: string;

  /** Asset path for `glyphs/metrics.json`. */
  private readonly atlasMetricsPath: string;
  /** Asset version for cache busting. */
  private readonly assetVersion: number;
  /** Pure label planner and collision culler. */
  private readonly planner = new LabelsPlanner();
  /** Pre-allocated glyph instance scratch buffer. */
  private readonly glyphScratch = new Float32Array(MAX_LABEL_GLYPHS * LABEL_INSTANCE_FLOATS);
  /** Pre-allocated uniform scratch buffer. */
  private readonly uniformScratch = new Float32Array(LABEL_UNIFORM_FLOATS);
  /** Active render context. */
  private ctx: LayerContext | undefined;
  /** GPU adapter. */
  private gpu: LabelsGpu | undefined;
  /** Abort controller for in-flight atlas requests. */
  private abortController: AbortController | undefined;
  /** Visible glyph count from the last plan. */
  private glyphCount = 0;
  /** Whether the uniform buffer has been written at least once. */
  private committed = false;

  /**
   * Stores layer configuration. GPU resources are created in `init`.
   *
   * @param options - Layer options.
   */
  constructor(options: LabelsLayerOptions) {
    this.id = options.id ?? "labels";
    this.atlasMetricsPath = options.atlasMetricsPath ?? "tiles/ui/glyphs/metrics.json";
    this.assetVersion = options.assetVersion ?? 1;
  }

  /**
   * Replaces the active set of map labels and requests a frame.
   *
   * @param labels - Map labels to display.
   */
  setLabels(labels: readonly MapLabel[]): void {
    this.planner.setLabels(labels);
    this.ctx?.requestFrame();
  }

  /**
   * Allocates GPU resources, immediately uploads the procedural fallback MSDF glyph texture, and schedules an
   * optional background fetch of `glyphs/metrics.json`.
   *
   * @param ctx - Render context of the current device.
   * @returns Resolves once the pipeline and procedural fallback texture are ready.
   * @throws {Error} When VRAM registration or GPU resource creation fails.
   */
  init(ctx: LayerContext): Promise<void> {
    this.releaseAll();
    this.ctx = ctx;
    this.gpu = new LabelsGpu(ctx);
    this.gpu.build();
    this.abortController = new AbortController();
    this.requestAtlasMetrics(ctx, this.abortController.signal);
    ctx.logger.info("labels.init", { atlasMetricsPath: this.atlasMetricsPath });
    return Promise.resolve();
  }

  /**
   * Runs cached UTF-8 shaping and collision culling, uploading GPU buffers only when the camera, viewport, labels,
   * or atlas changed.
   *
   * @param frame - Current frame info.
   * @returns Idle activity (`needsFrame: false, activeAnimation: false`).
   */
  update(frame: FrameInfo): LayerActivity {
    const gpu = this.gpu;
    if (this.ctx === undefined || gpu === undefined) {
      return { needsFrame: false, activeAnimation: false };
    }
    gpu.touchOwned();
    const result = this.planner.plan(frame, this.glyphScratch, this.uniformScratch);
    this.glyphCount = result.glyphCount;
    if (result.changed) {
      if (gpu.writeUniform(this.uniformScratch)) {
        this.committed = true;
      }
      if (result.glyphCount > 0) {
        gpu.writeGlyphs(this.glyphScratch, result.glyphCount);
      }
    }
    return { needsFrame: false, activeAnimation: false };
  }

  /**
   * Records one instanced draw call for all visible glyphs in the transparent pass.
   *
   * @param pass - Phase GPU objects.
   */
  encode(pass: LayerPassContext): void {
    if (pass.phase !== "transparent" || this.gpu === undefined || !this.committed || this.glyphCount <= 0) {
      return;
    }
    this.gpu.encode(pass, this.glyphCount);
  }

  /**
   * Cancels pending requests and releases all GPU objects and registry entries.
   */
  dispose(): void {
    this.releaseAll();
  }

  /**
   * Schedules a non-blocking fetch of `glyphs/metrics.json`. Missing (204) or invalid responses keep the procedural
   * fallback atlas active.
   *
   * @param ctx - Render context.
   * @param signal - Abort signal for layer disposal.
   */
  private requestAtlasMetrics(ctx: LayerContext, signal: AbortSignal): void {
    const url = ctx.assetUrl(this.atlasMetricsPath, this.assetVersion);
    ctx.scheduler.request({
      job: { kind: "json", index: "raw", url, version: this.assetVersion },
      priority: 10,
      signal,
      onResult: (outcome) => {
        if (!outcome.ok || outcome.payload === null || outcome.payload === undefined) {
          ctx.logger.debug("labels.atlas-metrics-unavailable", { url });
          return;
        }
        try {
          const parsed = parseGlyphAtlasMetrics(outcome.payload);
          this.planner.setAtlasMetrics(parsed);
          ctx.requestFrame();
        } catch (error) {
          ctx.logger.warn("labels.atlas-metrics-invalid", {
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
    this.glyphCount = 0;
    this.committed = false;
  }
}
