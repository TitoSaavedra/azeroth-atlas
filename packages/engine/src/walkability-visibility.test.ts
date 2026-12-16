import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MapFrameTable,
  TILE_YD,
  createEngine,
  createWalkabilityLayer,
  type GpuDeviceHandle,
  type TerrainSurfaceSource,
} from "./index.js";

/** Standard WebGPU bitflag constants installed on `globalThis` for Node unit tests. */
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
const restoredAfterEach: (() => void)[] = [];

/**
 * Temporarily replaces a property on `globalThis` for the duration of one test.
 *
 * @param key - Global property name.
 * @param value - Replacement value.
 */
function stubGlobal(key: string, value: unknown): void {
  const prev = (globalThis as Record<string, unknown>)[key];
  (globalThis as Record<string, unknown>)[key] = value;
  restoredAfterEach.push(() => {
    if (prev === undefined) {
      Reflect.deleteProperty(globalThis, key);
    } else {
      (globalThis as Record<string, unknown>)[key] = prev;
    }
  });
}

/**
 * Flushes pending microtasks so async layer `init` settles before driving frames.
 *
 * @returns Resolves after two microtask turns.
 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

beforeAll(() => {
  for (const [key, value] of Object.entries(WEBGPU_CONSTANTS)) {
    savedGlobals.set(key, (globalThis as Record<string, unknown>)[key]);
    (globalThis as Record<string, unknown>)[key] = value;
  }
});

afterEach(() => {
  while (restoredAfterEach.length > 0) {
    const undo = restoredAfterEach.pop();
    undo?.();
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

describe("walkability layer visibility contract", () => {
  it("runs neither update nor encode while hidden and resumes both when shown", async () => {
    const rafCallbacks: ((ts: number) => void)[] = [];
    stubGlobal("requestAnimationFrame", (cb: (ts: number) => void) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    stubGlobal("cancelAnimationFrame", vi.fn());
    stubGlobal("devicePixelRatio", 1);

    const workerMessages: unknown[] = [];
    /** Fake decode worker that records every scheduler dispatch. */
    class FakeWorker {
      /** No-op listener registration. */
      addEventListener(): void {
        // No-op.
      }
      /** No-op listener removal. */
      removeEventListener(): void {
        // No-op.
      }
      /**
       * Records posted decode jobs.
       *
       * @param message - Posted payload.
       */
      postMessage(message: unknown): void {
        workerMessages.push(message);
      }
      /** No-op termination. */
      terminate(): void {
        // No-op.
      }
    }
    stubGlobal("Worker", FakeWorker);

    /** Minimal ResizeObserver stub. */
    class FakeResizeObserver {
      /** No-op observe. */
      observe(): void {
        // No-op.
      }
      /** No-op unobserve. */
      unobserve(): void {
        // No-op.
      }
      /** No-op disconnect. */
      disconnect(): void {
        // No-op.
      }
    }
    stubGlobal("ResizeObserver", FakeResizeObserver);

    const writeBuffer = vi.fn();
    const writeTexture = vi.fn();
    const drawIndexed = vi.fn();
    const draw = vi.fn();
    const submit = vi.fn();

    const canvas = {
      width: 1280,
      height: 720,
      clientWidth: 1280,
      clientHeight: 720,
      getContext: vi.fn(() => ({
        configure: vi.fn(),
        getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) })),
      })),
    } as unknown as HTMLCanvasElement;

    const gpu = {
      createTexture: vi.fn(() => ({
        destroy: vi.fn(),
        createView: vi.fn(() => ({})),
      })),
      createBuffer: vi.fn(() => ({
        destroy: vi.fn(),
        mapAsync: vi.fn(() => Promise.resolve()),
        getMappedRange: vi.fn(() => new ArrayBuffer(256)),
        unmap: vi.fn(),
      })),
      createSampler: vi.fn(() => ({})),
      createBindGroupLayout: vi.fn(() => ({})),
      createPipelineLayout: vi.fn(() => ({})),
      createShaderModule: vi.fn(() => ({})),
      createRenderPipeline: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setVertexBuffer: vi.fn(),
          setIndexBuffer: vi.fn(),
          drawIndexed,
          draw,
          end: vi.fn(),
        })),
        beginComputePass: vi.fn(() => ({ end: vi.fn() })),
        copyBufferToTexture: vi.fn(),
        copyTextureToBuffer: vi.fn(),
        finish: vi.fn(() => ({})),
      })),
      pushErrorScope: vi.fn(),
      popErrorScope: vi.fn(() => Promise.resolve(null)),
      lost: new Promise<never>(() => undefined),
      destroy: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      queue: { writeBuffer, writeTexture, submit },
    } as unknown as GPUDevice;

    const deviceHandle: GpuDeviceHandle = {
      gpu,
      canvasFormat: "bgra8unorm",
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
      reacquire: () => Promise.reject(new Error("unused")),
    };

    const events: unknown[] = [];
    const engine = await createEngine(
      {
        canvas,
        assets: { baseUrl: "/tiles", version: 1 },
        camera: { centerX: 10.5 * TILE_YD, centerY: 10.5 * TILE_YD, zoom: 7 },
        events: (event) => {
          events.push(event);
        },
        logSink: { write: () => undefined },
      },
      deviceHandle,
    );

    const terrain: TerrainSurfaceSource = {
      frameBuffer: { destroy: vi.fn() } as unknown as GPUBuffer,
      recordOffsetBytes: 256,
      batches: [{ firstRecord: 0, count: 1, quads: 32 }],
      dem: { view: {} as unknown as GPUTextureView, sampler: {} as unknown as GPUSampler },
      originX: 10.5 * TILE_YD,
      originY: 10.5 * TILE_YD,
      generation: 1,
    };

    const layer = createWalkabilityLayer({
      terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(
      new MapFrameTable([
        {
          mapId: 0,
          worldX: 10,
          worldY: 10,
          footprint: { minX: 0, maxX: 1, minY: 0, maxY: 1 },
          displayBaselineZ: 0,
        },
      ]),
    );

    engine.addLayer(layer);
    engine.setLayerVisible(layer.id, false);
    await flushMicrotasks();

    // Clear one-time init writes so only per-frame activity is measured.
    writeBuffer.mockClear();
    writeTexture.mockClear();
    drawIndexed.mockClear();
    draw.mockClear();
    submit.mockClear();
    workerMessages.length = 0;

    // Drive frames while hidden: zero scheduler requests, zero GPU writes, zero draws, and no counter updates.
    engine.requestFrame();
    let ts = 16;
    for (let step = 0; step < 3 && rafCallbacks.length > 0; step += 1) {
      const cb = rafCallbacks.shift();
      cb?.(ts);
      ts += 16;
    }

    expect(workerMessages).toHaveLength(0);
    expect(writeBuffer).not.toHaveBeenCalled();
    expect(writeTexture).not.toHaveBeenCalled();
    expect(drawIndexed).not.toHaveBeenCalled();
    expect(draw).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(engine.stats().counters["walkability.resident"]).toBeUndefined();

    // Toggle visible: update and encode must now run.
    engine.setLayerVisible(layer.id, true);
    const nextCb = rafCallbacks.shift();
    expect(nextCb).toBeDefined();
    nextCb?.(ts);

    expect(events.filter((e) => (e as { type: string }).type === "error")).toEqual([]);
    expect(workerMessages.length).toBeGreaterThan(0);
    expect(writeBuffer).toHaveBeenCalled();
    expect(drawIndexed).toHaveBeenCalledTimes(1);
    expect(engine.stats().counters["walkability.resident"]).toBe(0);

    engine.dispose();
  });
});
