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
import type { TileId } from "../../core/tiles.js";
import { createRegistry } from "../../resources/registry.js";
import { createUploadQueue } from "../../resources/upload-queue.js";
import { createTilePlanner, planTiles } from "../../tiles/index.js";
import type { SelectedTile } from "../../tiles/quadtree.js";
import { tileKey } from "../../tiles/tile-id.js";
import { IMAGERY_MAX_DATA_ZOOM, OVERZOOM_MAX_LEVELS } from "../../tiles/world-grid.js";
import { createTerrainLayer, type TerrainImagerySource } from "./layer.js";
import {
  DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
  DEM_SLOT_BYTES,
  TerrainResidency,
  effectiveTerrainHeightRange,
  overviewPinMaxZoom,
  planTerrainDraws,
} from "./planner.js";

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
 * Creates a minimal fake `GPUDevice`.
 *
 * @returns Fake device.
 */
function createFakeGpu(): GPUDevice {
  return {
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
      copyExternalImageToTexture: vi.fn(),
    },
  } as unknown as GPUDevice;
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
 * @returns Pass context and drawIndexed spy.
 */
function createPass(phase: PassPhase): {
  readonly pass: LayerPassContext;
  readonly drawIndexed: ReturnType<typeof vi.fn>;
} {
  const drawIndexed = vi.fn();
  const renderPass =
    phase === "compute"
      ? null
      : ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setVertexBuffer: vi.fn(),
          setIndexBuffer: vi.fn(),
          draw: vi.fn(),
          drawIndexed,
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
    drawIndexed,
  };
}

