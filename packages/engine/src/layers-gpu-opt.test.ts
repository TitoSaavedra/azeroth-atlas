import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveFrameBudgets } from "./budget/frame-budgets.js";
import { createCamera } from "./camera/index.js";
import { mat4TransformPoint, vec3 } from "./camera/matrix.js";
import { computeCameraGeometry, originRelativeViewProjection } from "./camera/view.js";
import { AnimationRegistry } from "./clock/animation-registry.js";
import { EngineClock } from "./clock/engine-clock.js";
import type { FrameBudgetView } from "./core/budgets.js";
import type { FrameInfo, LayerContext, LayerPassContext, PassPhase } from "./core/layer.js";
import type { Logger } from "./core/logger.js";
import type { ScheduleRequest, Scheduler } from "./core/scheduler.js";
import { createGridLayer, createImageryLayer, createLoadingChunksLayer, createTerrainLayer } from "./index.js";
import { GRID_UNIFORM_FLOATS, gridUniform, invertMatrix4 } from "./layers/grid/planner.js";
import { ImageryResidency, resolveImageryAncestor } from "./layers/imagery/planner.js";
import { DEM_SAMPLER_DESCRIPTOR, IMAGERY_SAMPLER_DESCRIPTOR } from "./layers/terrain/adapter.js";
import {
  DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
  SKIRT_DEPTH_YARDS,
  TERRAIN_EXAGGERATION,
  TERRAIN_LOD_QUADS,
  TerrainResidency,
  buildTerrainLodPack,
  buildTerrainMesh,
  effectiveTerrainHeightRange,
  selectTerrainLod,
} from "./layers/terrain/planner.js";
import { createBufferPool } from "./resources/buffer-pool.js";
import { createRegistry } from "./resources/registry.js";
import { createTexturePool } from "./resources/texture-pool.js";
import { createUploadQueue } from "./resources/upload-queue.js";
import { DEFAULT_VRAM_BUDGET_MB } from "./resources/vram-lru.js";
import { createTilePlanner } from "./tiles/index.js";

/** Standard WebGPU bitflag constants installed on `globalThis` for Node tests. */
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

/** Recorded fake GPU calls for assertions. */
interface SpyGpuRig {
  /** Fake `GPUDevice`. */
  readonly device: GPUDevice;
  /** Sampler descriptors passed to `createSampler`. */
  readonly samplers: GPUSamplerDescriptor[];
  /** Pipeline descriptors passed to `createRenderPipeline`. */
  readonly pipelines: GPURenderPipelineDescriptor[];
  /** Bind group layout descriptors passed to `createBindGroupLayout`. */
  readonly bindGroupLayouts: GPUBindGroupLayoutDescriptor[];
  /** Spy for `queue.writeBuffer`. */
  readonly writeBuffer: ReturnType<typeof vi.fn>;
  /** Spy for `queue.writeTexture`. */
  readonly writeTexture: ReturnType<typeof vi.fn>;
  /** Spy for `queue.copyExternalImageToTexture`. */
  readonly copyExternalImageToTexture: ReturnType<typeof vi.fn>;
}

/**
 * Create a silent no-op logger satisfying {@link Logger}.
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
 * Create a fake `GPUDevice` capturing sampler, pipeline, layout, and queue calls.
 *
 * @returns Fake device and captured descriptors/spies.
 */
function createSpyGpu(): SpyGpuRig {
  const samplers: GPUSamplerDescriptor[] = [];
  const pipelines: GPURenderPipelineDescriptor[] = [];
  const bindGroupLayouts: GPUBindGroupLayoutDescriptor[] = [];
  const writeBuffer = vi.fn();
  const writeTexture = vi.fn();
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
    createSampler: vi.fn((desc: GPUSamplerDescriptor) => {
      samplers.push(desc);
      return {} as unknown as GPUSampler;
    }),
    createBindGroupLayout: vi.fn((desc: GPUBindGroupLayoutDescriptor) => {
      bindGroupLayouts.push(desc);
      return {} as unknown as GPUBindGroupLayout;
    }),
    createPipelineLayout: vi.fn(() => ({}) as unknown as GPUPipelineLayout),
    createShaderModule: vi.fn(() => ({}) as unknown as GPUShaderModule),
    createRenderPipeline: vi.fn((desc: GPURenderPipelineDescriptor) => {
      pipelines.push(desc);
      return {} as unknown as GPURenderPipeline;
    }),
    createBindGroup: vi.fn(() => ({}) as unknown as GPUBindGroup),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: {
      writeBuffer,
      writeTexture,
      copyExternalImageToTexture,
    },
  } as unknown as GPUDevice;

  return {
    device,
    samplers,
    pipelines,
    bindGroupLayouts,
    writeBuffer,
    writeTexture,
    copyExternalImageToTexture,
  };
}

