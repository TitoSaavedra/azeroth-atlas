import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CpuBudget } from "../../budget/cpu-budget.js";
import { resolveFrameBudgets } from "../../budget/frame-budgets.js";
import { UploadByteBudget } from "../../budget/upload-budget.js";
import { createCamera } from "../../camera/index.js";
import { AnimationRegistry } from "../../clock/animation-registry.js";
import { EngineClock } from "../../clock/engine-clock.js";
import type { FrameBudgetView } from "../../core/budgets.js";
import { EngineError } from "../../core/errors.js";
import type { FrameInfo, LayerContext } from "../../core/layer.js";
import type { Logger } from "../../core/logger.js";
import type { BufferDescriptor, BufferPool, TextureDescriptor, TexturePool } from "../../core/resources.js";
import type { ScheduleRequest, Scheduler } from "../../core/scheduler.js";
import type { BuildingsIndex } from "../../formats/index-json.js";
import type { Wmb2Batch, Wmb2Mesh } from "../../formats/wmb2.js";
import { createRegistry } from "../../resources/registry.js";
import { createUploadQueue } from "../../resources/upload-queue.js";
import { DEFAULT_VRAM_BUDGET_MB } from "../../resources/vram-lru.js";
import { createTilePlanner } from "../../tiles/index.js";
import { CELL_SIZE_YARDS, WORLD_EXTENT_YARDS } from "../../tiles/world-grid.js";
import { BUILDING_TEXTURE_SIZE, BuildingsGpu, buildingTextureSlotBytes } from "./adapter.js";
import { createBuildingsLayer } from "./layer.js";
import {
  BUILDINGS_MAX_RETRY_ATTEMPTS,
  BUILDINGS_RETRY_SECONDS,
  BuildingTextureResidency,
  buildingRetryDelaySeconds,
} from "./planner.js";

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
  GPUShaderStage: {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  },
} as const;

const savedGlobals = new Map<string, unknown>();

/**
 * Fake `ImageBitmap` used in Node tests to verify exact `.close()` lifecycle handling.
 */
class FakeImageBitmap {
  /** Bitmap width in pixels. */
  readonly width: number;
  /** Bitmap height in pixels. */
  readonly height: number;
  /** Spy recording `close()` calls. */
  readonly close = vi.fn();

  /**
   * Creates a fake bitmap with the given dimensions.
   *
   * @param width - Width in pixels.
   * @param height - Height in pixels.
   */
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
}

/**
 * Creates a silent logger satisfying {@link Logger}.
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
 * Creates a fake WebGPU test harness with configurable texture array layer cap and upload draining.
 *
 * @param maxTextureArrayLayers - Simulated `limits.maxTextureArrayLayers`.
 * @returns Harness context, spies, and upload helpers.
 */
function createHarness(maxTextureArrayLayers = 16): {
  readonly ctx: LayerContext;
  readonly requests: ScheduleRequest[];
  readonly writeTexture: ReturnType<typeof vi.fn>;
  readonly copyExternalImageToTexture: ReturnType<typeof vi.fn>;
  readonly drainFrame: (bytesBudget?: number) => void;
} {
  const writeBuffer = vi.fn();
  const writeTexture = vi.fn();
  const copyExternalImageToTexture = vi.fn();

  const device = {
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      return {
        label: desc.label,
        destroy: vi.fn(),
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
      const tex = textureMap.get(id);
      if (tex !== undefined) {
        tex.destroy();
        textureMap.delete(id);
      }
    },
    discardAll(): void {
      for (const tex of textureMap.values()) {
        tex.destroy();
      }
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
      const buf = bufferMap.get(id);
      if (buf !== undefined) {
        buf.destroy();
        bufferMap.delete(id);
      }
    },
    discardAll(): void {
      for (const buf of bufferMap.values()) {
        buf.destroy();
      }
      bufferMap.clear();
    },
  };

  const logger = createSilentLogger();
  const registry = createRegistry({
    budgetsMb: DEFAULT_VRAM_BUDGET_MB,
    logger,
    onEvict: (desc) => {
      if (desc.kind === "texture") {
        textures.release(desc.id);
      } else {
        buffers.release(desc.id);
      }
    },
  });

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

  const uploads = createUploadQueue(() => undefined);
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
    clock: new EngineClock(),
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
      setCounter: () => undefined,
    },
    assetUrl: (path: string, version: number) => `/${path}?v=${String(version)}`,
    requestFrame: vi.fn(),
  };

  const drainFrame = (bytesBudget = 2 * 1024 * 1024): void => {
    uploads.drain({
      upload: new UploadByteBudget({ uploadBytesPerFrame: bytesBudget }),
      cpu: new CpuBudget({ budgets: { cpuMsPerFrame: 1000 }, now: () => 0 }),
    });
  };

  return { ctx, requests, writeTexture, copyExternalImageToTexture, drainFrame };
}

