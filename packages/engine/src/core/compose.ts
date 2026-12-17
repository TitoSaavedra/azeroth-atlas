/**
 * Composition root of the engine (design section 3). The only module that knows every subsystem. It creates each one
 * from its factory, passes the dependencies in, and returns the {@link Engine} facade. It reads the browser globals
 * (`navigator`, `performance`, `requestAnimationFrame`, `Worker`) once, here, and nowhere else in the core.
 */
import { AnimationRegistry } from "../clock/animation-registry.js";
import type { FrameFacts } from "../clock/frame-demand.js";
import { CpuBudget } from "../budget/cpu-budget.js";
import { resolveFrameBudgets } from "../budget/frame-budgets.js";
import { UploadByteBudget } from "../budget/upload-budget.js";
import { createCamera } from "../camera/index.js";
import { EngineClock as ClockImplementation } from "../clock/engine-clock.js";
import { createFrameLoop, type FrameHost, type FrameLoop } from "../clock/frame-loop.js";
import { createDeviceAdapter } from "../device/device-adapter.js";
import { capabilityWarnings, transcodeTargetFor } from "../device/features.js";
import { createConsoleSink } from "../log/console-sink.js";
import { createLogger } from "../log/logger.js";
import { DEFAULT_OTLP_BASE_URL, createTelemetry } from "../log/telemetry.js";
import { createBufferPool } from "../resources/buffer-pool.js";
import { createGpuPickService } from "../picking/pick-service.js";
import { createRegistry } from "../resources/registry.js";
import { DEPTH_FORMAT, createRenderTargets, type RenderTargets } from "../resources/render-targets.js";
import { createTexturePool } from "../resources/texture-pool.js";
import { createUploadQueue } from "../resources/upload-queue.js";
import { FrameStatsAggregator } from "../stats/frame-stats.js";
import { createTilePlanner } from "../tiles/index.js";
import { withVersion } from "../workers/decode-jobs.js";
import { createScheduler } from "../workers/scheduler.js";
import {
  createWorkerPool,
  DECODE_MAX_CONCURRENT_PER_WORKER,
  MAX_DECODE_WORKERS,
  workerPoolSize,
  type WorkerLike,
} from "../workers/pool.js";
import type { Budgets } from "./budgets.js";
import type { Camera, CameraState } from "./camera.js";
import type { Clock, EngineClock } from "./clock.js";
import { EngineError } from "./errors.js";
import type { Engine, EngineOptions } from "./engine.js";
import type { DeviceAdapter, GpuCapabilities, GpuDeviceHandle } from "./device.js";
import type { EngineEvent } from "./events.js";
import type { FrameCounters, FrameSteps, FrameTick } from "./frame.js";
import {
  IDLE_LAYER_ACTIVITY,
  type FrameInfo,
  type Layer,
  type LayerActivity,
  type LayerLifecycle,
  type LayerPassContext,
  type PassPhase,
  type RenderContext,
} from "./layer.js";
import type { Logger } from "./logger.js";
import type { PickResult } from "./picking.js";
import type { BufferPool, ResourceRegistry, TexturePool, UploadQueue } from "./resources.js";
import type { Scheduler } from "./scheduler.js";
import type { EngineStats, StatsSink } from "./stats.js";
import type { TilePlanner } from "./tiles.js";
import type { WorkerPool } from "./workers.js";

/** Instrumentation name and version of the engine. */
const SERVICE_NAME = "@wowmap/engine";
const ENGINE_VERSION = "0.1.0";

/** Clear colour of the canvas: opaque black. */
const CLEAR_COLOR: GPUColorDict = { r: 0, g: 0, b: 0, a: 1 };

/** Minimum time between two `budget-exceeded` events, in milliseconds. */
const BUDGET_EVENT_INTERVAL_MS = 1000;

/** Maximum device pixel ratio used to size the canvas backing store (P2-1). */
export const MAX_DEVICE_PIXEL_RATIO = 2;

/** Render phases recorded in the single render pass, in order (map-renderer F7). */
const RENDER_PHASES = ["opaque", "shadows", "transparent"] as const;

/** Counts of a frame that drew nothing. */
const NO_COUNTERS: FrameCounters = {
  drawCalls: 0,
  visibleTiles: 0,
  drawnTiles: 0,
  visibleInstances: 0,
  drawnInstances: 0,
};

