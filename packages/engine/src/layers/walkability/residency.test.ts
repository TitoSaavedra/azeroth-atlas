import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CpuBudget } from "../../budget/cpu-budget.js";
import { resolveFrameBudgets } from "../../budget/frame-budgets.js";
import { UploadByteBudget } from "../../budget/upload-budget.js";
import { createCamera } from "../../camera/index.js";
import { AnimationRegistry } from "../../clock/animation-registry.js";
import { EngineClock } from "../../clock/engine-clock.js";
import type { FrameBudgetView } from "../../core/budgets.js";
import type { FrameInfo, LayerContext } from "../../core/layer.js";
import type { Logger } from "../../core/logger.js";
import type { BufferDescriptor, BufferPool, TextureDescriptor, TexturePool } from "../../core/resources.js";
import type { ScheduleRequest, Scheduler } from "../../core/scheduler.js";
import type { TerrainSurfaceSource } from "../../core/terrain-surface.js";
import { createRegistry } from "../../resources/registry.js";
import { createUploadQueue } from "../../resources/upload-queue.js";
import { DEFAULT_VRAM_BUDGET_MB } from "../../resources/vram-lru.js";
import { MapFrameTable, TILE_YD } from "../../tiles/client-frame.js";
import { createTilePlanner } from "../../tiles/index.js";
import type { WwlkCellPayload } from "../../tiles/walk-cell.js";
import type { WalkIndex, WalkIndexCell } from "../../tiles/walk-index.js";
import { createWalkabilityLayer } from "./layer.js";
import { WALK_CLASS_SLOT_BYTES, WalkabilityResidency } from "./planner.js";

/** Minimal WebGPU flag constants installed on `globalThis` for Node tests. */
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
  GPUMapMode: { READ: 0x0001, WRITE: 0x0002 },
} as const;

const savedGlobals = new Map<string, unknown>();

beforeAll(() => {
  for (const [key, value] of Object.entries(WEBGPU_CONSTANTS)) {
    savedGlobals.set(key, (globalThis as Record<string, unknown>)[key]);
    (globalThis as Record<string, unknown>)[key] = value;
  }
});

afterAll(() => {
  for (const [key, value] of savedGlobals) {
    if (value === undefined) {
      Reflect.deleteProperty(globalThis, key);
    } else {
      (globalThis as Record<string, unknown>)[key] = value;
    }
  }
});

/**
 * Builds a synthetic 64-char hex sha256 for a cell.
 *
 * @param wx - World column.
 * @param wy - World row.
 * @returns 64 lowercase hex characters.
 */
function syntheticSha(wx: number, wy: number): string {
  const tag = `${String(wx).padStart(3, "0")}${String(wy).padStart(3, "0")}`;
  return tag.padEnd(64, "a");
}

/**
 * Builds a synthetic `WalkIndex` covering a rectangular block of cells.
 *
 * @param mapId - Map id.
 * @param minWx - West world column.
 * @param maxWx - East world column.
 * @param minWy - North world row.
 * @param maxWy - South world row.
 * @returns Synthetic walk index.
 */
function buildSyntheticIndex(mapId: number, minWx: number, maxWx: number, minWy: number, maxWy: number): WalkIndex {
  const cells: WalkIndexCell[] = [];
  for (let wy = minWy; wy <= maxWy; wy += 1) {
    for (let wx = minWx; wx <= maxWx; wx += 1) {
      const sha256 = syntheticSha(wx, wy);
      cells.push({
        wx,
        wy,
        ax: wx - minWx,
        ay: wy - minWy,
        status: "baked",
        file: `${String(wx)}_${String(wy)}-${sha256.slice(0, 16)}.wwlk`,
        bytes: 1024,
        sha256,
      });
    }
  }
  return {
    mapId,
    navGeneration: "0123456789abcdef",
    settingsHash: "fedcba9876543210",
    cells,
  };
}

