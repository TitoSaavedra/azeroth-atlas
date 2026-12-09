/**
 * Grid layer: ADT cell lines drawn on the ground plane, anti-aliased in the shader at a constant pixel width. It is one
 * full-screen pass in the transparent phase; it implements the `Layer` contract of `core/layer.ts` and uses only the
 * render context.
 */
import type { FrameBudgetView } from '../../core/budgets.js';
import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from '../../core/layer.js';
import { GridGpu, GRID_UNIFORM_BYTES } from './adapter.js';
import { GRID_LINE_WIDTH_PX, gridUniform } from './planner.js';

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
  /** Writes queued and not yet run. Used to skip a second write for the same frame. */
  private pendingWrites = 0;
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
      throw new RangeError(`grid line width must be positive and finite, got ${width}`);
    }
    this.id = options.id ?? 'grid';
    this.lineWidthPx = width;
  }

  /**
   * Builds the uniform buffer, the bind group and the pipeline.
   *
   * @param ctx - Render context of the current device.
   * @throws {Error} When the device rejects a resource.
   */
  async init(ctx: LayerContext): Promise<void> {
    this.releaseAll();
    this.ctx = ctx;
    this.gpu = new GridGpu(ctx);
    this.gpu.build();
    ctx.logger.info('grid.init', { lineWidthPx: this.lineWidthPx });
  }

  /**
   * Computes the uniform for this frame and queues its write.
   *
   * @param frame - The frame.
   * @param _budget - Frame budget numbers. The write is small and budgeted by the queue.
   * @returns The activity. The grid is a pure function of the camera, so it never needs a frame of its own.
   */
  update(frame: FrameInfo, _budget: FrameBudgetView): LayerActivity {
    const ctx = this.ctx;
    const gpu = this.gpu;
    if (ctx === undefined || gpu === undefined) {
      return { needsFrame: false, activeAnimation: false };
    }
    const { centerX, centerY } = frame.camera.state;
    const data = gridUniform(frame.camera.relativeMatrix(centerX, centerY), centerX, centerY, this.lineWidthPx);

    this.pendingWrites += 1;
    ctx.uploads.enqueue({
      id: 'grid/uniform',
      class: 'instance-buffer',
      bytes: GRID_UNIFORM_BYTES,
      run: () => {
        this.pendingWrites -= 1;
        if (this.gpu === gpu && gpu.writeUniform(data)) {
          this.committed = true;
        }
      },
    });
    return { needsFrame: this.pendingWrites > 0, activeAnimation: false };
  }

  /**
   * Records the grid pass in the transparent phase, once the uniform has reached the device.
   *
   * @param pass - Phase objects. Only the transparent phase records the grid.
   * @param _frame - The frame; unused.
   */
  encode(pass: LayerPassContext, _frame: FrameInfo): void {
    if (pass.phase !== 'transparent' || this.gpu === undefined || !this.committed) {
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
    this.pendingWrites = 0;
    this.committed = false;
  }
}
