import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CpuBudget } from "./budget/cpu-budget.js";
import { resolveFrameBudgets } from "./budget/frame-budgets.js";
import { UploadByteBudget } from "./budget/upload-budget.js";
import { createCamera } from "./camera/index.js";
import { computeCameraGeometry, originRelativeViewProjection, worldFrustumPlanes } from "./camera/view.js";
import { vec3 } from "./camera/matrix.js";
import { AnimationRegistry } from "./clock/animation-registry.js";
import { EngineClock } from "./clock/engine-clock.js";
import type { FrameFacts } from "./clock/frame-demand.js";
import { createFrameLoop, MAX_PRESENT_INTERVAL_MS, type FrameHost } from "./clock/frame-loop.js";
import type { FrameBudgetView } from "./core/budgets.js";
import type { CameraState } from "./core/camera.js";
import type { FrameSteps } from "./core/frame.js";
import type { FrameInfo, LayerContext, LayerPassContext, PassPhase } from "./core/layer.js";
import type { Logger } from "./core/logger.js";
import type { ResourceDescriptor } from "./core/resources.js";
import type { ScheduleRequest, Scheduler } from "./core/scheduler.js";
import type { DecodeOutcome } from "./core/workers.js";
import {
  MapFrameTable,
  createGridLayer,
  createImageryLayer,
  createLoadingChunksLayer,
  createRouteLayer,
  createTerrainLayer,
  createWalkabilityLayer,
  type RouteOverlayInput,
} from "./index.js";
import type { WwlkCellPayload } from "./tiles/walk-cell.js";
import { MAX_TERRAIN_DRAWS } from "./layers/terrain/adapter.js";
import { buildTerrainLodPack, effectiveTerrainHeightRange } from "./layers/terrain/planner.js";
import { createBufferPool } from "./resources/buffer-pool.js";
import { createRegistry } from "./resources/registry.js";
import { createTexturePool } from "./resources/texture-pool.js";
import { createUploadQueue } from "./resources/upload-queue.js";
import { DEFAULT_VRAM_BUDGET_MB } from "./resources/vram-lru.js";
import { FrameStatsAggregator } from "./stats/frame-stats.js";
import { percentileOfSorted } from "./stats/percentile.js";
import { RollingWindow } from "./stats/rolling-window.js";
import { createTilePlanner, planTiles } from "./tiles/planner.js";
import { DEFAULT_MAX_SELECTED_TILES } from "./tiles/quadtree.js";
import { DEM_MAX_DATA_ZOOM, IMAGERY_MAX_DATA_ZOOM, OVERZOOM_MAX_LEVELS } from "./tiles/world-grid.js";
import { DEFAULT_MAX_CONCURRENT_PER_WORKER, createWorkerPool, type WorkerLike } from "./workers/pool.js";
import type { WorkerInbound, WorkerOutbound } from "./workers/protocol.js";
import { createScheduler } from "./workers/scheduler.js";

/** Standard WebGPU bitflag constants installed on `globalThis` for Node stress tests. */
const WEBGPU_CONSTANTS = {
  GPUBufferUsage: {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
  },
  GPUTextureUsage: {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  },
  GPUShaderStage: {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  },
} as const;

/** Saved global values restored when the suite finishes. */
const savedGlobals = new Map<string, unknown>();

/** Minimal fake `ImageBitmap` implementation for Node WebP decode stress tests. */
class StressImageBitmap {
  /** Bitmap width in pixels. */
  readonly width = 512;
  /** Bitmap height in pixels. */
  readonly height = 512;
  /** Closed flag for lifecycle checks. */
  closed = false;

  /**
   * Marks the fake bitmap as released.
   */
  close(): void {
    this.closed = true;
  }
}

/** Fake GPU device capturing direct queue writes and encoder calls with minimal allocation overhead. */
interface StressGpuRig {
  /** Fake `GPUDevice` instance. */
  readonly device: GPUDevice;
  /** Number of `queue.writeBuffer` calls observed. */
  writeBufferCalls: number;
  /** Number of `queue.writeTexture` calls observed. */
  writeTextureCalls: number;
  /** Number of `queue.copyExternalImageToTexture` calls observed. */
  copyExternalImageCalls: number;
  /** Number of `queue.submit` calls observed (e.g. GPU zero-clear submits). */
  submitCalls: number;
}

/** Captured `drawIndexed` call parameters for LOD verification. */
interface RecordedDrawIndexed {
  /** Index count for the LOD batch. */
  readonly indexCount: number;
  /** Instance count for the LOD batch. */
  readonly instanceCount: number;
  /** First index offset inside the packed LOD index buffer. */
  readonly firstIndex: number;
}

/** Fake worker test double tracking concurrent in-flight decode jobs per worker. */
interface StressFakeWorker extends WorkerLike {
  /** Active decode jobs currently running on this worker, keyed by protocol job id. */
  readonly active: Map<number, Extract<WorkerInbound, { type: "decode" }>>;
  /** Peak simultaneous decode jobs ever observed on this worker. */
  peakActive: number;
  /** Number of cancel messages delivered to this worker. */
  cancelCount: number;
  /** Whether `terminate()` was invoked. */
  terminated: boolean;
  /**
   * Simulates a message coming back from the worker.
   *
   * @param data - Outbound worker message.
   */
  reply(data: WorkerOutbound): void;
}

/**
 * Creates a silent no-op logger satisfying {@link Logger}.
 *
 * @returns Silent logger instance.
 */
function createSilentLogger(): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
    span: <T>(_name: string, _fields: Record<string, unknown>, fn: () => T): T => fn(),
    traceparent: () => undefined,
  };
  return logger;
}

/**
 * Creates a low-overhead fake `GPUDevice` suitable for 1,000-frame sustained stress loops.
 *
 * @returns The fake device and live call counters.
 */
function createStressGpu(): StressGpuRig {
  const rig: StressGpuRig = {
    device: undefined as unknown as GPUDevice,
    writeBufferCalls: 0,
    writeTextureCalls: 0,
    copyExternalImageCalls: 0,
    submitCalls: 0,
  };

  const noop = (): void => undefined;
  const device = {
    createTexture: () =>
      ({
        destroy: noop,
        createView: () => ({}),
      }) as unknown as GPUTexture,
    createBuffer: () =>
      ({
        destroy: noop,
        unmap: noop,
      }) as unknown as GPUBuffer,
    createSampler: () => ({}) as unknown as GPUSampler,
    createBindGroupLayout: () => ({}) as unknown as GPUBindGroupLayout,
    createPipelineLayout: () => ({}) as unknown as GPUPipelineLayout,
    createShaderModule: () => ({}) as unknown as GPUShaderModule,
    createRenderPipeline: () => ({}) as unknown as GPURenderPipeline,
    createComputePipeline: () => ({}) as unknown as GPUComputePipeline,
    createBindGroup: () => ({}) as unknown as GPUBindGroup,
    createCommandEncoder: () => ({
      copyBufferToTexture: noop,
      copyBufferToBuffer: noop,
      finish: () => ({}) as unknown as GPUCommandBuffer,
    }),
    pushErrorScope: noop,
    popErrorScope: () => Promise.resolve(null),
    queue: {
      submit: () => {
        rig.submitCalls += 1;
      },
      writeBuffer: () => {
        rig.writeBufferCalls += 1;
      },
      writeTexture: () => {
        rig.writeTextureCalls += 1;
      },
      copyExternalImageToTexture: () => {
        rig.copyExternalImageCalls += 1;
      },
    },
  } as unknown as GPUDevice;

  return Object.assign(rig, { device });
}

