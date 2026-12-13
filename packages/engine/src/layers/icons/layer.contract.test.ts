import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveFrameBudgets } from "../../budget/frame-budgets.js";
import { createCamera } from "../../camera/index.js";
import { AnimationRegistry } from "../../clock/animation-registry.js";
import { EngineClock } from "../../clock/engine-clock.js";
import type { FrameInfo, LayerContext, LayerPassContext, PassPhase } from "../../core/layer.js";
import type { Logger } from "../../core/logger.js";
import type { BufferDescriptor, BufferPool, TextureDescriptor, TexturePool } from "../../core/resources.js";
import type { ScheduleRequest, Scheduler } from "../../core/scheduler.js";
import { createRegistry } from "../../resources/registry.js";
import { createUploadQueue } from "../../resources/upload-queue.js";
import { DEFAULT_VRAM_BUDGET_MB } from "../../resources/vram-lru.js";
import { createTilePlanner } from "../../tiles/index.js";
import { PICK_DEPTH_SOURCE } from "../../tiles/overlay-variants.js";
import { createIconsLayer } from "./layer.js";
import { HOVER_TWEEN_DURATION_MS, ICON_INSTANCE_BYTES } from "./planner.js";

/** Standard WebGPU bitflag constants for Node contract tests. */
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
 * Builds a fake {@link LayerContext} backed by a real {@link createRegistry} initialized with
 * {@link DEFAULT_VRAM_BUDGET_MB}.
 *
 * @returns Context and spies for assertions.
 */
function createTestContext() {
  const logger = createSilentLogger();
  const writeBuffer = vi.fn();
  const writeTexture = vi.fn();
  const requests: ScheduleRequest[] = [];
  const requestFrame = vi.fn();

  const gpuTextures = new Map<string, GPUTexture>();
  const gpuBuffers = new Map<string, GPUBuffer>();

  const createRenderPipeline = vi.fn<(desc: GPURenderPipelineDescriptor) => GPURenderPipeline>(
    () => ({}) as unknown as GPURenderPipeline,
  );
  const device = {
    createTexture: vi.fn(() => ({ destroy: vi.fn(), createView: vi.fn(() => ({})) }) as unknown as GPUTexture),
    createBuffer: vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer),
    createSampler: vi.fn(() => ({}) as unknown as GPUSampler),
    createBindGroupLayout: vi.fn(() => ({}) as unknown as GPUBindGroupLayout),
    createPipelineLayout: vi.fn(() => ({}) as unknown as GPUPipelineLayout),
    createShaderModule: vi.fn(() => ({}) as unknown as GPUShaderModule),
    createRenderPipeline,
    createBindGroup: vi.fn(() => ({}) as unknown as GPUBindGroup),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: { writeBuffer, writeTexture },
  } as unknown as GPUDevice;

  const textures: TexturePool = {
    allocate(desc: TextureDescriptor): GPUTexture {
      const existing = gpuTextures.get(desc.id);
      if (existing !== undefined) {
        return existing;
      }
      const tex = device.createTexture({
        size: { width: desc.width, height: desc.height, depthOrArrayLayers: desc.layers },
        format: desc.format,
        usage: 0,
      });
      gpuTextures.set(desc.id, tex);
      return tex;
    },
    writeSubresource: vi.fn(),
    isReady: (id: string) => gpuTextures.has(id),
    get: (id: string) => gpuTextures.get(id),
    release(id: string): void {
      gpuTextures.get(id)?.destroy();
      gpuTextures.delete(id);
    },
    discardAll(): void {
      for (const tex of gpuTextures.values()) {
        tex.destroy();
      }
      gpuTextures.clear();
    },
  };

  const buffers: BufferPool = {
    allocate(desc: BufferDescriptor): GPUBuffer {
      const existing = gpuBuffers.get(desc.id);
      if (existing !== undefined) {
        return existing;
      }
      const buf = device.createBuffer({ size: desc.size, usage: desc.usage });
      gpuBuffers.set(desc.id, buf);
      return buf;
    },
    write: vi.fn(),
    get: (id: string) => gpuBuffers.get(id),
    release(id: string): void {
      gpuBuffers.get(id)?.destroy();
      gpuBuffers.delete(id);
    },
    discardAll(): void {
      for (const buf of gpuBuffers.values()) {
        buf.destroy();
      }
      gpuBuffers.clear();
    },
  };

  const registry = createRegistry({
    logger,
    budgetsMb: DEFAULT_VRAM_BUDGET_MB,
    onEvict: (desc) => {
      if (desc.kind === "texture") {
        textures.release(desc.id);
      } else {
        buffers.release(desc.id);
      }
    },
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

  const clock = new EngineClock();
  const budgets = resolveFrameBudgets();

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
    clock,
    animations: new AnimationRegistry(),
    scheduler,
    registry,
    textures,
    buffers,
    uploads: createUploadQueue(() => undefined),
    tiles: createTilePlanner(),
    budgets,
    logger,
    stats: {
      markMilestone: vi.fn(),
      addWarning: vi.fn(),
      setCounter: () => undefined,
    },
    assetUrl: (path: string, version: number) => `/${path}?v=${String(version)}`,
    requestFrame,
  };

  return { ctx, registry, writeBuffer, writeTexture, createRenderPipeline, requests, requestFrame };
}