/**
 * Builds a synthetic `WwlkCellPayload` with one walkable raster class and optional surface triangle.
 *
 * @param mapId - Map id.
 * @param wx - World column.
 * @param wy - World row.
 * @param withSurface - Include one surface triangle.
 * @returns Synthetic payload.
 */
function buildSyntheticPayload(mapId: number, wx: number, wy: number, withSurface = true): WwlkCellPayload {
  const raster = new Uint8Array(WALK_CLASS_SLOT_BYTES);
  raster.fill(3);
  return {
    mapId,
    wx,
    wy,
    raster,
    surface: withSurface
      ? {
          positions: new Float32Array([0, 0, 10, 10, 10, 0, 10, 10, 0, 10, 10, 10]),
          indices: new Uint32Array([0, 1, 2]),
          classes: new Uint8Array([3]),
          sourceKinds: new Uint8Array([1]),
        }
      : {
          positions: new Float32Array(0),
          indices: new Uint32Array(0),
          classes: new Uint8Array(0),
          sourceKinds: new Uint8Array(0),
        },
    links: new Float32Array(0),
    linkIds: new Uint32Array(0),
    linkBidirectional: new Uint8Array(0),
    bMin: withSurface ? 10 : 0,
    bMax: withSurface ? 10 : 0,
    withoutPlacement: 0,
  };
}

/**
 * Creates a fake WebGPU harness backed by a real `createRegistry(DEFAULT_VRAM_BUDGET_MB)` and `createUploadQueue`.
 *
 * @param maxTextureArrayLayers - Simulated `device.limits.maxTextureArrayLayers`.
 * @returns Harness context, counters, requests, and helpers.
 */
