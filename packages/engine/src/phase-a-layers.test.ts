import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveFrameBudgets } from "./budget/frame-budgets.js";
import { createCamera } from "./camera/index.js";
import { AnimationRegistry } from "./clock/animation-registry.js";
import { EngineClock } from "./clock/engine-clock.js";
import type { FrameBudgetView } from "./core/budgets.js";
import type { FrameInfo, LayerContext, LayerPassContext, PassPhase } from "./core/layer.js";
import type { Logger } from "./core/logger.js";
import type { ScheduleRequest, Scheduler } from "./core/scheduler.js";
import { createGridLayer, createImageryLayer, createLoadingChunksLayer, createTerrainLayer } from "./index.js";
import { createBufferPool } from "./resources/buffer-pool.js";
import { createRegistry } from "./resources/registry.js";
import { createTexturePool } from "./resources/texture-pool.js";
import { createUploadQueue } from "./resources/upload-queue.js";
import { createTilePlanner } from "./tiles/index.js";

/** Standard WebGPU bitflag constants installed on `globalThis` for Node contract tests. */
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

/** Saved global values restored after the suite completes. */
const savedGlobals = new Map<string, unknown>();

/** Recorded texture descriptor and mock handle from the fake device. */
interface RecordedTexture {
  /** Descriptor passed to `createTexture`. */
  readonly descriptor: GPUTextureDescriptor;
  /** Destroy spy for disposal checks. */
  readonly destroy: ReturnType<typeof vi.fn>;
}

/** Fake GPU device capturing allocations, writes, and draw counts. */
interface FakeGpuRig {
  /** Fake `GPUDevice` instance. */
  readonly device: GPUDevice;
  /** Every texture created through `createTexture`. */
  readonly textures: RecordedTexture[];
  /** Count of `queue.writeBuffer` calls. */
  readonly writeBuffer: ReturnType<typeof vi.fn>;
  /** Count of `queue.writeTexture` calls. */
  readonly writeTexture: ReturnType<typeof vi.fn>;
  /** Count of `queue.copyExternalImageToTexture` calls. */
  readonly copyExternalImageToTexture: ReturnType<typeof vi.fn>;
}

/** Fake scheduler capturing decode requests so tests can deliver outcomes deterministically. */
interface FakeSchedulerRig {
  /** Scheduler instance passed into `LayerContext`. */
  readonly scheduler: Scheduler;
  /** Requests captured in arrival order. */
  readonly requests: ScheduleRequest[];
}

/**
 * Create a silent no-op logger satisfying {@link Logger}.
 *
 * @returns A silent logger instance.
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
 * Create a minimal fake `GPUDevice` for layer contract testing in Node.
 *
 * @returns The fake device and spies.
 */
function createFakeGpu(): FakeGpuRig {
  const textures: RecordedTexture[] = [];
  const writeBuffer = vi.fn();
  const writeTexture = vi.fn();
  const copyExternalImageToTexture = vi.fn();

  const device = {
    createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
      const destroy = vi.fn();
      textures.push({ descriptor, destroy });
      return {
        destroy,
        createView: vi.fn(() => ({})),
      } as unknown as GPUTexture;
    }),
    createBuffer: vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer),
    createSampler: vi.fn(() => ({}) as unknown as GPUSampler),
    createBindGroupLayout: vi.fn(() => ({}) as unknown as GPUBindGroupLayout),
    createPipelineLayout: vi.fn(() => ({}) as unknown as GPUPipelineLayout),
    createShaderModule: vi.fn(() => ({}) as unknown as GPUShaderModule),
    createRenderPipeline: vi.fn(() => ({}) as unknown as GPURenderPipeline),
    createBindGroup: vi.fn(() => ({}) as unknown as GPUBindGroup),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: {
      writeBuffer,
      writeTexture,
      copyExternalImageToTexture,
    },
  } as unknown as GPUDevice;

  return { device, textures, writeBuffer, writeTexture, copyExternalImageToTexture };
}