/**
 * Create a fake scheduler capturing decode requests.
 *
 * @returns Scheduler and captured request array.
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
 * Build a complete {@link LayerContext} with real pools/registry/upload-queue and milestone spy.
 *
 * @param rig - Spy GPU rig.
 * @param scheduler - Fake scheduler.
 * @returns Layer context, milestone spy, and upload drainer.
 */
function createTestContext(
  rig: SpyGpuRig,
  scheduler: Scheduler,
): {
  readonly ctx: LayerContext;
  readonly markMilestone: ReturnType<typeof vi.fn>;
  readonly drainAllUploads: () => void;
} {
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
  const markMilestone = vi.fn();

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
      markMilestone,
      addWarning: () => undefined,
      setCounter: () => undefined,
    },
    assetUrl: (path: string, version: number) =>
      `/${path.replace(/^\/+/, "")}?v=${encodeURIComponent(String(version))}`,
    requestFrame: () => undefined,
  };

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

  return { ctx, markMilestone, drainAllUploads };
}

/**
 * Create a {@link FrameInfo} at a given camera zoom, pitch, and bearing.
 *
 * @param timeSeconds - Engine time in seconds.
 * @param zoom - Camera tile zoom.
 * @param pitchDeg - Camera pitch in degrees.
 * @param bearingDeg - Camera bearing in degrees.
 * @returns Frame info and default budget view.
 */
function createFrame(
  timeSeconds: number,
  zoom = 2,
  pitchDeg = 0,
  bearingDeg = 0,
): { readonly frame: FrameInfo; readonly budget: FrameBudgetView } {
  const camera = createCamera({
    viewport: { widthPx: 1600, heightPx: 900 },
    initial: { centerX: 34133, centerY: 34133, zoom, bearingDeg, pitchDeg },
    now: () => timeSeconds,
    durationSec: (ms) => ms / 1000,
    wake: () => undefined,
  });
  const frame: FrameInfo = {
    index: 1,
    timeSeconds,
    deltaSeconds: 1 / 60,
    viewportWidth: 1600,
    viewportHeight: 900,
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
 * Create a fake {@link LayerPassContext} with draw and index-buffer spies.
 *
 * @param phase - Render phase.
 * @returns Pass context and spies.
 */
function createPass(phase: PassPhase): {
  readonly pass: LayerPassContext;
  readonly draw: ReturnType<typeof vi.fn>;
  readonly drawIndexed: ReturnType<typeof vi.fn>;
  readonly setIndexBuffer: ReturnType<typeof vi.fn>;
} {
  const draw = vi.fn();
  const drawIndexed = vi.fn();
  const setIndexBuffer = vi.fn();
  const renderPass =
    phase === "compute"
      ? null
      : ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setVertexBuffer: vi.fn(),
          setIndexBuffer,
          draw,
          drawIndexed,
        } as unknown as GPURenderPassEncoder);
  return {
    pass: {
      phase,
      encoder: {} as unknown as GPUCommandEncoder,
      renderPass,
      computePass: phase === "compute" ? ({} as unknown as GPUComputePassEncoder) : null,
      colorFormat: "bgra8unorm",
      depthFormat: "depth32float",
    },
    draw,
    drawIndexed,
    setIndexBuffer,
  };
}

/** 2D projected point in normalized device coordinates. */
interface NdcPoint {
  /** Horizontal NDC coordinate in `[-1, 1]`. */
  readonly x: number;
  /** Vertical NDC coordinate in `[-1, 1]`. */
  readonly y: number;
}

/**
 * Project a 3D RTC point through a column-major view-projection matrix into NDC `(x, y)`.
 *
 * @param vp - Origin-relative view-projection matrix.
 * @param x - RTC X coordinate in yards.
 * @param y - RTC Y coordinate in yards.
 * @param z - Height in yards.
 * @returns Projected NDC coordinates.
 */