/**
 * Builds a {@link FrameInfo} centred on tile `(wx + 0.5, wy + 0.5)` at `timeSeconds`.
 *
 * @param wx - Tile X coordinate.
 * @param wy - Tile Y coordinate.
 * @param timeSeconds - Frame timestamp in seconds.
 * @param index - Frame counter.
 * @returns FrameInfo snapshot.
 */
function makeFrameAt(wx: number, wy: number, timeSeconds: number, index = 1): FrameInfo {
  const camera = createCamera({
    viewport: { widthPx: 1280, heightPx: 720 },
    initial: {
      centerX: (wx + 0.5) * CELL_SIZE_YARDS,
      centerY: (wy + 0.5) * CELL_SIZE_YARDS,
      zoom: 8.5,
      pitchDeg: 35,
    },
    now: () => timeSeconds,
    durationSec: (ms) => ms / 1000,
    wake: () => undefined,
  });
  return {
    index,
    timeSeconds,
    deltaSeconds: 0.016,
    viewportWidth: 1280,
    viewportHeight: 720,
    camera,
    reducedMotion: false,
  };
}

/**
 * Builds a synthetic decoded WMB2 v3 mesh with one batch per FileDataID in `fdids`.
 *
 * @param wx - Tile X coordinate.
 * @param wy - Tile Y coordinate.
 * @param fdids - Texture FileDataIDs for the batches.
 * @param usesKtx2Textures - Whether the mesh prefers KTX2 textures.
 * @returns Synthetic WMB2 mesh.
 */
function makeMeshWithTextures(wx: number, wy: number, fdids: readonly number[], usesKtx2Textures: boolean): Wmb2Mesh {
  const x0 = ((wx + 0.25) * CELL_SIZE_YARDS) / WORLD_EXTENT_YARDS;
  const y0 = ((wy + 0.25) * CELL_SIZE_YARDS) / WORLD_EXTENT_YARDS;
  const batches: Wmb2Batch[] = fdids.map((textureFdid) => ({
    textureFdid,
    foliage: false,
    firstVertex: 0,
    vertexCount: 3,
    firstIndex: 0,
    indexCount: 3,
  }));
  return {
    version: 3,
    vertexCount: 3,
    batches,
    positions: new Float32Array([x0, y0, 10, x0 + 0.001, y0, 10, x0, y0 + 0.001, 20]),
    uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    colors: new Uint8Array([200, 180, 160, 200, 180, 160, 200, 180, 160]),
    indices: new Uint32Array([0, 1, 2]),
    usesKtx2Textures,
  };
}

/**
 * Builds a valid decoded RGBA8 KTX2 level-0 payload of `512 x 512`.
 *
 * @returns KTX2 decode payload.
 */
function makeKtx2Payload(): Record<string, unknown> {
  return {
    width: BUILDING_TEXTURE_SIZE,
    height: BUILDING_TEXTURE_SIZE,
    layers: 1,
    levels: 1,
    images: [
      {
        level: 0,
        layer: 0,
        width: BUILDING_TEXTURE_SIZE,
        height: BUILDING_TEXTURE_SIZE,
        bytesPerRow: BUILDING_TEXTURE_SIZE * 4,
        blockRows: BUILDING_TEXTURE_SIZE,
        bytes: new Uint8Array(BUILDING_TEXTURE_SIZE * BUILDING_TEXTURE_SIZE * 4),
      },
    ],
  };
}