/** Optional extra capabilities a layer may expose without altering the base {@link Layer} interface. */
interface OptionalLayerCapabilities {
  /** Optional list of phases the layer encodes; includes `'compute'` if the layer uses compute passes. */
  readonly phases?: readonly PassPhase[];
  /** Optional explicit flag declaring that the layer encodes compute pass commands. */
  readonly usesCompute?: boolean;
  /** Optional method returning per-frame draw/tile/instance counters for stats aggregation. */
  readonly frameCounters?: () => Partial<FrameCounters>;
}

/** Optional counters field a layer may attach to its {@link LayerActivity} result. */
interface ActivityWithCounters extends LayerActivity {
  /** Optional counters reported for the current frame. */
  readonly counters?: Partial<FrameCounters>;
}

/** Mutable version of {@link LayerPassContext} reused across frames to avoid per-frame object allocations. */
interface MutableLayerPassContext {
  /** The phase being encoded. */
  phase: PassPhase;
  /** The frame's command encoder. */
  encoder: GPUCommandEncoder;
  /** The render pass of a render phase, `null` in the compute phase. */
  renderPass: GPURenderPassEncoder | null;
  /** The compute pass of the compute phase, `null` otherwise. */
  computePass: GPUComputePassEncoder | null;
  /** Colour format of the render targets. */
  colorFormat: GPUTextureFormat;
  /** Depth format of the render targets. */
  depthFormat: GPUTextureFormat;
}

/** Mutable version of {@link FrameBudgetView} reused across frames. */
interface MutableFrameBudgetView {
  /** Remaining upload bytes in this frame. */
  uploadBytesRemaining: number;
  /** Remaining CPU milliseconds in this frame. */
  cpuMsRemaining: number;
  /** Pending upload jobs. */
  pendingUploads: number;
}

/** Mutable version of {@link FrameCounters} reused across frames. */
interface MutableFrameCounters {
  /** Draw calls issued. */
  drawCalls: number;
  /** Tiles selected as visible. */
  visibleTiles: number;
  /** Tiles that issued draws. */
  drawnTiles: number;
  /** Instances selected as visible. */
  visibleInstances: number;
  /** Instances drawn. */
  drawnInstances: number;
}

/** Facts of a suspended or disposed engine: nothing demands a frame, so the loop goes idle. */
const IDLE_FACTS: FrameFacts = {
  cameraTransitionActive: false,
  cameraInertiaActive: false,
  animationActive: false,
  pendingUploads: 0,
  layerNeedsFrame: false,
};

/** Accepted counter names: dotted camelCase with at least two segments, for example `route.legs`. */
const COUNTER_NAME_PATTERN = /^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)+$/;

/**
 * Whether a layer takes part in the compute phase of the current frame: it declares compute statically or its last
 * `update` returned `wantsCompute: true`.
 *
 * @param entry - The layer entry.
 * @returns `true` when the layer is encoded in the compute pass.
 */
function takesPartInCompute(entry: LayerEntry): boolean {
  const wantsThisFrame = entry.activity.wantsCompute === true;
  return entry.usesCompute || wantsThisFrame;
}

/** Bookkeeping of one layer. */
interface LayerEntry {
  /** The layer. */
  readonly layer: Layer;
  /** Whether the layer declares usage of the `'compute'` pass phase. */
  readonly usesCompute: boolean;
  /** Lifecycle state. */
  state: LayerLifecycle;
  /** Visibility set by the application. */
  visible: boolean;
  /** Activity reported by the last `update`. */
  activity: LayerActivity;
}

/**
 * Returns the clamped device pixel ratio in `[1, MAX_DEVICE_PIXEL_RATIO]`.
 *
 * @returns Effective device pixel ratio.
 */
function effectiveDevicePixelRatio(): number {
  const raw = globalThis.devicePixelRatio;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return 1;
  }
  return Math.min(raw, MAX_DEVICE_PIXEL_RATIO);
}

/**
 * Tells whether a layer opts into the `'compute'` phase via optional capability metadata.
 *
 * @param layer - Layer instance to inspect.
 * @returns `true` when the layer declares compute-phase usage.
 */
function layerUsesCompute(layer: Layer): boolean {
  const cap = layer as Layer & OptionalLayerCapabilities;
  if (cap.usesCompute === true) {
    return true;
  }
  if (Array.isArray(cap.phases)) {
    return cap.phases.includes("compute");
  }
  return false;
}

/**
 * Reads optional per-frame counters from a layer or its last activity result.
 *
 * @param entry - Active layer entry.
 * @returns Partial frame counters, or `undefined` when the layer does not expose counters.
 */