/**
 * Create a fake scheduler that records every decode request for manual completion.
 *
 * @returns The scheduler and its recorded request queue.
 */
function createFakeScheduler(): FakeSchedulerRig {
  const requests: ScheduleRequest[] = [];
  const scheduler: Scheduler = {
    request: (req: ScheduleRequest) => {
      requests.push(req);
    },
    drainCompletions: () => 0,
    hasCompletions: false,
    queued: 0,
    inFlight: 0,
    dispose: () => undefined,
  };
  return { scheduler, requests };
}

/**
 * Build a complete {@link LayerContext} backed by real registry/pools/upload-queue and a fake GPU.
 *
 * @param rig - Fake GPU rig.
 * @param scheduler - Fake scheduler instance.
 * @param requestFrame - Spy invoked whenever a layer requests a redraw.
 * @returns The assembled layer context and a helper to drain all queued uploads.
 */
function createTestContext(
  rig: FakeGpuRig,
  scheduler: Scheduler,
  requestFrame: () => void,
): { readonly ctx: LayerContext; readonly drainAllUploads: () => void } {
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
  const registry = createRegistry({
    logger,
    onEvict: (descriptor) => {
      if (descriptor.kind === "buffer") {
        buffers.release(descriptor.id);
      } else {
        textures.release(descriptor.id);
      }
    },
  });

  const ctx: LayerContext = {
    gpu: rig.device,
    capabilities: {
      adapter: { vendor: "test", architecture: "test", device: "test", description: "test" },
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
    requestFrame,
  };

  /**
   * Drain every queued upload job with an unlimited test budget.
   */
  const drainAllUploads = (): void => {
    const unlimitedBudgets = {
      upload: {
        beginFrame: () => undefined,
        canTake: () => true,
        take: () => true,
        remainingBytes: Number.POSITIVE_INFINITY,
      },
      cpu: {
        beginFrame: () => undefined,
        canStartItem: () => true,
        measure: <T>(work: () => T): T => work(),
        remainingMs: Number.POSITIVE_INFINITY,
      },
    };
    while (uploads.pending > 0) {
      uploads.drain(unlimitedBudgets);
    }
  };

  return { ctx, drainAllUploads };
}

/**
 * Create a {@link FrameInfo} snapshot at a chosen camera pose and engine time.
 *
 * @param timeSeconds - Engine time in seconds.
 * @param zoom - Camera tile zoom.
 * @param pitchDeg - Camera pitch in degrees (`0` for 2D, `> 0` for 2.5D).
 * @returns The frame info and a default budget view.
 */
function createTestFrame(
  timeSeconds: number,
  zoom = 2,
  pitchDeg = 0,
): { readonly frame: FrameInfo; readonly budget: FrameBudgetView } {
  const camera = createCamera({
    viewport: { widthPx: 1280, heightPx: 720 },
    initial: { centerX: 34133, centerY: 34133, zoom, bearingDeg: 0, pitchDeg },
    now: () => timeSeconds,
    durationSec: (ms) => ms / 1000,
    wake: () => undefined,
  });
  const frame: FrameInfo = {
    index: 1,
    timeSeconds,
    deltaSeconds: 1 / 60,
    viewportWidth: 1280,
    viewportHeight: 720,
    camera,
    reducedMotion: true,
  };
  const budget: FrameBudgetView = {
    uploadBytesRemaining: 2 * 1024 * 1024,
    cpuMsRemaining: 4,
    pendingUploads: 0,
  };
  return { frame, budget };
}

/**
 * Create a fake {@link LayerPassContext} with draw spies for a given phase.
 *
 * @param phase - Render phase to simulate.
 * @returns The pass context and draw spies.
 */
function createPassContext(phase: PassPhase): {
  readonly pass: LayerPassContext;
  readonly draw: ReturnType<typeof vi.fn>;
  readonly drawIndexed: ReturnType<typeof vi.fn>;
} {
  const draw = vi.fn();
  const drawIndexed = vi.fn();
  const renderPass =
    phase === "compute"
      ? null
      : ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setVertexBuffer: vi.fn(),
          setIndexBuffer: vi.fn(),
          draw,
          drawIndexed,
        } as unknown as GPURenderPassEncoder);
  const computePass = phase === "compute" ? ({} as unknown as GPUComputePassEncoder) : null;
  const pass: LayerPassContext = {
    phase,
    encoder: {} as unknown as GPUCommandEncoder,
    renderPass,
    computePass,
    colorFormat: "bgra8unorm",
    depthFormat: "depth32float",
  };
  return { pass, draw, drawIndexed };
}