const TEST_BUDGET_VIEW: FrameBudgetView = {
  uploadBytesRemaining: 2 * 1024 * 1024,
  cpuMsRemaining: 4,
  pendingUploads: 0,
};

describe("buildings residency thrash, cancellation, backoff, rescaling, and priority", () => {
  beforeAll(() => {
    for (const [key, value] of Object.entries(WEBGPU_CONSTANTS)) {
      savedGlobals.set(key, (globalThis as Record<string, unknown>)[key]);
      (globalThis as Record<string, unknown>)[key] = value;
    }
    savedGlobals.set("ImageBitmap", (globalThis as Record<string, unknown>).ImageBitmap);
    (globalThis as Record<string, unknown>).ImageBitmap = FakeImageBitmap;
  });

  afterAll(() => {
    for (const [key, value] of savedGlobals.entries()) {
      if (value === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        (globalThis as Record<string, unknown>)[key] = value;
      }
    }
  });

  it("caps desiredTextures to slotCount with 500 unique textures over 100 frames (zero thrash, zero evictions)", async () => {
    const slotCount = 16;
    const harness = createHarness(slotCount);
    const layer = createBuildingsLayer({ assetVersion: 1, textureFormat: "ktx2" });
    await layer.init(harness.ctx);

    const indexPayload: BuildingsIndex = {
      version: 2,
      tiles: [{ wx: 64, wy: 64, file: "64_64.wmb", triangles: 500, bytes: 8192 }],
    };
    harness.requests[0]?.onResult({ ok: true, payload: indexPayload, durationMs: 1 });

    // Frame 0: request mesh 64_64 and deliver 500 unique texture FileDataIDs.
    layer.update(makeFrameAt(64, 64, 0, 0), TEST_BUDGET_VIEW);
    expect(harness.requests).toHaveLength(2);
    const fdids = Array.from({ length: 500 }, (_, i) => 10_000 + i);
    harness.requests[1]?.onResult({
      ok: true,
      payload: makeMeshWithTextures(64, 64, fdids, true),
      durationMs: 1,
    });

    let deliveredIdx = 2;
    let lastActivity = { needsFrame: true, activeAnimation: false };
    for (let f = 1; f <= 100; f += 1) {
      lastActivity = layer.update(makeFrameAt(64, 64, f * 0.016, f), TEST_BUDGET_VIEW);
      while (deliveredIdx < harness.requests.length) {
        const req = harness.requests[deliveredIdx];
        deliveredIdx += 1;
        if (req !== undefined && !req.signal.aborted) {
          req.onResult({ ok: true, payload: makeKtx2Payload(), durationMs: 1 });
        }
      }
      harness.drainFrame(2 * 1024 * 1024);
    }

    const textureRequests = harness.requests.filter((r) => r.job.kind === "ktx2" || r.job.kind === "webp");
    expect(textureRequests.length).toBeLessThanOrEqual(slotCount);
    expect(textureRequests.length).toBe(slotCount);
    // 1 stand-in write in init() + 16 texture slot writes = 17 total (zero evictions/re-uploads).
    expect(harness.writeTexture).toHaveBeenCalledTimes(1 + slotCount);
    expect(lastActivity.needsFrame).toBe(false);
    expect(harness.ctx.uploads.pending).toBe(0);

    layer.dispose();
  });

  it("protects uploading textures across budgeted frames, cancels on pan-away, and closes bitmaps on cancel and dispose", async () => {
    const harness = createHarness(16);
    const layer = createBuildingsLayer({ assetVersion: 1, textureFormat: "webp" });
    await layer.init(harness.ctx);

    const indexPayload: BuildingsIndex = {
      version: 2,
      tiles: [
        { wx: 64, wy: 64, file: "64_64.wmb", triangles: 8, bytes: 1024 },
        { wx: 10, wy: 10, file: "10_10.wmb", triangles: 4, bytes: 1024 },
      ],
    };
    harness.requests[0]?.onResult({ ok: true, payload: indexPayload, durationMs: 1 });

    // Load tile (64, 64) with 8 WebP textures (~1 MiB each -> 2 MiB/frame drains 2 per frame).
    layer.update(makeFrameAt(64, 64, 1, 1), TEST_BUDGET_VIEW);
    const fdidsA = [101, 102, 103, 104, 105, 106, 107, 108];
    harness.requests[1]?.onResult({
      ok: true,
      payload: makeMeshWithTextures(64, 64, fdidsA, false),
      durationMs: 1,
    });

    layer.update(makeFrameAt(64, 64, 1.016, 2), TEST_BUDGET_VIEW);
    const texReqsA = harness.requests.slice(2);
    expect(texReqsA).toHaveLength(8);

    const bitmapsA: FakeImageBitmap[] = [];
    for (const req of texReqsA) {
      const bmp = new FakeImageBitmap(512, 512);
      bitmapsA.push(bmp);
      req.onResult({ ok: true, payload: bmp as unknown as ImageBitmap, durationMs: 1 });
    }
    expect(harness.ctx.uploads.pending).toBe(8);

    // Stay on (64, 64): update protects all 8 uploading slots; drain 2 MiB -> 2 uploaded, 6 still uploading.
    layer.update(makeFrameAt(64, 64, 1.032, 3), TEST_BUDGET_VIEW);
    expect(harness.ctx.uploads.pending).toBe(8);
    harness.drainFrame(2 * 1024 * 1024);
    expect(harness.ctx.uploads.pending).toBe(6);
    expect(bitmapsA[0]?.close).toHaveBeenCalledTimes(1);
    expect(bitmapsA[1]?.close).toHaveBeenCalledTimes(1);
    for (let i = 2; i < 8; i += 1) {
      expect(bitmapsA[i]?.close).not.toHaveBeenCalled();
    }

    // Pan far away to (10, 10): remaining 6 uploading jobs are cancelled and their ImageBitmaps closed.
    layer.update(makeFrameAt(10, 10, 1.048, 4), TEST_BUDGET_VIEW);
    expect(harness.ctx.uploads.pending).toBe(0);
    for (const bmp of bitmapsA) {
      expect(bmp.close).toHaveBeenCalledTimes(1);
    }

    // Deliver mesh (10, 10) with 4 WebP textures, queue bitmaps, then dispose() before draining.
    const meshReqB = harness.requests.find((r) => r.job.kind === "wmb2" && r.job.url.includes("10_10"));
    expect(meshReqB).toBeDefined();
    meshReqB?.onResult({
      ok: true,
      payload: makeMeshWithTextures(10, 10, [201, 202, 203, 204], false),
      durationMs: 1,
    });
    const beforeTexB = harness.requests.length;
    layer.update(makeFrameAt(10, 10, 1.064, 5), TEST_BUDGET_VIEW);
    const texReqsB = harness.requests.slice(beforeTexB);
    expect(texReqsB).toHaveLength(4);

    const bitmapsB: FakeImageBitmap[] = [];
    for (const req of texReqsB) {
      const bmp = new FakeImageBitmap(512, 512);
      bitmapsB.push(bmp);
      req.onResult({ ok: true, payload: bmp as unknown as ImageBitmap, durationMs: 1 });
    }
    expect(harness.ctx.uploads.pending).toBe(4);

    layer.dispose();
    expect(harness.ctx.uploads.pending).toBe(0);
    for (const bmp of bitmapsB) {
      expect(bmp.close).toHaveBeenCalledTimes(1);
    }
  });

  it("applies exponential backoff (5s, 15s, 45s) and transitions to terminal missing after 3 failures", async () => {
    expect(BUILDINGS_MAX_RETRY_ATTEMPTS).toBe(3);
    expect(buildingRetryDelaySeconds(1)).toBe(BUILDINGS_RETRY_SECONDS);
    expect(buildingRetryDelaySeconds(2)).toBe(15);
    expect(buildingRetryDelaySeconds(3)).toBe(45);
    expect(() => buildingRetryDelaySeconds(Number.NaN)).toThrow(RangeError);

    // Pure residency state machine verification.
    const res = new BuildingTextureResidency(4, 1024);
    res.beginFrame();
    const r1 = res.markQueued(777);
    res.markFailed(r1, 10);
    expect(res.record(777)?.state).toBe("failed");
    expect(res.record(777)?.attempts).toBe(1);
    expect(res.record(777)?.retryAtSeconds).toBe(15);
    res.expireFailures(14.9);
    expect(res.record(777)).toBeDefined();
    res.expireFailures(15);
    expect(res.record(777)).toBeUndefined();

    // Attempt count preserved across expiration.
    const r2 = res.markQueued(777);
    expect(r2.attempts).toBe(1);
    res.markFailed(r2, 15);
    expect(res.record(777)?.state).toBe("failed");
    expect(res.record(777)?.attempts).toBe(2);
    expect(res.record(777)?.retryAtSeconds).toBe(30);
    res.expireFailures(29.9);
    expect(res.record(777)).toBeDefined();
    res.expireFailures(30);
    expect(res.record(777)).toBeUndefined();

    const r3 = res.markQueued(777);
    expect(r3.attempts).toBe(2);
    res.markFailed(r3, 30);
    expect(res.record(777)?.state).toBe("missing");
    expect(res.record(777)?.attempts).toBe(3);
    res.expireFailures(10_000);
    expect(res.record(777)?.state).toBe("missing");

    // End-to-end layer verification for both a failing texture and a failing mesh.
    const harness = createHarness(8);
    const layer = createBuildingsLayer({ assetVersion: 1, textureFormat: "webp" });
    await layer.init(harness.ctx);
    harness.requests[0]?.onResult({
      ok: true,
      payload: {
        version: 2,
        tiles: [
          { wx: 64, wy: 64, file: "64_64.wmb", triangles: 1, bytes: 128 },
          { wx: 65, wy: 64, file: "65_64.wmb", triangles: 1, bytes: 128 },
        ],
      },
      durationMs: 1,
    });

    // t = 1: both meshes requested; 64_64 succeeds with broken texture 9001, 65_64 fails (attempt 1 -> +5s = 6).
    layer.update(makeFrameAt(64, 64, 1, 1), TEST_BUDGET_VIEW);
    const mesh64 = harness.requests.find((r) => r.job.url.includes("64_64.wmb"));
    const mesh65a = harness.requests.find((r) => r.job.url.includes("65_64.wmb"));
    mesh64?.onResult({ ok: true, payload: makeMeshWithTextures(64, 64, [9001], false), durationMs: 1 });
    mesh65a?.onResult({ ok: false, error: new EngineError("worker-failed", "mesh fail 1") });

    // t = 1: texture 9001 requested and fails (attempt 1 -> +5s = 6).
    layer.update(makeFrameAt(64, 64, 1, 2), TEST_BUDGET_VIEW);
    const texReqs = (): ScheduleRequest[] => harness.requests.filter((r) => r.job.url.includes("9001"));
    const mesh65Reqs = (): ScheduleRequest[] => harness.requests.filter((r) => r.job.url.includes("65_64.wmb"));
    expect(texReqs()).toHaveLength(1);
    texReqs()[0]?.onResult({ ok: false, error: new EngineError("worker-failed", "decode fail 1") });

    // t = 5.9: neither retries yet.
    layer.update(makeFrameAt(64, 64, 5.9, 3), TEST_BUDGET_VIEW);
    expect(texReqs()).toHaveLength(1);
    expect(mesh65Reqs()).toHaveLength(1);

    // t = 6.0: attempt 2 issued for both -> fail (+15s = 21).
    layer.update(makeFrameAt(64, 64, 6.0, 4), TEST_BUDGET_VIEW);
    expect(texReqs()).toHaveLength(2);
    expect(mesh65Reqs()).toHaveLength(2);
    texReqs()[1]?.onResult({ ok: false, error: new EngineError("worker-failed", "decode fail 2") });
    mesh65Reqs()[1]?.onResult({ ok: false, error: new EngineError("worker-failed", "mesh fail 2") });

    // t = 20.9: neither retries yet.
    layer.update(makeFrameAt(64, 64, 20.9, 5), TEST_BUDGET_VIEW);
    expect(texReqs()).toHaveLength(2);
    expect(mesh65Reqs()).toHaveLength(2);

    // t = 21.0: attempt 3 issued -> fail -> terminal missing/empty.
    layer.update(makeFrameAt(64, 64, 21.0, 6), TEST_BUDGET_VIEW);
    expect(texReqs()).toHaveLength(3);
    expect(mesh65Reqs()).toHaveLength(3);
    texReqs()[2]?.onResult({ ok: false, error: new EngineError("worker-failed", "decode fail 3") });
    mesh65Reqs()[2]?.onResult({ ok: false, error: new EngineError("worker-failed", "mesh fail 3") });

    // t = 1000.0: never retried again.
    layer.update(makeFrameAt(64, 64, 1000.0, 7), TEST_BUDGET_VIEW);
    expect(texReqs()).toHaveLength(3);
    expect(mesh65Reqs()).toHaveLength(3);

    layer.dispose();
  });

  it("rescales non-512x512 WebP bitmaps to 512x512 via a reusable OffscreenCanvas in writeTextureBitmap", () => {
    const clearRect = vi.fn();
    const drawImage = vi.fn();
    const createdCanvases: FakeOffscreenCanvas[] = [];

    /** Fake OffscreenCanvas capturing dimensions and 2D draw calls. */
    class FakeOffscreenCanvas {
      /** Canvas width. */
      readonly width: number;
      /** Canvas height. */
      readonly height: number;

      /**
       * Creates a fake OffscreenCanvas.
       *
       * @param width - Width in pixels.
       * @param height - Height in pixels.
       */
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        createdCanvases.push(this);
      }

      /**
       * Returns a fake 2D rendering context.
       *
       * @param kind - Context kind.
       * @returns Fake 2D context when `"2d"`.
       */
      getContext(kind: string): { readonly clearRect: typeof clearRect; readonly drawImage: typeof drawImage } | null {
        if (kind === "2d") {
          return { clearRect, drawImage };
        }
        return null;
      }
    }

    const prevOffscreen = (globalThis as Record<string, unknown>).OffscreenCanvas;
    (globalThis as Record<string, unknown>).OffscreenCanvas = FakeOffscreenCanvas;
    try {
      const harness = createHarness(8);
      const slotBytes = buildingTextureSlotBytes("rgba8unorm");
      const gpu = new BuildingsGpu(harness.ctx, "rgba8unorm", 8, slotBytes);
      gpu.build();
      const tex = gpu.textureArray();
      expect(tex).toBeDefined();
      if (tex === undefined) {
        return;
      }

      // 256x256 bitmap -> scaled to 512x512 via OffscreenCanvas.
      const bmp256 = new FakeImageBitmap(256, 256) as unknown as ImageBitmap;
      expect(gpu.writeTextureBitmap(tex, 3, bmp256)).toBe(true);
      expect(createdCanvases).toHaveLength(1);
      expect(createdCanvases[0]?.width).toBe(BUILDING_TEXTURE_SIZE);
      expect(createdCanvases[0]?.height).toBe(BUILDING_TEXTURE_SIZE);
      expect(clearRect).toHaveBeenCalledWith(0, 0, BUILDING_TEXTURE_SIZE, BUILDING_TEXTURE_SIZE);
      expect(drawImage).toHaveBeenCalledWith(bmp256, 0, 0, BUILDING_TEXTURE_SIZE, BUILDING_TEXTURE_SIZE);
      expect(harness.copyExternalImageToTexture).toHaveBeenLastCalledWith(
        { source: createdCanvases[0] },
        { texture: tex, mipLevel: 0, origin: { x: 0, y: 0, z: 3 } },
        { width: BUILDING_TEXTURE_SIZE, height: BUILDING_TEXTURE_SIZE },
      );

      // Second non-512 bitmap reuses the same OffscreenCanvas instance.
      const bmp128 = new FakeImageBitmap(128, 256) as unknown as ImageBitmap;
      expect(gpu.writeTextureBitmap(tex, 4, bmp128)).toBe(true);
      expect(createdCanvases).toHaveLength(1);
      expect(drawImage).toHaveBeenLastCalledWith(bmp128, 0, 0, BUILDING_TEXTURE_SIZE, BUILDING_TEXTURE_SIZE);

      // Exact 512x512 bitmap copies directly without touching OffscreenCanvas.
      const drawCallsBefore = drawImage.mock.calls.length;
      const bmp512 = new FakeImageBitmap(512, 512) as unknown as ImageBitmap;
      expect(gpu.writeTextureBitmap(tex, 5, bmp512)).toBe(true);
      expect(drawImage).toHaveBeenCalledTimes(drawCallsBefore);
      expect(harness.copyExternalImageToTexture).toHaveBeenLastCalledWith(
        { source: bmp512 },
        { texture: tex, mipLevel: 0, origin: { x: 0, y: 0, z: 5 } },
        { width: BUILDING_TEXTURE_SIZE, height: BUILDING_TEXTURE_SIZE },
      );

      gpu.dispose();
    } finally {
      if (prevOffscreen === undefined) {
        Reflect.deleteProperty(globalThis, "OffscreenCanvas");
      } else {
        (globalThis as Record<string, unknown>).OffscreenCanvas = prevOffscreen;
      }
    }
  });

  it("assigns scheduler priority bands (index=0, mesh>=4M, tex>=5M, nearest first)", async () => {
    const harness = createHarness(16);
    const layer = createBuildingsLayer({ assetVersion: 1, textureFormat: "ktx2" });
    await layer.init(harness.ctx);

    // index.json stays at priority 0.
    expect(harness.requests[0]?.priority).toBe(0);
    harness.requests[0]?.onResult({
      ok: true,
      payload: {
        version: 2,
        tiles: [
          { wx: 65, wy: 64, file: "65_64.wmb", triangles: 1, bytes: 128 },
          { wx: 64, wy: 64, file: "64_64.wmb", triangles: 1, bytes: 128 },
        ],
      },
      durationMs: 1,
    });

    // Camera centred on (64, 64): 64_64 is nearer than 65_64.
    layer.update(makeFrameAt(64, 64, 1, 1), TEST_BUDGET_VIEW);
    const nearMeshReq = harness.requests.find((r) => r.job.url.includes("64_64.wmb"));
    const farMeshReq = harness.requests.find((r) => r.job.url.includes("65_64.wmb"));
    expect(nearMeshReq).toBeDefined();
    expect(farMeshReq).toBeDefined();
    expect(nearMeshReq?.priority).toBeGreaterThanOrEqual(4_000_000);
    expect(nearMeshReq?.priority).toBeLessThan(5_000_000);
    expect(farMeshReq?.priority).toBeGreaterThanOrEqual(4_000_000);
    expect(farMeshReq?.priority).toBeLessThan(5_000_000);
    expect(nearMeshReq?.priority).toBeLessThan(farMeshReq?.priority ?? 0);

    nearMeshReq?.onResult({ ok: true, payload: makeMeshWithTextures(64, 64, [3001], true), durationMs: 1 });
    farMeshReq?.onResult({ ok: true, payload: makeMeshWithTextures(65, 64, [3002], true), durationMs: 1 });

    layer.update(makeFrameAt(64, 64, 1.016, 2), TEST_BUDGET_VIEW);
    const nearTexReq = harness.requests.find((r) => r.job.url.includes("3001"));
    const farTexReq = harness.requests.find((r) => r.job.url.includes("3002"));
    expect(nearTexReq).toBeDefined();
    expect(farTexReq).toBeDefined();
    expect(nearTexReq?.priority).toBeGreaterThanOrEqual(5_000_000);
    expect(nearTexReq?.priority).toBeLessThan(6_000_000);
    expect(farTexReq?.priority).toBeGreaterThanOrEqual(5_000_000);
    expect(farTexReq?.priority).toBeLessThan(6_000_000);
    expect(nearTexReq?.priority).toBeLessThan(farTexReq?.priority ?? 0);

    layer.dispose();
  });
});
