import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MapFrameTable,
  TILE_YD,
  createEngine,
  createRouteLayer,
  enginePlaneToClient,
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
 * @returns Resolves after eight microtask turns.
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

describe("route layer visibility contract", () => {
  it("runs neither update nor encode while hidden via setLayerVisible(false) and resumes when shown", async () => {
    const rafCallbacks: ((ts: number) => void)[] = [];
    stubGlobal("requestAnimationFrame", (cb: (ts: number) => void) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    stubGlobal("cancelAnimationFrame", vi.fn());
    stubGlobal("devicePixelRatio", 1);

    /** Fake decode worker for engine composition. */
    class FakeWorker {
      /** No-op listener registration. */
      addEventListener(): void {
        // No-op.
      }
      /** No-op listener removal. */
      removeEventListener(): void {
        // No-op.
      }
      /** No-op message dispatch. */
      postMessage(): void {
        // No-op.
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
    const draw = vi.fn();
    const dispatchWorkgroups = vi.fn();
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
      createComputePipeline: vi.fn(() => ({})),
      createBindGroup: vi.fn(() => ({})),
      createCommandEncoder: vi.fn(() => ({
        beginRenderPass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          setVertexBuffer: vi.fn(),
          setIndexBuffer: vi.fn(),
          drawIndexed: vi.fn(),
          draw,
          end: vi.fn(),
        })),
        beginComputePass: vi.fn(() => ({
          setPipeline: vi.fn(),
          setBindGroup: vi.fn(),
          dispatchWorkgroups,
          end: vi.fn(),
        })),
        copyBufferToBuffer: vi.fn(),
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
        camera: { centerX: 10 * TILE_YD + 25, centerY: 10 * TILE_YD + 10, zoom: 8, pitchDeg: 35 },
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
      originX: 10 * TILE_YD,
      originY: 10 * TILE_YD,
      generation: 1,
    };

    const frames = new MapFrameTable([
      {
        mapId: 0,
        worldX: 10,
        worldY: 10,
        footprint: { minX: 0, maxX: 4, minY: 0, maxY: 4 },
        displayBaselineZ: 0,
      },
    ]);
    const p0 = enginePlaneToClient(frames, 10 * TILE_YD + 10, 10 * TILE_YD + 10);
    const p1 = enginePlaneToClient(frames, 10 * TILE_YD + 40, 10 * TILE_YD + 10);
    if (p0 === null || p1 === null) {
      throw new Error("expected synthetic route endpoints inside map frame");
    }

    const layer = createRouteLayer({
      terrain,
      tilesBaseUrl: "/tiles",
    });
    layer.setMapFrames(frames);
    layer.setRoute({
      legs: [
        {
          mode: "flight",
          geometry: "path",
          pieces: [{ mapId: 0, points: new Float64Array([p0.x, p0.y, 15, p1.x, p1.y, 15]) }],
          highlightRanges: [],
        },
      ],
      stops: [],
    });

    engine.addLayer(layer);
    await flushMicrotasks();

    // Drive initial visible frames so uploads drain and the route computes and renders once.
    let ts = 16;
    for (let step = 0; step < 3 && rafCallbacks.length > 0; step += 1) {
      const cb = rafCallbacks.shift();
      cb?.(ts);
      ts += 16;
    }
    expect(dispatchWorkgroups).toHaveBeenCalled();
    expect(draw).toHaveBeenCalled();
    expect(submit).toHaveBeenCalled();

    // Hide the route layer and mutate camera + hover so update/encode would write, compute, and draw if invoked.
    engine.setLayerVisible(layer.id, false);
    engine.camera.setState({ centerX: 10 * TILE_YD + 30, centerY: 10 * TILE_YD + 15, zoom: 8, pitchDeg: 45 });
    layer.setHoveredLeg(0);

    writeBuffer.mockClear();
    writeTexture.mockClear();
    draw.mockClear();
    dispatchWorkgroups.mockClear();
    submit.mockClear();

    engine.requestFrame();
    for (let step = 0; step < 3 && rafCallbacks.length > 0; step += 1) {
      const cb = rafCallbacks.shift();
      cb?.(ts);
      ts += 16;
    }

    expect(writeBuffer).not.toHaveBeenCalled();
    expect(writeTexture).not.toHaveBeenCalled();
    expect(dispatchWorkgroups).not.toHaveBeenCalled();
    expect(draw).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();

    // Show the route layer again: update and encode must resume.
    engine.setLayerVisible(layer.id, true);
    const nextCb = rafCallbacks.shift();
    expect(nextCb).toBeDefined();
    nextCb?.(ts);

    expect(events.filter((e) => (e as { type: string }).type === "error")).toEqual([]);
    expect(writeBuffer).toHaveBeenCalled();
    expect(dispatchWorkgroups).toHaveBeenCalled();
    expect(draw).toHaveBeenCalled();
    expect(submit).toHaveBeenCalled();

    engine.dispose();
  });
});