/**
 * Creates a fake render pass encoder that records `draw` and `drawIndexed` invocations.
 *
 * @param phase - Render phase to simulate.
 * @returns The pass context and recorded draw calls.
 */
function createRecordingPass(phase: PassPhase): {
  readonly pass: LayerPassContext;
  readonly drawCalls: number[];
  readonly indexedCalls: RecordedDrawIndexed[];
  readonly indexFormats: string[];
} {
  const drawCalls: number[] = [];
  const indexedCalls: RecordedDrawIndexed[] = [];
  const indexFormats: string[] = [];
  const noop = (): void => undefined;

  const renderPass =
    phase === "compute"
      ? null
      : ({
          setPipeline: noop,
          setBindGroup: noop,
          setVertexBuffer: noop,
          setIndexBuffer: (_buffer: GPUBuffer, format: GPUIndexFormat) => {
            indexFormats.push(format);
          },
          draw: (_vertexCount: number, instanceCount = 1) => {
            drawCalls.push(instanceCount);
          },
          drawIndexed: (indexCount: number, instanceCount = 1, firstIndex = 0) => {
            indexedCalls.push({ indexCount, instanceCount, firstIndex });
          },
        } as unknown as GPURenderPassEncoder);

  const pass: LayerPassContext = {
    phase,
    encoder: {} as unknown as GPUCommandEncoder,
    renderPass,
    computePass: phase === "compute" ? ({} as unknown as GPUComputePassEncoder) : null,
    colorFormat: "bgra8unorm",
    depthFormat: "depth32float",
  };
  return { pass, drawCalls, indexedCalls, indexFormats };
}

/**
 * Creates a controllable fake worker that tracks active and peak concurrent jobs.
 *
 * @returns A {@link StressFakeWorker} instance.
 */
function createStressFakeWorker(): StressFakeWorker {
  const active = new Map<number, Extract<WorkerInbound, { type: "decode" }>>();
  const worker: StressFakeWorker = {
    active,
    peakActive: 0,
    cancelCount: 0,
    terminated: false,
    onmessage: null,
    onerror: null,
    postMessage(message: WorkerInbound): void {
      if (message.type === "decode") {
        active.set(message.id, message);
        if (active.size > worker.peakActive) {
          worker.peakActive = active.size;
        }
      } else {
        worker.cancelCount += 1;
      }
    },
    terminate(): void {
      worker.terminated = true;
    },
    reply(data: WorkerOutbound): void {
      if (data.type === "result") {
        active.delete(data.id);
      }
      worker.onmessage?.({ data } as MessageEvent<WorkerOutbound>);
    },
  };
  return worker;
}

/**
 * Flushes several microtask turns so chained worker-pool and scheduler promises settle deterministically.
 *
 * @param turns - Number of microtask turns to yield.
 * @returns Promise resolving after the requested turns.
 */
async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

/** Per-test timeout of this suite, far above its local run time, so a slow CI runner never hits the 5 s default. */
const PERF_STRESS_TEST_TIMEOUT_MS = 30_000;

