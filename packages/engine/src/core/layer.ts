import type { AnimationRegistry } from "../clock/animation-registry.js";
import type { Camera } from "./camera.js";
import type { Clock } from "./clock.js";
import type { FrameBudgetView, FrameBudgets } from "./budgets.js";
import type { GpuCapabilities } from "./device.js";
import type { Logger } from "./logger.js";
import type { PickRegistry } from "./picking.js";
import type { BufferPool, ResourceRegistry, TexturePool, UploadQueue } from "./resources.js";
import type { Scheduler } from "./scheduler.js";
import type { TilePlanner } from "./tiles.js";

/** Render phases in encode order (map-renderer F7). */
export type PassPhase = "compute" | "opaque" | "shadows" | "transparent" | "picking";

/**
 * What a layer reports after `update`. The frame loop keeps running while any layer reports `needsFrame`.
 */
export interface LayerActivity {
  /** The layer has work that needs another frame (pending tiles, a running fade). */
  readonly needsFrame: boolean;
  /** The layer runs an animation on the clock (water, wind, pulses, transports). */
  readonly activeAnimation: boolean;
  /**
   * The layer needs the compute phase in this frame even if it does not declare compute statically. Set it to `true`
   * only in a frame whose compute inputs changed; it is read for the frame whose `update` returned it, never carried
   * over, and it does not request a frame.
   */
  readonly wantsCompute?: boolean;
}

/** Activity of a layer with nothing to do. */
export const IDLE_LAYER_ACTIVITY: LayerActivity = { needsFrame: false, activeAnimation: false };

/**
 * One frame as seen by layers.
 */
export interface FrameInfo {
  /** Frame counter since the engine started. */
  readonly index: number;
  /** Scaled engine time in seconds. */
  readonly timeSeconds: number;
  /** Scaled frame delta in seconds. */
  readonly deltaSeconds: number;
  /** Canvas width in device pixels. */
  readonly viewportWidth: number;
  /** Canvas height in device pixels. */
  readonly viewportHeight: number;
  /** The camera. Read-only for layers; they call `relativeMatrix` for their origin. */
  readonly camera: Camera;
  /** `true` when animations must be static. */
  readonly reducedMotion: boolean;
}

/**
 * The GPU objects of one render phase. Layers record commands into `renderPass` or `computePass` and never submit.
 */
export interface LayerPassContext {
  /** The phase being encoded. */
  readonly phase: PassPhase;
  /** The frame's command encoder. Layers do not finish it. */
  readonly encoder: GPUCommandEncoder;
  /** The render pass of a render phase, `null` in the compute phase. */
  readonly renderPass: GPURenderPassEncoder | null;
  /** The compute pass of the compute phase, `null` otherwise. */
  readonly computePass: GPUComputePassEncoder | null;
  /** Colour format of the render targets. */
  readonly colorFormat: GPUTextureFormat;
  /** Depth format of the render targets (`depth32float`, reversed-Z). */
  readonly depthFormat: GPUTextureFormat;
  /** Pick ID registry active during the `"picking"` phase; `undefined` in all other phases. */
  readonly pick?: PickRegistry;
}

/** Milestones, warnings and named counters of a layer. Setting a counter never requests a frame. */
export interface LayerStats {
  /**
   * Marks a one-time milestone at the current engine time, for example `first-imagery-frame`.
   *
   * @param name - Milestone name.
   */
  markMilestone(name: string): void;
  /**
   * Adds a warning to the stats snapshot.
   *
   * @param message - English warning text.
   */
  addWarning(message: string): void;
  /**
   * Sets the current value of one counter; it keeps that value until set again.
   *
   * @param name - Dotted camelCase name, matching `/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$/` (`route.legs`).
   * @param value - Finite number.
   * @throws {RangeError} When the name does not match or the value is not finite.
   */
  setCounter(name: string, value: number): void;
}

/**
 * Everything a layer may use. It is the only way a layer reaches the engine (design section 3: a layer depends only on
 * `Layer`, `RenderContext`, `Scheduler` and `Clock`).
 */
export interface RenderContext {
  /** The current GPU device. Layers rebuild their pipelines in `init` after a device restore. */
  readonly gpu: GPUDevice;
  /** Capability report. */
  readonly capabilities: GpuCapabilities;
  /** Colour format of the canvas. */
  readonly canvasFormat: GPUTextureFormat;
  /** Depth format of the targets. */
  readonly depthFormat: GPUTextureFormat;
  /** Clock values for animation. */
  readonly clock: Pick<Clock, "now" | "paused" | "timeScale" | "reducedMotion">;
  /**
   * Registry of named animations shared by the layers. An active animation keeps the frame loop running while it is
   * active.
   */
  readonly animations: AnimationRegistry;
  /** Decode requests to workers. */
  readonly scheduler: Scheduler;
  /** Resource descriptors. */
  readonly registry: ResourceRegistry;
  /** Textures the layer allocates. */
  readonly textures: TexturePool;
  /** Buffers the layer allocates. */
  readonly buffers: BufferPool;
  /** Byte-budgeted write queue. */
  readonly uploads: UploadQueue;
  /** Quadtree selection. */
  readonly tiles: TilePlanner;
  /** Frame budgets (the numbers, for layers that size their work). */
  readonly budgets: FrameBudgets;
  /** Logger with the layer's id as a field. */
  readonly logger: Logger;
  /** Milestones, warnings and named counters. */
  readonly stats: LayerStats;
  /**
   * Builds the URL of an asset. The version becomes the `v` query (design section 5).
   *
   * @param path - Path relative to the asset base, for example `tiles/world/8/12/34.ktx2`.
   * @param version - Asset version (`importedAtMs`).
   * @returns Absolute or base-relative URL string.
   */
  assetUrl(path: string, version: number): string;
  /** Asks the frame loop to run one frame, for example after a tile arrives. */
  requestFrame(): void;
}

/** The context given to `Layer.init`. Same object as {@link RenderContext}. */
export type LayerContext = RenderContext;

/** Lifecycle states of a layer (map-renderer section 7). */
export type LayerLifecycle = "initialising" | "ready" | "hidden" | "failed" | "disposed";

/**
 * A layer (map-renderer, Public API). Layers never import each other and never import the device adapter.
 */
export interface Layer {
  /** Unique id, used by `setLayerVisible` and `removeLayer`. */
  readonly id: string;
  /**
   * Creates pipelines and registers resources. Called again after a device restore.
   *
   * @param ctx - The render context.
   * @returns Resolves when the layer is ready. A rejection hides the layer and emits an error event.
   */
  init(ctx: LayerContext): Promise<void>;
  /**
   * CPU-only planning for one frame. Called only for visible, ready layers.
   *
   * @param frame - The frame.
   * @param budget - Budget numbers for this frame.
   * @returns Activity for the frame loop.
   */
  update(frame: FrameInfo, budget: FrameBudgetView): LayerActivity;
  /**
   * Records commands for one phase. Records only; never blocks. Called once per phase for visible, ready layers.
   *
   * @param pass - The phase's GPU objects.
   * @param frame - The frame.
   */
  encode(pass: LayerPassContext, frame: FrameInfo): void;
  /**
   * Releases pipelines and resources. Must be safe to call after a failed `init`.
   */
  dispose(): void;
}
