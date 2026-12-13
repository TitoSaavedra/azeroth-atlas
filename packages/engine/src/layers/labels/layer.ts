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
    const url = unversionedUrl(ctx, this.atlasMetricsPath, this.assetVersion);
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
          this.requestAtlasTexture(ctx, signal, "glyphs.png");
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
   * Optionally fetches the MSDF glyph atlas PNG once `metrics.json` has loaded. Missing (204) or invalid payloads
   * keep the procedural fallback MSDF texture active.
   *
   * @param ctx - Render context.
   * @param signal - Abort signal for layer disposal.
   * @param atlasFile - Relative filename from `metrics.json` (defaults to `"glyphs.png"`).
   */
  private requestAtlasTexture(ctx: LayerContext, signal: AbortSignal, atlasFile: string): void {
    const dirEnd = this.atlasMetricsPath.lastIndexOf("/");
    const dir = dirEnd >= 0 ? this.atlasMetricsPath.slice(0, dirEnd + 1) : "";
    const file = atlasFile.length > 0 ? atlasFile : "glyphs.png";
    const relPath = file.includes("/") ? file : `${dir}${file}`;
    const url = unversionedUrl(ctx, relPath, this.assetVersion);
    ctx.scheduler.request({
      job: { kind: "png-terrain", url, version: this.assetVersion },
      priority: 10,
      signal,
      onResult: (outcome) => {
        if (signal.aborted || this.ctx !== ctx || this.gpu === undefined) {
          return;
        }
        if (!outcome.ok || outcome.payload === null || outcome.payload === undefined) {
          ctx.logger.debug("labels.atlas-texture-unavailable", { url });
          return;
        }
        const pixels = extractRgba8Image(outcome.payload);
        if (pixels === null) {
          return;
        }
        try {
          this.gpu.uploadAtlasTexture(pixels.width, pixels.height, pixels.data, this.assetVersion);
          ctx.requestFrame();
        } catch (error) {
          ctx.logger.warn("labels.atlas-texture-upload-failed", {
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
 * Validates an RGBA8 decoded image payload returned by a `png-terrain` worker job.
 *
 * @param payload - Decoded image payload.
 * @returns Validated `{ width, height, data }`, or `null` when incompatible.
 */
function extractRgba8Image(
  payload: unknown,
): { readonly width: number; readonly height: number; readonly data: Uint8Array } | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const candidate = payload as { readonly width?: unknown; readonly height?: unknown; readonly data?: unknown };
  if (
    typeof candidate.width !== "number" ||
    typeof candidate.height !== "number" ||
    !Number.isInteger(candidate.width) ||
    !Number.isInteger(candidate.height) ||
    candidate.width <= 0 ||
    candidate.height <= 0 ||
    !(candidate.data instanceof Uint8Array) ||
    candidate.data.byteLength !== candidate.width * candidate.height * 4
  ) {
    return null;
  }
  return { width: candidate.width, height: candidate.height, data: candidate.data };
}