describe("WebGPU engine performance & stress regression suite", { timeout: PERF_STRESS_TEST_TIMEOUT_MS }, () => {
  beforeAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const [key, value] of Object.entries(WEBGPU_CONSTANTS)) {
      savedGlobals.set(key, g[key]);
      g[key] = value;
    }
    savedGlobals.set("ImageBitmap", g.ImageBitmap);
    g.ImageBitmap = StressImageBitmap;
  });

  afterAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const [key, value] of savedGlobals) {
      if (value === undefined) {
        Reflect.deleteProperty(g, key);
      } else {
        g[key] = value;
      }
    }
    savedGlobals.clear();
  });

  it("sustains a 1,000-frame 2D/2.5D camera sweep and VRAM churn across all 4 Phase A layers with exact idle convergence", async () => {
    const rig = createStressGpu();
    const logger = createSilentLogger();
    const budgets = resolveFrameBudgets();
    const uploads = createUploadQueue(() => undefined);
    const textures = createTexturePool({
      gpu: () => rig.device,
      uploads,
      logger,
      maxWriteBytes: budgets.maxWriteBytes,
    });
    const buffers = createBufferPool({
      gpu: () => rig.device,
      uploads,
      logger,
      maxWriteBytes: budgets.maxWriteBytes,
    });

    const registryEvictions: ResourceDescriptor[] = [];
    const registry = createRegistry({
      logger,
      budgetsMb: DEFAULT_VRAM_BUDGET_MB,
      onEvict: (descriptor) => {
        registryEvictions.push(descriptor);
        if (descriptor.kind === "buffer") {
          buffers.release(descriptor.id);
        } else {
          textures.release(descriptor.id);
        }
      },
    });

    const pendingRequests: ScheduleRequest[] = [];
    const scheduler: Scheduler = {
      request: (req: ScheduleRequest) => {
        pendingRequests.push(req);
      },
      drainCompletions: () => 0,
      hasCompletions: false,
      queued: 0,
      inFlight: 0,
      dispose: () => undefined,
    };

    let requestFrameCount = 0;
    const ctx: LayerContext = {
      gpu: rig.device,
      capabilities: {
        adapter: { vendor: "stress", architecture: "stress", device: "stress", description: "stress" },
        enabledFeatures: [],
        compressedFamily: "none",
        textureFormat: "rgba8unorm",
        timestampQuery: false,
        indirectFirstInstance: false,
        warnings: [],
        limits: {
          maxTextureDimension2D: 8192,
          maxTextureArrayLayers: 256,
          maxBufferSize: 256 * 1024 * 1024,
          maxStorageBufferBindingSize: 128 * 1024 * 1024,
        },
      },
      canvasFormat: "bgra8unorm",
      depthFormat: "depth32float",
      clock: new EngineClock({}),
      animations: new AnimationRegistry(),
      scheduler,
      registry,
      textures,
      buffers,
      uploads,
      tiles: createTilePlanner(),
      budgets,
      logger,
      stats: {
        markMilestone: () => undefined,
        addWarning: () => undefined,
        setCounter: () => undefined,
      },
      assetUrl: (path: string, version: number) =>
        `/${path.replace(/^\/+/, "")}?v=${encodeURIComponent(String(version))}`,
      requestFrame: () => {
        requestFrameCount += 1;
      },
    };

    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 101 });
    const terrain = createTerrainLayer({
      assetVersion: 101,
      imagery: imagery.atlas,
      heightRangeYards: { min: -500, max: 1500 },
    });
    const grid = createGridLayer();
    const loadingChunks = createLoadingChunksLayer({ sources: [imagery.chunks, terrain.chunks] });

    await imagery.init(ctx);
    await terrain.init(ctx);
    await grid.init(ctx);
    await loadingChunks.init(ctx);

    // Drain only the 1x1 stand-in upload from terrain.init; multi-layer atlases GPU-zero-cleared immediately.
    const uploadBudget = new UploadByteBudget({
      uploadBytesPerFrame: 8 * 1024 * 1024,
      maxWriteBytes: budgets.maxWriteBytes,
    });
    const cpuBudget = new CpuBudget({ budgets: { cpuMsPerFrame: 1000 }, now: () => 0 });
    while (uploads.pending > 0) {
      uploadBudget.beginFrame();
      cpuBudget.beginFrame();
      uploads.drain({ upload: uploadBudget, cpu: cpuBudget });
    }
    expect(uploads.pending).toBe(0);

    const imageryBudgetBytes = DEFAULT_VRAM_BUDGET_MB.imagery * 1024 * 1024;
    const demBudgetBytes = DEFAULT_VRAM_BUDGET_MB.dem * 1024 * 1024;
    const instanceBudgetBytes = DEFAULT_VRAM_BUDGET_MB["instance-buffer"] * 1024 * 1024;

    const sharedDemPixels = new Uint8Array(512 * 512 * 4);
    const lodPack = buildTerrainLodPack();
    const validLodIndexCounts = new Set(lodPack.lods.map((slice) => slice.indexCount));
    const observedLodIndexCounts = new Set<number>();

    let nowSeconds = 0;
    const camera = createCamera({
      viewport: { widthPx: 1600, heightPx: 900 },
      initial: { centerX: 34133, centerY: 34133, zoom: 4, bearingDeg: 0, pitchDeg: 0 },
      now: () => nowSeconds,
      durationSec: (ms) => ms / 1000,
      wake: () => undefined,
    });

    const frameBudgetView: FrameBudgetView = {
      uploadBytesRemaining: 8 * 1024 * 1024,
      cpuMsRemaining: 8,
      pendingUploads: 0,
    };

    let frames2d = 0;
    let frames25d = 0;
    let totalTerrainDraws2d = 0;
    let totalTerrainDrawCalls25d = 0;
    let maxTerrainBatchesPerFrame = 0;
    let maxTerrainInstancesPerFrame = 0;
    let completedWebp = 0;
    let completedDem = 0;
    let requestCursor = 0;

    for (let frameIdx = 0; frameIdx < 1000; frameIdx += 1) {
      nowSeconds = (frameIdx + 1) / 60;
      const t = frameIdx / 999;

      // Alternate 2D windows (pitch = 0) and sustained 2.5D sweeps (z4 -> z11, pitch 0 -> 55 deg, pan + spin).
      const is2dWindow = frameIdx < 120 || (frameIdx >= 500 && frameIdx < 560);
      const pitchDeg = is2dWindow ? 0 : Math.min(55, 10 + 45 * Math.abs(Math.sin(t * Math.PI * 3)));
      const zoom = 4 + 7 * (0.5 - 0.5 * Math.cos(t * Math.PI * 4));
      const bearingDeg = (frameIdx * 1.8) % 360;
      const centerX = 34133 + Math.cos(t * Math.PI * 6) * 14000;
      const centerY = 34133 + Math.sin(t * Math.PI * 4) * 12000;

      camera.setState({ centerX, centerY, zoom, bearingDeg, pitchDeg });
      registry.beginFrame();

      const frame: FrameInfo = {
        index: frameIdx + 1,
        timeSeconds: nowSeconds,
        deltaSeconds: 1 / 60,
        viewportWidth: 1600,
        viewportHeight: 900,
        camera,
        reducedMotion: true,
      };

      const pendingBeforeFrameWrites = uploads.pending;
      const writeBufferBefore = rig.writeBufferCalls;

      imagery.update(frame, frameBudgetView);
      terrain.update(frame, frameBudgetView);
      grid.update(frame, frameBudgetView);
      loadingChunks.update(frame, frameBudgetView);

      // (b) Zero per-frame uniform/instance writes may enter the FIFO UploadQueue; frame writes go direct to writeBuffer.
      expect(uploads.pendingByClass()["instance-buffer"]).toBeUndefined();
      expect(uploads.pending).toBe(pendingBeforeFrameWrites);
      expect(rig.writeBufferCalls).toBeGreaterThan(writeBufferBefore);

      // Complete a bounded burst of pending decode requests to drive steady slot churn & LRU eviction (>256 imagery, >127 DEM).
      let delivered = 0;
      while (requestCursor < pendingRequests.length && delivered < 6) {
        const req = pendingRequests[requestCursor] as ScheduleRequest;
        requestCursor += 1;
        if (req.signal.aborted) {
          continue;
        }
        delivered += 1;
        if ((requestCursor & 15) === 15) {
          req.onResult({ ok: true, payload: null, durationMs: 1 });
        } else if (req.job.kind === "webp") {
          completedWebp += 1;
          req.onResult({ ok: true, payload: new StressImageBitmap(), durationMs: 1 });
        } else {
          completedDem += 1;
          req.onResult({
            ok: true,
            payload: { width: 512, height: 512, data: sharedDemPixels },
            durationMs: 1,
          });
        }
      }

      // Drain queued tile texture uploads under the per-frame byte budget.
      uploadBudget.beginFrame();
      cpuBudget.beginFrame();
      uploads.drain({ upload: uploadBudget, cpu: cpuBudget });
      expect(uploads.pendingByClass()["instance-buffer"]).toBeUndefined();

      // (a) Verify VRAM registry accounting never overflows any class budget and never triggers a thrash eviction loop.
      const byClass = registry.bytesByClass();
      expect(byClass.imagery).toBeLessThanOrEqual(imageryBudgetBytes);
      expect(byClass.dem).toBeLessThanOrEqual(demBudgetBytes);
      expect(byClass["instance-buffer"]).toBeLessThanOrEqual(instanceBudgetBytes);
      expect(registryEvictions).toHaveLength(0);

      // Encode opaque + transparent passes and enforce 2D vs 2.5D draw contracts.
      const opaque = createRecordingPass("opaque");
      const transparent = createRecordingPass("transparent");

      imagery.encode(opaque.pass, frame);
      terrain.encode(opaque.pass, frame);
      grid.encode(opaque.pass, frame);
      loadingChunks.encode(opaque.pass, frame);
      grid.encode(transparent.pass, frame);
      loadingChunks.encode(transparent.pass, frame);

      if (pitchDeg <= 0.01) {
        frames2d += 1;
        totalTerrainDraws2d += opaque.indexedCalls.length;
      } else {
        frames25d += 1;
        if (opaque.indexedCalls.length > 0) {
          totalTerrainDrawCalls25d += opaque.indexedCalls.length;
          if (opaque.indexedCalls.length > maxTerrainBatchesPerFrame) {
            maxTerrainBatchesPerFrame = opaque.indexedCalls.length;
          }
          let frameInstances = 0;
          for (const call of opaque.indexedCalls) {
            expect(validLodIndexCounts.has(call.indexCount)).toBe(true);
            observedLodIndexCounts.add(call.indexCount);
            frameInstances += call.instanceCount;
          }
          if (frameInstances > maxTerrainInstancesPerFrame) {
            maxTerrainInstancesPerFrame = frameInstances;
          }
          expect(opaque.indexFormats.every((fmt) => fmt === "uint16")).toBe(true);
        }
      }
    }

    // Confirm genuine VRAM slot churn occurred (well beyond the 256 imagery & 127 DEM slot capacities).
    expect(completedWebp).toBeGreaterThan(300);
    expect(completedDem).toBeGreaterThan(200);
    expect(requestFrameCount).toBeGreaterThan(0);

    // (c) 2D frames emit strictly 0 terrain draw calls.
    expect(frames2d).toBeGreaterThan(100);
    expect(totalTerrainDraws2d).toBe(0);

    // (d) 2.5D frames select LOD 0/1/2 cleanly with <= 3 batches per frame and bounded instance counts.
    expect(frames25d).toBeGreaterThan(700);
    expect(totalTerrainDrawCalls25d).toBeGreaterThan(500);
    expect(maxTerrainBatchesPerFrame).toBeGreaterThanOrEqual(1);
    expect(maxTerrainBatchesPerFrame).toBeLessThanOrEqual(3);
    expect(maxTerrainInstancesPerFrame).toBeGreaterThan(0);
    expect(maxTerrainInstancesPerFrame).toBeLessThanOrEqual(MAX_TERRAIN_DRAWS);
    expect(observedLodIndexCounts.size).toBeGreaterThanOrEqual(2);

    // (e) Exact idle convergence: stop camera, complete remaining in-flight decodes, drain uploads, advance fade window.
    const settlePose = camera.state;
    for (let step = 0; step < 30; step += 1) {
      nowSeconds += 0.25;
      registry.beginFrame();
      const settleFrame: FrameInfo = {
        index: 1001 + step,
        timeSeconds: nowSeconds,
        deltaSeconds: 0.25,
        viewportWidth: 1600,
        viewportHeight: 900,
        camera,
        reducedMotion: true,
      };

      const actImg = imagery.update(settleFrame, frameBudgetView);
      const actTer = terrain.update(settleFrame, frameBudgetView);
      const actGrid = grid.update(settleFrame, frameBudgetView);
      const actChunks = loadingChunks.update(settleFrame, frameBudgetView);

      while (requestCursor < pendingRequests.length) {
        const req = pendingRequests[requestCursor] as ScheduleRequest;
        requestCursor += 1;
        if (req.signal.aborted) {
          continue;
        }
        if (req.job.kind === "webp") {
          req.onResult({ ok: true, payload: new StressImageBitmap(), durationMs: 1 });
        } else {
          req.onResult({
            ok: true,
            payload: { width: 512, height: 512, data: sharedDemPixels },
            durationMs: 1,
          });
        }
      }

      while (uploads.pending > 0) {
        uploadBudget.beginFrame();
        cpuBudget.beginFrame();
        uploads.drain({ upload: uploadBudget, cpu: cpuBudget });
      }

      if (
        step >= 6 &&
        !actImg.needsFrame &&
        !actImg.activeAnimation &&
        !actTer.needsFrame &&
        !actTer.activeAnimation &&
        !actGrid.needsFrame &&
        !actChunks.needsFrame
      ) {
        break;
      }
    }

    expect(camera.state).toEqual(settlePose);
    expect(uploads.pending).toBe(0);

    // Three consecutive stationary frames must report exact idle (`needsFrame: false, activeAnimation: false`).
    for (let idleIdx = 0; idleIdx < 3; idleIdx += 1) {
      nowSeconds += 1 / 60;
      registry.beginFrame();
      const idleFrame: FrameInfo = {
        index: 2000 + idleIdx,
        timeSeconds: nowSeconds,
        deltaSeconds: 1 / 60,
        viewportWidth: 1600,
        viewportHeight: 900,
        camera,
        reducedMotion: true,
      };
      expect(imagery.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
      expect(terrain.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
      expect(grid.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
      expect(loadingChunks.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
      expect(uploads.pending).toBe(0);
    }

    loadingChunks.dispose();
    grid.dispose();
    terrain.dispose();
    imagery.dispose();
    imagery.dispose();
  });

  it("handles 5,000 tilted quadtree and camera math queries with exact caching and no continent-zoom AABB explosion", () => {
    const viewport = { widthPx: 1600, heightPx: 900 };
    const rawHeightRange = { min: -500, max: 1500 };

    // Verify continent overview zoom (z = 1) never explodes to zoom-9 tiles in either 2D or tilted 2.5D.
    for (const pitchDeg of [0, 50]) {
      const overviewState: CameraState = {
        centerX: 34133,
        centerY: 34133,
        zoom: 1,
        bearingDeg: 20,
        pitchDeg,
      };
      const scaledRange = effectiveTerrainHeightRange(rawHeightRange, pitchDeg);
      const overviewPlan = planTiles(overviewState, viewport, {
        dataMaxZoom: DEM_MAX_DATA_ZOOM,
        overzoomLevels: OVERZOOM_MAX_LEVELS,
        errorThresholdPx: 2,
        heightRangeYards: scaledRange,
      });
      expect(overviewPlan.tiles.length).toBeGreaterThan(0);
      expect(overviewPlan.tiles.length).toBeLessThanOrEqual(64);
      const maxZoomSelected = overviewPlan.tiles.reduce((hi, tile) => Math.max(hi, tile.id.z), 0);
      expect(maxZoomSelected).toBeLessThanOrEqual(4);
    }

    const camera = createCamera({
      viewport,
      initial: { centerX: 34133, centerY: 34133, zoom: 6, bearingDeg: 20, pitchDeg: 50 },
      now: () => 0,
      durationSec: (ms) => ms / 1000,
      wake: () => undefined,
    });

    const terrainRange50 = effectiveTerrainHeightRange(rawHeightRange, 50);
    const startMs = performance.now();
    let geometryCacheHits = 0;
    let matrixCacheHits = 0;
    let totalTilesSelected = 0;
    let maxTilesSelected = 0;

    for (let i = 0; i < 5000; i += 1) {
      const frac = i / 4999;
      const state: CameraState = {
        centerX: 28000 + Math.cos(frac * Math.PI * 10) * 12000,
        centerY: 28000 + Math.sin(frac * Math.PI * 8) * 10000,
        zoom: 6 + 5 * frac,
        bearingDeg: 20,
        pitchDeg: 50,
      };

      const g1 = computeCameraGeometry(state, viewport);
      const g2 = computeCameraGeometry({ ...state }, viewport);
      if (g1 === g2) {
        geometryCacheHits += 1;
      }

      const planes1 = worldFrustumPlanes(g1);
      const planes2 = worldFrustumPlanes(g2);
      expect(planes2).toBe(planes1);

      const origin = vec3(state.centerX, state.centerY, 0);
      const vp1 = originRelativeViewProjection(g1, origin);
      const vp2 = originRelativeViewProjection(g2, origin);
      for (let k = 0; k < 16; k += 1) {
        expect(vp2[k]).toBe(vp1[k]);
        expect(Number.isFinite(vp1[k])).toBe(true);
      }

      camera.setState(state);
      const rel1 = camera.relativeMatrix(state.centerX, state.centerY);
      const rel2 = camera.relativeMatrix(state.centerX, state.centerY);
      if (rel1 === rel2) {
        matrixCacheHits += 1;
      }

      const selection = planTiles(state, viewport, {
        dataMaxZoom: IMAGERY_MAX_DATA_ZOOM,
        overzoomLevels: OVERZOOM_MAX_LEVELS,
        errorThresholdPx: 1.5,
        heightRangeYards: terrainRange50,
      });

      const count = selection.tiles.length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThanOrEqual(DEFAULT_MAX_SELECTED_TILES);
      totalTilesSelected += count;
      if (count > maxTilesSelected) {
        maxTilesSelected = count;
      }
    }

    const elapsedMs = performance.now() - startMs;
    expect(geometryCacheHits).toBe(5000);
    expect(matrixCacheHits).toBe(5000);
    expect(totalTilesSelected).toBeGreaterThan(5000);
    expect(maxTilesSelected).toBeLessThanOrEqual(DEFAULT_MAX_SELECTED_TILES);
    // Generous ceiling sanity check (typically runs in ~150-600 ms).
    expect(elapsedMs).toBeLessThan(15000);
  });

  it("handles a 500-job worker pool and scheduler burst with interleaved cancellations and exact O(1) counters", async () => {
    const workerCount = 4;
    const maxPerWorker = DEFAULT_MAX_CONCURRENT_PER_WORKER;
    const maxTotalConcurrency = workerCount * maxPerWorker;
    expect(maxPerWorker).toBe(4);
    expect(maxTotalConcurrency).toBe(16);

    const workers: StressFakeWorker[] = [];
    const pool = createWorkerPool({
      size: workerCount,
      maxConcurrentPerWorker: maxPerWorker,
      createWorker: () => {
        const w = createStressFakeWorker();
        workers.push(w);
        return w;
      },
      logger: createSilentLogger(),
    });

    let wakeCount = 0;
    const scheduler = createScheduler({
      pool,
      target: () => "bc7-rgba",
      traceparent: () => undefined,
      wake: () => {
        wakeCount += 1;
      },
      logger: createSilentLogger(),
    });

    const totalJobs = 500;
    const controllers: AbortController[] = [];
    const jobIndexByUrl = new Map<string, number>();
    const cancelledJobIds = new Set<number>();
    let inFlightCancellations = 0;
    const deliveredPayloads = new Map<number, DecodeOutcome>();
    const staleDeliveries: number[] = [];

    let peakTotalInFlight = 0;
    let peakSchedulerInFlight = 0;

    /**
     * Checks live concurrency invariants across every worker and the scheduler.
     */
    const checkConcurrency = (): void => {
      let activeAcrossWorkers = 0;
      for (const worker of workers) {
        expect(worker.active.size).toBeLessThanOrEqual(maxPerWorker);
        activeAcrossWorkers += worker.active.size;
      }
      if (activeAcrossWorkers > peakTotalInFlight) {
        peakTotalInFlight = activeAcrossWorkers;
      }
      if (scheduler.inFlight > peakSchedulerInFlight) {
        peakSchedulerInFlight = scheduler.inFlight;
      }
      expect(activeAcrossWorkers).toBeLessThanOrEqual(maxTotalConcurrency);
      expect(scheduler.inFlight).toBeLessThanOrEqual(maxTotalConcurrency);
      expect(pool.idle).toBe(maxTotalConcurrency - activeAcrossWorkers);
    };

    // Enqueue 500 jobs with varied priorities.
    for (let i = 0; i < totalJobs; i += 1) {
      const controller = new AbortController();
      controllers.push(controller);
      const jobIndex = i;
      const url = `/tiles/world/8/${String(i)}.webp`;
      jobIndexByUrl.set(url, jobIndex);
      scheduler.request({
        job: { kind: "webp", url, version: 1 },
        priority: (i * 37) % 100,
        signal: controller.signal,
        onResult: (outcome: DecodeOutcome) => {
          if (cancelledJobIds.has(jobIndex)) {
            staleDeliveries.push(jobIndex);
          }
          deliveredPayloads.set(jobIndex, outcome);
        },
      });

      // Cancel ~20% while queued right away to interleave queue cancellation during burst enqueue.
      if (i >= 40 && i % 5 === 0) {
        const cancelTarget = i - 1;
        if (!cancelledJobIds.has(cancelTarget)) {
          cancelledJobIds.add(cancelTarget);
          controllers[cancelTarget]?.abort();
        }
      }
      checkConcurrency();
    }

    // Drive interleaved in-flight cancellations and out-of-order completions until all 500 jobs drain.
    let round = 0;
    while (scheduler.queued > 0 || scheduler.inFlight > 0 || pool.idle < maxTotalConcurrency) {
      round += 1;
      expect(round).toBeLessThan(2000);

      // Cancel one genuinely in-flight job on each worker that has multiple active jobs to stress stale-reply filtering.
      for (const worker of workers) {
        for (const msg of worker.active.values()) {
          const jobIdx = jobIndexByUrl.get(msg.job.url);
          if (jobIdx !== undefined && !cancelledJobIds.has(jobIdx) && !deliveredPayloads.has(jobIdx)) {
            cancelledJobIds.add(jobIdx);
            inFlightCancellations += 1;
            controllers[jobIdx]?.abort();
            break;
          }
        }
      }

      // Reply to active jobs in reverse worker order (out-of-order completion).
      for (let wIdx = workers.length - 1; wIdx >= 0; wIdx -= 1) {
        const worker = workers[wIdx] as StressFakeWorker;
        const activeIds = [...worker.active.keys()];
        for (let k = activeIds.length - 1; k >= 0; k -= 1) {
          const msgId = activeIds[k] as number;
          const msg = worker.active.get(msgId);
          if (msg === undefined) {
            continue;
          }
          // Even if a worker replies `ok: true` for a recently cancelled job, pool/scheduler must drop it.
          worker.reply({
            type: "result",
            id: msgId,
            ok: true,
            payload: `decoded:${msg.job.url}`,
            durationMs: 1,
          });
        }
      }

      await flushMicrotasks(6);
      checkConcurrency();
      if (scheduler.hasCompletions) {
        scheduler.drainCompletions();
      }
    }

    if (scheduler.hasCompletions) {
      scheduler.drainCompletions();
    }

    // Verify bounded peak concurrency, exact zero/idle counter convergence, and zero stale results.
    expect(peakTotalInFlight).toBe(maxTotalConcurrency);
    expect(peakSchedulerInFlight).toBeLessThanOrEqual(maxTotalConcurrency);
    for (const worker of workers) {
      expect(worker.peakActive).toBeLessThanOrEqual(maxPerWorker);
    }
    expect(scheduler.queued).toBe(0);
    expect(scheduler.inFlight).toBe(0);
    expect(pool.idle).toBe(maxTotalConcurrency);
    expect(pool.size).toBe(workerCount);
    expect(staleDeliveries).toEqual([]);
    expect(deliveredPayloads.size).toBe(totalJobs - cancelledJobIds.size);
    expect(deliveredPayloads.size).toBeGreaterThan(200);
    expect(inFlightCancellations).toBeGreaterThan(30);
    expect(cancelledJobIds.size).toBeGreaterThan(100);
    expect(wakeCount).toBeGreaterThan(0);

    scheduler.dispose();
    pool.dispose();
    expect(pool.idle).toBe(0);
  });

  it("tracks 2,000 frames of 60 Hz, 30 Hz hitch, and repeated 5,000 ms idle gaps without FPS poisoning or RollingWindow drift", () => {
    let scheduled: ((ts: number) => void) | undefined;
    let cpuNow = 0;
    let cpuWorkPerFrame = 0.4;
    let keepRunning = true;
    let renders = 0;

    const host: FrameHost = {
      requestAnimationFrame: (cb) => {
        scheduled = cb;
        return 1;
      },
      cancelAnimationFrame: () => {
        scheduled = undefined;
      },
      nowMs: () => cpuNow,
    };

    const windowSize = 120;
    const stats = new FrameStatsAggregator(windowSize);
    const frameBudgets = resolveFrameBudgets();
    const budgets = {
      options: frameBudgets,
      upload: new UploadByteBudget(frameBudgets),
      cpu: new CpuBudget({ budgets: frameBudgets, now: () => cpuNow }),
    };

    const steps: FrameSteps = {
      begin: (tick) =>
        ({
          index: tick.index,
          timeSeconds: tick.timeSeconds,
          deltaSeconds: tick.deltaSeconds,
          viewportWidth: 1600,
          viewportHeight: 900,
          camera: {} as FrameInfo["camera"],
          reducedMotion: false,
        }) satisfies FrameInfo,
      advance: () => undefined,
      plan: () => undefined,
      complete: () => undefined,
      upload: () => 0,
      render: () => {
        cpuNow += cpuWorkPerFrame;
        renders += 1;
        return { drawCalls: 2, visibleTiles: 16, drawnTiles: 16, visibleInstances: 0, drawnInstances: 0 };
      },
    };

    const facts = (): FrameFacts => ({
      cameraTransitionActive: keepRunning,
      cameraInertiaActive: false,
      animationActive: false,
      pendingUploads: 0,
      layerNeedsFrame: false,
    });

    const loop = createFrameLoop({
      clock: new EngineClock({}),
      host,
      steps,
      budgets,
      facts,
      stats,
      logger: createSilentLogger(),
      onFatal: () => undefined,
    });

    /**
     * Fires the pending RAF callback at the given monotonic presentation timestamp.
     *
     * @param rafTsMs - Presentation timestamp in milliseconds.
     */
    const fireRaf = (rafTsMs: number): void => {
      const cb = scheduled;
      scheduled = undefined;
      expect(cb).toBeDefined();
      cb?.(rafTsMs);
    };

    let ts = 1000;
    loop.requestFrame();
    fireRaf(ts);

    // Phase 1: 600 sustained 60 Hz frames (~16.6667 ms interval, 0.4 ms CPU work).
    const dt60 = 1000 / 60;
    for (let i = 0; i < 600; i += 1) {
      ts += dt60;
      fireRaf(ts);
    }
    const snap60 = stats.snapshot();
    expect(snap60.frameTime.fps).toBeCloseTo(60, 1);
    expect(snap60.frameTime.avgMs).toBeCloseTo(0.4, 3);

    // Phase 2: 400 sustained 30 Hz hitch frames (~33.3333 ms interval, 0.7 ms CPU work).
    cpuWorkPerFrame = 0.7;
    const dt30 = 1000 / 30;
    for (let i = 0; i < 400; i += 1) {
      ts += dt30;
      fireRaf(ts);
    }
    const snap30 = stats.snapshot();
    expect(snap30.frameTime.fps).toBeCloseTo(30, 1);
    expect(snap30.frameTime.avgMs).toBeCloseTo(0.7, 3);

    // Phase 3: 1,000 frames of 60 Hz split across 10 cycles with 5,000 ms idle pauses between cycles.
    cpuWorkPerFrame = 0.4;
    for (let cycle = 0; cycle < 10; cycle += 1) {
      // Run 99 active 60 Hz frames, then 1 final frame that lets the loop park cleanly.
      keepRunning = true;
      if (!loop.running) {
        loop.requestFrame();
      }
      for (let f = 0; f < 99; f += 1) {
        ts += dt60;
        fireRaf(ts);
      }
      keepRunning = false;
      ts += dt60;
      fireRaf(ts);
      expect(loop.running).toBe(false);
      expect(scheduled).toBeUndefined();

      const rendersAtPark = renders;
      // 5,000 ms stationary idle pause: 0 renders, and resuming must reset baseline without poisoning FPS.
      ts += 5000;
      expect(renders).toBe(rendersAtPark);

      if (cycle >= 2) {
        // After the 120-frame rolling window has cleared the 30 Hz phase, FPS must remain locked at ~60 Hz.
        expect(stats.snapshot().frameTime.fps).toBeCloseTo(60, 1);
      }

      // Resume with a wake frame after the 5,000 ms gap and check FPS is never dragged down.
      keepRunning = true;
      loop.requestFrame();
      fireRaf(ts);
      if (cycle >= 2) {
        expect(stats.snapshot().frameTime.fps).toBeCloseTo(60, 1);
      }

      // Also inject a > MAX_PRESENT_INTERVAL_MS tab-background gap mid-burst: must be ignored for FPS.
      ts += MAX_PRESENT_INTERVAL_MS + 1000;
      fireRaf(ts);
      if (cycle >= 2) {
        expect(stats.snapshot().frameTime.fps).toBeCloseTo(60, 1);
      }
    }

    expect(renders).toBeGreaterThanOrEqual(2000);
    loop.dispose();

    // RollingWindow exactness stress over 2,000 pushes into a 200-sample ring buffer (zero drift).
    const cap = 200;
    const win = new RollingWindow(cap);
    const history: number[] = [];
    for (let i = 0; i < 2000; i += 1) {
      const value = 0.25 + ((i * 73) % 197) * 0.125 + (i % 17 === 0 ? 12.5 : 0);
      win.push(value);
      history.push(value);
    }

    const tail = history.slice(-cap);
    const expectedMean = tail.reduce((acc, v) => acc + v, 0) / tail.length;
    const expectedMax = Math.max(...tail);
    const expectedMin = Math.min(...tail);
    const sortedTail = Float64Array.from(tail).sort();
    const expectedP95 = percentileOfSorted(sortedTail, 95);

    expect(win.count()).toBe(cap);
    expect(win.mean()).toBeCloseTo(expectedMean, 10);
    expect(win.max()).toBe(expectedMax);
    expect(win.min()).toBe(expectedMin);
    expect(win.percentile(95)).toBeCloseTo(expectedP95, 10);
  });

  it("loads walkability and route overlays together through a 2D and 2.5D camera sweep with 0 thrash, 0 undesired evictions and exact idle convergence", async () => {
    const rig = createStressGpu();
    const logger = createSilentLogger();
    const budgets = resolveFrameBudgets();
    const uploads = createUploadQueue(() => undefined);
    const textures = createTexturePool({
      gpu: () => rig.device,
      uploads,
      logger,
      maxWriteBytes: budgets.maxWriteBytes,
    });
    const buffers = createBufferPool({
      gpu: () => rig.device,
      uploads,
      logger,
      maxWriteBytes: budgets.maxWriteBytes,
    });

    const registryEvictions: ResourceDescriptor[] = [];
    const registry = createRegistry({
      logger,
      budgetsMb: DEFAULT_VRAM_BUDGET_MB,
      onEvict: (descriptor) => {
        registryEvictions.push(descriptor);
        if (descriptor.kind === "buffer") {
          buffers.release(descriptor.id);
        } else {
          textures.release(descriptor.id);
        }
      },
    });

    const pendingRequests: ScheduleRequest[] = [];
    const scheduler: Scheduler = {
      request: (req: ScheduleRequest) => {
        pendingRequests.push(req);
      },
      drainCompletions: () => 0,
      hasCompletions: false,
      queued: 0,
      inFlight: 0,
      dispose: () => undefined,
    };

    const counters: Record<string, number> = {};
    const ctx: LayerContext = {
      gpu: rig.device,
      capabilities: {
        adapter: { vendor: "stress", architecture: "stress", device: "stress", description: "stress" },
        enabledFeatures: [],
        compressedFamily: "none",
        textureFormat: "rgba8unorm",
        timestampQuery: false,
        indirectFirstInstance: false,
        warnings: [],
        limits: {
          maxTextureDimension2D: 8192,
          maxTextureArrayLayers: 256,
          maxBufferSize: 256 * 1024 * 1024,
          maxStorageBufferBindingSize: 128 * 1024 * 1024,
        },
      },
      canvasFormat: "bgra8unorm",
      depthFormat: "depth32float",
      clock: new EngineClock({}),
      animations: new AnimationRegistry(),
      scheduler,
      registry,
      textures,
      buffers,
      uploads,
      tiles: createTilePlanner(),
      budgets,
      logger,
      stats: {
        markMilestone: () => undefined,
        addWarning: () => undefined,
        setCounter: (name: string, value: number) => {
          counters[name] = value;
        },
      },
      assetUrl: (path: string, version: number) =>
        `/${path.replace(/^\/+/, "")}?v=${encodeURIComponent(String(version))}`,
      requestFrame: () => undefined,
    };

    const walkIndexPayload = {
      version: 1,
      format: "wwlk",
      mapId: 0,
      navGeneration: "3f1c0a9e5b7d2c40",
      settingsHash: "0123456789abcdef",
      cells: [40, 41, 42].flatMap((ay) =>
        [40, 41, 42].map((ax) => ({
          wx: 56 + ax,
          wy: 32 + ay,
          ax,
          ay,
          status: "ok",
          file: `${String(56 + ax)}_${String(32 + ay)}-0123456789abcdef.wwlk`,
          bytes: 2048,
          sha256: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        })),
      ),
    };

    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 101 });
    const terrain = createTerrainLayer({
      assetVersion: 101,
      imagery: imagery.atlas,
      heightRangeYards: { min: -500, max: 1500 },
    });
    const walkability = createWalkabilityLayer({
      terrain: terrain.surface,
      tilesBaseUrl: "/tiles",
      heightRangeYards: { min: -500, max: 1500 },
    });
    const route = createRouteLayer({
      terrain: terrain.surface,
      tilesBaseUrl: "/tiles",
    });

    try {
      await imagery.init(ctx);
      await terrain.init(ctx);
      await walkability.init(ctx);
      await route.init(ctx);

      const frameTable = new MapFrameTable([
        {
          mapId: 0,
          worldX: 56,
          worldY: 32,
          footprint: { minX: 40, maxX: 42, minY: 40, maxY: 42 },
          displayBaselineZ: 0,
        },
      ]);
      walkability.setMapFrames(frameTable);
      route.setMapFrames(frameTable);

      const routeInput: RouteOverlayInput = {
        legs: [
          {
            mode: "walk",
            geometry: "path",
            pieces: [
              {
                mapId: 0,
                points: new Float64Array([-4828, -4850, 2, -4817, -4837, 3, -4810, -4815, 4]),
              },
            ],
            highlightRanges: [],
          },
        ],
        stops: [
          {
            mapId: 0,
            requested: { x: -4828, y: -4850, z: null },
            snapped: { x: -4828, y: -4850, z: 2 },
            stub: false,
          },
          {
            mapId: 0,
            requested: { x: -4810, y: -4815, z: null },
            snapped: { x: -4810, y: -4815, z: 4 },
            stub: false,
          },
        ],
      };
      route.setRoute(routeInput);

      const uploadBudget = new UploadByteBudget({
        uploadBytesPerFrame: 8 * 1024 * 1024,
        maxWriteBytes: budgets.maxWriteBytes,
      });
      const cpuBudget = new CpuBudget({ budgets: { cpuMsPerFrame: 1000 }, now: () => 0 });
      const sharedRaster = new Uint8Array(512 * 512).fill(8);
      const sharedDemPixels = new Uint8Array(512 * 512 * 4);
      const frameBudgetView: FrameBudgetView = {
        uploadBytesRemaining: 8 * 1024 * 1024,
        cpuMsRemaining: 8,
        pendingUploads: 0,
      };

      const cellCenterX = (56 + 41.5) * (1600 / 3);
      const cellCenterY = (32 + 41.5) * (1600 / 3);
      let nowSeconds = 0;
      const camera = createCamera({
        viewport: { widthPx: 1600, heightPx: 900 },
        initial: { centerX: cellCenterX, centerY: cellCenterY, zoom: 6, bearingDeg: 0, pitchDeg: 0 },
        now: () => nowSeconds,
        durationSec: (ms) => ms / 1000,
        wake: () => undefined,
      });

      const makeWwlkPayload = (wx: number, wy: number, structuresOnly: boolean): WwlkCellPayload => ({
        mapId: 0,
        wx,
        wy,
        raster: structuresOnly ? null : sharedRaster,
        surface: {
          positions: new Float32Array([10, 10, 2, 2, 20, 10, 2, 2, 10, 20, 2, 2]),
          indices: new Uint32Array([0, 1, 2]),
          classes: new Uint8Array([8]),
          sourceKinds: new Uint8Array([1]),
        },
        links: new Float32Array(0),
        linkIds: new Uint32Array(0),
        linkBidirectional: new Uint8Array(0),
        bMin: 2,
        bMax: 2,
        withoutPlacement: 0,
      });

      const deliverPending = (limit: number, cursorRef: { value: number }): void => {
        let delivered = 0;
        while (cursorRef.value < pendingRequests.length && delivered < limit) {
          const req = pendingRequests[cursorRef.value] as ScheduleRequest;
          cursorRef.value += 1;
          if (req.signal.aborted) {
            continue;
          }
          delivered += 1;
          if (req.job.kind === "webp") {
            req.onResult({ ok: true, payload: new StressImageBitmap(), durationMs: 1 });
          } else if (req.job.kind === "png-terrain") {
            req.onResult({ ok: true, payload: { width: 512, height: 512, data: sharedDemPixels }, durationMs: 1 });
          } else if (req.job.kind === "walk-index") {
            req.onResult({ ok: true, payload: walkIndexPayload, durationMs: 1 });
          } else if (req.job.kind === "wwlk") {
            req.onResult({
              ok: true,
              payload: makeWwlkPayload(req.job.cell.wx, req.job.cell.wy, req.job.structuresOnly),
              durationMs: 1,
            });
          } else {
            req.onResult({ ok: true, payload: null, durationMs: 1 });
          }
        }
      };

      const cursor = { value: 0 };
      await flushMicrotasks(8);

      // 240-frame combined 2D and 2.5D camera sweep with both overlays loading.
      for (let frameIdx = 0; frameIdx < 240; frameIdx += 1) {
        nowSeconds = (frameIdx + 1) / 60;
        const t = frameIdx / 239;
        const pitchDeg = frameIdx < 80 ? 0 : Math.min(55, ((frameIdx - 80) / 160) * 55);
        const zoom = 5.5 + 2.5 * Math.sin(t * Math.PI * 2);
        const bearingDeg = (frameIdx * 1.5) % 360;
        const centerX = cellCenterX + Math.cos(t * Math.PI * 2) * 350;
        const centerY = cellCenterY + Math.sin(t * Math.PI * 2) * 350;
        camera.setState({ centerX, centerY, zoom, bearingDeg, pitchDeg });
        registry.beginFrame();

        const frame: FrameInfo = {
          index: frameIdx + 1,
          timeSeconds: nowSeconds,
          deltaSeconds: 1 / 60,
          viewportWidth: 1600,
          viewportHeight: 900,
          camera,
          reducedMotion: true,
        };

        imagery.update(frame, frameBudgetView);
        terrain.update(frame, frameBudgetView);
        walkability.update(frame, frameBudgetView);
        route.update(frame, frameBudgetView);

        await flushMicrotasks(2);
        deliverPending(8, cursor);

        uploadBudget.beginFrame();
        cpuBudget.beginFrame();
        uploads.drain({ upload: uploadBudget, cpu: cpuBudget });
      }

      // Settle camera and drain all remaining pending decodes and uploads.
      for (let step = 0; step < 30; step += 1) {
        nowSeconds += 0.25;
        registry.beginFrame();
        const settleFrame: FrameInfo = {
          index: 300 + step,
          timeSeconds: nowSeconds,
          deltaSeconds: 0.25,
          viewportWidth: 1600,
          viewportHeight: 900,
          camera,
          reducedMotion: true,
        };
        const aImg = imagery.update(settleFrame, frameBudgetView);
        const aTer = terrain.update(settleFrame, frameBudgetView);
        const aWalk = walkability.update(settleFrame, frameBudgetView);
        const aRoute = route.update(settleFrame, frameBudgetView);
        await flushMicrotasks(2);
        deliverPending(100, cursor);
        while (uploads.pending > 0) {
          uploadBudget.beginFrame();
          cpuBudget.beginFrame();
          uploads.drain({ upload: uploadBudget, cpu: cpuBudget });
        }
        if (
          step >= 6 &&
          !aImg.needsFrame &&
          !aImg.activeAnimation &&
          !aTer.needsFrame &&
          !aTer.activeAnimation &&
          !aWalk.needsFrame &&
          !aWalk.activeAnimation &&
          !aRoute.needsFrame &&
          !aRoute.activeAnimation
        ) {
          break;
        }
      }

      expect(counters["walkability.thrash"] ?? 0).toBe(0);
      expect(counters["walkability.evictedWhileDesired"] ?? 0).toBe(0);
      expect(registryEvictions).toHaveLength(0);
      expect(uploads.pending).toBe(0);

      // Three consecutive stationary frames must report exact idle across all 4 layers.
      for (let idleIdx = 0; idleIdx < 3; idleIdx += 1) {
        nowSeconds += 1 / 60;
        registry.beginFrame();
        const idleFrame: FrameInfo = {
          index: 400 + idleIdx,
          timeSeconds: nowSeconds,
          deltaSeconds: 1 / 60,
          viewportWidth: 1600,
          viewportHeight: 900,
          camera,
          reducedMotion: true,
        };
        expect(imagery.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
        expect(terrain.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
        expect(walkability.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
        expect(route.update(idleFrame, frameBudgetView)).toEqual({ needsFrame: false, activeAnimation: false });
      }
    } finally {
      route.dispose();
      walkability.dispose();
      terrain.dispose();
      imagery.dispose();
    }
  });
});