function readLayerCounters(entry: LayerEntry): Partial<FrameCounters> | undefined {
  const cap = entry.layer as Layer & OptionalLayerCapabilities;
  if (typeof cap.frameCounters === "function") {
    return cap.frameCounters();
  }
  return (entry.activity as ActivityWithCounters).counters;
}

/**
 * Creates the engine. Request the device first with `requestGpuDevice`, then pass the handle here.
 *
 * @param options - Canvas, assets, clock, budgets, camera, events, log sink and telemetry.
 * @param device - The handle returned by `requestGpuDevice`.
 * @returns The engine facade.
 * @throws {EngineError} `webgpu-unavailable` when the canvas has no WebGPU context.
 */
export async function createEngine(options: EngineOptions, device: GpuDeviceHandle): Promise<Engine> {
  const mode = options.telemetry?.mode ?? "production";
  const telemetry = createTelemetry({
    mode,
    otlpBaseUrl: options.telemetry?.otlpBaseUrl ?? DEFAULT_OTLP_BASE_URL,
    serviceName: SERVICE_NAME,
    serviceVersion: ENGINE_VERSION,
  });
  const logger = createLogger({
    sinks: [options.logSink ?? createConsoleSink(), ...telemetry.sinks],
    tracer: telemetry.tracer,
    nowMs: () => performance.now(),
    minLevel: options.logLevel ?? (mode === "development" ? "debug" : "info"),
    baseFields: { service: "wowmap-engine" },
  });

  return Promise.resolve(
    logger.span("engine.create", { mode }, () => assemble(options, device, logger, () => telemetry.shutdown())),
  );
}

/**
 * Tells whether two camera poses are equal, field by field.
 *
 * @param a - A pose.
 * @param b - Another pose, or `undefined` when none was sent yet.
 * @returns `true` when every field is equal.
 */
function sameCameraPose(a: CameraState, b: CameraState | undefined): boolean {
  return (
    b !== undefined &&
    a.centerX === b.centerX &&
    a.centerY === b.centerY &&
    a.zoom === b.zoom &&
    a.bearingDeg === b.bearingDeg &&
    a.pitchDeg === b.pitchDeg
  );
}

/**
 * Builds every subsystem and the facade.
 *
 * @param options - Engine options.
 * @param device - The granted device.
 * @param logger - The engine logger.
 * @param shutdownTelemetry - Flushes the exporters on dispose.
 * @returns The engine facade.
 * @throws {EngineError} `webgpu-unavailable` when the canvas has no WebGPU context.
 */
