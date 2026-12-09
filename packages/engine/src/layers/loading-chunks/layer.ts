/**
 * Loading-chunks layer: a dev overlay that outlines every imagery and terrain tile in its load state (queued, decoding,
 * uploading, ready or failed). It is on by default and implements the `Layer` contract of `core/layer.ts`; it uses only
 * the render context.
 */
import type { FrameBudgetView } from '../../core/budgets.js';
import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from '../../core/layer.js';
import { ChunkGpu } from './adapter.js';
import {
  CHUNK_CAPACITY,
  CHUNK_INSTANCE_BYTES,
  CHUNK_UNIFORM_BYTES,
  type ChunkEntry,
  type ChunkSource,
  chunkUniform,
  packChunkInstances,
} from './planner.js';

/** Options of {@link createLoadingChunksLayer}. */
export interface LoadingChunksLayerOptions {
  /** Layer id, unique in the engine. Defaults to `loading-chunks`. */
  readonly id?: string;
  /** Tile sources to outline, usually the imagery and the terrain `chunks` properties. */
  readonly sources: readonly ChunkSource[];
}

/** The loading-chunks layer. */
export type LoadingChunksLayer = Layer;

/** Instances packed for one rebuild, with the origin they are relative to. */
interface Rebuild {
  /** Instance floats. */
  readonly data: Float32Array;
  /** Tiles in `data`. */
  readonly count: number;
  /** Origin X in yards. */
  readonly originX: number;
  /** Origin Y in yards. */
  readonly originY: number;
}

/**
 * Creates the loading-chunks layer.
 *
 * @param options - The tile sources to outline and the layer id.
 * @returns The layer.
 * @throws {RangeError} When no source is given.
 */
export function createLoadingChunksLayer(options: LoadingChunksLayerOptions): LoadingChunksLayer {
  return new LoadingChunksLayerImpl(options);
}

/**
 * Implementation of {@link LoadingChunksLayer}, created by {@link createLoadingChunksLayer}.
 */
class LoadingChunksLayerImpl implements Layer {
  /** Layer id. */
  readonly id: string;

  /** Tile sources to outline. */
  private readonly sources: readonly ChunkSource[];
  /** Context of the current device. Replaced on every init. */
  private ctx: LayerContext | undefined;
  /** GPU objects. */
  private gpu: ChunkGpu | undefined;
  /** Source revisions the instances were last packed for. */
  private packedRevisions: readonly number[] | undefined;
  /** Frame writes queued and not yet run. */
  private pendingJobs = 0;
  /** Origin the committed instances are relative to. Undefined until the first rebuild ran. */
  private committedOrigin: { readonly x: number; readonly y: number } | undefined;
  /** Tiles committed to the instance buffer. */
  private committedCount = 0;
  /** Set once the overflow warning was logged. */
  private overflowLogged = false;

  /**
   * Stores the sources. GPU resources are created in `init`.
   *
   * @param options - Layer options.
   * @throws {RangeError} When no source is given.
   */
  constructor(options: LoadingChunksLayerOptions) {
    if (options.sources.length === 0) {
      throw new RangeError('loading-chunks layer needs at least one source');
    }
    this.id = options.id ?? 'loading-chunks';
    this.sources = [...options.sources];
  }

  /**
   * Builds the overlay buffers and the pipeline.
   *
   * @param ctx - Render context of the current device.
   * @throws {Error} When the device rejects a resource.
   */
  async init(ctx: LayerContext): Promise<void> {
    this.releaseAll();
    this.ctx = ctx;
    this.gpu = new ChunkGpu(ctx);
    this.gpu.build();
    ctx.logger.info('loading-chunks.init', { sources: this.sources.length, capacity: CHUNK_CAPACITY });
  }