describe("Phase A WebGPU layers contract", () => {
  beforeAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const [key, value] of Object.entries(WEBGPU_CONSTANTS)) {
      savedGlobals.set(key, g[key]);
      g[key] = value;
    }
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
  });

  it("allocates rgba8unorm textures with RENDER_ATTACHMENT for WebP copyExternalImageToTexture", () => {
    const rig = createFakeGpu();
    const { scheduler } = createFakeScheduler();
    const { ctx } = createTestContext(rig, scheduler, () => undefined);

    ctx.textures.allocate({
      kind: "texture",
      id: "test/webp",
      class: "imagery",
      sourceUrl: "tiles/world",
      version: 1,
      bytes: 512 * 512 * 4,
      width: 512,
      height: 512,
      layers: 1,
      mipLevelCount: 1,
      format: "rgba8unorm",
    });
    ctx.textures.allocate({
      kind: "texture",
      id: "test/bc7",
      class: "imagery",
      sourceUrl: "tiles/world",
      version: 1,
      bytes: 128 * 128 * 16,
      width: 512,
      height: 512,
      layers: 1,
      mipLevelCount: 1,
      format: "bc7-rgba-unorm",
    });

    const webpUsage = rig.textures[0]?.descriptor.usage ?? 0;
    const bc7Usage = rig.textures[1]?.descriptor.usage ?? 0;
    expect(webpUsage & WEBGPU_CONSTANTS.GPUTextureUsage.RENDER_ATTACHMENT).toBe(
      WEBGPU_CONSTANTS.GPUTextureUsage.RENDER_ATTACHMENT,
    );
    expect(bc7Usage & WEBGPU_CONSTANTS.GPUTextureUsage.RENDER_ATTACHMENT).toBe(0);
  });

  it("wires imagery, terrain, grid, and loading-chunks together without idle loop spin", async () => {
    const rig = createFakeGpu();
    const sched = createFakeScheduler();
    const requestFrame = vi.fn();
    const { ctx, drainAllUploads } = createTestContext(rig, sched.scheduler, requestFrame);

    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 42, vramBudgetMb: 8 });
    const terrain = createTerrainLayer({
      assetVersion: 42,
      imagery: imagery.atlas,
      vramBudgetMb: 4,
      heightRangeYards: { min: -500, max: 1500 },
    });
    const grid = createGridLayer();
    const loadingChunks = createLoadingChunksLayer({ sources: [imagery.chunks, terrain.chunks] });

    await imagery.init(ctx);
    await terrain.init(ctx);
    await grid.init(ctx);
    await loadingChunks.init(ctx);

    const { frame, budget } = createTestFrame(1.0, 1, 0);

    // Frame 1 requests tiles immediately with no multi-frame CPU zero-fill stall.
    const imageryActivity = imagery.update(frame, budget);
    const terrainActivity = terrain.update(frame, budget);
    const gridActivity = grid.update(frame, budget);
    const chunksActivity = loadingChunks.update(frame, budget);

    // None of the four layers should trap the engine in an infinite idle loop.
    expect(imageryActivity).toEqual({ needsFrame: false, activeAnimation: false });
    expect(terrainActivity).toEqual({ needsFrame: false, activeAnimation: false });
    expect(gridActivity).toEqual({ needsFrame: false, activeAnimation: false });
    expect(chunksActivity).toEqual({ needsFrame: false, activeAnimation: false });

    // Both imagery (.webp) and terrain (.png) scheduled versioned tile decodes on Frame 1.
    const imageryRequests = sched.requests.filter((r) => r.job.kind === "webp");
    const terrainRequests = sched.requests.filter((r) => r.job.kind === "png-terrain");
    expect(imageryRequests.length).toBeGreaterThan(0);
    expect(terrainRequests.length).toBeGreaterThan(0);
    expect(imageryRequests[0]?.job.url).toMatch(/^\/tiles\/world\/\d+\/\d+\/\d+\.webp$/);
    expect(terrainRequests[0]?.job.url).toMatch(/^\/tiles\/dem\/\d+\/\d+\/\d+\.png$/);

    // Complete one DEM decode so terrain has a ready tile to draw.
    const demPixels = new Uint8Array(512 * 512 * 4);
    terrainRequests[0]?.onResult({
      ok: true,
      payload: { width: 512, height: 512, data: demPixels },
      durationMs: 1,
    });
    drainAllUploads();
    expect(requestFrame).toHaveBeenCalled();

    // In 2D (pitchDeg = 0), terrain skips drawing meshes to avoid double-draw overdraw over flat imagery.
    terrain.update(frame, budget);
    loadingChunks.update(frame, budget);

    const opaquePass2d = createPassContext("opaque");
    terrain.encode(opaquePass2d.pass, frame);
    grid.encode(opaquePass2d.pass, frame);
    loadingChunks.encode(opaquePass2d.pass, frame);
    expect(opaquePass2d.drawIndexed).not.toHaveBeenCalled();
    expect(opaquePass2d.draw).not.toHaveBeenCalled();

    // In 2.5D (pitchDeg = 45), terrain draws the displaced mesh in the opaque pass.
    const { frame: frame25d, budget: budget25d } = createTestFrame(1.1, 1, 45);
    terrain.update(frame25d, budget25d);
    loadingChunks.update(frame25d, budget25d);

    const opaquePass25d = createPassContext("opaque");
    const transparentPass = createPassContext("transparent");
    const shadowsPass = createPassContext("shadows");

    terrain.encode(opaquePass25d.pass, frame25d);
    grid.encode(opaquePass25d.pass, frame25d);
    loadingChunks.encode(opaquePass25d.pass, frame25d);
    expect(opaquePass25d.drawIndexed).toHaveBeenCalled();
    expect(opaquePass25d.draw).not.toHaveBeenCalled();

    terrain.encode(transparentPass.pass, frame25d);
    grid.encode(transparentPass.pass, frame25d);
    loadingChunks.encode(transparentPass.pass, frame25d);
    expect(transparentPass.drawIndexed).not.toHaveBeenCalled();
    expect(transparentPass.draw).toHaveBeenCalledTimes(2);

    imagery.encode(shadowsPass.pass, frame25d);
    terrain.encode(shadowsPass.pass, frame25d);
    grid.encode(shadowsPass.pass, frame25d);
    loadingChunks.encode(shadowsPass.pass, frame25d);
    expect(shadowsPass.draw).not.toHaveBeenCalled();
    expect(shadowsPass.drawIndexed).not.toHaveBeenCalled();

    // Dispose every layer cleanly and verify idempotency.
    loadingChunks.dispose();
    grid.dispose();
    terrain.dispose();
    imagery.dispose();
    imagery.dispose();
    expect(imagery.chunks.snapshot()).toEqual([]);
    expect(terrain.chunks.snapshot()).toEqual([]);
  });

  it("rejects invalid layer options", () => {
    expect(() => createLoadingChunksLayer({ sources: [] })).toThrow(RangeError);
    expect(() => createGridLayer({ lineWidthPx: 0 })).toThrow(RangeError);
    expect(() => createImageryLayer({ tileFormat: "webp", assetVersion: 1, vramBudgetMb: 0 })).toThrow(RangeError);
    expect(() => createTerrainLayer({ assetVersion: 1, heightRangeYards: { min: 100, max: -100 } })).toThrow(
      RangeError,
    );
  });
});
