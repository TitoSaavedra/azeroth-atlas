/**
 * Grid layer: ADT cell lines drawn on the ground plane, anti-aliased in the shader at a constant pixel width. It is one
 * full-screen pass in the transparent phase; it implements the `Layer` contract of `core/layer.ts` and uses only the
 * render context.
 */
import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from "../../core/layer.js";
import { GridGpu } from "./adapter.js";
import { GRID_LINE_WIDTH_PX, GRID_UNIFORM_FLOATS, gridUniform } from "./planner.js";

/** Options of {@link createGridLayer}. */
export interface GridLayerOptions {
  /** Layer id, unique in the engine. Defaults to `grid`. */
  readonly id?: string;
  /** Line width in device pixels, greater than zero. Defaults to 1.25. */
  readonly lineWidthPx?: number;
}

/** The grid layer. */
export type GridLayer = Layer;

/**
 * Creates the grid layer.
 *
 * @param options - Line width and layer id.
 * @returns The layer.
 * @throws {RangeError} When the line width is not positive and finite.
 */
export function createGridLayer(options: GridLayerOptions = {}): GridLayer {
  return new GridLayerImpl(options);
}

/**
 * Implementation of {@link GridLayer}, created by {@link createGridLayer}.
 */
class GridLayerImpl implements Layer {
  /** Layer id. */
  readonly id: string;

  /** Line width in device pixels. */
  private readonly lineWidthPx: number;
  /** Context of the current device. Replaced on every init. */
  private ctx: LayerContext | undefined;
  /** GPU objects. */
  private gpu: GridGpu | undefined;
  /** Reusable scratch buffer for the uniform block (zero per-frame allocations). */
  private readonly uniformScratch = new Float32Array(GRID_UNIFORM_FLOATS);
  /** Reusable scratch buffer for double-precision matrix inversion. */
  private readonly invScratch = new Float64Array(16);
  /** Whether the uniform has been committed to the device at least once. */
  private committed = false;

  /**
   * Stores the options. GPU resources are created in `init`.
   *
   * @param options - Layer options.
   * @throws {RangeError} When the line width is not positive and finite.
   */
  constructor(options: GridLayerOptions) {
    const width = options.lineWidthPx ?? GRID_LINE_WIDTH_PX;
    if (!Number.isFinite(width) || width <= 0) {
      throw new RangeError(`grid line width must be positive and finite, got ${String(width)}`);
    }
    this.id = options.id ?? "grid";
    this.lineWidthPx = width;
  }

  /**
   * Builds the uniform buffer, the bind group and the pipeline.
   *
   * @param ctx - Render context of the current device.
   * @returns Resolves once the GPU objects exist.
   * @throws {Error} When the device rejects a resource.
   */
  init(ctx: LayerContext): Promise<void> {
    this.releaseAll();
    this.ctx = ctx;
    this.gpu = new GridGpu(ctx);
    this.gpu.build();
    ctx.logger.info("grid.init", { lineWidthPx: this.lineWidthPx });
    return Promise.resolve();
  }

  /**
   * Computes the uniform into reusable scratch storage and writes it directly to the GPU queue, bypassing the FIFO
   * tile texture upload queue.
   *
   * @param frame - The frame.
   * @returns The activity. The grid is a pure function of the camera, so it never needs a frame of its own.
   */
  update(frame: FrameInfo): LayerActivity {
    const ctx = this.ctx;
    const gpu = this.gpu;
    if (ctx === undefined || gpu === undefined) {
      return { needsFrame: false, activeAnimation: false };
    }
    gpu.touchOwned();
    const { centerX, centerY } = frame.camera.state;
    gridUniform(
      frame.camera.relativeMatrix(centerX, centerY),
      centerX,
      centerY,
      this.lineWidthPx,
      this.uniformScratch,
      this.invScratch,
    );
    if (gpu.writeUniform(this.uniformScratch)) {
      this.committed = true;
    }
    return { needsFrame: false, activeAnimation: false };
  }

  /**
   * Records the grid pass in the transparent phase, once the uniform has reached the device.
   *
   * @param pass - Phase objects. Only the transparent phase records the grid.
   */
  encode(pass: LayerPassContext): void {
    if (pass.phase !== "transparent" || this.gpu === undefined || !this.committed) {
      return;
    }
    this.gpu.encode(pass);
  }

  /**
   * Releases the GPU objects. Safe after a failed init and after a device loss.
   */
  dispose(): void {
    this.releaseAll();
  }

  /**
   * Releases the GPU objects and forgets the context.
   */
  private releaseAll(): void {
    this.gpu?.dispose();
    this.gpu = undefined;
    this.ctx = undefined;
    this.committed = false;
  }
}