/**
 * Builds a minimal fake render pass context for a given phase.
 *
 * @param phase - Render phase name.
 * @returns Pass context and draw spy.
 */
function makePass(phase: PassPhase) {
  const draw = vi.fn();
  const renderPass =
    phase === "compute"
      ? null
      : ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setVertexBuffer: vi.fn(),
          draw,
        } as unknown as GPURenderPassEncoder);
  const pass: LayerPassContext = {
    phase,
    encoder: {} as GPUCommandEncoder,
    renderPass,
    computePass: null,
    colorFormat: "bgra8unorm",
    depthFormat: "depth32float",
  };
  return { pass, draw };
}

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

describe("layers/icons/layer contract", () => {
  it("reserves VRAM in icon-atlas, writes procedural fallback immediately, and survives 204 atlas index", async () => {
    const { ctx, registry, writeTexture, requests } = createTestContext();
    const layer = createIconsLayer();

    await layer.init(ctx);
    expect(registry.bytesByClass()["icon-atlas"]).toBeGreaterThan(0);
    expect(registry.bytesByClass()["icon-atlas"]).toBeLessThanOrEqual(
      DEFAULT_VRAM_BUDGET_MB["icon-atlas"] * 1024 * 1024,
    );
    expect(writeTexture).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);

    // Simulate 204 (null payload) from `/tiles/ui/icons/index.json`: layer stays ready on procedural fallback.
    requests[0]?.onResult({ ok: true, payload: null, durationMs: 2 });

    layer.setPins([
      { id: "p1", x: 100, y: 200, sprite: "vendor" },
      { id: "p2", x: 150, y: 220, sprite: "default" },
    ]);

    const camera = createCamera({
      viewport: { widthPx: 1280, heightPx: 720 },
      initial: {},
      now: () => 0,
      durationSec: (ms) => ms / 1000,
      wake: () => undefined,
    });
    const frame: FrameInfo = {
      index: 1,
      timeSeconds: 1,
      deltaSeconds: 0.016,
      viewportWidth: 1280,
      viewportHeight: 720,
      camera,
      reducedMotion: false,
    };
    const activity = layer.update(frame, { uploadBytesRemaining: 1_000_000, cpuMsRemaining: 4, pendingUploads: 0 });
    expect(activity).toEqual({ needsFrame: false, activeAnimation: false });

    const opaque = makePass("opaque");
    layer.encode(opaque.pass, frame);
    expect(opaque.draw).not.toHaveBeenCalled();

    const transparent = makePass("transparent");
    layer.encode(transparent.pass, frame);
    expect(transparent.draw).toHaveBeenCalledWith(6, 2);

    layer.dispose();
    expect(registry.bytesByClass()["icon-atlas"]).toBe(0);
    expect(registry.bytesByClass()["instance-buffer"]).toBe(0);
  });

  it("uploads only the dirty instance range on hover and freezes pulse under reducedMotion", async () => {
    const { ctx, writeBuffer } = createTestContext();
    const layer = createIconsLayer();
    await layer.init(ctx);

    layer.setPins([
      { id: "a", x: 0, y: 0, sprite: "default" },
      { id: "b", x: 10, y: 0, sprite: "default", pulse: true },
      { id: "c", x: 20, y: 0, sprite: "default" },
    ]);

    const camera = createCamera({
      viewport: { widthPx: 1280, heightPx: 720 },
      initial: {},
      now: () => 0,
      durationSec: (ms) => ms / 1000,
      wake: () => undefined,
    });
    const baseFrame: FrameInfo = {
      index: 1,
      timeSeconds: 1,
      deltaSeconds: 0.05,
      viewportWidth: 1280,
      viewportHeight: 720,
      camera,
      reducedMotion: false,
    };

    const budgetView = { uploadBytesRemaining: 1_000_000, cpuMsRemaining: 4, pendingUploads: 0 };
    const firstActivity = layer.update(baseFrame, budgetView);
    expect(firstActivity.activeAnimation).toBe(true);
    writeBuffer.mockClear();

    // Hover pin index 2: only 1 instance (64 bytes at offset 128) should be uploaded alongside uniform.
    layer.setHoveredPin("c");
    const tweenActivity = layer.update(
      { ...baseFrame, index: 2, deltaSeconds: HOVER_TWEEN_DURATION_MS / 2000 },
      budgetView,
    );
    expect(tweenActivity.needsFrame).toBe(true);
    expect(writeBuffer).toHaveBeenCalledTimes(2);
    expect(writeBuffer.mock.calls[1]?.[1]).toBe(2 * ICON_INSTANCE_BYTES);
    expect(writeBuffer.mock.calls[1]?.[4]).toBe(ICON_INSTANCE_BYTES);

    // Under reducedMotion, tween snaps immediately and GPU pulse animation is frozen.
    const reducedActivity = layer.update(
      { ...baseFrame, index: 3, deltaSeconds: 0.001, reducedMotion: true },
      budgetView,
    );
    expect(reducedActivity).toEqual({ needsFrame: false, activeAnimation: false });

    layer.dispose();
  });

  it("strips ?v= from atlas index and texture scheduler URLs to avoid duplicate query params", async () => {
    const { ctx, requests } = createTestContext();
    const layer = createIconsLayer({ assetVersion: 42 });
    await layer.init(ctx);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.job.url).toBe("/tiles/ui/icons/index.json");
    expect(requests[0]?.job.url).not.toContain("v=");

    requests[0]?.onResult({
      ok: true,
      payload: {
        version: 1,
        atlas: { width: 64, height: 64, file: "icons.ktx2" },
        sprites: { default: { x: 0, y: 0, w: 64, h: 64 } },
      },
      durationMs: 1,
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.job.url).toBe("/tiles/ui/icons/icons.ktx2");
    expect(requests[1]?.job.url).not.toContain("v=");

    layer.dispose();
  });

  it("configures the picking pipeline with depthWriteEnabled false and depthCompare always for 2.5D pin picking", async () => {
    const { ctx, createRenderPipeline } = createTestContext();
    const layer = createIconsLayer();
    await layer.init(ctx);

    layer.setPins([
      { id: "flight-sw", x: 500, y: 500, sprite: "default" },
      { id: "inn-goldshire", x: 520, y: 510, sprite: "default" },
    ]);

    const camera = createCamera({
      viewport: { widthPx: 1280, heightPx: 720 },
      initial: { centerX: 500, centerY: 500, zoom: 6, pitchDeg: 45 },
      now: () => 0,
      durationSec: (ms) => ms / 1000,
      wake: () => undefined,
    });
    const frame: FrameInfo = {
      index: 1,
      timeSeconds: 1,
      deltaSeconds: 0.016,
      viewportWidth: 1280,
      viewportHeight: 720,
      camera,
      reducedMotion: false,
    };

    layer.update(frame, { uploadBytesRemaining: 1_000_000, cpuMsRemaining: 4, pendingUploads: 0 });

    const registeredFeatures: number[] = [];
    const pickPass = makePass("picking");
    const passWithPick: LayerPassContext = {
      ...pickPass.pass,
      pick: {
        register: (_layerId: string, featureId: number) => {
          registeredFeatures.push(featureId);
          return registeredFeatures.length;
        },
        lookup: () => null,
        reset: () => undefined,
      },
    };

    layer.encode(passWithPick, frame);
    expect(pickPass.draw).toHaveBeenCalledWith(6, 2);
    expect(registeredFeatures).toHaveLength(2);
    expect(layer.pinIdForFeature(registeredFeatures[0] ?? -1)).toBe("flight-sw");
    expect(layer.pinIdForFeature(registeredFeatures[1] ?? -1)).toBe("inn-goldshire");

    const pickPipelineCall = createRenderPipeline.mock.calls.find((call) => call[0].label === "icons-pick-pipeline");
    expect(pickPipelineCall).toBeDefined();
    const pickDesc = pickPipelineCall?.[0];
    const isDepthColorVariant = PICK_DEPTH_SOURCE === "r32float";
    const expectedTargets = isDepthColorVariant
      ? [{ format: "r32uint" }, { format: "r32float" }]
      : [{ format: "r32uint" }];
    expect(pickDesc?.fragment?.targets).toEqual(expectedTargets);
    expect(pickDesc?.fragment?.entryPoint).toBe(isDepthColorVariant ? "fs_pick_depth" : "fs_pick");
    expect(pickDesc?.depthStencil).toEqual({
      format: "depth32float",
      depthWriteEnabled: false,
      depthCompare: "always",
    });

    layer.dispose();
  });
});