  /**
   * Repacks the tiles when a source changed, and queues the frame write (uniform, and instances when repacked).
   *
   * @param frame - The frame. Its camera gives the matrix the uniform is built from.
   * @param _budget - Frame budget numbers. The write is small and budgeted by the queue.
   * @returns The activity. The overlay needs a frame only while a write is pending.
   */
  update(frame: FrameInfo, _budget: FrameBudgetView): LayerActivity {
    const ctx = this.ctx;
    const gpu = this.gpu;
    if (ctx === undefined || gpu === undefined) {
      return { needsFrame: false, activeAnimation: false };
    }

    const revisions = this.sources.map((source) => source.revision);
    const changed =
      this.packedRevisions === undefined ||
      revisions.some((revision, index) => revision !== this.packedRevisions?.[index]);

    let rebuild: Rebuild | undefined;
    if (changed) {
      this.packedRevisions = revisions;
      const entries: ChunkEntry[] = [];
      for (const source of this.sources) {
        entries.push(...source.snapshot());
      }
      const { centerX, centerY } = frame.camera.state;
      const packed = packChunkInstances(entries, centerX, centerY);
      if (packed.dropped > 0 && !this.overflowLogged) {
        this.overflowLogged = true;
        ctx.logger.warn('loading-chunks.overflow', { tiles: entries.length, capacity: CHUNK_CAPACITY, dropped: packed.dropped });
      }
      rebuild = { data: packed.data, count: packed.count, originX: centerX, originY: centerY };
    }

    // A rebuild always queues a write. Otherwise one uniform-only write is queued when none is pending, so the matrix
    // follows the camera. The uniform job reads the camera when it runs, so a queued write never goes stale.
    if (rebuild !== undefined || this.pendingJobs === 0) {
      this.queueWrite(gpu, ctx, frame, rebuild);
    }
    return { needsFrame: this.pendingJobs > 0, activeAnimation: false };
  }

  /**
   * Records the overlay in the transparent phase, using the committed instances.
   *
   * @param pass - Phase objects. Only the transparent phase records the overlay.
   * @param _frame - The frame; unused.
   */
  encode(pass: LayerPassContext, _frame: FrameInfo): void {
    if (pass.phase !== 'transparent' || this.gpu === undefined) {
      return;
    }
    this.gpu.encode(pass, this.committedCount);
  }

  /**
   * Releases the GPU objects. Safe after a failed init and after a device loss.
   */
  dispose(): void {
    this.releaseAll();
  }

  /**
   * Queues one frame write. The job writes the instances when it carries a rebuild, then the uniform with the matrix of
   * the committed origin and the camera as it is when the job runs.
   *
   * @param gpu - GPU objects the write targets.
   * @param ctx - Render context of the current device.
   * @param frame - The frame whose camera supplies the matrix.
   * @param rebuild - Instances to write, or `undefined` for a uniform-only write.
   */
  private queueWrite(gpu: ChunkGpu, ctx: LayerContext, frame: FrameInfo, rebuild: Rebuild | undefined): void {
    const camera = frame.camera;
    this.pendingJobs += 1;
    ctx.uploads.enqueue({
      id: rebuild === undefined ? 'loading-chunks/uniform' : 'loading-chunks/instances',
      class: 'instance-buffer',
      bytes: CHUNK_UNIFORM_BYTES + (rebuild === undefined ? 0 : rebuild.count * CHUNK_INSTANCE_BYTES),
      run: () => {
        this.pendingJobs -= 1;
        if (this.gpu !== gpu) {
          return;
        }
        if (rebuild !== undefined) {
          if (!gpu.writeInstances(rebuild.data)) {
            return;
          }
          this.committedOrigin = { x: rebuild.originX, y: rebuild.originY };
          this.committedCount = rebuild.count;
        }
        const origin = this.committedOrigin;
        if (origin === undefined) {
          return;
        }
        gpu.writeUniform(chunkUniform(camera.relativeMatrix(origin.x, origin.y)));
      },
    });
  }

  /**
   * Releases the GPU objects and forgets the committed state.
   */
  private releaseAll(): void {
    this.gpu?.dispose();
    this.gpu = undefined;
    this.ctx = undefined;
    this.packedRevisions = undefined;
    this.pendingJobs = 0;
    this.committedOrigin = undefined;
    this.committedCount = 0;
  }
}
