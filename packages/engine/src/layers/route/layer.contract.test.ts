import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CpuBudget } from "../../budget/cpu-budget.js";
import { resolveFrameBudgets } from "../../budget/frame-budgets.js";
import { UploadByteBudget } from "../../budget/upload-budget.js";
import { createCamera } from "../../camera/index.js";
import { AnimationRegistry } from "../../clock/animation-registry.js";
import { EngineClock } from "../../clock/engine-clock.js";
import type { FrameBudgetView } from "../../core/budgets.js";
import { IDLE_LAYER_ACTIVITY, type FrameInfo, type LayerContext, type LayerPassContext } from "../../core/layer.js";
import type { Logger } from "../../core/logger.js";
import type { PickEntry, PickRegistry } from "../../core/picking.js";
import type { BufferDescriptor, BufferPool, TextureDescriptor, TexturePool } from "../../core/resources.js";
import { PRIORITY_BAND_DEM, PRIORITY_BAND_ROUTE, type ScheduleRequest, type Scheduler } from "../../core/scheduler.js";
import { createRegistry } from "../../resources/registry.js";
import { createUploadQueue } from "../../resources/upload-queue.js";
import { DEFAULT_VRAM_BUDGET_MB } from "../../resources/vram-lru.js";
import { MapFrameTable, TILE_YD } from "../../tiles/client-frame.js";
import { createTilePlanner } from "../../tiles/index.js";
import { pickColorTargets, pickFragmentEntryPoint } from "../../tiles/overlay-variants.js";
import { SOURCE_KIND_NOT_FOUND, type WwlkCellPayload } from "../../tiles/walk-cell.js";
import type { WalkIndex } from "../../tiles/walk-index.js";
import { ROUTE_PROBE_STAGING_BUFFER_ID, ROUTE_SEGMENTS_BUFFER_ID, ROUTE_TOTAL_VRAM_BYTES } from "./adapter.js";
import { createRouteLayer } from "./layer.js";
import { MAX_ROUTE_LEGS, MAX_ROUTE_SAMPLES, ROUTE_SEGMENT_BYTES } from "./planner.js";
import routeHeightsWgsl from "./route-heights.wgsl?raw";
import routeWgsl from "./route.wgsl?raw";
import { RouteInputError, type RouteOverlayInput, type RouteOverlayLeg } from "./types.js";

/** Minimal WebGPU flag constants installed on `globalThis` for Node contract tests. */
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

const BUDGET_VIEW: FrameBudgetView = {
  uploadBytesRemaining: 16 * 1024 * 1024,
  cpuMsRemaining: 8,
  pendingUploads: 0,
};

interface LoggedEvent {
  readonly level: "debug" | "info" | "warn" | "error";
  readonly event: string;
  readonly fields?: Record<string, unknown> | undefined;
}

interface MutableTerrainSource {
  frameBuffer: GPUBuffer | null;
  recordOffsetBytes: number;
  batches: readonly { readonly firstRecord: number; readonly count: number; readonly quads: number }[];
  dem: { readonly view: GPUTextureView; readonly sampler: GPUSampler } | null;
  originX: number;
  originY: number;
  generation: number;
}

/**
 * Creates a fake WebGPU harness with real `createRegistry(DEFAULT_VRAM_BUDGET_MB)` and `createUploadQueue`.
 *
 * @param syntheticProbeHeights - Optional float values returned by `probeStagingBuffer.getMappedRange()`.
 * @returns Harness context, spies, logs, pipelines, terrain source, and upload drainer.
 */