function projectNdc(vp: Float64Array, x: number, y: number, z: number): NdcPoint {
  const clip = mat4TransformPoint(vp, vec3(x, y, z));
  return { x: clip.x / clip.w, y: clip.y / clip.w };
}

/**
 * Compute signed 2D triangle area in NDC (`> 0` is CCW front-facing in WebGPU when `frontFace: 'ccw'`).
 *
 * @param a - First NDC vertex.
 * @param b - Second NDC vertex.
 * @param c - Third NDC vertex.
 * @returns Twice the signed area in NDC.
 */
function signedNdcArea2(a: NdcPoint, b: NdcPoint, c: NdcPoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

describe("Wave 2 GPU layer optimizations (opt-layers-gpu)", () => {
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

  it("packs 3 terrain mesh LODs (32x32, 16x16, 8x8) into one vertex buffer and one uint16 index buffer", () => {
    expect(TERRAIN_LOD_QUADS).toEqual([32, 16, 8]);
    const pack = buildTerrainLodPack();

    expect(pack.indices).toBeInstanceOf(Uint16Array);
    expect(pack.indices.byteLength % 4).toBe(0);

    // Exact vertex and index counts: verts = (Q+1)*(Q+5), indices = 6*Q*(Q+4).
    expect(pack.lods[0]).toEqual({ quads: 32, vertexOffset: 0, vertexCount: 1221, firstIndex: 0, indexCount: 6912 });
    expect(pack.lods[1]).toEqual({
      quads: 16,
      vertexOffset: 1221,
      vertexCount: 357,
      firstIndex: 6912,
      indexCount: 1920,
    });
    expect(pack.lods[2]).toEqual({
      quads: 8,
      vertexOffset: 1578,
      vertexCount: 117,
      firstIndex: 8832,
      indexCount: 576,
    });
    expect(pack.totalVertices).toBe(1695);
    expect(pack.totalIndices).toBe(9408);
    expect(pack.totalVertices).toBeLessThan(65535);

    // Every index of every LOD slice falls strictly inside its own vertex range.
    for (const slice of pack.lods) {
      const minVert = slice.vertexOffset;
      const maxVert = slice.vertexOffset + slice.vertexCount - 1;
      for (let i = slice.firstIndex; i < slice.firstIndex + slice.indexCount; i += 1) {
        const idx = pack.indices[i] as number;
        expect(idx).toBeGreaterThanOrEqual(minVert);
        expect(idx).toBeLessThanOrEqual(maxVert);
      }
    }

    // LOD selection rules: flat tiles always pick 8x8; DEM tiles switch at 512 px and 256 px.
    expect(selectTerrainLod(1024, false)).toBe(2);
    expect(selectTerrainLod(600, true)).toBe(0);
    expect(selectTerrainLod(512, true)).toBe(0);
    expect(selectTerrainLod(300, true)).toBe(1);
    expect(selectTerrainLod(256, true)).toBe(1);
    expect(selectTerrainLod(128, true)).toBe(2);
  });

  it("winds all terrain surface triangles upward (+Z) and all 4 skirts outward (CCW in NDC for cullMode: back)", () => {
    const tileSize = 1000;
    const mesh = buildTerrainMesh(8);
    const topIndexCount = 6 * 8 * 8;

    // 1) Top surface triangles viewed from above at both 2D and tilted 2.5D poses must be strictly CCW in NDC.
    const poses = [
      { pitchDeg: 0, bearingDeg: 0 },
      { pitchDeg: 45, bearingDeg: 25 },
      { pitchDeg: 55, bearingDeg: 140 },
    ];
    for (const pose of poses) {
      const geom = computeCameraGeometry(
        { centerX: 500, centerY: 500, zoom: 6, pitchDeg: pose.pitchDeg, bearingDeg: pose.bearingDeg },
        { widthPx: 1600, heightPx: 900 },
      );
      const vp = originRelativeViewProjection(geom, vec3(0, 0, 0));

      for (let i = 0; i < topIndexCount; i += 3) {
        const i0 = mesh.indices[i] as number;
        const i1 = mesh.indices[i + 1] as number;
        const i2 = mesh.indices[i + 2] as number;
        const p0 = projectNdc(
          vp,
          (mesh.vertices[i0 * 3] as number) * tileSize,
          (mesh.vertices[i0 * 3 + 1] as number) * tileSize,
          0,
        );
        const p1 = projectNdc(
          vp,
          (mesh.vertices[i1 * 3] as number) * tileSize,
          (mesh.vertices[i1 * 3 + 1] as number) * tileSize,
          0,
        );
        const p2 = projectNdc(
          vp,
          (mesh.vertices[i2 * 3] as number) * tileSize,
          (mesh.vertices[i2 * 3 + 1] as number) * tileSize,
          0,
        );
        expect(signedNdcArea2(p0, p1, p2)).toBeGreaterThan(0);
      }
    }

    // 2) Skirt triangles on all 4 edges (N, W, S, E) viewed from outside each edge must be strictly CCW in NDC.
    // Order in buildTerrainMesh: North (row 0, out -Y), West (col 0, out -X), South (row Q, out +Y), East (col Q, out +X).
    const skirtEdgeCameras = [
      // Looking south from north of tile (bearing 180 -> screen-up is south, camera sits north at y < 0)
      { name: "north", centerX: 500, centerY: 0, bearingDeg: 180 },
      // Looking east from west of tile (bearing 90 -> screen-up is east, camera sits west at x < 0)
      { name: "west", centerX: 0, centerY: 500, bearingDeg: 90 },
      // Looking north from south of tile (bearing 0 -> screen-up is north, camera sits south at y > tileSize)
      { name: "south", centerX: 500, centerY: tileSize, bearingDeg: 0 },
      // Looking west from east of tile (bearing 270 -> screen-up is west, camera sits east at x > tileSize)
      { name: "east", centerX: tileSize, centerY: 500, bearingDeg: 270 },
    ] as const;

    const indicesPerEdge = 6 * 8;
    skirtEdgeCameras.forEach((edgeCam, edgeIdx) => {
      const geom = computeCameraGeometry(
        { centerX: edgeCam.centerX, centerY: edgeCam.centerY, zoom: 6, pitchDeg: 50, bearingDeg: edgeCam.bearingDeg },
        { widthPx: 1600, heightPx: 900 },
      );
      const vp = originRelativeViewProjection(geom, vec3(0, 0, 0));
      const start = topIndexCount + edgeIdx * indicesPerEdge;
      for (let i = start; i < start + indicesPerEdge; i += 3) {
        const i0 = mesh.indices[i] as number;
        const i1 = mesh.indices[i + 1] as number;
        const i2 = mesh.indices[i + 2] as number;
        const z0 = (mesh.vertices[i0 * 3 + 2] as number) > 0.5 ? -SKIRT_DEPTH_YARDS : 0;
        const z1 = (mesh.vertices[i1 * 3 + 2] as number) > 0.5 ? -SKIRT_DEPTH_YARDS : 0;
        const z2 = (mesh.vertices[i2 * 3 + 2] as number) > 0.5 ? -SKIRT_DEPTH_YARDS : 0;
        const p0 = projectNdc(
          vp,
          (mesh.vertices[i0 * 3] as number) * tileSize,
          (mesh.vertices[i0 * 3 + 1] as number) * tileSize,
          z0,
        );
        const p1 = projectNdc(
          vp,
          (mesh.vertices[i1 * 3] as number) * tileSize,
          (mesh.vertices[i1 * 3 + 1] as number) * tileSize,
          z1,
        );
        const p2 = projectNdc(
          vp,
          (mesh.vertices[i2 * 3] as number) * tileSize,
          (mesh.vertices[i2 * 3 + 1] as number) * tileSize,
          z2,
        );
        expect(signedNdcArea2(p0, p1, p2), `${edgeCam.name} skirt tri at ${String(i)}`).toBeGreaterThan(0);
      }
    });
  });

  it("configures nearest DEM sampler, linear imagery sampler, back-face culling, and uint16 index buffer", async () => {
    const rig = createSpyGpu();
    const { scheduler } = createFakeScheduler();
    const { ctx } = createTestContext(rig, scheduler);

    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 1, vramBudgetMb: 8 });
    const terrain = createTerrainLayer({ assetVersion: 1, imagery: imagery.atlas, vramBudgetMb: 4 });
    await imagery.init(ctx);
    await terrain.init(ctx);

    const demSampler = rig.samplers.find((s) => s.label === DEM_SAMPLER_DESCRIPTOR.label);
    const imgSampler = rig.samplers.find((s) => s.label === IMAGERY_SAMPLER_DESCRIPTOR.label);
    expect(demSampler).toMatchObject({ magFilter: "nearest", minFilter: "nearest", mipmapFilter: "nearest" });
    expect(imgSampler).toMatchObject({ magFilter: "linear", minFilter: "linear" });

    const terrainPipeline = rig.pipelines.find((p) => p.label === "terrain-pipeline");
    expect(terrainPipeline?.primitive).toMatchObject({
      topology: "triangle-list",
      frontFace: "ccw",
      cullMode: "back",
    });
    const terrainTargets = Array.from(terrainPipeline?.fragment?.targets ?? []);
    expect(terrainTargets[0]).toMatchObject({
      format: "bgra8unorm",
      blend: {
        color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
      },
    });

    // Grid bind group layout exposes uniform to both VERTEX (for near/mid unproject) and FRAGMENT.
    const grid = createGridLayer();
    await grid.init(ctx);
    const gridLayout = rig.bindGroupLayouts.find((l) => l.label === "grid-layout");
    const gridEntries = [...(gridLayout?.entries ?? [])];
    expect(gridEntries[0]?.visibility).toBe(
      WEBGPU_CONSTANTS.GPUShaderStage.VERTEX | WEBGPU_CONSTANTS.GPUShaderStage.FRAGMENT,
    );

    // No 256/128-slot CPU zero-fill writes were queued on ctx.uploads (only the 4-byte 1x1 stand-in).
    expect(ctx.uploads.pending).toBe(1);

    grid.dispose();
    terrain.dispose();
    imagery.dispose();
  });

  it("scales terrain AABB height range by TERRAIN_EXAGGERATION * tiltFactorFromPitch (flat in 2D, scaled in 2.5D)", () => {
    expect(effectiveTerrainHeightRange(DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS, 0)).toEqual({ min: 0, max: 0 });
    expect(effectiveTerrainHeightRange({ min: -500, max: 1500 }, 30)).toEqual({
      min: -500 * TERRAIN_EXAGGERATION * 0.5,
      max: 1500 * TERRAIN_EXAGGERATION * 0.5,
    });
    expect(effectiveTerrainHeightRange({ min: -500, max: 1500 }, 60)).toEqual({
      min: -500 * TERRAIN_EXAGGERATION,
      max: 1500 * TERRAIN_EXAGGERATION,
    });
  });

  it("writes camera/instance buffers directly via queue.writeBuffer (bypassing FIFO uploads) and avoids idle/repack churn", async () => {
    const rig = createSpyGpu();
    const { scheduler, requests } = createFakeScheduler();
    const { ctx, drainAllUploads } = createTestContext(rig, scheduler);

    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 7, vramBudgetMb: 8 });
    const terrain = createTerrainLayer({ assetVersion: 7, imagery: imagery.atlas, vramBudgetMb: 4 });
    const grid = createGridLayer();
    const snapshotSpy = vi.fn(() => [{ id: { z: 0, x: 0, y: 0 }, state: "ready" as const }]);
    let chunkRev = 1;
    const chunkSource = {
      get revision(): number {
        return chunkRev;
      },
      snapshot: snapshotSpy,
    };
    const loadingChunks = createLoadingChunksLayer({ sources: [chunkSource] });

    await imagery.init(ctx);
    await terrain.init(ctx);
    await grid.init(ctx);
    await loadingChunks.init(ctx);
    drainAllUploads();
    rig.writeBuffer.mockClear();

    const { frame: frame25d, budget } = createFrame(1.0, 1, 45);
    // Drain any multi-frame tile request caps (MAX_NEW_REQUESTS_PER_FRAME) until steady state.
    let imageryActivity = imagery.update(frame25d, budget);
    let terrainActivity = terrain.update(frame25d, budget);
    for (let step = 0; step < 8 && (imageryActivity.needsFrame || terrainActivity.needsFrame); step += 1) {
      imageryActivity = imagery.update(frame25d, budget);
      terrainActivity = terrain.update(frame25d, budget);
    }
    expect(imageryActivity).toEqual({ needsFrame: false, activeAnimation: false });
    expect(terrainActivity).toEqual({ needsFrame: false, activeAnimation: false });
    expect(grid.update(frame25d, budget)).toEqual({ needsFrame: false, activeAnimation: false });
    expect(loadingChunks.update(frame25d, budget)).toEqual({ needsFrame: false, activeAnimation: false });

    // Zero instance-buffer jobs should enter the FIFO upload queue!
    expect(ctx.uploads.pendingByClass()["instance-buffer"]).toBeUndefined();
    expect(ctx.uploads.pending).toBe(0);
    // Direct queue.writeBuffer ran synchronously for grid uniform + loading-chunks instances & uniform.
    expect(rig.writeBuffer).toHaveBeenCalled();
    expect(snapshotSpy).toHaveBeenCalledTimes(1);

    // Second frame with unchanged chunk revision must NOT re-snapshot or repack loading-chunks instances.
    const writesBefore = rig.writeBuffer.mock.calls.length;
    loadingChunks.update(frame25d, budget);
    expect(snapshotSpy).toHaveBeenCalledTimes(1);
    // Only uniform write (1 call), no instance write.
    expect(rig.writeBuffer.mock.calls.length - writesBefore).toBe(1);

    // Bumping chunk revision triggers exactly one repack.
    chunkRev = 2;
    loadingChunks.update(frame25d, budget);
    expect(snapshotSpy).toHaveBeenCalledTimes(2);

    // Deliver a DEM tile and verify terrain encodes with uint16 index buffer in 2.5D.
    const demReq = requests.find((r) => r.job.kind === "png-terrain");
    expect(demReq).toBeDefined();
    demReq?.onResult({
      ok: true,
      payload: { width: 512, height: 512, data: new Uint8Array(512 * 512 * 4) },
      durationMs: 1,
    });
    drainAllUploads();
    terrain.update(frame25d, budget);
    const opaquePass = createPass("opaque");
    terrain.encode(opaquePass.pass, frame25d);
    expect(opaquePass.setIndexBuffer).toHaveBeenCalledWith(expect.anything(), "uint16");
    expect(opaquePass.drawIndexed).toHaveBeenCalled();

    loadingChunks.dispose();
    grid.dispose();
    terrain.dispose();
    imagery.dispose();
  });

  it("eliminates 2D/2.5D double-draw overdraw and records first-imagery-frame milestone once", async () => {
    const rig = createSpyGpu();
    const { scheduler, requests } = createFakeScheduler();
    const { ctx, markMilestone, drainAllUploads } = createTestContext(rig, scheduler);

    // Install minimal fake ImageBitmap class for WebP decode outcome in Node.
    const fakeBitmap = { width: 512, height: 512, close: vi.fn() };
    /** Minimal fake `ImageBitmap` implementation for Node WebP decode tests. */
    class FakeImageBitmap {
      /** Bitmap width in pixels. */
      readonly width = 512;
      /** Bitmap height in pixels. */
      readonly height = 512;
      /**
       * Releases the fake bitmap handle.
       */
      close(): void {
        fakeBitmap.close();
      }
    }
    const g = globalThis as Record<string, unknown>;
    const prevBitmap = g.ImageBitmap;
    g.ImageBitmap = FakeImageBitmap;

    try {
      const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 1, vramBudgetMb: 8 });
      const terrain = createTerrainLayer({ assetVersion: 1, imagery: imagery.atlas, vramBudgetMb: 4 });
      await imagery.init(ctx);
      await terrain.init(ctx);
      drainAllUploads();

      const { frame: frame2d, budget } = createFrame(1.0, 1, 0);
      imagery.update(frame2d, budget);
      terrain.update(frame2d, budget);

      // Complete first imagery tile decode + upload.
      const imgReq = requests.find((r) => r.job.kind === "webp");
      expect(imgReq).toBeDefined();
      imgReq?.onResult({ ok: true, payload: new FakeImageBitmap(), durationMs: 1 });
      drainAllUploads();

      // In 2D: imagery draws and marks milestone once; terrain skips drawing.
      imagery.update(frame2d, budget);
      terrain.update(frame2d, budget);
      const pass2d = createPass("opaque");
      imagery.encode(pass2d.pass, frame2d);
      terrain.encode(pass2d.pass, frame2d);
      expect(pass2d.draw).toHaveBeenCalledTimes(1);
      expect(pass2d.drawIndexed).not.toHaveBeenCalled();
      expect(markMilestone).toHaveBeenCalledTimes(1);
      expect(markMilestone).toHaveBeenCalledWith("first-imagery-frame");

      // In 2.5D with terrain active (even before DEM loads!): terrain draws flat fallback using imagery.atlas,
      // and imagery skips its redundant flat ground draw (0 double-draw overdraw).
      const { frame: frame25d } = createFrame(1.1, 1, 45);
      imagery.update(frame25d, budget);
      terrain.update(frame25d, budget);
      const pass25d = createPass("opaque");
      imagery.encode(pass25d.pass, frame25d);
      terrain.encode(pass25d.pass, frame25d);
      expect(pass25d.draw).not.toHaveBeenCalled();
      expect(pass25d.drawIndexed).toHaveBeenCalledTimes(1);
      // Milestone is recorded once only.
      expect(markMilestone).toHaveBeenCalledTimes(1);

      // In 2.5D when terrain does NOT update (hidden): imagery falls back to drawing flat quads so map never blanks.
      imagery.update(frame25d, budget);
      const passNoTerrain = createPass("opaque");
      imagery.encode(passNoTerrain.pass, frame25d);
      expect(passNoTerrain.draw).toHaveBeenCalledTimes(1);

      terrain.dispose();
      imagery.dispose();
    } finally {
      if (prevBitmap === undefined) {
        Reflect.deleteProperty(g, "ImageBitmap");
      } else {
        g.ImageBitmap = prevBitmap;
      }
    }
  });

  it("maintains O(1) pendingCount and failedCount across all ImageryResidency and TerrainResidency transitions", () => {
    const img = new ImageryResidency(2, 1024);
    const t0 = { z: 2, x: 0, y: 0 };
    const t1 = { z: 2, x: 1, y: 0 };
    const t2 = { z: 2, x: 2, y: 0 };
    const t3 = { z: 2, x: 3, y: 0 };

    expect(img.pendingCount()).toBe(0);
    expect(img.failedCount()).toBe(0);

    const r0 = img.markQueued(t0);
    const r1 = img.markQueued(t1);
    const r2 = img.markQueued(t2);
    expect(img.pendingCount()).toBe(3);

    // Reserve slot -> state 'uploading' (still pending).
    expect(img.reserveSlot(r0, 1024)).toBe(true);
    expect(img.pendingCount()).toBe(3);
    img.markReady(r0, 1.0);
    expect(img.pendingCount()).toBe(2);

    // Fail r1 -> pending drops, failed rises.
    img.markFailed(r1, 2.0);
    expect(img.pendingCount()).toBe(1);
    expect(img.failedCount()).toBe(1);

    // Missing r2 -> pending drops to 0.
    img.markMissing(r2);
    expect(img.pendingCount()).toBe(0);
    expect(img.failedCount()).toBe(1);

    // Expire failure after retry window.
    img.expireFailures(10.0);
    expect(img.failedCount()).toBe(0);

    // Forget queued tile decrements pending.
    const r3 = img.markQueued(t3);
    expect(img.pendingCount()).toBe(1);
    img.forget(r3.key);
    expect(img.pendingCount()).toBe(0);

    // Terrain residency mirrors the exact O(1) counter invariants.
    const dem = new TerrainResidency(2);
    const d0 = dem.markQueued(t0);
    const d1 = dem.markQueued(t1);
    expect(dem.pendingCount()).toBe(2);
    expect(dem.reserveSlot(d0)).toBe(true);
    expect(dem.pendingCount()).toBe(2);
    dem.markReady(d0);
    expect(dem.pendingCount()).toBe(1);
    dem.markFailed(d1, 1.0);
    expect(dem.pendingCount()).toBe(0);
    expect(dem.failedCount()).toBe(1);
    dem.expireFailures(10.0);
    expect(dem.failedCount()).toBe(0);
  });

  it("walks imagery ancestors arithmetically without allocations and computes exact UV sub-rectangles", () => {
    const residency = new ImageryResidency(8, 1024);
    const ancestor = residency.markQueued({ z: 4, x: 5, y: 6 });
    expect(residency.reserveSlot(ancestor, 1024)).toBe(true);
    residency.markReady(ancestor, 0);

    // Target 2 levels deeper: (z=6, x=21, y=27) -> inside (4, 5, 6): dx = 21 - 20 = 1, dy = 27 - 24 = 3, count = 4.
    const hit = resolveImageryAncestor({ z: 6, x: 21, y: 27 }, 8, (z, x, y) => residency.recordByCoords(z, x, y));
    expect(hit).not.toBeNull();
    expect(hit?.record).toBe(ancestor);
    expect(hit?.uvOffset).toEqual([0.25, 0.75]);
    expect(hit?.uvScale).toBe(0.25);

    // Overzoom beyond maxDataZoom (z=10 -> clamped to 8 -> walks to ready ancestor at z=4).
    const overzoomHit = resolveImageryAncestor({ z: 10, x: 5 * 64 + 16, y: 6 * 64 + 32 }, 8, (z, x, y) =>
      residency.recordByCoords(z, x, y),
    );
    expect(overzoomHit?.record).toBe(ancestor);
    expect(overzoomHit?.uvOffset).toEqual([0.25, 0.5]);
    expect(overzoomHit?.uvScale).toBe(1 / 64);

    // Uncovered branch returns null.
    const miss = resolveImageryAncestor({ z: 4, x: 0, y: 0 }, 8, (z, x, y) => residency.recordByCoords(z, x, y));
    expect(miss).toBeNull();
  });

  it("reuses scratch buffers in gridUniform and invertMatrix4 without reallocating", () => {
    const geom = computeCameraGeometry(
      { centerX: 34133, centerY: 34133, zoom: 5, pitchDeg: 40, bearingDeg: 15 },
      { widthPx: 1600, heightPx: 900 },
    );
    const vp = originRelativeViewProjection(geom, vec3(34133, 34133, 0));
    const invScratch = new Float64Array(16);
    const outScratch = new Float32Array(GRID_UNIFORM_FLOATS);

    const invReturned = invertMatrix4(vp, invScratch);
    expect(invReturned).toBe(invScratch);

    const outReturned = gridUniform(vp, 34133, 34133, 1.25, outScratch, invScratch);
    expect(outReturned).toBe(outScratch);
    expect(outReturned[19]).toBe(1.25);
  });

  it("initializes all four Phase A layers cleanly with default VRAM budgets against the real class registry", async () => {
    const rig = createSpyGpu();
    const { scheduler } = createFakeScheduler();
    const { ctx } = createTestContext(rig, scheduler);

    // Use production defaults (no vramBudgetMb override: 512 MiB imagery, 128 MiB dem).
    const imagery = createImageryLayer({ tileFormat: "webp", assetVersion: 1 });
    const terrain = createTerrainLayer({ assetVersion: 1, imagery: imagery.atlas });
    const grid = createGridLayer();
    const loadingChunks = createLoadingChunksLayer({ sources: [imagery.chunks, terrain.chunks] });

    await expect(imagery.init(ctx)).resolves.toBeUndefined();
    await expect(terrain.init(ctx)).resolves.toBeUndefined();
    await expect(grid.init(ctx)).resolves.toBeUndefined();
    await expect(loadingChunks.init(ctx)).resolves.toBeUndefined();

    const byClass = ctx.registry.bytesByClass();
    // 127 DEM slots (127 MiB) + 4 B terrain/no-imagery fits strictly inside the 128 MiB dem class budget.
    expect(byClass.dem).toBe(127 * 512 * 512 * 4 + 4);
    expect(byClass.dem).toBeLessThanOrEqual(DEFAULT_VRAM_BUDGET_MB.dem * 1024 * 1024);
    expect(byClass.imagery).toBeLessThanOrEqual(DEFAULT_VRAM_BUDGET_MB.imagery * 1024 * 1024);
    expect(byClass["instance-buffer"]).toBeLessThanOrEqual(DEFAULT_VRAM_BUDGET_MB["instance-buffer"] * 1024 * 1024);

    // Every resource stays registered (none evicted during init).
    expect(ctx.registry.get("imagery/atlas")).toBeDefined();
    expect(ctx.registry.get("terrain/dem")).toBeDefined();
    expect(ctx.registry.get("terrain/no-imagery")).toBeDefined();

    loadingChunks.dispose();
    grid.dispose();
    terrain.dispose();
    imagery.dispose();
  });
});