function createResidencyHarness(maxTextureArrayLayers: number): {
  readonly ctx: LayerContext;
  readonly counters: Map<string, number>;
  readonly requests: ScheduleRequest[];
  readonly terrain: TerrainSurfaceSource;
  readonly clock: EngineClock;
  readonly drainUploads: (bytesBudget?: number) => void;
} {
  const counters = new Map<string, number>();
  const requests: ScheduleRequest[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => logger,
    span: <T>(_name: string, _fields: Record<string, unknown>, fn: () => T): T => fn(),
    traceparent: () => undefined,
  };

  const device = {
    createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
      label: desc.label,
      destroy: vi.fn(),
      createView: vi.fn(() => ({})),
    })) as unknown as GPUDevice["createTexture"],
    createBuffer: vi.fn(() => ({ destroy: vi.fn() })) as unknown as GPUDevice["createBuffer"],
    createSampler: vi.fn(() => ({})) as unknown as GPUDevice["createSampler"],
    createBindGroupLayout: vi.fn(() => ({})) as unknown as GPUDevice["createBindGroupLayout"],
    createPipelineLayout: vi.fn(() => ({})) as unknown as GPUDevice["createPipelineLayout"],
    createShaderModule: vi.fn(() => ({})) as unknown as GPUDevice["createShaderModule"],
    createRenderPipeline: vi.fn(() => ({})) as unknown as GPUDevice["createRenderPipeline"],
    createBindGroup: vi.fn(() => ({})) as unknown as GPUDevice["createBindGroup"],
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: {
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(),
      submit: vi.fn(),
    },
  } as unknown as GPUDevice;

  const textureMap = new Map<string, GPUTexture>();
  const textures: TexturePool = {
    allocate(desc: TextureDescriptor): GPUTexture {
      const existing = textureMap.get(desc.id);
      if (existing !== undefined) {
        return existing;
      }
      const tex = device.createTexture({
        label: desc.id,
        size: { width: desc.width, height: desc.height, depthOrArrayLayers: desc.layers },
        mipLevelCount: desc.mipLevelCount,
        format: desc.format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      textureMap.set(desc.id, tex);
      return tex;
    },
    writeSubresource: () => undefined,
    isReady: (id: string) => textureMap.has(id),
    get: (id: string) => textureMap.get(id),
    release(id: string): void {
      textureMap.get(id)?.destroy();
      textureMap.delete(id);
    },
    discardAll: () => {
      textureMap.clear();
    },
  };

  const bufferMap = new Map<string, GPUBuffer>();
  const buffers: BufferPool = {
    allocate(desc: BufferDescriptor): GPUBuffer {
      const existing = bufferMap.get(desc.id);
      if (existing !== undefined) {
        return existing;
      }
      const buf = device.createBuffer({ label: desc.id, size: desc.size, usage: desc.usage });
      bufferMap.set(desc.id, buf);
      return buf;
    },
    write: () => undefined,
    get: (id: string) => bufferMap.get(id),
    release(id: string): void {
      bufferMap.get(id)?.destroy();
      bufferMap.delete(id);
    },
    discardAll: () => {
      bufferMap.clear();
    },
  };

  const registry = createRegistry({
    logger,
    onEvict: () => undefined,
    budgetsMb: DEFAULT_VRAM_BUDGET_MB,
  });
  const uploads = createUploadQueue((_job, error) => {
    throw error;
  });
  const clock = new EngineClock();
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

  const ctx: LayerContext = {
    gpu: device,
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
        maxTextureArrayLayers,
        maxBufferSize: 256 * 1024 * 1024,
        maxStorageBufferBindingSize: 128 * 1024 * 1024,
      },
    },
    canvasFormat: "bgra8unorm",
    depthFormat: "depth32float",
    clock,
    animations: new AnimationRegistry(),
    scheduler,
    registry,
    textures,
    buffers,
    uploads,
    tiles: createTilePlanner(),
    budgets: resolveFrameBudgets(),
    logger,
    stats: {
      markMilestone: () => undefined,
      addWarning: () => undefined,
      setCounter: (name: string, value: number) => {
        counters.set(name, value);
      },
    },
    assetUrl: (path: string, version: number) => `/${path}?v=${String(version)}`,
    requestFrame: () => undefined,
  };

  const terrain: TerrainSurfaceSource = {
    frameBuffer: null,
    recordOffsetBytes: 256,
    batches: [],
    dem: null,
    originX: 0,
    originY: 0,
    generation: 0,
  };

  const drainUploads = (bytesBudget = 2 * 1024 * 1024): void => {
    const uploadBudget = new UploadByteBudget({
      uploadBytesPerFrame: bytesBudget,
      maxWriteBytes: Math.min(bytesBudget, 1024 * 1024),
    });
    const cpuBudget = new CpuBudget({ budgets: { cpuMsPerFrame: 100 }, now: () => 0 });
    uploads.drain({ upload: uploadBudget, cpu: cpuBudget });
  };

  return { ctx, counters, requests, terrain, clock, drainUploads };
}

const BUDGET_VIEW: FrameBudgetView = {
  uploadBytesRemaining: 2 * 1024 * 1024,
  cpuMsRemaining: 16,
  pendingUploads: 0,
};

