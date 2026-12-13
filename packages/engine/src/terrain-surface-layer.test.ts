import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveFrameBudgets } from "./budget/frame-budgets.js";
import { createCamera } from "./camera/index.js";
import { AnimationRegistry } from "./clock/animation-registry.js";
import { EngineClock } from "./clock/engine-clock.js";
import type { FrameBudgetView } from "./core/budgets.js";
import type { FrameInfo, LayerContext, LayerPassContext } from "./core/layer.js";
import type { Logger } from "./core/logger.js";
import type { ScheduleRequest, Scheduler } from "./core/scheduler.js";
import { createTerrainLayer } from "./index.js";
import terrainSource from "./layers/terrain/terrain.wgsl?raw";
import { createBufferPool } from "./resources/buffer-pool.js";
import { createRegistry } from "./resources/registry.js";
import { createTexturePool } from "./resources/texture-pool.js";
import { createUploadQueue } from "./resources/upload-queue.js";
import { createTilePlanner } from "./tiles/index.js";
import { tileBoundsYards } from "./tiles/world-grid.js";
import surfaceSource from "./tiles/terrain-surface.wgsl?raw";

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
  GPUShaderStage: { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 },
} as const;

/** Saved global values restored after the suite completes. */
const savedGlobals = new Map<string, unknown>();

/** Fake GPU device and the spies of the calls the tests read. */
interface FakeGpuRig {
  /** Fake `GPUDevice`. */
  readonly device: GPUDevice;
  /** `device.createBuffer` spy. */
  readonly createBuffer: ReturnType<typeof vi.fn>;
  /** `device.createShaderModule` spy. */
  readonly createShaderModule: ReturnType<typeof vi.fn>;
  /** `queue.writeBuffer` spy. */
  readonly writeBuffer: ReturnType<typeof vi.fn>;
}

/**
 * Creates a silent logger.
 *
 * @returns A logger that drops every record.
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
 * Creates a minimal fake `GPUDevice`.
 *
 * @returns The device and its spies.
 */
function createFakeGpu(): FakeGpuRig {
  const createBuffer = vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer);
  const createShaderModule = vi.fn(() => ({}) as unknown as GPUShaderModule);
  const writeBuffer = vi.fn();
  const device = {
    createTexture: vi.fn(() => ({ destroy: vi.fn(), createView: vi.fn(() => ({})) }) as unknown as GPUTexture),
    createBuffer,
    createSampler: vi.fn(() => ({}) as unknown as GPUSampler),
    createBindGroupLayout: vi.fn(() => ({}) as unknown as GPUBindGroupLayout),
    createPipelineLayout: vi.fn(() => ({}) as unknown as GPUPipelineLayout),
    createShaderModule,
    createRenderPipeline: vi.fn(() => ({}) as unknown as GPURenderPipeline),
    createBindGroup: vi.fn(() => ({}) as unknown as GPUBindGroup),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: { writeBuffer, writeTexture: vi.fn(), copyExternalImageToTexture: vi.fn() },
  } as unknown as GPUDevice;
  return { device, createBuffer, createShaderModule, writeBuffer };
}

/** Scheduler that records the decode requests so a test can deliver their outcomes. */
interface FakeScheduler {
  /** The scheduler. */
  readonly scheduler: Scheduler;
  /** Requests in arrival order. */
  readonly requests: ScheduleRequest[];
}

/**
 * Creates a scheduler that records every request.
 *
 * @returns The scheduler and its request list.
 */
