import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCamera } from "../camera/index.js";
import type { FrameInfo, LayerPassContext } from "../core/layer.js";
import type { Logger } from "../core/logger.js";
import { createRegistry } from "../resources/registry.js";
import { DEFAULT_VRAM_BUDGET_MB } from "../resources/vram-lru.js";
import {
  PICK_ID_FORMAT,
  PICK_ID_TEXTURE_ID,
  PICK_STAGING_BUFFER_ID,
  PICK_STAGING_BYTES,
  createGpuPickService,
} from "./pick-service.js";
import { createPickTable } from "./pick-table.js";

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
  GPUMapMode: {
    READ: 0x0001,
    WRITE: 0x0002,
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
 * Creates a fake GPU device and command encoder harness for testing {@link createGpuPickService}.
 *
 * @param readbackId - Mutable holder for the simulated `uint32` pick ID returned by the staging buffer.
 * @param readbackId.current - Current simulated `uint32` pick ID.
 * @returns Fake device, command encoder, and spies.
 */
function createFakePickGpu(readbackId: { current: number }) {
  const createdTextures: GPUTextureDescriptor[] = [];
  const createdBuffers: GPUBufferDescriptor[] = [];
  const copyCalls: {
    readonly source: GPUTexelCopyTextureInfo;
    readonly destination: GPUTexelCopyBufferInfo;
    readonly copySize: GPUExtent3DStrict;
  }[] = [];
  const renderPassDescriptors: GPURenderPassDescriptor[] = [];
  let resolveMap: (() => void) | undefined;

  const stagingUnmap = vi.fn();
  const stagingDestroy = vi.fn();
  const mapAsync = vi.fn(() => {
    return new Promise<void>((resolve) => {
      resolveMap = resolve;
    });
  });

  const device = {
    createTexture: vi.fn((desc: GPUTextureDescriptor) => {
      createdTextures.push(desc);
      return {
        label: desc.label,
        destroy: vi.fn(),
        createView: vi.fn(() => ({}) as unknown as GPUTextureView),
      } as unknown as GPUTexture;
    }),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
      createdBuffers.push(desc);
      return {
        label: desc.label,
        destroy: stagingDestroy,
        mapAsync,
        getMappedRange: vi.fn(() => {
          const buf = new ArrayBuffer(4);
          new Uint32Array(buf)[0] = readbackId.current;
          return buf;
        }),
        unmap: stagingUnmap,
      } as unknown as GPUBuffer;
    }),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
  } as unknown as GPUDevice;

  const encoder = {
    beginRenderPass: vi.fn((desc: GPURenderPassDescriptor) => {
      renderPassDescriptors.push(desc);
      return { end: vi.fn() } as unknown as GPURenderPassEncoder;
    }),
    copyTextureToBuffer: vi.fn(
      (source: GPUTexelCopyTextureInfo, destination: GPUTexelCopyBufferInfo, copySize: GPUExtent3DStrict) => {
        copyCalls.push({ source, destination, copySize });
      },
    ),
  } as unknown as GPUCommandEncoder;

  const flushMap = async (): Promise<void> => {
    const fn = resolveMap;
    resolveMap = undefined;
    fn?.();
    await Promise.resolve();
    await Promise.resolve();
  };

  return {
    device,
    encoder,
    createdTextures,
    createdBuffers,
    copyCalls,
    renderPassDescriptors,
    mapAsync,
    stagingUnmap,
    stagingDestroy,
    flushMap,
  };
}

/**
 * Builds a minimal {@link FrameInfo} centred on `(12000, 24000)`.
 *
 * @param width - Viewport width in pixels.
 * @param height - Viewport height in pixels.
 * @returns Frame info.
 */
function makeFrame(width = 800, height = 600): FrameInfo {
  const camera = createCamera({
    viewport: { widthPx: width, heightPx: height },
    initial: { centerX: 12000, centerY: 24000, zoom: 5, bearingDeg: 0, pitchDeg: 0 },
    now: () => 0,
    durationSec: (ms) => ms / 1000,
    wake: () => undefined,
  });
  return {
    index: 1,
    timeSeconds: 1,
    deltaSeconds: 0.016,
    viewportWidth: width,
    viewportHeight: height,
    camera,
    reducedMotion: false,
  };
}

describe("picking/pick-table (pure)", () => {
  it("reserves 0 for empty/background and allocates monotonic uint32 IDs", () => {
    const table = createPickTable();
    expect(table.size).toBe(0);
    expect(table.lookup(0)).toBeNull();
    expect(table.lookup(1)).toBeNull();

    const id1 = table.register("terrain", 0);
    const id2 = table.register("buildings", 4242);
    const id3 = table.register("icons", 7);

    expect(id1).toBe(1);
    expect(id2).toBe(2);
    expect(id3).toBe(3);
    expect(table.size).toBe(3);

    expect(table.lookup(0)).toBeNull();
    expect(table.lookup(1)).toEqual({ layerId: "terrain", featureId: 0 });
    expect(table.lookup(2)).toEqual({ layerId: "buildings", featureId: 4242 });
    expect(table.lookup(3)).toEqual({ layerId: "icons", featureId: 7 });
    expect(table.lookup(4)).toBeNull();
    expect(table.lookup(-1)).toBeNull();
    expect(table.lookup(1.5)).toBeNull();

    table.reset();
    expect(table.size).toBe(0);
    expect(table.lookup(1)).toBeNull();
  });

  it("validates layerId and featureId", () => {
    const table = createPickTable();
    expect(() => table.register("", 1)).toThrow(RangeError);
    expect(() => table.register("icons", Number.NaN)).toThrow(RangeError);
  });
});