function createContractHarness(syntheticProbeHeights?: Float32Array): {
  readonly ctx: LayerContext;
  readonly requests: ScheduleRequest[];
  readonly logs: LoggedEvent[];
  readonly counters: Map<string, number>;
  readonly renderPipelines: GPURenderPipelineDescriptor[];
  readonly computePipelines: GPUComputePipelineDescriptor[];
  readonly createBuffer: ReturnType<typeof vi.fn>;
  readonly writeBuffer: ReturnType<typeof vi.fn>;
  readonly submit: ReturnType<typeof vi.fn>;
  readonly terrain: MutableTerrainSource;
  readonly drainAllUploads: () => void;
  readonly bufferLabels: WeakMap<object, string>;
} {
  const requests: ScheduleRequest[] = [];
  const logs: LoggedEvent[] = [];
  const counters = new Map<string, number>();
  const renderPipelines: GPURenderPipelineDescriptor[] = [];
  const computePipelines: GPUComputePipelineDescriptor[] = [];
  const bufferLabels = new WeakMap<object, string>();

  const logger: Logger = {
    debug: (event, fields) => {
      logs.push({ level: "debug", event, fields });
    },
    info: (event, fields) => {
      logs.push({ level: "info", event, fields });
    },
    warn: (event, fields) => {
      logs.push({ level: "warn", event, fields });
    },
    error: (event, _cause, fields) => {
      logs.push({ level: "error", event, fields });
    },
    child: () => logger,
    span: <T>(_name: string, _fields: Record<string, unknown>, fn: () => T): T => fn(),
    traceparent: () => undefined,
  };

  const probeBytes = new Float32Array(MAX_ROUTE_SAMPLES);
  if (syntheticProbeHeights !== undefined) {
    probeBytes.set(syntheticProbeHeights);
  }

  const writeBuffer = vi.fn();
  const submit = vi.fn();
  const createBuffer = vi.fn((desc: GPUBufferDescriptor) => {
    const buf = {
      label: desc.label,
      destroy: vi.fn(),
      mapAsync: vi.fn(() => Promise.resolve()),
      getMappedRange: vi.fn((_offset?: number, size?: number) =>
        probeBytes.buffer.slice(0, size ?? probeBytes.byteLength),
      ),
      unmap: vi.fn(),
    };
    if (desc.label !== undefined) {
      bufferLabels.set(buf, desc.label);
    }
    return buf as unknown as GPUBuffer;
  });

  const device = {
    createTexture: vi.fn((desc: GPUTextureDescriptor) => ({
      label: desc.label,
      destroy: vi.fn(),
      createView: vi.fn(() => ({ label: desc.label })),
    })) as unknown as GPUDevice["createTexture"],
    createBuffer: createBuffer as unknown as GPUDevice["createBuffer"],
    createSampler: vi.fn(() => ({})) as unknown as GPUDevice["createSampler"],
    createBindGroupLayout: vi.fn(() => ({})) as unknown as GPUDevice["createBindGroupLayout"],
    createPipelineLayout: vi.fn(() => ({})) as unknown as GPUDevice["createPipelineLayout"],
    createShaderModule: vi.fn(() => ({})) as unknown as GPUDevice["createShaderModule"],
    createComputePipeline: vi.fn((desc: GPUComputePipelineDescriptor) => {
      computePipelines.push(desc);
      return { label: desc.label } as unknown as GPUComputePipeline;
    }) as unknown as GPUDevice["createComputePipeline"],
    createRenderPipeline: vi.fn((desc: GPURenderPipelineDescriptor) => {
      renderPipelines.push(desc);
      return { label: desc.label } as unknown as GPURenderPipeline;
    }) as unknown as GPUDevice["createRenderPipeline"],
    createBindGroup: vi.fn(() => ({})) as unknown as GPUDevice["createBindGroup"],
    createCommandEncoder: vi.fn(() => ({
      copyBufferToBuffer: vi.fn(),
      finish: vi.fn(() => ({}) as unknown as GPUCommandBuffer),
    })) as unknown as GPUDevice["createCommandEncoder"],
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: { writeBuffer, writeTexture: vi.fn(), submit },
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
        maxTextureArrayLayers: 256,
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
      setCounter: (name: string, value: number) => {
        counters.set(name, value);
      },
    },
    assetUrl: (path: string, version: number) => `/${path}?v=${String(version)}`,
    requestFrame: () => undefined,
  };

  const terrain: MutableTerrainSource = {
    frameBuffer: { destroy: vi.fn() } as unknown as GPUBuffer,
    recordOffsetBytes: 256,
    batches: [{ firstRecord: 0, count: 1, quads: 32 }],
    dem: { view: {} as unknown as GPUTextureView, sampler: {} as unknown as GPUSampler },
    originX: 0,
    originY: 0,
    generation: 1,
  };

  const drainAllUploads = (): void => {
    for (let step = 0; step < 32 && uploads.pending > 0; step += 1) {
      uploads.drain({
        upload: new UploadByteBudget({ uploadBytesPerFrame: 4 * 1024 * 1024 }),
        cpu: new CpuBudget({ now: () => 0 }),
      });
    }
  };

  return {
    ctx,
    requests,
    logs,
    counters,
    renderPipelines,
    computePipelines,
    createBuffer,
    writeBuffer,
    submit,
    terrain,
    drainAllUploads,
    bufferLabels,
  };
}

/**
 * Creates a placed map frame table with map 0 covering world cells `(10..12, 10..12)`.
 *
 * @returns Configured {@link MapFrameTable}.
 */
function makeFrames(): MapFrameTable {
  return new MapFrameTable([
    {
      mapId: 0,
      worldX: 10,
      worldY: 10,
      footprint: { minX: 0, maxX: 3, minY: 0, maxY: 3 },
      displayBaselineZ: 0,
    },
  ]);
}

/**
 * Converts an engine-plane coordinate on map 0 (`worldX = 10, worldY = 10`) into frame F `(fx, fy)`.
 *
 * @param ex - Engine-plane X in yards.
 * @param ey - Engine-plane Y in yards.
 * @returns Frame F `[fx, fy]` pair.
 */
function engineToFrameF(ex: number, ey: number): readonly [number, number] {
  const halfMap = 32 * TILE_YD;
  const fx = halfMap - (ey - 10 * TILE_YD);
  const fy = halfMap - (ex - 10 * TILE_YD);
  return [fx, fy];
}

/**
 * Creates a two-point ground route on map 0 in world cell `(10, 10)`.
 *
 * @param mode - Leg mode string (defaults to `"walk"`).
 * @returns Synthetic {@link RouteOverlayInput}.
 */
function makeGroundRoute(mode = "walk"): RouteOverlayInput {
  const [fx0, fy0] = engineToFrameF(10 * TILE_YD + 10, 10 * TILE_YD + 10);
  const [fx1, fy1] = engineToFrameF(10 * TILE_YD + 20, 10 * TILE_YD + 10);
  return {
    legs: [
      {
        mode,
        geometry: "path",
        pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 12, fx1, fy1, 12]) }],
        highlightRanges: [],
      },
    ],
    stops: [],
  };
}

/**
 * Creates a fake `FrameInfo` at a given time and pitch.
 *
 * @param index - Frame index.
 * @param timeSeconds - Scaled engine time in seconds.
 * @param pitchDeg - Camera pitch in degrees.
 * @returns Synthetic {@link FrameInfo}.
 */