function createFakeScheduler(): FakeScheduler {
  const requests: ScheduleRequest[] = [];
  const scheduler: Scheduler = {
    request: (request: ScheduleRequest) => {
      requests.push(request);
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
 * Builds a layer context over the real pools and the fake device.
 *
 * @param rig - The fake device.
 * @param scheduler - The fake scheduler.
 * @returns The context and a function that drains every queued upload.
 */
function createTestContext(
  rig: FakeGpuRig,
  scheduler: Scheduler,
): { readonly ctx: LayerContext; readonly drainAllUploads: () => void } {
  const logger = createSilentLogger();
  const budgets = resolveFrameBudgets();
  const uploads = createUploadQueue(() => undefined);
  const pool = { gpu: () => rig.device, uploads, logger, maxWriteBytes: budgets.maxWriteBytes };
  const textures = createTexturePool(pool);
  const buffers = createBufferPool(pool);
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
    stats: { markMilestone: () => undefined, addWarning: () => undefined, setCounter: () => undefined },
    assetUrl: (path: string, version: number) =>
      `/${path.replace(/^\/+/, "")}?v=${encodeURIComponent(String(version))}`,
    requestFrame: () => undefined,
  };
  const drainAllUploads = (): void => {
    const unlimited = {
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
      uploads.drain(unlimited);
    }
  };
  return { ctx, drainAllUploads };
}

/**
 * Creates a frame at a camera pose.
 *
 * @param centerX - Camera center X in yards.
 * @param zoom - Camera tile zoom.
 * @param pitchDeg - Camera pitch in degrees.
 * @returns The frame and a default budget view.
 */
function createFrame(
  centerX: number,
  zoom: number,
  pitchDeg: number,
): { readonly frame: FrameInfo; readonly budget: FrameBudgetView } {
  const camera = createCamera({
    viewport: { widthPx: 1280, heightPx: 720 },
    initial: { centerX, centerY: 34133, zoom, bearingDeg: 0, pitchDeg },
    now: () => 1,
    durationSec: (ms) => ms / 1000,
    wake: () => undefined,
  });
  const frame: FrameInfo = {
    index: 1,
    timeSeconds: 1,
    deltaSeconds: 1 / 60,
    viewportWidth: 1280,
    viewportHeight: 720,
    camera,
    reducedMotion: true,
  };
  return { frame, budget: { uploadBytesRemaining: 2 * 1024 * 1024, cpuMsRemaining: 4, pendingUploads: 0 } };
}

/**
 * Creates an opaque pass whose indexed draws are recorded.
 *
 * @returns The pass and the `drawIndexed` spy.
 */
function createOpaquePass(): { readonly pass: LayerPassContext; readonly drawIndexed: ReturnType<typeof vi.fn> } {
  const drawIndexed = vi.fn();
  const renderPass = {
    setPipeline: vi.fn(),
    setBindGroup: vi.fn(),
    setVertexBuffer: vi.fn(),
    setIndexBuffer: vi.fn(),
    draw: vi.fn(),
    drawIndexed,
  } as unknown as GPURenderPassEncoder;
  const pass: LayerPassContext = {
    phase: "opaque",
    encoder: {} as unknown as GPUCommandEncoder,
    renderPass,
    computePass: null,
    colorFormat: "bgra8unorm",
    depthFormat: "depth32float",
  };
  return { pass, drawIndexed };
}

/**
 * Reads four consecutive floats.
 *
 * @param floats - The float array.
 * @param start - Index of the first float.
 * @returns The four floats as a tuple.
 */
function floats4(floats: Float32Array, start: number): [number, number, number, number] {
  const tuple: [number, number, number, number] = [
    floats[start] ?? Number.NaN,
    floats[start + 1] ?? Number.NaN,
    floats[start + 2] ?? Number.NaN,
    floats[start + 3] ?? Number.NaN,
  ];
  return tuple;
}

describe("terrain layer surface (TerrainSurfaceSource)", () => {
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

  it("is empty before init and keeps one object for the life of the layer", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    const surface = terrain.surface;

    expect(surface.frameBuffer).toBeNull();
    expect(surface.dem).toBeNull();
    expect(surface.batches).toEqual([]);
    expect(surface.generation).toBe(0);
    expect(surface.recordOffsetBytes).toBe(256);

    await terrain.init(ctx);
    expect(terrain.surface).toBe(surface);
    expect(surface.frameBuffer).not.toBeNull();
    expect(surface.dem).toBeNull();

    const { frame, budget } = createFrame(34133, 1, 45);
    terrain.update(frame, budget);
    expect(surface.batches.length).toBeGreaterThan(0);

    terrain.dispose();
    expect(terrain.surface).toBe(surface);
    expect(surface.frameBuffer).toBeNull();
    expect(surface.batches).toEqual([]);
    expect(surface.dem).toBeNull();
  });

  it("writes one 12-float record per drawn tile after the 256-byte header", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    const { frame, budget } = createFrame(34133, 1, 45);
    terrain.update(frame, budget);
    const surface = terrain.surface;

    const lastWrite = rig.writeBuffer.mock.calls.at(-1) as [GPUBuffer, number, ArrayBuffer, number, number];
    const floats = new Float32Array(lastWrite[2], lastWrite[3], lastWrite[4] / 4);
    const floatsPerRecord = 12;
    const headerFloats = surface.recordOffsetBytes / 4;
    let drawnRecords = 0;
    for (const batch of surface.batches) {
      drawnRecords += batch.count;
    }
    expect(drawnRecords).toBeGreaterThan(0);
    expect(floats.length).toBe(headerFloats + drawnRecords * floatsPerRecord);

    // The planner draws zoom 2 tiles for a zoom 1 camera: the world is a 4 x 4 grid, so every record starts on a
    // grid line, relative to the origin.
    const tileSize = tileBoundsYards(2, 0, 0).maxX - tileBoundsYards(2, 0, 0).minX;
    expect(surface.batches.length).toBeGreaterThan(0);
    for (const batch of surface.batches) {
      for (let record = batch.firstRecord; record < batch.firstRecord + batch.count; record += 1) {
        const base = headerFloats + record * floatsPerRecord;
        expect(floats[base + 3]).toBe(batch.quads);
        expect(floats[base + 2]).toBeCloseTo(tileSize, 1);
        const cellsX = (floats[base] ?? 0) + surface.originX - tileBoundsYards(2, 0, 0).minX;
        const cellsY = (floats[base + 1] ?? 0) + surface.originY - tileBoundsYards(2, 0, 0).minY;
        expect(Math.abs(cellsX / tileSize - Math.round(cellsX / tileSize))).toBeLessThan(1e-3);
        expect(Math.abs(cellsY / tileSize - Math.round(cellsY / tileSize))).toBeLessThan(1e-3);
      }
    }
    terrain.dispose();
  });

  it("writes the dem and imagery fields of each record: flat before a DEM tile, sampled after one", async () => {
    const rig = createFakeGpu();
    const scheduler = createFakeScheduler();
    const { ctx, drainAllUploads } = createTestContext(rig, scheduler.scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    const { frame, budget } = createFrame(34133, 1, 45);
    const surface = terrain.surface;
    const floatsPerRecord = 12;
    const headerFloats = surface.recordOffsetBytes / 4;

    /**
     * Reads the records of the last frame write.
     *
     * @returns The float array of the last write and the number of records it holds.
     */
    const readRecords = (): { readonly floats: Float32Array; readonly records: number } => {
      const lastWrite = rig.writeBuffer.mock.calls.at(-1) as [GPUBuffer, number, ArrayBuffer, number, number];
      const floats = new Float32Array(lastWrite[2], lastWrite[3], lastWrite[4] / 4);
      return { floats, records: (floats.length - headerFloats) / floatsPerRecord };
    };

    terrain.update(frame, budget);
    const before = readRecords();
    expect(before.records).toBeGreaterThan(0);
    for (let record = 0; record < before.records; record += 1) {
      const base = headerFloats + record * floatsPerRecord;
      // Flat tile: dem layer -1; no imagery: offset 0, scale 1, layer -1.
      expect(floats4(before.floats, base + 4)[3]).toBe(-1);
      expect(floats4(before.floats, base + 8)).toEqual([0, 0, 1, -1]);
    }

    // Deliver a zoom 1 tile: the zoom 2 tiles it covers are drawn with a nonzero window inside it.
    const request = scheduler.requests.find(
      (entry) =>
        entry.job.kind === "png-terrain" &&
        /tiles\/dem\/1\/0\/1\.png$/.test((entry.job as { readonly url?: string }).url ?? ""),
    );
    expect(request).toBeDefined();
    const demUrl = (request?.job as { readonly url?: string } | undefined)?.url ?? "";
    const demMatch = /tiles\/dem\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(demUrl);
    expect(demMatch).not.toBeNull();
    const demBounds = tileBoundsYards(Number(demMatch?.[1]), Number(demMatch?.[2]), Number(demMatch?.[3]));
    const demSize = demBounds.maxX - demBounds.minX;
    request?.onResult({
      ok: true,
      payload: { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4) },
      durationMs: 1,
    });
    drainAllUploads();
    terrain.update(frame, budget);
    const after = readRecords();
    let sampled = 0;
    for (let record = 0; record < after.records; record += 1) {
      const base = headerFloats + record * floatsPerRecord;
      const [uOffset, vOffset, uvScale, layer] = floats4(after.floats, base + 4);
      if (layer === 0) {
        sampled += 1;
        // The window is the drawn tile's footprint inside the DEM tile that was delivered.
        const tileSize = after.floats[base + 2] ?? Number.NaN;
        const minX = (after.floats[base] ?? Number.NaN) + surface.originX;
        const minY = (after.floats[base + 1] ?? Number.NaN) + surface.originY;
        expect(uvScale).toBeCloseTo(tileSize / demSize, 5);
        expect(uOffset).toBeCloseTo((minX - demBounds.minX) / demSize, 5);
        expect(vOffset).toBeCloseTo((minY - demBounds.minY) / demSize, 5);
      } else {
        expect(layer).toBe(-1);
      }
      expect(floats4(after.floats, base + 8)).toEqual([0, 0, 1, -1]);
    }
    expect(sampled).toBeGreaterThan(0);
    terrain.dispose();
  });

  it("writes the imagery sample of each record when imagery is configured", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const sample = { layer: 3, uvOffset: [0.25, 0.5] as const, uvScale: 0.125 };
    const terrain = createTerrainLayer({
      assetVersion: 1,
      vramBudgetMb: 4,
      imagery: { textureId: "imagery-test", resolve: () => sample },
    });
    await terrain.init(ctx);
    const { frame, budget } = createFrame(34133, 1, 45);
    terrain.update(frame, budget);
    const surface = terrain.surface;

    const lastWrite = rig.writeBuffer.mock.calls.at(-1) as [GPUBuffer, number, ArrayBuffer, number, number];
    const floats = new Float32Array(lastWrite[2], lastWrite[3], lastWrite[4] / 4);
    const floatsPerRecord = 12;
    const headerFloats = surface.recordOffsetBytes / 4;
    const records = (floats.length - headerFloats) / floatsPerRecord;
    expect(records).toBeGreaterThan(0);
    for (let record = 0; record < records; record += 1) {
      const base = headerFloats + record * floatsPerRecord;
      expect(floats4(floats, base + 8)).toEqual([0.25, 0.5, 0.125, 3]);
      // The dem fields stay flat: no DEM tile has arrived.
      expect(floats4(floats, base + 4)[3]).toBe(-1);
    }
    terrain.dispose();
  });

  it("raises generation once when a layer that had a GPU is disposed, and not when it never had one", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    const { frame, budget } = createFrame(34133, 1, 45);
    terrain.update(frame, budget);
    const beforeDispose = terrain.surface.generation;
    terrain.dispose();
    expect(terrain.surface.generation).toBe(beforeDispose + 1);

    const never = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    never.dispose();
    expect(never.surface.generation).toBe(0);
  });

  it("raises generation by one when only the DEM view appears", async () => {
    const rig = createFakeGpu();
    const scheduler = createFakeScheduler();
    const { ctx, drainAllUploads } = createTestContext(rig, scheduler.scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    // A flat 2D view draws nothing, so a DEM tile that arrives there changes no record and no batch.
    const flat = createFrame(34133, 1, 0);
    terrain.update(flat.frame, flat.budget);
    const surface = terrain.surface;
    expect(surface.batches).toEqual([]);
    expect(surface.dem).toBeNull();
    const before = surface.generation;

    scheduler.requests[0]?.onResult({
      ok: true,
      payload: { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4) },
      durationMs: 1,
    });
    drainAllUploads();
    terrain.update(flat.frame, flat.budget);
    expect(surface.batches).toEqual([]);
    expect(surface.dem).not.toBeNull();
    expect(surface.generation).toBe(before + 1);
    terrain.update(flat.frame, flat.budget);
    expect(surface.generation).toBe(before + 1);
    terrain.dispose();
  });

  it("creates the frame buffer with STORAGE in its usage", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);

    const frameCall = rig.createBuffer.mock.calls
      .map((call) => call[0] as GPUBufferDescriptor)
      .find((descriptor) => descriptor.label === "terrain/frame");
    expect(frameCall).toBeDefined();
    const usage = frameCall?.usage ?? 0;
    const { STORAGE, UNIFORM, VERTEX, COPY_DST } = WEBGPU_CONSTANTS.GPUBufferUsage;
    expect(usage & STORAGE).toBe(STORAGE);
    expect(usage & UNIFORM).toBe(UNIFORM);
    expect(usage & VERTEX).toBe(VERTEX);
    expect(usage & COPY_DST).toBe(COPY_DST);
    terrain.dispose();
  });

  it("builds one shader module that declares every surface function and every terrain pass function once", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);

    const descriptor = rig.createShaderModule.mock.calls[0]?.[0] as GPUShaderModuleDescriptor | undefined;
    const code = descriptor?.code ?? "";
    expect(code.startsWith(surfaceSource)).toBe(true);
    const declared = (source: string): string[] =>
      [...source.matchAll(/^fn\s+(\w+)\s*\(/gm)].map((match) => match[1] ?? "");
    const surfaceFns = declared(surfaceSource);
    const terrainFns = declared(terrainSource);
    expect(surfaceFns.length).toBeGreaterThan(0);
    expect(terrainFns.length).toBeGreaterThan(0);
    const moduleFns = declared(code);
    for (const name of [...surfaceFns, ...terrainFns]) {
      expect(moduleFns.filter((entry) => entry === name)).toHaveLength(1);
    }
    terrain.dispose();
  });

  it("publishes the committed batches, and the frame draws exactly those records", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    const { frame, budget } = createFrame(34133, 1, 45);
    terrain.update(frame, budget);

    const batches = terrain.surface.batches;
    expect(batches.length).toBeGreaterThan(0);
    const quadsInOrder = batches.map((batch) => batch.quads);
    expect(quadsInOrder).toEqual([...quadsInOrder].sort((a, b) => b - a));
    expect(batches.every((batch) => [32, 16, 8].includes(batch.quads) && batch.count > 0)).toBe(true);
    let expectedFirst = 0;
    for (const batch of batches) {
      expect(batch.firstRecord).toBe(expectedFirst);
      expectedFirst += batch.count;
    }

    const { pass, drawIndexed } = createOpaquePass();
    terrain.encode(pass, frame);
    const drawnInstances = drawIndexed.mock.calls.map((call) => call[1] as number);
    expect(drawnInstances).toEqual(batches.map((batch) => batch.count));
    terrain.dispose();
  });

  it("keeps generation equal over 10 unchanged updates and raises it by one per changed frame", async () => {
    const rig = createFakeGpu();
    const scheduler = createFakeScheduler();
    const { ctx, drainAllUploads } = createTestContext(rig, scheduler.scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    const surface = terrain.surface;

    const first = createFrame(34133, 1, 45);
    terrain.update(first.frame, first.budget);
    const afterFirstFrame = surface.generation;
    expect(afterFirstFrame).toBeGreaterThan(0);

    for (let step = 0; step < 10; step += 1) {
      const same = createFrame(34133, 1, 45);
      terrain.update(same.frame, same.budget);
      expect(surface.generation).toBe(afterFirstFrame);
    }

    // The origin and the matrix change when the camera pans.
    const panned = createFrame(34900, 1, 45);
    terrain.update(panned.frame, panned.budget);
    expect(surface.generation).toBe(afterFirstFrame + 1);
    const samePanned = createFrame(34900, 1, 45);
    terrain.update(samePanned.frame, samePanned.budget);
    expect(surface.generation).toBe(afterFirstFrame + 1);

    // The pitch changes the matrix and the tilt factor.
    const tilted = createFrame(34900, 1, 50);
    terrain.update(tilted.frame, tilted.budget);
    expect(surface.generation).toBe(afterFirstFrame + 2);

    // A new DEM tile makes the DEM view and the layer of a record change.
    expect(surface.dem).toBeNull();
    const request = scheduler.requests.find((entry) => entry.job.kind === "png-terrain");
    request?.onResult({
      ok: true,
      payload: { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4) },
      durationMs: 1,
    });
    drainAllUploads();
    const beforeDemFrame = surface.generation;
    terrain.update(tilted.frame, tilted.budget);
    expect(surface.generation).toBe(beforeDemFrame + 1);
    const dem = surface.dem;
    expect(dem).not.toBeNull();
    terrain.update(tilted.frame, tilted.budget);
    expect(surface.generation).toBe(beforeDemFrame + 1);
    expect(surface.dem).toBe(dem);

    // Zooming in changes the selected tiles, so the batches change.
    const zoomed = createFrame(34900, 3, 50);
    terrain.update(zoomed.frame, zoomed.budget);
    expect(surface.generation).toBe(beforeDemFrame + 2);
    terrain.dispose();
  });

  it("raises generation by one when the layer stops drawing in a flat 2D view", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    const tilted = createFrame(34133, 1, 45);
    terrain.update(tilted.frame, tilted.budget);
    const drawn = terrain.surface.generation;
    expect(terrain.surface.batches.length).toBeGreaterThan(0);

    const flat = createFrame(34133, 1, 0);
    terrain.update(flat.frame, flat.budget);
    expect(terrain.surface.batches).toEqual([]);
    expect(terrain.surface.generation).toBe(drawn + 1);
    terrain.update(flat.frame, flat.budget);
    expect(terrain.surface.generation).toBe(drawn + 1);
    terrain.dispose();
  });

  it("publishes the camera origin of the drawn frame", async () => {
    const rig = createFakeGpu();
    const { ctx } = createTestContext(rig, createFakeScheduler().scheduler);
    const terrain = createTerrainLayer({ assetVersion: 1, vramBudgetMb: 4 });
    await terrain.init(ctx);
    const { frame, budget } = createFrame(34500, 1, 45);
    terrain.update(frame, budget);
    expect(terrain.surface.originX).toBe(frame.camera.state.centerX);
    expect(terrain.surface.originY).toBe(frame.camera.state.centerY);
    terrain.dispose();
  });
});