describe("layers/walkability/residency", () => {
  it("keeps resident <= slotCount across 500 synthetic cells over 100 frames with zero thrash on smooth pan", async () => {
    const slotCount = 32;
    const harness = createResidencyHarness(slotCount);
    const layer = createWalkabilityLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });

    // 25 x 20 = 500 synthetic cells placed on map 0.
    const frames = new MapFrameTable([
      {
        mapId: 0,
        worldX: 10,
        worldY: 10,
        footprint: { minX: 0, maxX: 24, minY: 0, maxY: 19 },
        displayBaselineZ: 0,
      },
    ]);
    const index = buildSyntheticIndex(0, 10, 34, 10, 29);
    expect(index.cells).toHaveLength(500);

    layer.setMapFrames(frames);
    await layer.init(harness.ctx);

    const camera = createCamera({
      viewport: { widthPx: 1280, heightPx: 720 },
      initial: { centerX: 11 * TILE_YD, centerY: 11 * TILE_YD, zoom: 7 },
      wake: () => undefined,
      now: () => 0,
      durationSec: (ms: number) => ms / 1000,
    });

    for (let step = 0; step < 100; step += 1) {
      harness.ctx.registry.beginFrame();
      harness.clock.advance((step + 1) * 16);
      // Smoothly pan across the 25x20 grid across 100 frames.
      const col = 10 + (step % 25);
      const row = 10 + Math.floor(step / 5);
      camera.setState({ centerX: (col + 0.5) * TILE_YD, centerY: (row + 0.5) * TILE_YD, zoom: 7 });
      const frameInfo: FrameInfo = {
        index: step,
        timeSeconds: harness.clock.now(),
        deltaSeconds: 0.016,
        viewportWidth: 1280,
        viewportHeight: 720,
        camera,
        reducedMotion: false,
      };
      layer.update(frameInfo, BUDGET_VIEW);

      // Deliver all queued requests that were not aborted.
      while (harness.requests.length > 0) {
        const req = harness.requests.shift();
        if (req === undefined || req.signal.aborted) {
          continue;
        }
        if (req.job.kind === "walk-index") {
          req.onResult({ ok: true, payload: index, durationMs: 1 });
        } else if (req.job.kind === "wwlk") {
          const payload = buildSyntheticPayload(0, req.job.cell.wx, req.job.cell.wy, true);
          req.onResult({ ok: true, payload, durationMs: 1 });
        }
      }
      harness.drainUploads(4 * 1024 * 1024);

      const resident = harness.counters.get("walkability.resident") ?? 0;
      expect(resident).toBeLessThanOrEqual(slotCount);
    }

    expect(harness.counters.get("walkability.thrash")).toBe(0);
    expect(harness.counters.get("walkability.evictedWhileDesired")).toBe(0);
    layer.dispose();
  });

  it("protects uploading cells from eviction under budget pressure across budgeted frames", async () => {
    const slotCount = 8;
    const harness = createResidencyHarness(slotCount);
    const layer = createWalkabilityLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });

    const frames = new MapFrameTable([
      {
        mapId: 0,
        worldX: 20,
        worldY: 20,
        footprint: { minX: 0, maxX: 9, minY: 0, maxY: 9 },
        displayBaselineZ: 0,
      },
    ]);
    const index = buildSyntheticIndex(0, 20, 29, 20, 29);
    layer.setMapFrames(frames);
    await layer.init(harness.ctx);

    const camera = createCamera({
      viewport: { widthPx: 1280, heightPx: 720 },
      initial: { centerX: 22.5 * TILE_YD, centerY: 22.5 * TILE_YD, zoom: 7 },
      wake: () => undefined,
      now: () => 0,
      durationSec: (ms: number) => ms / 1000,
    });
    const makeFrame = (i: number): FrameInfo => ({
      index: i,
      timeSeconds: i * 0.016,
      deltaSeconds: 0.016,
      viewportWidth: 1280,
      viewportHeight: 720,
      camera,
      reducedMotion: false,
    });

    // Frame 0: index requested and delivered.
    layer.update(makeFrame(0), BUDGET_VIEW);
    const indexReq = harness.requests.shift();
    expect(indexReq).toBeDefined();
    indexReq?.onResult({ ok: true, payload: index, durationMs: 1 });

    // Frame 1: desired cells requested; deliver all decoded payloads so they enter `uploading`.
    layer.update(makeFrame(1), BUDGET_VIEW);
    const cellReqs = harness.requests.splice(0);
    expect(cellReqs.length).toBeGreaterThan(1);
    for (const req of cellReqs) {
      if (req.job.kind === "wwlk") {
        req.onResult({
          ok: true,
          payload: buildSyntheticPayload(0, req.job.cell.wx, req.job.cell.wy, true),
          durationMs: 1,
        });
      }
    }
    expect(harness.ctx.uploads.pending).toBeGreaterThan(1);

    // Drain only 1 job per frame across several frames: uploading slots must survive untouched by eviction.
    for (let f = 2; f < 25; f += 1) {
      harness.ctx.registry.beginFrame();
      layer.update(makeFrame(f), BUDGET_VIEW);
      harness.drainUploads(WALK_CLASS_SLOT_BYTES);
    }

    expect(harness.counters.get("walkability.resident")).toBeGreaterThan(0);
    expect(harness.counters.get("walkability.evictedWhileDesired")).toBe(0);
    expect(harness.counters.get("walkability.thrash")).toBe(0);
    layer.dispose();
  });

  it("cancels queued upload jobs and aborts in-flight decodes when panning away", async () => {
    const harness = createResidencyHarness(32);
    const layer = createWalkabilityLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });

    const frames = new MapFrameTable([
      {
        mapId: 0,
        worldX: 10,
        worldY: 10,
        footprint: { minX: 0, maxX: 50, minY: 0, maxY: 50 },
        displayBaselineZ: 0,
      },
    ]);
    const index = buildSyntheticIndex(0, 10, 60, 10, 60);
    layer.setMapFrames(frames);
    await layer.init(harness.ctx);

    const camera = createCamera({
      viewport: { widthPx: 1280, heightPx: 720 },
      initial: { centerX: 12.5 * TILE_YD, centerY: 12.5 * TILE_YD, zoom: 7 },
      wake: () => undefined,
      now: () => 0,
      durationSec: (ms: number) => ms / 1000,
    });
    const makeFrame = (i: number): FrameInfo => ({
      index: i,
      timeSeconds: i * 0.016,
      deltaSeconds: 0.016,
      viewportWidth: 1280,
      viewportHeight: 720,
      camera,
      reducedMotion: false,
    });

    // Load index.
    layer.update(makeFrame(0), BUDGET_VIEW);
    harness.requests.shift()?.onResult({ ok: true, payload: index, durationMs: 1 });

    // Frame 1: queue cell decodes; deliver half so they sit in `ctx.uploads`, keep half in-flight.
    layer.update(makeFrame(1), BUDGET_VIEW);
    const firstBatch = harness.requests.splice(0);
    expect(firstBatch.length).toBeGreaterThan(1);
    const delivered = firstBatch[0];
    const stillInFlight = firstBatch.slice(1);
    if (delivered !== undefined && delivered.job.kind === "wwlk") {
      delivered.onResult({
        ok: true,
        payload: buildSyntheticPayload(0, delivered.job.cell.wx, delivered.job.cell.wy, true),
        durationMs: 1,
      });
    }
    expect(harness.ctx.uploads.pendingByClass().walkability ?? 0).toBeGreaterThan(0);

    // Pan far away to (55, 55): queued uploads for the gone cell must be cancelled and in-flight decodes aborted.
    camera.setState({ centerX: 55.5 * TILE_YD, centerY: 55.5 * TILE_YD, zoom: 7 });
    layer.update(makeFrame(2), BUDGET_VIEW);

    expect(harness.ctx.uploads.pendingByClass().walkability ?? 0).toBe(0);
    for (const req of stillInFlight) {
      expect(req.signal.aborted).toBe(true);
    }
    layer.dispose();
  });

  it("counts 1 each for thrash and evictedWhileDesired on a forced re-request within 2 s", () => {
    let nowMs = 500;
    const residency = new WalkabilityResidency(2, () => nowMs);
    const desired = new Set(["1_1", "2_2", "3_3"]);

    // Frame 0: reserve 2 slots.
    residency.beginFrame();
    expect(residency.reserveSlot("1_1", desired)).not.toBeNull();
    expect(residency.reserveSlot("2_2", desired)).not.toBeNull();

    // Frame 1: omit touchVisible so reserving a 3rd desired cell forces eviction of desired cell "1_1".
    residency.beginFrame();
    const res = residency.reserveSlot("3_3", desired);
    expect(res?.evicted).toEqual(["1_1"]);
    expect(residency.thrash.evictedWhileDesired).toBe(1);

    // Re-request "1_1" within 2 s while it stayed desired.
    nowMs = 1500;
    expect(residency.thrash.recordRequest("1_1")).toBe(true);
    expect(residency.thrash.thrash).toBe(1);
  });
});
