import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveFrameBudgets } from "../../budget/frame-budgets.js";
import { createCamera } from "../../camera/index.js";
import { AnimationRegistry } from "../../clock/animation-registry.js";
import { EngineClock } from "../../clock/engine-clock.js";
import type { Budgets, FrameBudgetView } from "../../core/budgets.js";
import type { FrameInfo, LayerContext, LayerPassContext, PassPhase } from "../../core/layer.js";
import type { Logger } from "../../core/logger.js";
import type { BufferDescriptor, BufferPool, TextureDescriptor, TexturePool } from "../../core/resources.js";
import type { ScheduleRequest, Scheduler } from "../../core/scheduler.js";
import { createRegistry } from "../../resources/registry.js";
import { createUploadQueue } from "../../resources/upload-queue.js";
import { createTilePlanner } from "../../tiles/index.js";
import type { SelectedTile } from "../../tiles/quadtree.js";
import { createImageryLayer } from "./layer.js";
import { ImageryResidency, overviewPinMaxZoom, planImageryDraws } from "./planner.js";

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

/** Saved global properties restored after the suite finishes. */
const savedGlobals = new Map<string, unknown>();

/** Tracked fake `ImageBitmap` counting allocations and closes to verify zero bitmap leaks. */
class TrackedImageBitmap {
  /** Total instances created across the active test. */
  static created = 0;
  /** Total instances closed across the active test. */
  static closed = 0;

  /** Bitmap width in pixels. */
  readonly width: number;
  /** Bitmap height in pixels. */
  readonly height: number;
  /** Guard ensuring each bitmap is counted at most once on close. */
  private isClosed = false;

  /**
   * Creates a tracked fake `ImageBitmap`.
   *
   * @param width - Width in pixels.
   * @param height - Height in pixels.
   */
  constructor(width = 512, height = 512) {
    this.width = width;
    this.height = height;
    TrackedImageBitmap.created += 1;
  }

  /**
   * Resets static allocation counters before a test.
   */
  static reset(): void {
    TrackedImageBitmap.created = 0;
    TrackedImageBitmap.closed = 0;
  }

  /**
   * Releases the fake bitmap handle.
   */
  close(): void {
    if (!this.isClosed) {
      this.isClosed = true;
      TrackedImageBitmap.closed += 1;
    }
  }
}

/**
 * Creates a silent logger implementing {@link Logger}.
 *
 * @returns Silent logger.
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
 * Creates a minimal fake `GPUDevice` with queue spies.
 *
 * @returns Fake device and copy spy.
 */
function createFakeGpu(): {
  readonly device: GPUDevice;
  readonly copyExternalImageToTexture: ReturnType<typeof vi.fn>;
} {
  const copyExternalImageToTexture = vi.fn();
  const device = {
    createTexture: vi.fn(
      () =>
        ({
          destroy: vi.fn(),
          createView: vi.fn(() => ({})),
        }) as unknown as GPUTexture,
    ),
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
      writeBuffer: vi.fn(),
      writeTexture: vi.fn(),
      copyExternalImageToTexture,
    },
  } as unknown as GPUDevice;
  return { device, copyExternalImageToTexture };
}

/**
 * Creates a fake scheduler that records all requests for deterministic test delivery.
 *
 * @returns Scheduler and captured request list.
 */