function assemble(
  options: EngineOptions,
  device: GpuDeviceHandle,
  logger: Logger,
  shutdownTelemetry: () => Promise<void>,
): Engine {
  const canvas = options.canvas;
  const startedMs = performance.now();
  const adapter: DeviceAdapter = createDeviceAdapter(device, logger.child({ component: "device" }));
  const context = canvas.getContext("webgpu");
  if (context === null) {
    adapter.dispose();
    throw new EngineError("webgpu-unavailable", "the canvas has no WebGPU context");
  }
  context.configure({ device: adapter.gpu, format: adapter.canvasFormat, alphaMode: "opaque" });

  const stats: StatsSink = new FrameStatsAggregator();
  const counters = new Map<string, number>();
  for (const warning of capabilityWarnings(adapter.capabilities.compressedFamily)) {
    stats.addWarning(warning);
  }

  const frameBudgets = resolveFrameBudgets(options.budgets);
  const budgets: Budgets = {
    options: frameBudgets,
    upload: new UploadByteBudget(frameBudgets),
    cpu: new CpuBudget({ budgets: frameBudgets, now: () => performance.now() }),
  };
  const clock: Clock = new ClockImplementation(options.clock ?? {});
  const animations = new AnimationRegistry();

  /**
   * Computes backing-store dimensions from CSS pixels using the capped DPR.
   *
   * @param cssWidth - Canvas width in CSS pixels.
   * @param cssHeight - Canvas height in CSS pixels.
   * @returns Width and height in device pixels, at least 1.
   */
  const scaleToBackingStore = (
    cssWidth: number,
    cssHeight: number,
  ): { readonly width: number; readonly height: number } => {
    const dpr = effectiveDevicePixelRatio();
    return {
      width: Math.max(1, Math.round(cssWidth * dpr)),
      height: Math.max(1, Math.round(cssHeight * dpr)),
    };
  };

  // Read DOM layout once at attach; subsequent resizes arrive via ResizeObserver to avoid per-frame layout reflows.
  const initialSize = scaleToBackingStore(canvas.clientWidth, canvas.clientHeight);
  let cachedWidth = initialSize.width;
  let cachedHeight = initialSize.height;
  canvas.width = cachedWidth;
  canvas.height = cachedHeight;

  const frameLoopRef: { current: FrameLoop | undefined } = { current: undefined };
  /**
   * Asks the frame loop for a frame, if the loop exists yet.
   */
  const wake = (): void => {
    frameLoopRef.current?.requestFrame();
  };

  let resizeObserver: ResizeObserver | undefined;
  let disposed = false;
  if (typeof globalThis.ResizeObserver === "function") {
    resizeObserver = new globalThis.ResizeObserver((entries) => {
      if (disposed) {
        return;
      }
      const latest = entries[entries.length - 1];
      if (latest === undefined) {
        return;
      }
      const next = scaleToBackingStore(latest.contentRect.width, latest.contentRect.height);
      if (next.width !== cachedWidth || next.height !== cachedHeight) {
        cachedWidth = next.width;
        cachedHeight = next.height;
        wake();
      }
    });
    resizeObserver.observe(canvas);
  }

  const camera: Camera = createCamera({
    viewport: { widthPx: initialSize.width, heightPx: initialSize.height },
    initial: options.camera ?? {},
    now: () => clock.now(),
    durationSec: (durationMs) => clock.durationSec(durationMs),
    wake,
  });
  const tiles: TilePlanner = createTilePlanner();
  const uploadLogger = logger.child({ component: "uploads" });
  const uploads: UploadQueue = createUploadQueue((job, error) => {
    uploadLogger.error("upload.failed", error, { resource: job.id, class: job.class });
  });
  const textures: TexturePool = createTexturePool({
    gpu: () => adapter.gpu,
    uploads,
    logger: logger.child({ component: "textures" }),
    maxWriteBytes: frameBudgets.maxWriteBytes,
  });
  const buffers: BufferPool = createBufferPool({
    gpu: () => adapter.gpu,
    uploads,
    logger: logger.child({ component: "buffers" }),
    maxWriteBytes: frameBudgets.maxWriteBytes,
  });
  // An eviction releases the GPU object through the pool that owns it; the registry only forgets the descriptor.
  const registry: ResourceRegistry = createRegistry({
    logger: logger.child({ component: "registry" }),
    onEvict: (descriptor) => {
      if (descriptor.kind === "buffer") {
        buffers.release(descriptor.id);
      } else {
        textures.release(descriptor.id);
      }
    },
  });
  const targets: RenderTargets = createRenderTargets(() => adapter.gpu, logger.child({ component: "targets" }));
  const pickService = createGpuPickService({
    gpu: () => adapter.gpu,
    depthTexture: () => targets.depthTexture,
    registry,
    dpr: effectiveDevicePixelRatio,
    wake,
    logger: logger.child({ component: "picking" }),
  });

  const workers: WorkerPool = createWorkerPool({
    size: Math.min(MAX_DECODE_WORKERS, workerPoolSize(navigator.hardwareConcurrency)),
    maxConcurrentPerWorker: DECODE_MAX_CONCURRENT_PER_WORKER,
    createWorker: (): WorkerLike =>
      new Worker(new URL("../workers/decode.worker.ts", import.meta.url), {
        type: "module",
        name: "wowmap-decode",
      }),
    logger: logger.child({ component: "workers" }),
  });

  const scheduler: Scheduler = createScheduler({
    pool: workers,
    target: () => transcodeTargetFor(adapter.capabilities.compressedFamily),
    traceparent: () => logger.traceparent(),
    wake,
    logger: logger.child({ component: "scheduler" }),
  });

  /**
   * Sends an event to the application's listener. A listener that throws is logged, not rethrown.
   *
   * @param event - The event.
   */
  const emit = (event: EngineEvent): void => {
    try {
      options.events?.(event);
    } catch (cause: unknown) {
      logger.error("events.listener-failed", cause, { type: event.type });
    }
  };

  const layers = new Map<string, LayerEntry>();
  let suspended = false;
  let lastBudgetEventMs = Number.NEGATIVE_INFINITY;
  let lastCameraPose: CameraState | undefined;

  /**
   * Sends a `budget-exceeded` event, at most once per {@link BUDGET_EVENT_INTERVAL_MS}.
   *
   * @param budget - The budget that ran out.
   * @param used - Amount used in the frame.
   */
  const emitBudgetExceeded = (budget: "upload-bytes" | "cpu-ms", used: number): void => {
    const now = performance.now();
    if (now - lastBudgetEventMs < BUDGET_EVENT_INTERVAL_MS) {
      return;
    }
    lastBudgetEventMs = now;
    emit({ type: "budget-exceeded", budget, used });
  };

  /**
   * Builds the render context a layer receives. Built for every `init`, so a restored device is used.
   *
   * @param layerId - The layer id, recorded as a log field.
   * @returns The context.
   */
  const contextFor = (layerId: string): RenderContext => ({
    gpu: adapter.gpu,
    capabilities: adapter.capabilities,
    canvasFormat: adapter.canvasFormat,
    depthFormat: DEPTH_FORMAT,
    clock,
    animations,
    scheduler,
    registry,
    textures,
    buffers,
    uploads,
    tiles,
    budgets: frameBudgets,
    logger: logger.child({ layer: layerId }),
    stats: {
      markMilestone: (name: string) => {
        stats.markMilestone(name, performance.now() - startedMs);
      },
      addWarning: (message: string) => {
        stats.addWarning(message);
      },
      setCounter: (name: string, value: number) => {
        if (typeof name !== "string" || !COUNTER_NAME_PATTERN.test(name)) {
          throw new RangeError("invalid counter name");
        }
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new RangeError(`counter ${name} needs a finite number`);
        }
        counters.set(name, value);
      },
    },
    assetUrl: (path: string, version: number) =>
      withVersion(`${options.assets.baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`, version),
    requestFrame: wake,
  });

  /**
   * Whether a layer takes part in the frame: ready and visible.
   *
   * @param entry - The layer entry.
   * @returns `true` when the layer is ready and visible.
   */
  const isActive = (entry: LayerEntry): boolean => entry.state === "ready" && entry.visible;

  /**
   * Starts a layer's `init` and updates its state when it settles. The init runs in a microtask, so a synchronous
   * throw becomes a rejection and never escapes `addLayer`.
   *
   * @param id - Layer id.
   * @param entry - The entry the init belongs to.
   */
  const initLayer = (id: string, entry: LayerEntry): void => {
    const layerLogger = logger.child({ layer: id });
    entry.state = "initialising";
    layerLogger.info("layer.init-start", {});
    Promise.resolve()
      .then(() => entry.layer.init(contextFor(id)))
      .then(
        () => {
          if (layers.get(id) !== entry) {
            entry.layer.dispose();
            return;
          }
          entry.state = "ready";
          layerLogger.info("layer.ready", {});
          wake();
        },
        (cause: unknown) => {
          if (layers.get(id) !== entry) {
            return;
          }
          entry.state = "failed";
          layerLogger.error("layer.init-failed", cause, {});
          emit({
            type: "error",
            error: new EngineError("layer-init-failed", "a layer failed to initialise", { layer: id }, { cause }),
          });
        },
      );
  };

  /**
   * Disposes a layer, ignoring its errors so one broken layer cannot stop the others.
   *
   * @param id - Layer id, for logs.
   * @param entry - The layer entry.
   */
  const disposeLayer = (id: string, entry: LayerEntry): void => {
    entry.state = "disposed";
    entry.activity = IDLE_LAYER_ACTIVITY;
    try {
      entry.layer.dispose();
    } catch (cause: unknown) {
      logger.child({ layer: id }).error("layer.dispose-failed", cause, {});
    }
  };

  /**
   * Marks a layer failed after an error in a frame step and reports it. The layer is skipped from then on.
   *
   * @param id - Layer id.
   * @param entry - The layer entry.
   * @param phase - Step or phase in which the error happened.
   * @param cause - The thrown value.
   */
  const failLayer = (id: string, entry: LayerEntry, phase: string, cause: unknown): void => {
    entry.state = "failed";
    entry.activity = IDLE_LAYER_ACTIVITY;
    logger.child({ layer: id }).error("layer.frame-failed", cause, { phase });
    emit({
      type: "error",
      error: new EngineError("layer-failed", `a layer failed during ${phase}`, { layer: id }, { cause }),
    });
  };

  /**
   * Encodes one phase of one layer. A failing layer is marked failed.
   *
   * @param id - Layer id.
   * @param entry - The layer entry.
   * @param pass - Phase objects.
   * @param frame - The frame.
   */
  const encodeLayer = (id: string, entry: LayerEntry, pass: LayerPassContext, frame: FrameInfo): void => {
    try {
      entry.layer.encode(pass, frame);
    } catch (cause: unknown) {
      failLayer(id, entry, `encode:${pass.phase}`, cause);
    }
  };

  // Reusable per-frame structures to eliminate per-frame heap allocations in the hot render loop.
  const activeIds: string[] = [];
  const activeEntries: LayerEntry[] = [];
  const budgetView: MutableFrameBudgetView = {
    uploadBytesRemaining: 0,
    cpuMsRemaining: 0,
    pendingUploads: 0,
  };
  const passContext: MutableLayerPassContext = {
    phase: "opaque",
    encoder: undefined as unknown as GPUCommandEncoder,
    renderPass: null,
    computePass: null,
    colorFormat: adapter.canvasFormat,
    depthFormat: DEPTH_FORMAT,
  };
  const colorAttachment: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    clearValue: CLEAR_COLOR,
    loadOp: "clear",
    storeOp: "store",
  };
  const depthStencilAttachment: GPURenderPassDepthStencilAttachment = {
    view: undefined as unknown as GPUTextureView,
    depthClearValue: 0,
    depthLoadOp: "clear",
    depthStoreOp: "store",
  };
  const renderPassDescriptor: GPURenderPassDescriptor = {
    label: "frame-render",
    colorAttachments: [colorAttachment],
    depthStencilAttachment,
  };
  const frameCounters: MutableFrameCounters = {
    drawCalls: 0,
    visibleTiles: 0,
    drawnTiles: 0,
    visibleInstances: 0,
    drawnInstances: 0,
  };

  const steps: FrameSteps = {
    begin(tick: FrameTick): FrameInfo {
      const width = cachedWidth;
      const height = cachedHeight;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        camera.resize(width, height);
      }
      // Called every frame: it recreates the depth target after a device restore, even at the same size.
      targets.resize(width, height);
      registry.beginFrame();
      return {
        index: tick.index,
        timeSeconds: tick.timeSeconds,
        deltaSeconds: tick.deltaSeconds,
        viewportWidth: width,
        viewportHeight: height,
        camera,
        reducedMotion: clock.reducedMotion,
      };
    },

    advance(frame: FrameInfo): void {
      if (suspended) {
        return;
      }
      camera.update({ timeSeconds: frame.timeSeconds, deltaSeconds: frame.deltaSeconds });
      // Once per frame, and only when the pose differs from the one last sent: the application follows the camera by
      // this event, never by polling.
      const pose = camera.state;
      if (!sameCameraPose(pose, lastCameraPose)) {
        lastCameraPose = pose;
        emit({ type: "camera-changed", camera: pose });
      }
    },

    plan(frame: FrameInfo): void {
      if (suspended) {
        return;
      }
      // Uploads run after this step, so this frame's CPU budget is still untouched and the full amount is offered.
      budgetView.uploadBytesRemaining = budgets.upload.remainingBytes;
      budgetView.cpuMsRemaining = frameBudgets.cpuMsPerFrame;
      budgetView.pendingUploads = uploads.pending;
      for (const [id, entry] of layers) {
        if (!isActive(entry)) {
          entry.activity = IDLE_LAYER_ACTIVITY;
          continue;
        }
        try {
          entry.activity = entry.layer.update(frame, budgetView);
        } catch (cause: unknown) {
          failLayer(id, entry, "update", cause);
        }
      }
    },

    complete(): void {
      if (suspended) {
        return;
      }
      scheduler.drainCompletions();
    },

    upload(): number {
      if (suspended) {
        return 0;
      }
      const result = uploads.drain(budgets);
      if (result.pending > 0) {
        if (!budgets.cpu.canStartItem()) {
          emitBudgetExceeded("cpu-ms", frameBudgets.cpuMsPerFrame - budgets.cpu.remainingMs);
        } else if (budgets.upload.remainingBytes < frameBudgets.maxWriteBytes) {
          emitBudgetExceeded("upload-bytes", frameBudgets.uploadBytesPerFrame - budgets.upload.remainingBytes);
        }
      }
      return result.bytes;
    },

    render(frame: FrameInfo): FrameCounters {
      if (suspended) {
        return NO_COUNTERS;
      }
      activeIds.length = 0;
      activeEntries.length = 0;
      let hasCompute = false;
      for (const [id, entry] of layers) {
        if (isActive(entry)) {
          activeIds.push(id);
          activeEntries.push(entry);
          if (takesPartInCompute(entry)) {
            hasCompute = true;
          }
        }
      }
      if (activeEntries.length === 0 && !pickService.canEncode()) {
        return NO_COUNTERS;
      }

      const gpu = adapter.gpu;
      const encoder = gpu.createCommandEncoder({ label: "frame" });
      passContext.encoder = encoder;
      passContext.colorFormat = adapter.canvasFormat;
      passContext.depthFormat = DEPTH_FORMAT;

      if (activeEntries.length > 0) {
        if (hasCompute) {
          const computePass = encoder.beginComputePass({ label: "compute" });
          passContext.phase = "compute";
          passContext.renderPass = null;
          passContext.computePass = computePass;
          for (let i = 0; i < activeIds.length; i += 1) {
            const id = activeIds[i];
            const entry = activeEntries[i];
            if (id !== undefined && entry !== undefined && takesPartInCompute(entry) && isActive(entry)) {
              encodeLayer(id, entry, passContext, frame);
            }
          }
          computePass.end();
          passContext.computePass = null;
        }

        colorAttachment.view = context.getCurrentTexture().createView();
        depthStencilAttachment.view = targets.depthView;
        const renderPass = encoder.beginRenderPass(renderPassDescriptor);
        passContext.renderPass = renderPass;
        passContext.computePass = null;
        for (const phase of RENDER_PHASES) {
          passContext.phase = phase;
          for (let i = 0; i < activeIds.length; i += 1) {
            const id = activeIds[i];
            const entry = activeEntries[i];
            if (id !== undefined && entry !== undefined && isActive(entry)) {
              encodeLayer(id, entry, passContext, frame);
            }
          }
        }
        renderPass.end();
      }

      let encodedPick = false;
      if (pickService.canEncode()) {
        encodedPick = pickService.encode(encoder, frame, targets.depthView, (pickPass) => {
          for (let i = 0; i < activeIds.length; i += 1) {
            const id = activeIds[i];
            const entry = activeEntries[i];
            if (id !== undefined && entry !== undefined && isActive(entry)) {
              encodeLayer(id, entry, pickPass, frame);
            }
          }
        });
      }

      // Clear references to transient per-frame GPU handles before submitting.
      passContext.renderPass = null;
      passContext.encoder = undefined as unknown as GPUCommandEncoder;
      colorAttachment.view = undefined as unknown as GPUTextureView;
      depthStencilAttachment.view = undefined as unknown as GPUTextureView;

      gpu.queue.submit([encoder.finish()]);
      if (encodedPick) {
        pickService.onSubmitted();
      }

      let drawCalls = 0;
      let visibleTiles = 0;
      let drawnTiles = 0;
      let visibleInstances = 0;
      let drawnInstances = 0;
      for (let i = 0; i < activeEntries.length; i += 1) {
        const entry = activeEntries[i];
        if (entry === undefined || !isActive(entry)) {
          continue;
        }
        const layerCounters = readLayerCounters(entry);
        if (layerCounters !== undefined) {
          drawCalls += layerCounters.drawCalls ?? 0;
          visibleTiles += layerCounters.visibleTiles ?? 0;
          drawnTiles += layerCounters.drawnTiles ?? 0;
          visibleInstances += layerCounters.visibleInstances ?? 0;
          drawnInstances += layerCounters.drawnInstances ?? 0;
        }
      }
      frameCounters.drawCalls = drawCalls;
      frameCounters.visibleTiles = visibleTiles;
      frameCounters.drawnTiles = drawnTiles;
      frameCounters.visibleInstances = visibleInstances;
      frameCounters.drawnInstances = drawnInstances;
      return frameCounters;
    },
  };

  const frameHost: FrameHost = {
    requestAnimationFrame: (callback) => requestAnimationFrame(callback),
    cancelAnimationFrame: (handle) => {
      cancelAnimationFrame(handle);
    },
    nowMs: () => performance.now(),
  };

  /**
   * Reads the facts the frame loop uses to decide whether another frame runs. A suspended or disposed engine reports
   * nothing, so the loop goes idle while the device is lost.
   *
   * @returns The facts after the frame.
   */
  const facts = (): FrameFacts => {
    if (suspended || disposed) {
      return IDLE_FACTS;
    }
    let layerNeedsFrame = false;
    let layerAnimating = false;
    for (const entry of layers.values()) {
      if (isActive(entry)) {
        layerNeedsFrame ||= entry.activity.needsFrame;
        layerAnimating ||= entry.activity.activeAnimation;
      }
    }
    return {
      cameraTransitionActive: camera.transitionActive,
      cameraInertiaActive: camera.inertiaActive,
      animationActive: animations.isAnimating() || layerAnimating,
      pendingUploads: uploads.pending,
      layerNeedsFrame: layerNeedsFrame || pickService.canEncode(),
    };
  };

  const loop: FrameLoop = createFrameLoop({
    clock,
    host: frameHost,
    steps,
    budgets,
    facts,
    stats,
    logger: logger.child({ component: "frame" }),
    onFatal: (error) => {
      emit({ type: "error", error });
    },
  });
  frameLoopRef.current = loop;

  adapter.onLost((info) => {
    suspended = true;
    emit({ type: "device-lost", reason: info.reason });
  });
  adapter.onRestoreFailed((error) => {
    emit({ type: "error", error });
  });
  adapter.onRestored((handle) => {
    context.configure({ device: handle.gpu, format: handle.canvasFormat, alphaMode: "opaque" });
    textures.discardAll();
    buffers.discardAll();
    uploads.clear();
    pickService.onDeviceRestored();
    targets.dispose();
    for (const descriptor of registry.inCreationOrder()) {
      if (descriptor.kind === "buffer") {
        buffers.allocate(descriptor);
      } else {
        textures.allocate(descriptor);
      }
    }
    for (const [id, entry] of layers) {
      if (entry.state === "ready" || entry.state === "failed") {
        disposeLayer(id, entry);
        initLayer(id, entry);
      }
    }
    suspended = false;
    emit({ type: "device-restored" });
    loop.requestFrame();
  });

  /**
   * Throws once the engine is disposed. Used by the methods of the facade.
   *
   * @throws {EngineError} `engine-disposed` after `dispose`.
   */
  const ensureAlive = (): void => {
    if (disposed) {
      throw new EngineError("engine-disposed", "the engine is disposed");
    }
  };

  const engine: Engine = {
    get capabilities(): GpuCapabilities {
      return adapter.capabilities;
    },
    get camera(): Camera {
      return camera;
    },
    get clock(): EngineClock {
      return clock;
    },
    addLayer(layer: Layer): void {
      ensureAlive();
      if (layers.has(layer.id)) {
        logger.error("layer.duplicate-id", new Error(`layer id ${layer.id} already exists`), { layer: layer.id });
        return;
      }
      const entry: LayerEntry = {
        layer,
        usesCompute: layerUsesCompute(layer),
        state: "initialising",
        visible: true,
        activity: IDLE_LAYER_ACTIVITY,
      };
      layers.set(layer.id, entry);
      initLayer(layer.id, entry);
      loop.requestFrame();
    },
    removeLayer(id: string): void {
      ensureAlive();
      const entry = layers.get(id);
      if (entry === undefined) {
        return;
      }
      layers.delete(id);
      disposeLayer(id, entry);
      loop.requestFrame();
    },
    setLayerVisible(id: string, visible: boolean): void {
      ensureAlive();
      const entry = layers.get(id);
      if (entry === undefined) {
        return;
      }
      entry.visible = visible;
      if (!visible) {
        entry.activity = IDLE_LAYER_ACTIVITY;
      }
      loop.requestFrame();
    },
    pick(x: number, y: number): Promise<PickResult | null> {
      if (disposed) {
        return Promise.reject(new EngineError("engine-disposed", "the engine is disposed"));
      }
      return pickService.pick(x, y);
    },
    stats(): EngineStats {
      ensureAlive();
      const vram = registry.bytesByClass();
      return {
        ...stats.snapshot(),
        vramBytes: vram,
        vramTotalBytes: Object.values(vram).reduce((sum, bytes) => sum + bytes, 0),
        uploadQueueLength: uploads.pendingByClass(),
        counters: Object.freeze(Object.fromEntries(counters)),
      };
    },
    requestFrame(): void {
      if (!disposed) {
        loop.requestFrame();
      }
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      resizeObserver?.disconnect();
      resizeObserver = undefined;
      loop.dispose();
      for (const [id, entry] of layers) {
        disposeLayer(id, entry);
      }
      layers.clear();
      scheduler.dispose();
      workers.dispose();
      textures.discardAll();
      buffers.discardAll();
      uploads.clear();
      pickService.dispose();
      targets.dispose();
      adapter.dispose();
      logger.info("engine.disposed", {});
      shutdownTelemetry().catch((cause: unknown) => {
        logger.error("telemetry.shutdown-failed", cause, {});
      });
    },
  };

  logger.info("engine.ready", {
    compressedFamily: adapter.capabilities.compressedFamily,
    workers: workers.size,
    canvasWidth: canvas.width,
    canvasHeight: canvas.height,
    setupMs: performance.now() - startedMs,
  });
  emit({ type: "ready", capabilities: adapter.capabilities });
  loop.requestFrame();
  return engine;
}