describe("picking/pick-service (GPU adapter)", () => {
  beforeAll(() => {
    const target = globalThis as Record<string, unknown>;
    for (const [key, value] of Object.entries(WEBGPU_CONSTANTS)) {
      savedGlobals.set(key, target[key]);
      target[key] = value;
    }
  });

  afterAll(() => {
    const target = globalThis as Record<string, unknown>;
    for (const [key, value] of savedGlobals) {
      if (value === undefined) {
        Reflect.deleteProperty(target, key);
      } else {
        target[key] = value;
      }
    }
    savedGlobals.clear();
  });

  it("has zero GPU overhead on normal frames when no pick is pending", () => {
    const readback = { current: 0 };
    const gpuRig = createFakePickGpu(readback);
    const logger = createSilentLogger();
    const registry = createRegistry({ budgetsMb: DEFAULT_VRAM_BUDGET_MB, logger, onEvict: () => undefined });
    const wake = vi.fn();

    const service = createGpuPickService({
      gpu: () => gpuRig.device,
      registry,
      wake,
      logger,
    });

    expect(service.hasPending).toBe(false);
    expect(service.canEncode()).toBe(false);

    const encoded = service.encode(gpuRig.encoder, makeFrame(), {} as GPUTextureView, vi.fn());
    expect(encoded).toBe(false);
    expect(gpuRig.createdTextures).toHaveLength(0);
    expect(gpuRig.createdBuffers).toHaveLength(0);
    expect(gpuRig.renderPassDescriptors).toHaveLength(0);
    service.dispose();
  });

  it("renders picking pass, copies 1 pixel with bytesPerRow=256, and resolves via non-blocking mapAsync", async () => {
    const readback = { current: 2 };
    const gpuRig = createFakePickGpu(readback);
    const logger = createSilentLogger();
    const registry = createRegistry({ budgetsMb: DEFAULT_VRAM_BUDGET_MB, logger, onEvict: () => undefined });
    const wake = vi.fn();

    const service = createGpuPickService({
      gpu: () => gpuRig.device,
      registry,
      wake,
      logger,
    });

    const pickPromise = service.pick(400, 300);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(service.canEncode()).toBe(true);

    const frame = makeFrame(800, 600);
    let capturedPass: LayerPassContext | undefined;
    const encoded = service.encode(gpuRig.encoder, frame, {} as GPUTextureView, (pass) => {
      capturedPass = pass;
      pass.pick?.register("terrain", 0);
      pass.pick?.register("icons", 99);
    });

    expect(encoded).toBe(true);
    expect(capturedPass?.phase).toBe("picking");
    expect(capturedPass?.colorFormat).toBe(PICK_ID_FORMAT);
    expect(gpuRig.createdTextures[0]?.format).toBe("r32uint");
    expect(gpuRig.createdBuffers[0]?.size).toBe(PICK_STAGING_BYTES);
    expect(registry.get(PICK_ID_TEXTURE_ID)?.class).toBe("id-buffer");
    expect(registry.get(PICK_STAGING_BUFFER_ID)?.class).toBe("id-buffer");
    expect(gpuRig.copyCalls).toHaveLength(1);
    expect(gpuRig.copyCalls[0]?.destination.bytesPerRow).toBe(256);
    expect(gpuRig.copyCalls[0]?.source.origin).toEqual({ x: 400, y: 300, z: 0 });

    // Submit triggers non-blocking mapAsync.
    service.onSubmitted();
    expect(gpuRig.mapAsync).toHaveBeenCalledTimes(1);
    expect(service.canEncode()).toBe(false);

    await gpuRig.flushMap();
    const result = await pickPromise;
    expect(result).not.toBeNull();
    expect(result?.layerId).toBe("icons");
    expect(result?.featureId).toBe(99);
    expect(result?.worldX).toBeCloseTo(12000, 0);
    expect(result?.worldY).toBeCloseTo(24000, 0);
    expect(gpuRig.stagingUnmap).toHaveBeenCalledTimes(1);

    service.dispose();
    expect(registry.get(PICK_ID_TEXTURE_ID)).toBeUndefined();
    expect(registry.get(PICK_STAGING_BUFFER_ID)).toBeUndefined();
  });

  it("resolves null for background pixel (id = 0), out-of-bounds coordinates, and on dispose()", async () => {
    const readback = { current: 0 };
    const gpuRig = createFakePickGpu(readback);
    const logger = createSilentLogger();
    const registry = createRegistry({ budgetsMb: DEFAULT_VRAM_BUDGET_MB, logger, onEvict: () => undefined });
    const service = createGpuPickService({
      gpu: () => gpuRig.device,
      registry,
      wake: vi.fn(),
      logger,
    });

    // Negative coordinate resolves null immediately.
    expect(await service.pick(-5, 10)).toBeNull();

    // Out-of-bounds coordinate drops without GPU pass.
    const oob = service.pick(9999, 9999);
    expect(service.encode(gpuRig.encoder, makeFrame(800, 600), {} as GPUTextureView, vi.fn())).toBe(false);
    expect(await oob).toBeNull();

    // Background pixel 0 resolves null.
    const bgPick = service.pick(10, 10);
    expect(service.encode(gpuRig.encoder, makeFrame(800, 600), {} as GPUTextureView, vi.fn())).toBe(true);
    service.onSubmitted();
    await gpuRig.flushMap();
    expect(await bgPick).toBeNull();

    // Pending pick resolves null on dispose().
    const pendingOnDispose = service.pick(20, 20);
    service.dispose();
    expect(await pendingOnDispose).toBeNull();
  });
});