function createFakeScheduler(): { readonly scheduler: Scheduler; readonly requests: ScheduleRequest[] } {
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
 * Creates a minimal in-memory {@link TexturePool} backed by the fake `GPUDevice`.
 *
 * @param device - Fake GPU device.
 * @returns Texture pool.
 */
function createFakeTexturePool(device: GPUDevice): TexturePool {
  const map = new Map<string, GPUTexture>();
  return {
    allocate: (descriptor: TextureDescriptor) => {
      const existing = map.get(descriptor.id);
      if (existing !== undefined) {
        return existing;
      }
      const tex = device.createTexture({
        size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: descriptor.layers },
        mipLevelCount: descriptor.mipLevelCount,
        format: descriptor.format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      map.set(descriptor.id, tex);
      return tex;
    },
    writeSubresource: () => undefined,
    isReady: (id: string) => map.has(id),
    get: (id: string) => map.get(id),
    release: (id: string) => {
      const tex = map.get(id);
      if (tex !== undefined) {
        tex.destroy();
        map.delete(id);
      }
    },
    discardAll: () => {
      for (const tex of map.values()) {
        tex.destroy();
      }
      map.clear();
    },
  };
}

/**
 * Creates a minimal in-memory {@link BufferPool} backed by the fake `GPUDevice`.
 *
 * @param device - Fake GPU device.
 * @returns Buffer pool.
 */
function createFakeBufferPool(device: GPUDevice): BufferPool {
  const map = new Map<string, GPUBuffer>();
  return {
    allocate: (descriptor: BufferDescriptor) => {
      const existing = map.get(descriptor.id);
      if (existing !== undefined) {
        return existing;
      }
      const buf = device.createBuffer({ size: descriptor.size, usage: descriptor.usage });
      map.set(descriptor.id, buf);
      return buf;
    },
    write: () => undefined,
    get: (id: string) => map.get(id),
    release: (id: string) => {
      const buf = map.get(id);
      if (buf !== undefined) {
        buf.destroy();
        map.delete(id);
      }
    },
    discardAll: () => {
      for (const buf of map.values()) {
        buf.destroy();
      }
      map.clear();
    },
  };
}

/**
 * Creates a {@link LayerContext} backed by the real upload queue, registry, and fake GPU pools.
 *
 * @param device - Fake GPU device.
 * @param scheduler - Fake scheduler.
 * @returns Context and budgeted 2 MiB/frame drain helper.
 */
function createTestContext(
  device: GPUDevice,
  scheduler: Scheduler,
): {
  readonly ctx: LayerContext;
  readonly drainFrameUploadBudget: (budgetBytes?: number) => number;
} {
  const logger = createSilentLogger();
  const budgets = resolveFrameBudgets();
  const uploads = createUploadQueue(() => undefined);
  const textures = createFakeTexturePool(device);
  const buffers = createFakeBufferPool(device);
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
    requestFrame: vi.fn(),
  };

  /**
   * Drains one frame's upload budget (default 2 MiB).
   *
   * @param budgetBytes - Byte budget for this frame.
   * @returns Number of upload jobs that ran.
   */
  const drainFrameUploadBudget = (budgetBytes = 2 * 1024 * 1024): number => {
    let remaining = budgetBytes;
    const frameBudgets: Pick<Budgets, "upload" | "cpu"> = {
      upload: {
        beginFrame: () => {
          remaining = budgetBytes;
        },
        canTake: (bytes: number) => bytes <= remaining,
        take: (bytes: number) => {
          remaining = Math.max(0, remaining - bytes);
          return true;
        },
        get remainingBytes() {
          return remaining;
        },
      },
      cpu: {
        beginFrame: () => undefined,
        canStartItem: () => true,
        measure: <T>(work: () => T): T => work(),
        remainingMs: 4,
      },
    };
    return uploads.drain(frameBudgets).ran;
  };

  return { ctx, drainFrameUploadBudget };
}

/**
 * Builds a {@link FrameInfo} and {@link FrameBudgetView} at a specific world position, zoom, and pitch.
 *
 * @param timeSeconds - Engine time in seconds.
 * @param centerX - World X in yards.
 * @param centerY - World Y in yards.
 * @param zoom - Camera tile zoom.
 * @param pitchDeg - Camera pitch in degrees.
 * @returns Frame info and budget view.
 */
function createFrame(
  timeSeconds: number,
  centerX: number,
  centerY: number,
  zoom: number,
  pitchDeg = 45,
): { readonly frame: FrameInfo; readonly budget: FrameBudgetView } {
  const camera = createCamera({
    viewport: { widthPx: 1280, heightPx: 720 },
    initial: { centerX, centerY, zoom, bearingDeg: 0, pitchDeg },
    now: () => timeSeconds,
    durationSec: (ms) => ms / 1000,
    wake: () => undefined,
  });
  const frame: FrameInfo = {
    index: Math.round(timeSeconds * 60),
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
 * Creates a fake {@link LayerPassContext} with draw spies.
 *
 * @param phase - Render pass phase.
 * @returns Pass context and draw spy.
 */
function createPass(phase: PassPhase): { readonly pass: LayerPassContext; readonly draw: ReturnType<typeof vi.fn> } {
  const draw = vi.fn();
  const renderPass =
    phase === "compute"
      ? null
      : ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setVertexBuffer: vi.fn(),
          setIndexBuffer: vi.fn(),
          draw,
          drawIndexed: vi.fn(),
        } as unknown as GPURenderPassEncoder);
  return {
    pass: {
      phase,
      encoder: {} as unknown as GPUCommandEncoder,
      renderPass,
      computePass: null,
      colorFormat: "bgra8unorm",
      depthFormat: "depth32float",
    },
    draw,
  };
}

describe("Imagery chunk residency, eviction safety, overview pinning, and bitmap cleanup", () => {
  beforeAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const [key, value] of Object.entries(WEBGPU_CONSTANTS)) {
      savedGlobals.set(key, g[key]);
      g[key] = value;
    }
    savedGlobals.set("ImageBitmap", g.ImageBitmap);
    g.ImageBitmap = TrackedImageBitmap;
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

  it("computes overviewPinMaxZoom thresholds and preserves shallow fallback to pinned overview", () => {
    expect(overviewPinMaxZoom(1)).toBe(-1);
    expect(overviewPinMaxZoom(2)).toBe(-1);
    expect(overviewPinMaxZoom(3)).toBe(-1);
    expect(overviewPinMaxZoom(4)).toBe(0);
    expect(overviewPinMaxZoom(8)).toBe(0);
    expect(overviewPinMaxZoom(63)).toBe(0);
    expect(overviewPinMaxZoom(64)).toBe(1);
    expect(overviewPinMaxZoom(256)).toBe(1);

    const residency = new ImageryResidency(64, 1024);
    const root = residency.markQueued({ z: 0, x: 0, y: 0 });
    expect(residency.reserveSlot(root, 1024)).toBe(true);
    residency.markReady(root, 0);

    const z1 = residency.markQueued({ z: 1, x: 1, y: 0 });
    expect(residency.reserveSlot(z1, 1024)).toBe(true);
    residency.markReady(z1, 0);

    const deepTile: SelectedTile = {
      id: { z: 7, x: 80, y: 20 },
      dataId: { z: 7, x: 80, y: 20 },
      uvOffset: [0, 0],
      uvScale: 1,
      overzoom: 0,
      distanceYards: 500,
      errorPx: 0.8,
    };

    // With maxFallbackLevels = 3, z=7 walks past z=6,5,4 all the way up to pinned z=1 without returning empty draws.
    const planWithFallback = planImageryDraws({
      selection: [deepTile],
      maxFallbackLevels: 3,
      lookup: (id) => residency.record(id),
      lookupByCoords: (z, x, y) => residency.recordByCoords(z, x, y),
      alphaOf: () => 1,
    });
    expect(planWithFallback.draws).toHaveLength(1);
    expect(planWithFallback.draws[0]?.source).toEqual({ z: 1, x: 1, y: 0 });

    // With maxFallbackLevels = 0, no stand-in fallback is emitted.
    const planNoFallback = planImageryDraws({
      selection: [deepTile],
      maxFallbackLevels: 0,
      lookup: (id) => residency.record(id),
      lookupByCoords: (z, x, y) => residency.recordByCoords(z, x, y),
      alphaOf: () => 1,
    });
    expect(planNoFallback.draws).toHaveLength(0);
  });

  it("pins overview tiles (0/0/0 and z=1) under heavy z7/z8 cache pressure for slotCount=64 and slotCount=8", () => {
    for (const slotCount of [8, 64]) {
      const residency = new ImageryResidency(slotCount, 1024);
      const pinMax = overviewPinMaxZoom(slotCount);
      const pinnedIds =
        pinMax === 1
          ? [
              { z: 0, x: 0, y: 0 },
              { z: 1, x: 0, y: 0 },
              { z: 1, x: 1, y: 0 },
              { z: 1, x: 0, y: 1 },
              { z: 1, x: 1, y: 1 },
            ]
          : [{ z: 0, x: 0, y: 0 }];

      residency.beginFrame();
      for (const id of pinnedIds) {
        const rec = residency.markQueued(id);
        expect(residency.reserveSlot(rec, 1024)).toBe(true);
        residency.markReady(rec, 0);
      }

      // Flood cache with 120 z7/z8 tiles across frames while touching pinnedOverviewRecords() each frame.
      for (let i = 0; i < 120; i += 1) {
        residency.beginFrame();
        for (const overview of residency.pinnedOverviewRecords()) {
          if (overview.state === "ready" || overview.state === "uploading") {
            residency.touch(overview.key);
          }
        }
        const z = i % 2 === 0 ? 7 : 8;
        const rec = residency.markQueued({ z, x: i % 64, y: Math.floor(i / 64) });
        expect(residency.reserveSlot(rec, 1024)).toBe(true);
        residency.markReady(rec, i * 0.016);
      }

      for (const id of pinnedIds) {
        expect(residency.record(id)?.state).toBe("ready");
      }
      const activeSlots = residency.all().filter((r) => r.slot.index >= 0).length;
      expect(activeSlots).toBeLessThanOrEqual(slotCount);
    }
  });

  it("tracks uploadingKeys, cancelUploading, canReserveSlot, and onEvict with exact slot accounting", () => {
    const residency = new ImageryResidency(4, 1024);
    const evictedKeys: string[] = [];

    residency.beginFrame();
    const r0 = residency.markQueued({ z: 4, x: 0, y: 0 });
    const r1 = residency.markQueued({ z: 4, x: 1, y: 0 });
    const r2 = residency.markQueued({ z: 4, x: 2, y: 0 });
    const r3 = residency.markQueued({ z: 4, x: 3, y: 0 });
    expect(residency.reserveSlot(r0, 1024)).toBe(true);
    expect(residency.reserveSlot(r1, 1024)).toBe(true);
    expect(residency.reserveSlot(r2, 1024)).toBe(true);
    expect(residency.reserveSlot(r3, 1024)).toBe(true);

    expect([...residency.uploadingKeys()]).toEqual(["4/0/0", "4/1/0", "4/2/0", "4/3/0"]);
    expect(residency.canReserveSlot()).toBe(false);
    expect(residency.pendingCount()).toBe(4);

    // Cancelling an uploading tile frees its slot immediately and bumps revision.
    const revBefore = residency.revision;
    expect(residency.cancelUploading("4/2/0")).toBe(true);
    expect(residency.cancelUploading("4/2/0")).toBe(false);
    expect(residency.revision).toBeGreaterThan(revBefore);
    expect(residency.canReserveSlot()).toBe(true);
    expect(residency.pendingCount()).toBe(3);
    expect([...residency.uploadingKeys()]).toEqual(["4/0/0", "4/1/0", "4/3/0"]);

    // Next frame: leave r0 untouched so reserving two new tiles triggers onEvict on r0.
    residency.beginFrame();
    residency.touch("4/1/0");
    residency.touch("4/3/0");
    const r4 = residency.markQueued({ z: 4, x: 4, y: 0 });
    const r5 = residency.markQueued({ z: 4, x: 5, y: 0 });
    expect(residency.reserveSlot(r4, 1024, (ev) => evictedKeys.push(ev.key))).toBe(true);
    expect(residency.reserveSlot(r5, 1024, (ev) => evictedKeys.push(ev.key))).toBe(true);
    expect(evictedKeys).toEqual(["4/0/0"]);
    expect(residency.record({ z: 4, x: 0, y: 0 })).toBeUndefined();
    expect(residency.pendingCount()).toBe(4);
  });

  it("protects uploading imagery tiles across multi-frame 2 MiB/frame budgeted uploads so none are evicted", async () => {
    TrackedImageBitmap.reset();
    const { device } = createFakeGpu();
    const { scheduler, requests } = createFakeScheduler();
    const { ctx, drainFrameUploadBudget } = createTestContext(device, scheduler);

    // 8 MiB budget -> 8 RGBA8 512x512 slots (1 MiB each).
    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 1, vramBudgetMb: 8 });
    await imagery.init(ctx);

    const { frame, budget } = createFrame(1.0, 34133, 34133, 2, 0);
    imagery.update(frame, budget);

    // Deliver 6 decoded bitmaps at once; 2 MiB/frame budget uploads only 2 tiles per frame.
    const batch = requests.splice(0, Math.min(6, requests.length));
    expect(batch.length).toBeGreaterThanOrEqual(4);
    for (const req of batch) {
      req.onResult({ ok: true, payload: new TrackedImageBitmap(512, 512), durationMs: 1 });
    }

    // Step 4 frames draining 2 MiB/frame; every uploading tile stays protected and reaches ready.
    for (let step = 1; step <= 4; step += 1) {
      const next = createFrame(1.0 + step * 0.016, 34133, 34133, 2, 0);
      imagery.update(next.frame, next.budget);
      drainFrameUploadBudget(2 * 1024 * 1024);
    }

    const readyCount = imagery.chunks.snapshot().filter((c) => c.state === "ready").length;
    expect(readyCount).toBe(batch.length);
    expect(TrackedImageBitmap.closed).toBe(TrackedImageBitmap.created);

    imagery.dispose();
  });

  it("cancels off-screen uploading tiles, closes all bitmaps, and settles cleanly over a 60-frame rapid pan", async () => {
    TrackedImageBitmap.reset();
    const { device } = createFakeGpu();
    const { scheduler, requests } = createFakeScheduler();
    const { ctx, drainFrameUploadBudget } = createTestContext(device, scheduler);

    // 12 MiB -> 12 slots (pinMaxZoom = 0).
    const imagery = createImageryLayer({
      tileFormat: "webp",
      assetVersion: 1,
      vramBudgetMb: 12,
      heightRangeYards: { min: -500, max: 1500 },
    });
    await imagery.init(ctx);

    // Pan rapidly across 60 frames from Stormwind across Azeroth.
    for (let step = 0; step < 60; step += 1) {
      const x = 20000 + step * 600;
      const y = 34000 - step * 350;
      const { frame, budget } = createFrame(1.0 + step * 0.016, x, y, 5, 45);
      imagery.update(frame, budget);

      // Complete a subset of non-aborted requests so tiles enter the uploading state every frame.
      let delivered = 0;
      while (requests.length > 0 && delivered < 4) {
        const req = requests.shift();
        if (req !== undefined && !req.signal.aborted) {
          req.onResult({ ok: true, payload: new TrackedImageBitmap(512, 512), durationMs: 1 });
          delivered += 1;
        }
      }
      // Drain only 1 MiB/frame to force multi-frame uploading backlog while panning away.
      drainFrameUploadBudget(1024 * 1024);
    }

    // Settle at final camera pose: deliver all remaining active requests and drain upload queue.
    const finalX = 20000 + 59 * 600;
    const finalY = 34000 - 59 * 350;
    for (let settle = 0; settle < 30; settle += 1) {
      const { frame, budget } = createFrame(3.0 + settle * 0.016, finalX, finalY, 5, 45);
      imagery.update(frame, budget);
      while (requests.length > 0) {
        const req = requests.shift();
        if (req !== undefined && !req.signal.aborted) {
          req.onResult({ ok: true, payload: new TrackedImageBitmap(512, 512), durationMs: 1 });
        }
      }
      drainFrameUploadBudget(2 * 1024 * 1024);
    }

    const pendingChunks = imagery.chunks.snapshot().filter((c) => c.state === "queued" || c.state === "uploading");
    expect(pendingChunks).toHaveLength(0);
    expect(ctx.uploads.pending).toBe(0);
    expect(TrackedImageBitmap.closed).toBe(TrackedImageBitmap.created);

    // Pinned root tile 0/0/0 survived the 60-frame pan.
    expect(
      imagery.chunks.snapshot().some((c) => c.id.z === 0 && c.id.x === 0 && c.id.y === 0 && c.state === "ready"),
    ).toBe(true);

    imagery.dispose();
    expect(TrackedImageBitmap.closed).toBe(TrackedImageBitmap.created);
  });

  it("closes leaked bitmaps on early returns, dispose, and never blanks 2.5D when terrain resolves zero tiles", async () => {
    TrackedImageBitmap.reset();
    const { device } = createFakeGpu();
    const { scheduler, requests } = createFakeScheduler();
    const { ctx, drainFrameUploadBudget } = createTestContext(device, scheduler);

    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 1, vramBudgetMb: 8 });
    await imagery.init(ctx);

    const { frame, budget } = createFrame(1.0, 34133, 34133, 2, 45);
    imagery.update(frame, budget);

    // Wrong dimensions bitmap must be closed immediately.
    const badReq = requests.shift();
    expect(badReq).toBeDefined();
    badReq?.onResult({ ok: true, payload: new TrackedImageBitmap(256, 256), durationMs: 1 });
    expect(TrackedImageBitmap.closed).toBe(TrackedImageBitmap.created);

    // Valid bitmap queued for upload, then disposed before drain -> must cancel upload and close bitmap.
    const goodReq = requests.shift();
    expect(goodReq).toBeDefined();
    goodReq?.onResult({ ok: true, payload: new TrackedImageBitmap(512, 512), durationMs: 1 });
    expect(ctx.uploads.pending).toBe(1);

    imagery.dispose();
    expect(ctx.uploads.pending).toBe(0);
    expect(TrackedImageBitmap.closed).toBe(TrackedImageBitmap.created);

    // Stale callback arriving after dispose must still close its bitmap.
    const staleReq = requests.shift();
    staleReq?.onResult({ ok: true, payload: new TrackedImageBitmap(512, 512), durationMs: 1 });
    expect(TrackedImageBitmap.closed).toBe(TrackedImageBitmap.created);

    // Re-init and verify 2.5D encode safety: if terrain calls resolve() on an uncovered tile (0 resolved)
    // while imagery has committed draws, imagery still draws instead of blanking.
    await imagery.init(ctx);
    requests.length = 0;
    const f2 = createFrame(2.0, 34133, 34133, 2, 45);
    imagery.update(f2.frame, f2.budget);
    // Complete one non-root tile only (e.g. a z=2 tile) so imagery has a draw, while another branch resolves null.
    const z2Req = requests.find((r) => r.job.url.includes("/tiles/world/2/"));
    expect(z2Req).toBeDefined();
    z2Req?.onResult({ ok: true, payload: new TrackedImageBitmap(512, 512), durationMs: 1 });
    drainFrameUploadBudget(2 * 1024 * 1024);

    imagery.update(f2.frame, f2.budget);
    // Simulate terrain calling atlas.resolve() on an uncovered tile (returns null -> atlasResolvedThisFrame === 0).
    expect(imagery.atlas.resolve({ z: 2, x: 0, y: 0 })).toBeNull();
    const pass = createPass("opaque");
    imagery.encode(pass.pass, f2.frame);
    expect(pass.draw).toHaveBeenCalledTimes(1);

    imagery.dispose();
    expect(TrackedImageBitmap.closed).toBe(TrackedImageBitmap.created);
  });
});