describe("Terrain chunk residency, slot leak safety, overview pinning, and synchronized 2.5D quadtree", () => {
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

  it("releases slots in TerrainResidency.forget and cancelUploading without leaking slots", () => {
    const residency = new TerrainResidency(3);
    residency.beginFrame();

    const r0 = residency.markQueued({ z: 4, x: 0, y: 0 });
    const r1 = residency.markQueued({ z: 4, x: 1, y: 0 });
    const r2 = residency.markQueued({ z: 4, x: 2, y: 0 });
    expect(residency.reserveSlot(r0)).toBe(true);
    expect(residency.reserveSlot(r1)).toBe(true);
    expect(residency.reserveSlot(r2)).toBe(true);
    expect(residency.canReserveSlot()).toBe(false);

    // Forgetting a slotted record returns its slot to freeSlots and removes from LRU.
    residency.forget("4/0/0");
    expect(residency.canReserveSlot()).toBe(true);
    expect(residency.pendingCount()).toBe(2);

    // Cancelling an uploading record also returns its slot and bumps revision.
    const revBefore = residency.revision;
    expect(residency.cancelUploading("4/1/0")).toBe(true);
    expect(residency.revision).toBeGreaterThan(revBefore);
    expect(residency.pendingCount()).toBe(1);

    // Both freed slots can be re-reserved in the same frame.
    const r3 = residency.markQueued({ z: 4, x: 3, y: 0 });
    const r4 = residency.markQueued({ z: 4, x: 4, y: 0 });
    expect(residency.reserveSlot(r3)).toBe(true);
    expect(residency.reserveSlot(r4)).toBe(true);
    expect(residency.canReserveSlot()).toBe(false);
    expect([...residency.uploadingKeys()]).toEqual(["4/2/0", "4/3/0", "4/4/0"]);
  });

  it("pins DEM overview tiles and falls back from z=7 to z=0/1 without returning layer -1 when overview is ready", () => {
    expect(overviewPinMaxZoom(2)).toBe(-1);
    expect(overviewPinMaxZoom(8)).toBe(0);
    expect(overviewPinMaxZoom(64)).toBe(1);

    for (const slotCount of [8, 64]) {
      const residency = new TerrainResidency(slotCount);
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
        expect(residency.reserveSlot(rec)).toBe(true);
        residency.markReady(rec);
      }

      // Pressure with 100 z7/z8 DEM tiles.
      for (let i = 0; i < 100; i += 1) {
        residency.beginFrame();
        for (const overview of residency.pinnedOverviewRecords()) {
          if (overview.state === "ready" || overview.state === "uploading") {
            residency.touch(overview.key);
          }
        }
        const z = i % 2 === 0 ? 7 : 8;
        const rec = residency.markQueued({ z, x: i % 64, y: Math.floor(i / 64) });
        expect(residency.reserveSlot(rec)).toBe(true);
        residency.markReady(rec);
      }

      for (const id of pinnedIds) {
        expect(residency.record(id)?.state).toBe("ready");
      }

      const deepTile: SelectedTile = {
        id: { z: 7, x: 96, y: 32 },
        dataId: { z: 7, x: 96, y: 32 },
        uvOffset: [0, 0],
        uvScale: 1,
        overzoom: 0,
        distanceYards: 400,
        errorPx: 0.9,
      };
      const plan = planTerrainDraws(
        [deepTile],
        3,
        (id) => residency.record(id),
        (z, x, y) => residency.recordByCoords(z, x, y),
      );
      expect(plan.draws).toHaveLength(1);
      expect(plan.draws[0]?.layer).toBeGreaterThanOrEqual(0);
      expect(plan.draws[0]?.source?.z).toBe(pinMax);

      // maxFallbackLevels = 0 returns no fallback (flat layer -1).
      const noFallback = planTerrainDraws(
        [deepTile],
        0,
        (id) => residency.record(id),
        (z, x, y) => residency.recordByCoords(z, x, y),
      );
      expect(noFallback.draws[0]?.layer).toBe(-1);
    }
  });

  it("protects uploading DEM tiles across multi-frame 2 MiB/frame budgeted uploads and cancels off-screen uploads on rapid pan", async () => {
    const device = createFakeGpu();
    const { scheduler, requests } = createFakeScheduler();
    const { ctx, drainFrameUploadBudget } = createTestContext(device, scheduler);

    // 12 MiB -> 11 DEM slots (pinMaxZoom = 0).
    const terrain = createTerrainLayer({
      assetVersion: 1,
      vramBudgetMb: 12,
      heightRangeYards: DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
    });
    await terrain.init(ctx);

    const pixels = new Uint8Array(DEM_SLOT_BYTES);
    const initial = createFrame(1.0, 34133, 34133, 2, 45);
    terrain.update(initial.frame, initial.budget);

    const firstBatch = requests.splice(0, Math.min(5, requests.length));
    expect(firstBatch.length).toBeGreaterThanOrEqual(4);
    for (const req of firstBatch) {
      req.onResult({ ok: true, payload: { width: 512, height: 512, data: pixels }, durationMs: 1 });
    }
    for (let step = 1; step <= 4; step += 1) {
      const next = createFrame(1.0 + step * 0.016, 34133, 34133, 2, 45);
      terrain.update(next.frame, next.budget);
      drainFrameUploadBudget(2 * 1024 * 1024);
    }
    expect(terrain.chunks.snapshot().filter((c) => c.state === "ready").length).toBe(firstBatch.length);

    // Rapid pan across 55 frames with tight 1 MiB/frame upload budget.
    for (let step = 0; step < 55; step += 1) {
      const x = 18000 + step * 650;
      const y = 36000 - step * 400;
      const { frame, budget } = createFrame(2.0 + step * 0.016, x, y, 5, 45);
      terrain.update(frame, budget);

      let delivered = 0;
      while (requests.length > 0 && delivered < 3) {
        const req = requests.shift();
        if (req !== undefined && !req.signal.aborted) {
          req.onResult({ ok: true, payload: { width: 512, height: 512, data: pixels }, durationMs: 1 });
          delivered += 1;
        }
      }
      drainFrameUploadBudget(1024 * 1024);
    }

    // Settle at final position.
    const finalX = 18000 + 54 * 650;
    const finalY = 36000 - 54 * 400;
    for (let settle = 0; settle < 25; settle += 1) {
      const { frame, budget } = createFrame(4.0 + settle * 0.016, finalX, finalY, 5, 45);
      terrain.update(frame, budget);
      while (requests.length > 0) {
        const req = requests.shift();
        if (req !== undefined && !req.signal.aborted) {
          req.onResult({ ok: true, payload: { width: 512, height: 512, data: pixels }, durationMs: 1 });
        }
      }
      drainFrameUploadBudget(2 * 1024 * 1024);
    }

    const pending = terrain.chunks.snapshot().filter((c) => c.state === "queued" || c.state === "uploading");
    expect(pending).toHaveLength(0);
    expect(ctx.uploads.pending).toBe(0);

    terrain.dispose();
  });

  it("keeps 2.5D imagery and terrain quadtrees synchronized with zero terrain drops from Stormwind to Ashenvale and Hyjal", async () => {
    const device = createFakeGpu();
    const { scheduler, requests } = createFakeScheduler();
    const { ctx, drainFrameUploadBudget } = createTestContext(device, scheduler);

    // Simulates an imagery atlas populated strictly by imagery's 2.5D quadtree (errorThresholdPx = 1, elevated bounds).
    const imageryResident = new Set<string>();
    let unresolvedResolutions = 0;
    const imagerySource: TerrainImagerySource = {
      textureId: "imagery/atlas",
      resolve: (id: TileId) => {
        if (imageryResident.has(tileKey(id))) {
          return { layer: 0, uvOffset: [0, 0], uvScale: 1 };
        }
        unresolvedResolutions += 1;
        return null;
      },
    };

    const terrain = createTerrainLayer({
      assetVersion: 1,
      imagery: imagerySource,
      vramBudgetMb: 64,
      heightRangeYards: DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
    });
    await terrain.init(ctx);

    const demPixels = new Uint8Array(DEM_SLOT_BYTES);
    // Waypoints spanning Stormwind (EK) -> Kalimdor -> Ashenvale -> Mount Hyjal (high elevation).
    const waypoints: readonly (readonly [number, number, number])[] = [
      [34133, 34133, 5],
      [28000, 30000, 5],
      [21000, 24000, 5],
      [16000, 18000, 6],
      [14000, 15000, 6],
    ];

    let time = 1.0;
    for (const [wx, wy, zoom] of waypoints) {
      for (let step = 0; step < 6; step += 1) {
        time += 0.016;
        const { frame, budget } = createFrame(time, wx + step * 150, wy - step * 120, zoom, 52);

        // Compute the exact imagery selection with errorThresholdPx = 1 and scaled elevated height bounds.
        const imagerySelection = planTiles(
          frame.camera.state,
          { widthPx: frame.viewportWidth, heightPx: frame.viewportHeight },
          {
            errorThresholdPx: 1,
            dataMaxZoom: IMAGERY_MAX_DATA_ZOOM,
            overzoomLevels: OVERZOOM_MAX_LEVELS,
            heightRangeYards: effectiveTerrainHeightRange(DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS, 52),
          },
        );
        imageryResident.clear();
        for (const tile of imagerySelection.tiles) {
          imageryResident.add(tileKey(tile.id));
        }

        terrain.update(frame, budget);

        for (const req of requests) {
          expect(req.priority).toBeGreaterThanOrEqual(3_000_000);
        }

        while (requests.length > 0) {
          const req = requests.shift();
          if (req !== undefined && !req.signal.aborted) {
            req.onResult({ ok: true, payload: { width: 512, height: 512, data: demPixels }, durationMs: 1 });
          }
        }
        drainFrameUploadBudget(8 * 1024 * 1024);
      }

      // After settling at each waypoint, terrain must draw with zero dropped tiles.
      time += 0.016;
      const settled = createFrame(time, wx + 5 * 150, wy - 5 * 120, zoom, 52);
      terrain.update(settled.frame, settled.budget);
      const pass = createPass("opaque");
      terrain.encode(pass.pass, settled.frame);
      expect(pass.drawIndexed).toHaveBeenCalled();
    }

    expect(unresolvedResolutions).toBe(0);
    terrain.dispose();
    expect(ctx.uploads.pending).toBe(0);
  });
});
