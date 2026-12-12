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
import { createLabelsLayer } from "./layer.js";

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

  const device = {
    createTexture: vi.fn(() => ({ destroy: vi.fn(), createView: vi.fn(() => ({})) }) as unknown as GPUTexture),
    createBuffer: vi.fn(() => ({ destroy: vi.fn() }) as unknown as GPUBuffer),
    createSampler: vi.fn(() => ({}) as unknown as GPUSampler),
    createBindGroupLayout: vi.fn(() => ({}) as unknown as GPUBindGroupLayout),
    createPipelineLayout: vi.fn(() => ({}) as unknown as GPUPipelineLayout),
    createShaderModule: vi.fn(() => ({}) as unknown as GPUShaderModule),
    createRenderPipeline: vi.fn(() => ({}) as unknown as GPURenderPipeline),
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
    uploads: createUploadQueue(() => undefined),
    tiles: createTilePlanner(),
    budgets: resolveFrameBudgets(),
    logger,
    stats: {
      markMilestone: vi.fn(),
      addWarning: vi.fn(),
      setCounter: () => undefined,
    },
    assetUrl: (path: string, version: number) => `/${path}?v=${String(version)}`,
    requestFrame,
  };

  return { ctx, registry, writeBuffer, writeTexture, requests, requestFrame };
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

describe("layers/labels/layer contract", () => {
  it("reserves VRAM in glyph-atlas, writes procedural MSDF fallback immediately, and draws one batch in transparent pass", async () => {
    const { ctx, registry, writeBuffer, writeTexture, requests } = createTestContext();
    const layer = createLabelsLayer();

    await layer.init(ctx);
    expect(registry.bytesByClass()["glyph-atlas"]).toBeGreaterThan(0);
    expect(registry.bytesByClass()["glyph-atlas"]).toBeLessThanOrEqual(
      DEFAULT_VRAM_BUDGET_MB["glyph-atlas"] * 1024 * 1024,
    );
    expect(writeTexture).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);

    // Simulate 204 (null payload) from `/tiles/ui/glyphs/metrics.json`.
    requests[0]?.onResult({ ok: true, payload: null, durationMs: 1 });

    const camera = createCamera({
      viewport: { widthPx: 1280, heightPx: 720 },
      initial: { centerX: 500, centerY: 500, zoom: 5 },
      now: () => 0,
      durationSec: (ms) => ms / 1000,
      wake: () => undefined,
    });
    layer.setLabels([{ id: "city", text: "Ventormenta", x: 500, y: 500, priority: 100 }]);

    const frame: FrameInfo = {
      index: 1,
      timeSeconds: 1,
      deltaSeconds: 0.016,
      viewportWidth: 1280,
      viewportHeight: 720,
      camera,
      reducedMotion: false,
    };

    const budgetView = { uploadBytesRemaining: 1_000_000, cpuMsRemaining: 4, pendingUploads: 0 };
    const activity = layer.update(frame, budgetView);
    expect(activity).toEqual({ needsFrame: false, activeAnimation: false });
    expect(writeBuffer).toHaveBeenCalledTimes(2);

    // Stationary frame performs zero buffer writes.
    writeBuffer.mockClear();
    layer.update({ ...frame, index: 2 }, budgetView);
    expect(writeBuffer).not.toHaveBeenCalled();

    const opaque = makePass("opaque");
    layer.encode(opaque.pass, frame);
    expect(opaque.draw).not.toHaveBeenCalled();

    const transparent = makePass("transparent");
    layer.encode(transparent.pass, frame);
    // One draw call for the entire batch of 11 glyphs in "Ventormenta".
    expect(transparent.draw).toHaveBeenCalledTimes(1);
    expect(transparent.draw).toHaveBeenCalledWith(6, 11);

    layer.dispose();
    expect(registry.bytesByClass()["glyph-atlas"]).toBe(0);
    expect(registry.bytesByClass()["instance-buffer"]).toBe(0);
  });

  it("strips ?v= from glyph metrics and texture scheduler URLs to avoid duplicate query params", async () => {
    const { ctx, requests } = createTestContext();
    const layer = createLabelsLayer({ assetVersion: 77 });
    await layer.init(ctx);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.job.url).toBe("/tiles/ui/glyphs/metrics.json");
    expect(requests[0]?.job.url).not.toContain("v=");

    requests[0]?.onResult({
      ok: true,
      payload: {
        version: 1,
        fontFamily: "Test",
        atlas: { width: 64, height: 64, distanceRange: 4, size: 32 },
        metrics: { lineHeight: 1.2, ascender: 0.9, descender: -0.2 },
        glyphs: [{ codepoint: 65, char: "A", advance: 0.6 }],
      },
      durationMs: 1,
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.job.url).toBe("/tiles/ui/glyphs/glyphs.png");
    expect(requests[1]?.job.url).not.toContain("v=");

    layer.dispose();
  });
});