function makeFrame(index: number, timeSeconds: number, pitchDeg = 35): FrameInfo {
  const camera = createCamera({
    viewport: { widthPx: 1280, heightPx: 720 },
    initial: { centerX: 10 * TILE_YD + 15, centerY: 10 * TILE_YD + 15, zoom: 8, pitchDeg },
    wake: () => undefined,
    now: () => timeSeconds,
    durationSec: (ms: number) => ms / 1000,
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
 * Creates a fake `PickRegistry` recording every registered feature.
 *
 * @returns Fake pick registry and its recorded entries map.
 */
function createFakePickRegistry(): {
  readonly registry: PickRegistry;
  readonly entries: Map<number, PickEntry>;
} {
  let nextId = 1;
  const entries = new Map<number, PickEntry>();
  const registry: PickRegistry = {
    register(layerId: string, featureId: number): number {
      const id = nextId;
      nextId += 1;
      entries.set(id, { layerId, featureId });
      return id;
    },
    lookup(pickId: number): PickEntry | null {
      return entries.get(pickId) ?? null;
    },
    reset(): void {
      entries.clear();
      nextId = 1;
    },
  };
  return { registry, entries };
}

describe("RouteLayer contract", () => {
  it("cancels queued route/ uploads and aborts walk requests on replace, clear, and dispose; enforces PRIORITY_BAND_ROUTE", async () => {
    const harness = createContractHarness();
    const layer = createRouteLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(makeFrames());
    await layer.init(harness.ctx);

    layer.setRoute(makeGroundRoute());
    expect(harness.ctx.uploads.pending).toBeGreaterThan(0);
    expect(harness.requests).toHaveLength(1);
    const firstIndexReq = harness.requests[0] as ScheduleRequest;
    expect(firstIndexReq.job.kind).toBe("walk-index");
    expect(firstIndexReq.priority).toBeGreaterThanOrEqual(PRIORITY_BAND_ROUTE);
    expect(firstIndexReq.priority).toBeLessThanOrEqual(PRIORITY_BAND_ROUTE + 999_999);
    expect(firstIndexReq.priority).toBeGreaterThan(PRIORITY_BAND_DEM + 999_999);
    expect(firstIndexReq.signal.aborted).toBe(false);

    // Deliver index so a wwlk cell request is queued too.
    const indexPayload: WalkIndex = {
      mapId: 0,
      navGeneration: "g1",
      settingsHash: "s1",
      cells: [
        {
          wx: 10,
          wy: 10,
          ax: 0,
          ay: 0,
          status: "baked",
          file: "10_10.wwlk",
          bytes: 512,
          sha256: "a".repeat(64),
        },
      ],
    };
    firstIndexReq.onResult({ ok: true, payload: indexPayload, durationMs: 1 });
    expect(harness.requests).toHaveLength(2);
    const cellReq = harness.requests[1] as ScheduleRequest;
    expect(cellReq.job.kind).toBe("wwlk");
    expect(cellReq.job.kind === "wwlk" && cellReq.job.structuresOnly).toBe(true);
    expect(cellReq.priority).toBeGreaterThanOrEqual(PRIORITY_BAND_ROUTE);
    expect(cellReq.priority).toBeLessThanOrEqual(PRIORITY_BAND_ROUTE + 999_999);
    expect(cellReq.priority).toBeGreaterThan(PRIORITY_BAND_DEM + 999_999);

    // Replace route while upload and cell request are pending: old cell request aborted, old route/ uploads cancelled.
    layer.setRoute(makeGroundRoute("steep"));
    expect(cellReq.signal.aborted).toBe(true);

    // Clear with null: no route/ upload remains and all walk requests are aborted.
    const secondCellReq = harness.requests[2] as ScheduleRequest;
    expect(secondCellReq.signal.aborted).toBe(false);
    const clearResult = layer.setRoute(null);
    expect(clearResult.samples).toBe(0);
    expect(secondCellReq.signal.aborted).toBe(true);
    expect(harness.ctx.uploads.pending).toBe(0);

    // Re-set and dispose: aborts pending walk request and cancels queued route/ uploads.
    layer.setRoute(makeGroundRoute());
    const thirdCellReq = harness.requests[3] as ScheduleRequest;
    expect(harness.ctx.uploads.pending).toBeGreaterThan(0);
    expect(thirdCellReq.signal.aborted).toBe(false);
    layer.dispose();
    expect(thirdCellReq.signal.aborted).toBe(true);
    expect(harness.ctx.uploads.pending).toBe(0);
  });

  it("registers exactly 3,408,128 bytes of instance-buffer without debugProbe and allocates nothing new for a 200,000 yd route", async () => {
    const harness = createContractHarness();
    const layer = createRouteLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(
      new MapFrameTable([
        {
          mapId: 0,
          worldX: 0,
          worldY: 0,
          footprint: { minX: 0, maxX: 63, minY: 0, maxY: 63 },
          displayBaselineZ: 0,
        },
      ]),
    );
    await layer.init(harness.ctx);

    expect(harness.ctx.registry.bytesByClass()["instance-buffer"]).toBe(3_408_128);
    expect(ROUTE_TOTAL_VRAM_BYTES).toBe(3_408_128);
    expect(harness.ctx.registry.get(ROUTE_PROBE_STAGING_BUFFER_ID)).toBeUndefined();

    const buffersBefore = harness.createBuffer.mock.calls.length;

    // Build a 200,000 yd zigzag polyline inside map 0.
    const pts: number[] = [];
    let y = 0;
    for (let i = 0; i < 20; i += 1) {
      const x = i % 2 === 0 ? 0 : 10_000;
      pts.push(x, y, 10);
      y += 100;
    }
    const longRoute: RouteOverlayInput = {
      legs: [
        {
          mode: "walk",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array(pts) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    };

    const result = layer.setRoute(longRoute);
    expect(result.samples).toBeLessThanOrEqual(MAX_ROUTE_SAMPLES);
    expect(result.spacingYd).toBeGreaterThan(2.0);
    expect(harness.createBuffer.mock.calls.length).toBe(buffersBefore);
    expect(harness.ctx.registry.bytesByClass()["instance-buffer"]).toBe(3_408_128);
    expect(harness.logs.some((l) => l.event === "route.samples.coarsened")).toBe(true);
    layer.dispose();
  });

  it("sets wantsCompute only after route, surface generation, or tilt change, settles to IDLE_LAYER_ACTIVITY, and writes only dirty segment range on hover tween", async () => {
    const harness = createContractHarness();
    const layer = createRouteLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(makeFrames());
    await layer.init(harness.ctx);

    // Two air legs (no walk cells needed) with distinct Z so leg 0 segments precede leg 1 segments.
    const [fx0, fy0] = engineToFrameF(10 * TILE_YD + 10, 10 * TILE_YD + 10);
    const [fx1, fy1] = engineToFrameF(10 * TILE_YD + 120, 10 * TILE_YD + 10);
    const [fx2, fy2] = engineToFrameF(10 * TILE_YD + 120, 10 * TILE_YD + 130);
    layer.setRoute({
      legs: [
        {
          mode: "flight",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 10, fx1, fy1, 10]) }],
          highlightRanges: [],
        },
        {
          mode: "zeppelin",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx1, fy1, 50, fx2, fy2, 50]) }],
          highlightRanges: [{ from: 0, to: 1 }],
        },
      ],
      stops: [],
    });
    harness.drainAllUploads();

    // Frame 0: route just uploaded -> wantsCompute: true.
    const act0 = layer.update(makeFrame(0, 0, 35), BUDGET_VIEW);
    expect(act0.wantsCompute).toBe(true);
    expect(act0.activeAnimation).toBe(false);

    // 10 idle frames after settle return IDLE_LAYER_ACTIVITY.
    for (let i = 1; i <= 10; i += 1) {
      const idle = layer.update(makeFrame(i, i * 0.016, 35), BUDGET_VIEW);
      expect(idle).toEqual(IDLE_LAYER_ACTIVITY);
    }

    // Surface generation change -> wantsCompute: true once, then idle.
    harness.terrain.generation += 1;
    expect(layer.update(makeFrame(11, 0.2, 35), BUDGET_VIEW).wantsCompute).toBe(true);
    expect(layer.update(makeFrame(12, 0.216, 35), BUDGET_VIEW)).toEqual(IDLE_LAYER_ACTIVITY);

    // Tilt change -> wantsCompute: true once, then idle.
    expect(layer.update(makeFrame(13, 0.25, 45), BUDGET_VIEW).wantsCompute).toBe(true);
    expect(layer.update(makeFrame(14, 0.266, 45), BUDGET_VIEW)).toEqual(IDLE_LAYER_ACTIVITY);

    // Hover leg 1 -> 150 ms tween sets needsFrame for 150 ms only and writes only dirty segment range.
    harness.writeBuffer.mockClear();
    layer.setHoveredLeg(1);

    const hStart = layer.update(makeFrame(15, 1.0, 45), BUDGET_VIEW);
    expect(hStart.needsFrame).toBe(true);
    expect(hStart.activeAnimation).toBe(false);

    const hMid = layer.update(makeFrame(16, 1.075, 45), BUDGET_VIEW);
    expect(hMid.needsFrame).toBe(true);
    expect(hMid.activeAnimation).toBe(false);

    // Verify dirty segment write targeted only leg 1's segments (offset > 0, not full buffer).
    const segWrites = harness.writeBuffer.mock.calls.filter(
      (call) => harness.bufferLabels.get(call[0] as object) === ROUTE_SEGMENTS_BUFFER_ID,
    );
    expect(segWrites.length).toBeGreaterThan(0);
    for (const call of segWrites) {
      const byteOffset = call[1] as number;
      const byteLength = call[4] as number;
      expect(byteOffset).toBeGreaterThan(0);
      expect(byteLength).toBeLessThan(6 * ROUTE_SEGMENT_BYTES);
    }

    const hEnd = layer.update(makeFrame(17, 1.15, 45), BUDGET_VIEW);
    expect(hEnd.needsFrame).toBe(false);
    expect(hEnd.activeAnimation).toBe(false);

    const hAfter = layer.update(makeFrame(18, 1.2, 45), BUDGET_VIEW);
    expect(hAfter).toEqual(IDLE_LAYER_ACTIVITY);
    layer.dispose();
  });

  it("registers pick feature id = leg index for drawn legs, round-trips legForFeature, and skips unframed maps", async () => {
    const harness = createContractHarness();
    const layer = createRouteLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(makeFrames());
    await layer.init(harness.ctx);

    const [fx0, fy0] = engineToFrameF(10 * TILE_YD + 10, 10 * TILE_YD + 10);
    const [fx1, fy1] = engineToFrameF(10 * TILE_YD + 40, 10 * TILE_YD + 10);
    const result = layer.setRoute({
      legs: [
        {
          mode: "flight",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 10, fx1, fy1, 10]) }],
          highlightRanges: [],
        },
        {
          mode: "flight",
          geometry: "path",
          pieces: [{ mapId: 999, points: new Float64Array([0, 0, 10, 10, 0, 10]) }],
          highlightRanges: [],
        },
        {
          mode: "zeppelin",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 20, fx1, fy1, 20]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    });
    harness.drainAllUploads();

    expect(result.skippedLegs).toEqual([1]);
    expect(layer.legBounds(0)).not.toBeNull();
    expect(layer.legBounds(1)).toBeNull();
    expect(layer.legBounds(2)).not.toBeNull();
    expect(layer.legForFeature(0)).toBe(0);
    expect(layer.legForFeature(1)).toBeNull();
    expect(layer.legForFeature(2)).toBe(2);
    expect(layer.legForFeature(99)).toBeNull();

    const frame = makeFrame(0, 0, 35);
    layer.update(frame, BUDGET_VIEW);

    const fakePick = createFakePickRegistry();
    const draw = vi.fn();
    const pickPass: LayerPassContext = {
      phase: "picking",
      encoder: {} as unknown as GPUCommandEncoder,
      renderPass: {
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        draw,
      } as unknown as GPURenderPassEncoder,
      computePass: null,
      colorFormat: "r32uint",
      depthFormat: "depth32float",
      pick: fakePick.registry,
    };
    layer.encode(pickPass, frame);

    const registeredFeatures = [...fakePick.entries.values()].map((e) => ({
      layerId: e.layerId,
      featureId: e.featureId,
    }));
    expect(registeredFeatures).toEqual([
      { layerId: "route", featureId: 0 },
      { layerId: "route", featureId: 2 },
    ]);
    for (const entry of fakePick.entries.values()) {
      expect(layer.legForFeature(entry.featureId)).toBe(entry.featureId);
    }
    expect(draw).toHaveBeenCalledTimes(1);
    layer.dispose();
  });

  it("matches classifier counters for structure cell, absent cell, and unknown mode, and logs route.mode.unknown once per distinct string", async () => {
    const harness = createContractHarness();
    const layer = createRouteLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(makeFrames());
    await layer.init(harness.ctx);

    // Leg 0: cell (10, 10) with a structure triangle covering local x in [0, 50], y in [0, 50] at zEngine=12.
    // Leg 1: cell (11, 10) absent in index, using the same unknown mode "hoverboard" twice.
    const [fx0, fy0] = engineToFrameF(10 * TILE_YD + 10, 10 * TILE_YD + 10);
    const [fx1, fy1] = engineToFrameF(10 * TILE_YD + 14, 10 * TILE_YD + 10);
    const [fx2, fy2] = engineToFrameF(11 * TILE_YD + 10, 10 * TILE_YD + 10);
    const [fx3, fy3] = engineToFrameF(11 * TILE_YD + 14, 10 * TILE_YD + 10);

    layer.setRoute({
      legs: [
        {
          mode: "hoverboard",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 12, fx1, fy1, 12]) }],
          highlightRanges: [],
        },
        {
          mode: "hoverboard",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx2, fy2, 5, fx3, fy3, 5]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    });

    const unknownLogs = harness.logs.filter((l) => l.event === "route.mode.unknown");
    expect(unknownLogs).toHaveLength(1);
    expect(unknownLogs[0]?.fields).toEqual({ mode: "hoverboard" });

    // Deliver walk index containing cell (10, 10) baked and (11, 10) absent.
    const indexReq = harness.requests.shift() as ScheduleRequest;
    expect(indexReq.job.kind).toBe("walk-index");
    indexReq.onResult({
      ok: true,
      payload: {
        mapId: 0,
        navGeneration: "g1",
        settingsHash: "s1",
        cells: [
          {
            wx: 10,
            wy: 10,
            ax: 0,
            ay: 0,
            status: "baked",
            file: "10_10.wwlk",
            bytes: 256,
            sha256: "b".repeat(64),
          },
        ],
      } satisfies WalkIndex,
      durationMs: 1,
    });

    // Deliver cell (10, 10) with a large doodad triangle (sourceKind = 2) and a not-found triangle.
    const cellReq = harness.requests.shift() as ScheduleRequest;
    expect(cellReq.job.kind).toBe("wwlk");
    const cellPayload: WwlkCellPayload = {
      mapId: 0,
      wx: 10,
      wy: 10,
      raster: null,
      surface: {
        positions: new Float32Array([
          0, 0, 14, 12, 50, 0, 14, 12, 0, 50, 14, 12, 0, 0, 14, 12, 50, 0, 14, 12, 0, 50, 14, 12,
        ]),
        indices: new Uint32Array([0, 1, 2, 3, 4, 5]),
        classes: new Uint8Array([1, 1]),
        sourceKinds: new Uint8Array([2, SOURCE_KIND_NOT_FOUND]),
      },
      links: new Float32Array(0),
      linkIds: new Uint32Array(0),
      linkBidirectional: new Uint8Array(0),
      bMin: 12,
      bMax: 14,
      withoutPlacement: 1,
    };
    cellReq.onResult({ ok: true, payload: cellPayload, durationMs: 2 });

    expect(harness.counters.get("route.legs")).toBe(2);
    expect(harness.counters.get("route.samples")).toBe(6);
    expect(harness.counters.get("route.structureSamples")).toBe(3);
    expect(harness.counters.get("route.detailSamples")).toBe(3);
    expect(harness.counters.get("route.structureWithoutPlacement")).toBe(0);
    expect(harness.counters.get("route.samplesWithoutOverlay")).toBe(3);
    expect(harness.counters.get("route.unknownModes")).toBe(2);
    expect(harness.counters.get("route.skippedLegs")).toBe(0);
    expect(harness.logs.some((l) => l.event === "route.geometry.ready")).toBe(true);
    layer.dispose();
  });

  it("configures visible, x-ray, 2D flat, and pick pipelines for both PICK_DEPTH_SOURCE variants and skips non-active phases", async () => {
    for (const pickDepthSource of ["depth-copy", "r32float"] as const) {
      const harness = createContractHarness();
      const layer = createRouteLayer({
        terrain: harness.terrain,
        tilesBaseUrl: "/tiles",
        pickDepthSource,
      });
      await layer.init(harness.ctx);

      const byLabel = new Map(harness.renderPipelines.map((p) => [p.label, p]));
      const visible = byLabel.get("route-visible");
      const xray = byLabel.get("route-xray");
      const flat = byLabel.get("route-flat");
      const pick = byLabel.get(`route-pick-${pickDepthSource}`);

      expect(visible?.depthStencil?.depthCompare).toBe("greater-equal");
      expect(visible?.depthStencil?.depthWriteEnabled).toBe(false);
      expect(xray?.depthStencil?.depthCompare).toBe("less");
      expect(xray?.depthStencil?.depthWriteEnabled).toBe(false);
      expect(flat?.depthStencil?.depthCompare).toBe("always");
      expect(flat?.depthStencil?.depthWriteEnabled).toBe(false);
      expect(pick?.depthStencil?.depthCompare).toBe("always");
      expect(pick?.fragment?.entryPoint).toBe(pickFragmentEntryPoint(pickDepthSource));
      expect(pick?.fragment?.targets).toEqual(pickColorTargets(pickDepthSource));

      // Non-active phases (opaque, shadows) record zero draws.
      const draw = vi.fn();
      const frame = makeFrame(0, 0, 35);
      const opaquePass: LayerPassContext = {
        phase: "opaque",
        encoder: {} as unknown as GPUCommandEncoder,
        renderPass: { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw } as unknown as GPURenderPassEncoder,
        computePass: null,
        colorFormat: "bgra8unorm",
        depthFormat: "depth32float",
      };
      layer.encode(opaquePass, frame);
      layer.encode({ ...opaquePass, phase: "shadows" }, frame);
      expect(draw).not.toHaveBeenCalled();
      layer.dispose();
    }
  });

  it("checks WGSL invariants: route-heights.wgsl calls displayed_terrain_z with no second height function, and route.wgsl uses screen_line_corner with all four pass entry points", () => {
    expect(routeHeightsWgsl).toContain("displayed_terrain_z(");
    expect(routeHeightsWgsl).not.toMatch(/\bfn\s+(height_at|terrain_vertex_z|displayed_terrain_z)\b/);
    expect(routeHeightsWgsl).toContain("fn cs_heights_base");
    expect(routeHeightsWgsl).toContain("fn cs_heights_blend");

    expect(routeWgsl).toContain("screen_line_corner(");
    expect(routeWgsl).toContain("fn vs_visible");
    expect(routeWgsl).toContain("fn fs_visible");
    expect(routeWgsl).toContain("fn vs_xray");
    expect(routeWgsl).toContain("fn fs_xray");
    expect(routeWgsl).toContain("fn vs_flat");
    expect(routeWgsl).toContain("fn fs_flat");
    expect(routeWgsl).toContain("fn vs_pick");
    expect(routeWgsl).toContain("fn fs_pick(");
    expect(routeWgsl).toContain("fn fs_pick_depth(");
  });

  it("gates probe staging buffer on debugProbe, returns at most max samples after readback, and rejects out-of-range max", async () => {
    const offHarness = createContractHarness();
    const offLayer = createRouteLayer({
      terrain: offHarness.terrain,
      tilesBaseUrl: "/tiles",
    });
    await offLayer.init(offHarness.ctx);
    expect(offHarness.ctx.registry.get(ROUTE_PROBE_STAGING_BUFFER_ID)).toBeUndefined();
    expect(offLayer.probeSamples(1)).toEqual([]);
    expect(() => offLayer.probeSamples(0)).toThrow(RangeError);
    expect(() => offLayer.probeSamples(4097)).toThrow(RangeError);
    offLayer.dispose();

    const syntheticHeights = new Float32Array([15, 16, 17, 18]);
    const onHarness = createContractHarness(syntheticHeights);
    const onLayer = createRouteLayer({
      terrain: onHarness.terrain,
      tilesBaseUrl: "/tiles",
      debugProbe: true,
    });
    onLayer.setMapFrames(makeFrames());
    await onLayer.init(onHarness.ctx);

    expect(onHarness.ctx.registry.get(ROUTE_PROBE_STAGING_BUFFER_ID)).toBeDefined();
    expect(onLayer.probeSamples(1)).toEqual([]);

    const [fx0, fy0] = engineToFrameF(10 * TILE_YD + 15, 10 * TILE_YD + 15);
    const [fx1, fy1] = engineToFrameF(10 * TILE_YD + 25, 10 * TILE_YD + 15);
    onLayer.setRoute({
      legs: [
        {
          mode: "flight",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 15, fx1, fy1, 16]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    });
    onHarness.drainAllUploads();

    const frame = makeFrame(0, 0, 35);
    expect(onLayer.update(frame, BUDGET_VIEW).wantsCompute).toBe(true);

    const computePass: LayerPassContext = {
      phase: "compute",
      encoder: {} as unknown as GPUCommandEncoder,
      renderPass: null,
      computePass: {
        setPipeline: vi.fn(),
        setBindGroup: vi.fn(),
        dispatchWorkgroups: vi.fn(),
      } as unknown as GPUComputePassEncoder,
      colorFormat: "bgra8unorm",
      depthFormat: "depth32float",
    };
    onLayer.encode(computePass, frame);

    // Let microtask + mapAsync resolve.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const samples = onLayer.probeSamples(1);
    expect(samples.length).toBeLessThanOrEqual(1);
    expect(samples.length).toBe(1);
    expect(samples[0]?.expectedZ).toBe(15);
    expect(samples[0]?.kind).toBe("air");
    expect(() => onLayer.probeSamples(0)).toThrow(RangeError);
    expect(() => onLayer.probeSamples(4097)).toThrow(RangeError);
    onLayer.dispose();
  });

  it("handles negative and boundary cases: empty route, 256 legs, 257 legs error, 204 index, hash_mismatch retry, and cells that never arrive", async () => {
    const harness = createContractHarness();
    expect(() =>
      createRouteLayer({
        terrain: harness.terrain,
        tilesBaseUrl: "   ",
      }),
    ).toThrow(RangeError);

    const layer = createRouteLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(makeFrames());
    await layer.init(harness.ctx);

    // Empty route.
    const emptyRes = layer.setRoute({ legs: [], stops: [] });
    expect(emptyRes.samples).toBe(0);
    expect(layer.update(makeFrame(0, 0, 35), BUDGET_VIEW)).toEqual(IDLE_LAYER_ACTIVITY);

    // 256 legs succeeds.
    const [fx0, fy0] = engineToFrameF(10 * TILE_YD + 10, 10 * TILE_YD + 10);
    const [fx1, fy1] = engineToFrameF(10 * TILE_YD + 12, 10 * TILE_YD + 10);
    const legTemplate: RouteOverlayLeg = {
      mode: "flight",
      geometry: "path",
      pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 10, fx1, fy1, 10]) }],
      highlightRanges: [],
    };
    const legs256 = Array.from({ length: MAX_ROUTE_LEGS }, () => legTemplate);
    expect(layer.setRoute({ legs: legs256, stops: [] }).samples).toBe(MAX_ROUTE_LEGS * 2);

    // 257 legs throws RouteInputError without disturbing the 256-leg route.
    const legs257 = [...legs256, legTemplate];
    expect(() => layer.setRoute({ legs: legs257, stops: [] })).toThrow(RouteInputError);
    expect(layer.legForFeature(255)).toBe(255);

    // 204 walk index marks cells absent and finishes classification.
    layer.setRoute(makeGroundRoute());
    const idx204 = harness.requests.shift() as ScheduleRequest;
    idx204.onResult({ ok: true, payload: null, durationMs: 1 });
    expect(harness.counters.get("route.samplesWithoutOverlay")).toBeGreaterThan(0);
    expect(harness.logs.some((l) => l.event === "route.walk.missing")).toBe(true);

    // Route whose cells never arrive settles without spinning or crashing.
    const freshHarness = createContractHarness();
    const hangingLayer = createRouteLayer({
      terrain: freshHarness.terrain,
      tilesBaseUrl: "/tiles",
    });
    hangingLayer.setMapFrames(makeFrames());
    await hangingLayer.init(freshHarness.ctx);
    hangingLayer.setRoute(makeGroundRoute());
    freshHarness.drainAllUploads();
    expect(hangingLayer.update(makeFrame(0, 0, 35), BUDGET_VIEW)).toEqual(IDLE_LAYER_ACTIVITY);
    hangingLayer.dispose();

    // hash_mismatch re-reads index once, then marks cell absent on second mismatch.
    const hmHarness = createContractHarness();
    const hmLayer = createRouteLayer({
      terrain: hmHarness.terrain,
      tilesBaseUrl: "/tiles",
    });
    hmLayer.setMapFrames(makeFrames());
    await hmLayer.init(hmHarness.ctx);
    hmLayer.setRoute(makeGroundRoute());
    const hmIndex: WalkIndex = {
      mapId: 0,
      navGeneration: "g1",
      settingsHash: "s1",
      cells: [
        {
          wx: 10,
          wy: 10,
          ax: 0,
          ay: 0,
          status: "baked",
          file: "10_10.wwlk",
          bytes: 256,
          sha256: "c".repeat(64),
        },
      ],
    };
    (hmHarness.requests.shift() as ScheduleRequest).onResult({ ok: true, payload: hmIndex, durationMs: 1 });
    (hmHarness.requests.shift() as ScheduleRequest).onResult({
      ok: true,
      payload: { error: "hash_mismatch" },
      durationMs: 1,
    });
    const retryIndexReq = hmHarness.requests.shift() as ScheduleRequest;
    expect(retryIndexReq.job.kind).toBe("walk-index");
    retryIndexReq.onResult({ ok: true, payload: hmIndex, durationMs: 1 });
    const retryCellReq = hmHarness.requests.shift() as ScheduleRequest;
    expect(retryCellReq.job.kind).toBe("wwlk");
    retryCellReq.onResult({ ok: true, payload: { error: "hash_mismatch" }, durationMs: 1 });
    expect(hmHarness.requests).toHaveLength(0);
    expect(hmHarness.counters.get("route.samplesWithoutOverlay")).toBeGreaterThan(0);

    hmLayer.dispose();
    layer.dispose();
  });

  it("re-plans the active route on setMapFrames, tweens setSelectedLeg, and encodes 2.5D visible+xray vs 2D flat with stop markers last", async () => {
    const harness = createContractHarness();
    const layer = createRouteLayer({
      terrain: harness.terrain,
      tilesBaseUrl: "/tiles",
    });
    await layer.init(harness.ctx);

    const [fx0, fy0] = engineToFrameF(10 * TILE_YD + 10, 10 * TILE_YD + 10);
    const [fx1, fy1] = engineToFrameF(10 * TILE_YD + 40, 10 * TILE_YD + 10);
    const routeWithStop: RouteOverlayInput = {
      legs: [
        {
          mode: "flight",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([fx0, fy0, 10, fx1, fy1, 10]) }],
          highlightRanges: [],
        },
      ],
      stops: [
        {
          mapId: 0,
          requested: { x: fx0, y: fy0, z: null },
          snapped: { x: fx0, y: fy0, z: 10 },
          stub: false,
        },
      ],
    };

    // Before setMapFrames, leg 0 is skipped.
    const skippedRes = layer.setRoute(routeWithStop);
    expect(skippedRes.skippedLegs).toEqual([0]);
    expect(layer.legBounds(0)).toBeNull();

    // After setMapFrames, route re-plans and leg 0 is drawn.
    layer.setMapFrames(makeFrames());
    expect(layer.legBounds(0)).not.toBeNull();
    // Deliver walk index (204) for the stop marker's ground sample so samples upload.
    (harness.requests.shift() as ScheduleRequest).onResult({ ok: true, payload: null, durationMs: 1 });
    harness.drainAllUploads();

    // Select leg 0 -> 150 ms tween runs then settles.
    layer.setSelectedLeg(0);
    expect(layer.update(makeFrame(0, 0, 35), BUDGET_VIEW).needsFrame).toBe(true);
    expect(layer.update(makeFrame(1, 0.15, 35), BUDGET_VIEW).needsFrame).toBe(false);

    // 2.5D transparent encode draws visible, xray, then stops.
    const used25d: string[] = [];
    const pass25d: LayerPassContext = {
      phase: "transparent",
      encoder: {} as unknown as GPUCommandEncoder,
      renderPass: {
        setPipeline: vi.fn((p: { readonly label?: string }) => {
          if (p.label !== undefined) {
            used25d.push(p.label);
          }
        }),
        setBindGroup: vi.fn(),
        draw: vi.fn(),
      } as unknown as GPURenderPassEncoder,
      computePass: null,
      colorFormat: "bgra8unorm",
      depthFormat: "depth32float",
    };
    layer.encode(pass25d, makeFrame(1, 0.15, 35));
    expect(used25d).toEqual(["route-visible", "route-xray", "route-stops"]);

    // 2D transparent encode draws flat then stops (no xray).
    layer.update(makeFrame(2, 0.2, 0), BUDGET_VIEW);
    const used2d: string[] = [];
    const pass2d: LayerPassContext = {
      ...pass25d,
      renderPass: {
        setPipeline: vi.fn((p: { readonly label?: string }) => {
          if (p.label !== undefined) {
            used2d.push(p.label);
          }
        }),
        setBindGroup: vi.fn(),
        draw: vi.fn(),
      } as unknown as GPURenderPassEncoder,
    };
    layer.encode(pass2d, makeFrame(2, 0.2, 0));
    expect(used2d).toEqual(["route-flat", "route-stops"]);

    layer.dispose();
  });

  it("finalizes classification and uploads samples for routes spanning more than 48 walk cells", async () => {
    const harness = createContractHarness();
    const layer = createRouteLayer({ terrain: harness.terrain, tilesBaseUrl: "/tiles" });
    await layer.init(harness.ctx);
    layer.setMapFrames(
      new MapFrameTable([
        {
          mapId: 0,
          worldX: 10,
          worldY: 10,
          footprint: { minX: 0, maxX: 60, minY: 0, maxY: 4 },
          displayBaselineZ: 0,
        },
      ]),
    );

    // 50 distinct cells along wx = 10..59 (> ROUTE_WALK_CACHE_CELLS = 48).
    const cellCount = 50;
    const pts: number[] = [];
    const indexCells: WalkIndex["cells"][number][] = [];
    for (let i = 0; i < cellCount; i += 1) {
      const wx = 10 + i;
      const [fx, fy] = engineToFrameF(wx * TILE_YD + 100, 10 * TILE_YD + 100);
      pts.push(fx, fy, 10);
      indexCells.push({
        wx,
        wy: 10,
        ax: i,
        ay: 0,
        status: "baked",
        file: `${String(wx)}_10.wwlk`,
        sha256: "a".repeat(64),
        bytes: 64,
      });
    }

    const res = layer.setRoute({
      legs: [
        {
          mode: "ground",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array(pts) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    });
    expect(res.samples).toBeGreaterThan(0);

    // Deliver the map index containing all 50 cells.
    const indexReq = harness.requests.shift();
    expect(indexReq?.job.kind).toBe("walk-index");
    indexReq?.onResult({
      ok: true,
      payload: {
        mapId: 0,
        navGeneration: "g1",
        settingsHash: "s1",
        cells: indexCells,
      } satisfies WalkIndex,
      durationMs: 1,
    });

    // All 50 cell decode requests must be scheduled; resolve each one.
    expect(harness.requests.length).toBe(cellCount);
    while (harness.requests.length > 0) {
      const req = harness.requests.shift() as ScheduleRequest;
      expect(req.job.kind).toBe("wwlk");
      const cell = (req.job as { readonly cell: { readonly wx: number; readonly wy: number } }).cell;
      const payload: WwlkCellPayload = {
        mapId: 0,
        wx: cell.wx,
        wy: cell.wy,
        raster: null,
        surface: {
          positions: new Float32Array(0),
          indices: new Uint32Array(0),
          classes: new Uint8Array(0),
          sourceKinds: new Uint8Array(0),
        },
        links: new Float32Array(0),
        linkIds: new Uint32Array(0),
        linkBidirectional: new Uint8Array(0),
        bMin: 0,
        bMax: 0,
        withoutPlacement: 0,
      };
      req.onResult({ ok: true, payload, durationMs: 1 });
    }

    expect(harness.logs.some((l) => l.event === "route.geometry.ready")).toBe(true);
    harness.drainAllUploads();
    const act = layer.update(makeFrame(0, 0, 35), BUDGET_VIEW);
    expect(act.wantsCompute).toBe(true);

    const draw = vi.fn();
    layer.encode(
      {
        phase: "transparent",
        encoder: {} as unknown as GPUCommandEncoder,
        renderPass: { setPipeline: vi.fn(), setBindGroup: vi.fn(), draw } as unknown as GPURenderPassEncoder,
        computePass: null,
        colorFormat: "bgra8unorm",
        depthFormat: "depth32float",
      },
      makeFrame(0, 0, 35),
    );
    expect(draw).toHaveBeenCalled();
    layer.dispose();
  });
});
