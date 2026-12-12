import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CpuBudget } from "./budget/cpu-budget.js";
import { resolveFrameBudgets } from "./budget/frame-budgets.js";
import { UploadByteBudget } from "./budget/upload-budget.js";
import { EngineClock } from "./clock/engine-clock.js";
import type { FrameFacts } from "./clock/frame-demand.js";
import { createFrameLoop, MAX_PRESENT_INTERVAL_MS, type FrameHost } from "./clock/frame-loop.js";
import { createEngine, MAX_DEVICE_PIXEL_RATIO } from "./core/compose.js";
import type { GpuDeviceHandle } from "./core/device.js";
import type { FrameCounters, FrameSteps } from "./core/frame.js";
import type { FrameInfo, Layer, LayerActivity, LayerContext, LayerPassContext } from "./core/layer.js";
import type { Logger } from "./core/logger.js";
import type { TextureDescriptor } from "./core/resources.js";
import { createTexturePool } from "./resources/texture-pool.js";
import { createUploadQueue, PRIORITY_INSTANCE_MAX_BYTES, type CoalescableUploadJob } from "./resources/upload-queue.js";
import { FrameStatsAggregator } from "./stats/frame-stats.js";
import { RollingWindow } from "./stats/rolling-window.js";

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
  GPUShaderStage: {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  },
} as const;

/** Saved global values restored after the suite completes. */
const savedGlobals = new Map<string, unknown>();

/**
 * Creates a silent no-op logger satisfying {@link Logger}.
 *
 * @returns A silent logger instance.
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
 * Builds an unlimited test upload and CPU budget pair.
 *
 * @returns Budgets that allow every job to run.
 */
function createUnlimitedBudgets(): { readonly upload: UploadByteBudget; readonly cpu: CpuBudget } {
  const upload = new UploadByteBudget({ uploadBytesPerFrame: 1024 * 1024 * 1024 });
  const cpu = new CpuBudget({ budgets: { cpuMsPerFrame: 1000 }, now: () => 0 });
  upload.beginFrame();
  cpu.beginFrame();
  return { upload, cpu };
}

/**
 * Builds a minimal texture descriptor for {@link createTexturePool} tests.
 *
 * @param overrides - Fields overriding the default 512x512 RGBA8 2d-array descriptor.
 * @returns The texture descriptor.
 */
function textureDesc(overrides: Partial<TextureDescriptor> = {}): TextureDescriptor {
  return {
    kind: "texture",
    id: "imagery/atlas",
    class: "imagery",
    sourceUrl: "tiles/world",
    version: 1,
    bytes: 512 * 512 * 4 * 8,
    width: 512,
    height: 512,
    layers: 8,
    mipLevelCount: 1,
    format: "rgba8unorm",
    ...overrides,
  };
}

/** Captured `copyBufferToTexture` invocation for assertions. */
interface RecordedCopy {
  /** Source buffer layout. */
  readonly source: GPUTexelCopyBufferInfo;
  /** Destination texture subresource. */
  readonly destination: GPUTexelCopyTextureInfo;
  /** Copy extent. */
  readonly copySize: GPUExtent3DDict;
}

/** Fake GPU device with full command-encoder and buffer tracking for texture-pool tests. */
interface EncoderGpuRig {
  /** Mock `GPUDevice`. */
  readonly device: GPUDevice;
  /** Every buffer descriptor created through `createBuffer`, with destroy/unmap spies. */
  readonly buffers: {
    readonly descriptor: GPUBufferDescriptor;
    readonly unmap: ReturnType<typeof vi.fn>;
    readonly destroy: ReturnType<typeof vi.fn>;
  }[];
  /** Every texture descriptor created through `createTexture`, with destroy spy. */
  readonly textures: {
    readonly descriptor: GPUTextureDescriptor;
    readonly destroy: ReturnType<typeof vi.fn>;
  }[];
  /** Recorded `copyBufferToTexture` calls. */
  readonly copies: RecordedCopy[];
  /** Spy for `device.createCommandEncoder`. */
  readonly createCommandEncoder: ReturnType<typeof vi.fn>;
  /** Spy for `device.queue.submit`. */
  readonly submit: ReturnType<typeof vi.fn>;
}

/**
 * Creates a fake GPU device supporting `createCommandEncoder` and `queue.submit`.
 *
 * @returns Fake device and spies.
 */
function createEncoderGpu(): EncoderGpuRig {
  const buffers: EncoderGpuRig["buffers"] = [];
  const textures: EncoderGpuRig["textures"] = [];
  const copies: RecordedCopy[] = [];
  const submit = vi.fn();

  const createCommandEncoder = vi.fn(() => ({
    copyBufferToTexture: vi.fn(
      (source: GPUTexelCopyBufferInfo, destination: GPUTexelCopyTextureInfo, copySize: GPUExtent3DDict) => {
        copies.push({ source, destination, copySize });
      },
    ),
    finish: vi.fn(() => ({}) as unknown as GPUCommandBuffer),
  }));

  const device = {
    createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => {
      const unmap = vi.fn();
      const destroy = vi.fn();
      buffers.push({ descriptor, unmap, destroy });
      return { unmap, destroy } as unknown as GPUBuffer;
    }),
    createTexture: vi.fn((descriptor: GPUTextureDescriptor) => {
      const destroy = vi.fn();
      textures.push({ descriptor, destroy });
      return { destroy, createView: vi.fn(() => ({})) } as unknown as GPUTexture;
    }),
    createCommandEncoder,
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
    queue: {
      submit,
      writeTexture: vi.fn(),
      writeBuffer: vi.fn(),
    },
  } as unknown as GPUDevice;

  return { device, buffers, textures, copies, createCommandEncoder, submit };
}

/**
 * Flushes pending microtasks so async `Layer.init` promises settle in tests.
 *
 * @returns Promise resolving after several microtask turns.
 */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

describe("WebGPU runtime-core optimizations", () => {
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

  describe("TexturePool.allocate() GPU zero-clear (P0-3)", () => {
    it("GPU-zero-clears all layers of a multi-layer rgba8unorm texture in one submit and marks it immediately ready", () => {
      const rig = createEncoderGpu();
      const uploads = createUploadQueue(() => undefined);
      const pool = createTexturePool({
        gpu: () => rig.device,
        uploads,
        logger: createSilentLogger(),
        maxWriteBytes: resolveFrameBudgets().maxWriteBytes,
      });

      const desc = textureDesc({ id: "imagery/atlas", layers: 16, width: 512, height: 512, format: "rgba8unorm" });
      pool.allocate(desc);

      // Keeps RENDER_ATTACHMENT on rgba8unorm (WebP copyExternalImageToTexture contract).
      const usage = rig.textures[0]?.descriptor.usage ?? 0;
      expect(usage & WEBGPU_CONSTANTS.GPUTextureUsage.RENDER_ATTACHMENT).toBe(
        WEBGPU_CONSTANTS.GPUTextureUsage.RENDER_ATTACHMENT,
      );

      // Ready on Frame 1 with zero CPU upload queue jobs.
      expect(pool.isReady("imagery/atlas")).toBe(true);
      expect(uploads.pending).toBe(0);

      // Single command encoder + single queue.submit with one reusable 1-layer zero buffer.
      expect(rig.createCommandEncoder).toHaveBeenCalledTimes(1);
      expect(rig.submit).toHaveBeenCalledTimes(1);
      expect(rig.buffers).toHaveLength(1);
      expect(rig.buffers[0]?.descriptor.size).toBe(512 * 4 * 512);
      expect(rig.buffers[0]?.descriptor.usage).toBe(WEBGPU_CONSTANTS.GPUBufferUsage.COPY_SRC);
      expect(rig.buffers[0]?.descriptor.mappedAtCreation).toBe(true);
      expect(rig.buffers[0]?.unmap).toHaveBeenCalledTimes(1);

      // Copies every layer 0..15 with 256-byte aligned bytesPerRow.
      expect(rig.copies).toHaveLength(16);
      expect(rig.copies[0]?.source.bytesPerRow).toBe(2048);
      expect(rig.copies[0]?.source.rowsPerImage).toBe(512);
      expect(rig.copies[0]?.copySize).toEqual({ width: 512, height: 512, depthOrArrayLayers: 1 });
      expect(rig.copies[15]?.destination.origin).toEqual({ x: 0, y: 0, z: 15 });
    });

    it("aligns bytesPerRow to 256 bytes and block extents for compressed multi-layer textures, reusing zero buffer", () => {
      const rig = createEncoderGpu();
      const uploads = createUploadQueue(() => undefined);
      const pool = createTexturePool({
        gpu: () => rig.device,
        uploads,
        logger: createSilentLogger(),
        maxWriteBytes: resolveFrameBudgets().maxWriteBytes,
      });

      // First allocate a 512x512 rgba8unorm (1 MiB single-layer zero buffer).
      pool.allocate(textureDesc({ id: "dem/atlas", layers: 4, width: 512, height: 512, format: "rgba8unorm" }));
      expect(rig.buffers).toHaveLength(1);

      // Next allocate a smaller compressed texture (50x50 BC7 -> 13x13 blocks, raw row 208 -> padded 256 B, 2 mips).
      pool.allocate(
        textureDesc({
          id: "compressed/atlas",
          layers: 3,
          width: 50,
          height: 50,
          mipLevelCount: 2,
          format: "bc7-rgba-unorm",
        }),
      );

      // Reuses existing 1 MiB zero buffer without allocating a second buffer.
      expect(rig.buffers).toHaveLength(1);
      expect(pool.isReady("compressed/atlas")).toBe(true);
      expect(rig.submit).toHaveBeenCalledTimes(2);

      // Compressed texture must not request RENDER_ATTACHMENT.
      const compressedUsage = rig.textures[1]?.descriptor.usage ?? 0;
      expect(compressedUsage & WEBGPU_CONSTANTS.GPUTextureUsage.RENDER_ATTACHMENT).toBe(0);

      // 4 copies for dem/atlas + 3 layers * 2 mips = 6 copies for compressed/atlas.
      const compCopies = rig.copies.slice(4);
      expect(compCopies).toHaveLength(6);
      // Mip 0: 50x50 -> 13x13 blocks -> copySize 52x52, bytesPerRow padded from 208 to 256.
      expect(compCopies[0]?.source.bytesPerRow).toBe(256);
      expect(compCopies[0]?.source.rowsPerImage).toBe(13);
      expect(compCopies[0]?.copySize).toEqual({ width: 52, height: 52, depthOrArrayLayers: 1 });
      // Mip 1: 25x25 -> 7x7 blocks -> copySize 28x28, bytesPerRow padded from 112 to 256.
      expect(compCopies[3]?.destination.mipLevel).toBe(1);
      expect(compCopies[3]?.source.bytesPerRow).toBe(256);
      expect(compCopies[3]?.source.rowsPerImage).toBe(7);
      expect(compCopies[3]?.copySize).toEqual({ width: 28, height: 28, depthOrArrayLayers: 1 });

      // discardAll destroys the reusable zero buffer too.
      pool.discardAll();
      expect(rig.buffers[0]?.destroy).toHaveBeenCalledTimes(1);
    });

    it("leaves single-layer textures unready until written and handles mock devices without createCommandEncoder", () => {
      const uploads = createUploadQueue(() => undefined);
      const minimalDevice = {
        createTexture: vi.fn(() => ({ destroy: vi.fn(), createView: vi.fn(() => ({})) }) as unknown as GPUTexture),
        pushErrorScope: vi.fn(),
        popErrorScope: vi.fn(() => Promise.resolve(null)),
        queue: { writeTexture: vi.fn() },
      } as unknown as GPUDevice;

      const pool = createTexturePool({
        gpu: () => minimalDevice,
        uploads,
        logger: createSilentLogger(),
        maxWriteBytes: resolveFrameBudgets().maxWriteBytes,
      });

      pool.allocate(textureDesc({ id: "single", layers: 1, width: 1, height: 1 }));
      expect(pool.isReady("single")).toBe(false);

      // Multi-layer on mock GPU without createCommandEncoder succeeds gracefully and is immediately ready.
      pool.allocate(textureDesc({ id: "array", layers: 8, width: 512, height: 512 }));
      expect(pool.isReady("array")).toBe(true);
    });
  });

  describe("UploadQueue priority, coalescing, and O(1) head-index (P0-2)", () => {
    it("drains small (<= 64 KiB) instance-buffer writes ahead of queued texture uploads", () => {
      const queue = createUploadQueue(() => undefined);
      const order: string[] = [];

      for (let i = 0; i < 10; i += 1) {
        queue.enqueue({
          id: `imagery/${String(i)}`,
          class: "imagery",
          bytes: 256 * 1024,
          run: () => {
            order.push(`imagery/${String(i)}`);
          },
        });
      }
      queue.enqueue({
        id: "camera/uniform",
        class: "instance-buffer",
        bytes: 256,
        run: () => {
          order.push("camera/uniform");
        },
      });
      queue.enqueue({
        id: "imagery/frame",
        class: "instance-buffer",
        bytes: PRIORITY_INSTANCE_MAX_BYTES,
        run: () => {
          order.push("imagery/frame");
        },
      });

      const upload = new UploadByteBudget({ uploadBytesPerFrame: 256 * 1024, maxWriteBytes: 256 * 1024 });
      const cpu = new CpuBudget({ budgets: { cpuMsPerFrame: 100 }, now: () => 0 });
      upload.beginFrame();
      cpu.beginFrame();

      const result = queue.drain({ upload, cpu });
      // Both small instance-buffer writes run FIRST (not charged against byte budget), then 1 imagery tile (256 KiB).
      expect(order).toEqual(["camera/uniform", "imagery/frame", "imagery/0"]);
      expect(result.ran).toBe(3);
      expect(result.pending).toBe(9);
    });

    it("coalesces duplicate pending priority writes targeting the same (buffer, offset, byteLength)", () => {
      const queue = createUploadQueue(() => undefined);
      const executed: string[] = [];
      const bufA = { label: "bufA" };
      const bufB = { label: "bufB" };

      const push = (label: string, job: Omit<CoalescableUploadJob, "run">): void => {
        const entry: CoalescableUploadJob = {
          ...job,
          run: () => {
            executed.push(label);
          },
        };
        queue.enqueue(entry);
      };

      // Duplicate (bufA, 0, 256): second overwrites first.
      push("bufA-v1", { id: "frame", class: "instance-buffer", bytes: 256, buffer: bufA, offset: 0, byteLength: 256 });
      push("bufA-v2", { id: "frame", class: "instance-buffer", bytes: 256, buffer: bufA, offset: 0, byteLength: 256 });
      // Different offset on same buffer: kept.
      push("bufA-off", {
        id: "frame",
        class: "instance-buffer",
        bytes: 256,
        buffer: bufA,
        offset: 256,
        byteLength: 256,
      });
      // Different byteLength on same buffer+offset: kept.
      push("bufA-len", { id: "frame", class: "instance-buffer", bytes: 512, buffer: bufA, offset: 0, byteLength: 512 });
      // Different buffer object with same offset+byteLength: kept.
      push("bufB", { id: "frame", class: "instance-buffer", bytes: 256, buffer: bufB, offset: 0, byteLength: 256 });
      // Plain UploadJob without explicit buffer/offset coalesces by (id, 0, bytes).
      push("grid-v1", { id: "grid/uniform", class: "instance-buffer", bytes: 96 });
      push("grid-v2", { id: "grid/uniform", class: "instance-buffer", bytes: 96 });

      expect(queue.pending).toBe(5);
      expect(queue.pendingByClass()).toEqual({ "instance-buffer": 5 });

      const result = queue.drain(createUnlimitedBudgets());
      expect(result.ran).toBe(5);
      expect(result.pending).toBe(0);
      expect(executed).toEqual(["bufA-v2", "bufA-off", "bufA-len", "bufB", "grid-v2"]);
    });

    it("keeps > 64 KiB instance-buffer writes in the normal lane and handles head-index compaction & cancel", () => {
      const errors: string[] = [];
      const queue = createUploadQueue((job) => {
        errors.push(job.id);
      });
      const ran: string[] = [];

      // Exercise > COMPACT_THRESHOLD (64) drains to verify head compaction keeps FIFO order and pending counts exact.
      for (let i = 0; i < 150; i += 1) {
        queue.enqueue({
          id: `tile/${String(i)}`,
          class: "imagery",
          bytes: 128 * 1024,
          run: () => {
            ran.push(`tile/${String(i)}`);
          },
        });
      }
      // Large instance-buffer (> 64 KiB) goes after the 150 imagery jobs.
      queue.enqueue({
        id: "large-inst",
        class: "instance-buffer",
        bytes: PRIORITY_INSTANCE_MAX_BYTES + 4,
        run: () => {
          ran.push("large-inst");
        },
      });
      // Cancel odd tiles 141..149.
      const cancelled = queue.cancel((j) => j.id === "tile/149");
      expect(cancelled).toBe(1);
      expect(queue.pending).toBe(150);

      // Drain in 256 KiB chunks (2 tiles per frame).
      while (queue.pending > 0) {
        const upload = new UploadByteBudget({ uploadBytesPerFrame: 256 * 1024, maxWriteBytes: 256 * 1024 });
        const cpu = new CpuBudget({ budgets: { cpuMsPerFrame: 100 }, now: () => 0 });
        upload.beginFrame();
        cpu.beginFrame();
        queue.drain({ upload, cpu });
      }

      expect(errors).toEqual([]);
      expect(ran).toHaveLength(150);
      expect(ran[0]).toBe("tile/0");
      expect(ran[148]).toBe("tile/148");
      expect(ran[149]).toBe("large-inst");
    });
  });

  describe("compose.ts ResizeObserver, DPR cap, compute-pass skip, and counters (P1-1, P1-2, P2-1)", () => {
    const savedComposeGlobals = new Map<string, unknown>();

    afterEach(() => {
      const g = globalThis as Record<string, unknown>;
      for (const [key, value] of savedComposeGlobals) {
        if (value === undefined) {
          Reflect.deleteProperty(g, key);
        } else {
          g[key] = value;
        }
      }
      savedComposeGlobals.clear();
    });

    /**
     * Overrides a global property for the duration of a single test, restored in `afterEach`.
     *
     * @param key - Global property name.
     * @param value - Replacement value.
     */
    function stubGlobal(key: string, value: unknown): void {
      const g = globalThis as Record<string, unknown>;
      if (!savedComposeGlobals.has(key)) {
        savedComposeGlobals.set(key, g[key]);
      }
      g[key] = value;
    }

    it("avoids per-frame clientWidth/clientHeight reads, caps DPR at 2, skips empty compute pass, and aggregates counters", async () => {
      const rafCallbacks: ((ts: number) => void)[] = [];
      let nextRafId = 1;
      stubGlobal("requestAnimationFrame", (cb: (ts: number) => void) => {
        rafCallbacks.push(cb);
        const id = nextRafId;
        nextRafId += 1;
        return id;
      });
      stubGlobal("cancelAnimationFrame", vi.fn());
      stubGlobal("devicePixelRatio", 3);
      /** Minimal no-op Worker stub for engine composition tests in Node. */
      class FakeWorker {
        /** Registers a listener (no-op). */
        addEventListener(): void {
          // No-op fake worker.
        }
        /** Unregisters a listener (no-op). */
        removeEventListener(): void {
          // No-op fake worker.
        }
        /** Posts a message (no-op). */
        postMessage(): void {
          // No-op fake worker.
        }
        /** Terminates the worker (no-op). */
        terminate(): void {
          // No-op fake worker.
        }
      }
      stubGlobal("Worker", FakeWorker);

      let observerCallback: ResizeObserverCallback | undefined;
      const observeSpy = vi.fn();
      const disconnectSpy = vi.fn();
      /** Fake ResizeObserver capturing its callback and observe/disconnect calls. */
      class FakeResizeObserver {
        /**
         * Stores the observer callback for manual test triggers.
         *
         * @param cb - Resize callback supplied by the engine.
         */
        constructor(cb: ResizeObserverCallback) {
          observerCallback = cb;
        }
        /**
         * Records observed target elements.
         *
         * @param target - Observed DOM element.
         */
        observe(target: Element): void {
          observeSpy(target);
        }
        /** Unobserves a target (no-op). */
        unobserve(): void {
          // No-op.
        }
        /** Records observer disconnection on engine dispose. */
        disconnect(): void {
          disconnectSpy();
        }
      }
      stubGlobal("ResizeObserver", FakeResizeObserver);

      let clientWidthReads = 0;
      let clientHeightReads = 0;
      const canvas = {
        width: 0,
        height: 0,
        get clientWidth(): number {
          clientWidthReads += 1;
          return 800;
        },
        get clientHeight(): number {
          clientHeightReads += 1;
          return 600;
        },
        getContext: vi.fn(() => ({
          configure: vi.fn(),
          getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) })),
        })),
      } as unknown as HTMLCanvasElement;

      const beginComputePass = vi.fn(() => ({ end: vi.fn() }));
      const beginRenderPass = vi.fn(() => ({ end: vi.fn() }));
      const submit = vi.fn();
      const gpu = {
        createCommandEncoder: vi.fn(() => ({
          beginComputePass,
          beginRenderPass,
          finish: vi.fn(() => ({}) as unknown as GPUCommandBuffer),
        })),
        createTexture: vi.fn(() => ({ destroy: vi.fn(), createView: vi.fn(() => ({})) })),
        createBuffer: vi.fn(() => ({ destroy: vi.fn(), unmap: vi.fn() })),
        pushErrorScope: vi.fn(),
        popErrorScope: vi.fn(() => Promise.resolve(null)),
        destroy: vi.fn(),
        lost: new Promise<GPUDeviceLostInfo>(() => undefined),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        queue: { submit, writeBuffer: vi.fn(), writeTexture: vi.fn() },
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
        reacquire: () => Promise.resolve(deviceHandle),
      };

      const engine = await createEngine(
        {
          canvas,
          assets: { baseUrl: "http://localhost", version: 1 },
          logSink: { write: () => undefined },
        },
        deviceHandle,
      );

      // DPR 3 is clamped to MAX_DEVICE_PIXEL_RATIO (2): 800x600 -> 1600x1200.
      expect(MAX_DEVICE_PIXEL_RATIO).toBe(2);
      expect(canvas.width).toBe(1600);
      expect(canvas.height).toBe(1200);
      expect(observeSpy).toHaveBeenCalledWith(canvas);
      expect(clientWidthReads).toBe(1);
      expect(clientHeightReads).toBe(1);

      // Add a render-only layer that exposes frameCounters().
      const renderLayer: Layer & { frameCounters: () => Partial<FrameCounters> } = {
        id: "render-only",
        init: () => Promise.resolve(),
        update: (): LayerActivity => ({ needsFrame: false, activeAnimation: false }),
        encode: () => undefined,
        dispose: () => undefined,
        frameCounters: () => ({
          drawCalls: 3,
          visibleTiles: 12,
          drawnTiles: 10,
          visibleInstances: 24,
          drawnInstances: 20,
        }),
      };
      engine.addLayer(renderLayer);
      await flushMicrotasks();

      // Run 3 frames: zero additional DOM layout reads, zero empty compute passes, counters aggregated.
      const runPendingFrame = (tsMs: number): void => {
        const cb = rafCallbacks.shift();
        expect(cb).toBeDefined();
        cb?.(tsMs);
      };

      // First frame was already requested by createEngine/addLayer; run 3 frames total.
      for (let i = 0; i < 3; i += 1) {
        if (rafCallbacks.length === 0) {
          engine.requestFrame();
        }
        runPendingFrame(100 + i * 16.67);
      }

      expect(clientWidthReads).toBe(1);
      expect(clientHeightReads).toBe(1);
      expect(beginComputePass).not.toHaveBeenCalled();
      expect(beginRenderPass).toHaveBeenCalledTimes(3);

      const snap = engine.stats();
      expect(snap.drawCalls).toBe(3);
      expect(snap.visibleTiles).toBe(12);
      expect(snap.drawnTiles).toBe(10);
      expect(snap.visibleInstances).toBe(24);
      expect(snap.drawnInstances).toBe(20);

      // ResizeObserver update resizes canvas (still DPR-capped at 2) and schedules a frame.
      expect(rafCallbacks).toHaveLength(0);
      observerCallback?.(
        [{ contentRect: { width: 1000, height: 500 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(rafCallbacks.length).toBeGreaterThan(0);
      runPendingFrame(200);
      expect(canvas.width).toBe(2000);
      expect(canvas.height).toBe(1000);
      expect(clientWidthReads).toBe(1);
      expect(clientHeightReads).toBe(1);

      // Adding a compute-enabled layer triggers beginComputePass once per frame.
      const encodedPhases: string[] = [];
      const computeLayer: Layer & { readonly usesCompute: boolean } = {
        id: "compute-layer",
        usesCompute: true,
        init: () => Promise.resolve(),
        update: (): LayerActivity => ({ needsFrame: false, activeAnimation: false }),
        encode: (pass: LayerPassContext) => {
          encodedPhases.push(pass.phase);
        },
        dispose: () => undefined,
      };
      engine.addLayer(computeLayer);
      await flushMicrotasks();

      if (rafCallbacks.length === 0) {
        engine.requestFrame();
      }
      runPendingFrame(216.67);
      expect(beginComputePass).toHaveBeenCalledTimes(1);
      expect(encodedPhases).toEqual(["compute", "opaque", "shadows", "transparent"]);

      engine.dispose();
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    });

    /** A booted engine with fake rAF, fake GPU and a hand-driven frame loop. */
    interface ComposeRig {
      /** The engine under test. */
      readonly engine: Awaited<ReturnType<typeof createEngine>>;
      /** Spy on `GPUCommandEncoder.beginComputePass`. */
      readonly beginComputePass: ReturnType<typeof vi.fn>;
      /** Pending requestAnimationFrame callbacks; empty means the loop is idle. */
      readonly rafCallbacks: ((ts: number) => void)[];
      /** Runs the next pending frame. */
      runFrame(): void;
      /** Runs frames until the loop goes idle. */
      settle(): void;
    }

    /**
     * Boots an engine on fake browser globals and a fake GPU.
     *
     * @returns The rig.
     */
    async function bootComposeRig(): Promise<ComposeRig> {
      const rafCallbacks: ((ts: number) => void)[] = [];
      stubGlobal("requestAnimationFrame", (cb: (ts: number) => void) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
      stubGlobal("cancelAnimationFrame", vi.fn());
      stubGlobal("devicePixelRatio", 1);
      /** Minimal no-op Worker stub. */
      class FakeWorker {
        /** Registers a listener (no-op). */
        addEventListener(): void {
          // No-op fake worker.
        }
        /** Unregisters a listener (no-op). */
        removeEventListener(): void {
          // No-op fake worker.
        }
        /** Posts a message (no-op). */
        postMessage(): void {
          // No-op fake worker.
        }
        /** Terminates the worker (no-op). */
        terminate(): void {
          // No-op fake worker.
        }
      }
      stubGlobal("Worker", FakeWorker);
      /** Minimal ResizeObserver stub. */
      class FakeResizeObserver {
        /** Observes a target (no-op). */
        observe(): void {
          // No-op.
        }
        /** Unobserves a target (no-op). */
        unobserve(): void {
          // No-op.
        }
        /** Disconnects (no-op). */
        disconnect(): void {
          // No-op.
        }
      }
      stubGlobal("ResizeObserver", FakeResizeObserver);

      const canvas = {
        width: 0,
        height: 0,
        clientWidth: 800,
        clientHeight: 600,
        getContext: vi.fn(() => ({
          configure: vi.fn(),
          getCurrentTexture: vi.fn(() => ({ createView: vi.fn(() => ({})) })),
        })),
      } as unknown as HTMLCanvasElement;
      const beginComputePass = vi.fn(() => ({ end: vi.fn() }));
      const gpu = {
        createCommandEncoder: vi.fn(() => ({
          beginComputePass,
          beginRenderPass: vi.fn(() => ({ end: vi.fn() })),
          finish: vi.fn(() => ({}) as unknown as GPUCommandBuffer),
        })),
        createTexture: vi.fn(() => ({ destroy: vi.fn(), createView: vi.fn(() => ({})) })),
        createBuffer: vi.fn(() => ({ destroy: vi.fn(), unmap: vi.fn() })),
        pushErrorScope: vi.fn(),
        popErrorScope: vi.fn(() => Promise.resolve(null)),
        destroy: vi.fn(),
        lost: new Promise<GPUDeviceLostInfo>(() => undefined),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        queue: { submit: vi.fn(), writeBuffer: vi.fn(), writeTexture: vi.fn() },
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
        reacquire: () => Promise.resolve(deviceHandle),
      };
      const engine = await createEngine(
        { canvas, assets: { baseUrl: "http://localhost", version: 1 }, logSink: { write: () => undefined } },
        deviceHandle,
      );
      let clockMs = 100;
      const runFrame = (): void => {
        const cb = rafCallbacks.shift();
        expect(cb).toBeDefined();
        clockMs += 16.67;
        cb?.(clockMs);
      };
      const settle = (): void => {
        for (let guard = 0; guard < 50 && rafCallbacks.length > 0; guard += 1) {
          runFrame();
        }
        expect(rafCallbacks).toHaveLength(0);
      };
      return { engine, beginComputePass, rafCallbacks, runFrame, settle };
    }

    /**
     * Builds a layer whose compute need and counter writes are scripted per frame.
     *
     * @param id - Layer id.
     * @param script - Called in each `update` with the layer context; returns the activity.
     * @param phases - Receives every phase `encode` is called with.
     * @returns The layer and a getter of the context handed to `init`.
     */
    function scriptedLayer(
      id: string,
      script: (ctx: LayerContext) => LayerActivity,
      phases: string[],
    ): { readonly layer: Layer; readonly context: () => LayerContext } {
      let captured: LayerContext | null = null;
      const layer: Layer = {
        id,
        init: (ctx: LayerContext) => {
          captured = ctx;
          return Promise.resolve();
        },
        update: (): LayerActivity => {
          if (captured === null) {
            throw new Error("layer not initialised");
          }
          return script(captured);
        },
        encode: (pass: LayerPassContext) => {
          phases.push(pass.phase);
        },
        dispose: () => undefined,
      };
      return {
        layer,
        context: () => {
          if (captured === null) {
            throw new Error("layer not initialised");
          }
          return captured;
        },
      };
    }

    it("begins no compute pass for a layer that does not declare compute and does not ask for it", async () => {
      const rig = await bootComposeRig();
      const phases: string[] = [];
      const { layer } = scriptedLayer("plain", () => ({ needsFrame: false, activeAnimation: false }), phases);
      rig.engine.addLayer(layer);
      await flushMicrotasks();
      rig.engine.requestFrame();
      rig.settle();
      expect(rig.beginComputePass).not.toHaveBeenCalled();
      expect(phases).not.toContain("compute");
      rig.engine.dispose();
    });

    it("gives a layer one compute encode in the frame it returns wantsCompute and none in the next", async () => {
      const rig = await bootComposeRig();
      const phases: string[] = [];
      let wantsCompute = false;
      const { layer } = scriptedLayer(
        "on-demand",
        () => ({ needsFrame: false, activeAnimation: false, wantsCompute }),
        phases,
      );
      rig.engine.addLayer(layer);
      await flushMicrotasks();
      rig.engine.requestFrame();
      rig.settle();
      expect(rig.beginComputePass).not.toHaveBeenCalled();

      wantsCompute = true;
      rig.engine.requestFrame();
      rig.runFrame();
      expect(rig.beginComputePass).toHaveBeenCalledTimes(1);
      expect(phases.filter((phase) => phase === "compute")).toHaveLength(1);
      // wantsCompute never wakes the loop by itself.
      rig.settle();
      expect(rig.beginComputePass).toHaveBeenCalledTimes(1);

      wantsCompute = false;
      rig.engine.requestFrame();
      rig.settle();
      expect(rig.beginComputePass).toHaveBeenCalledTimes(1);
      expect(phases.filter((phase) => phase === "compute")).toHaveLength(1);
      rig.engine.dispose();
    });

    it("encodes only the participating layers in the compute pass", async () => {
      const rig = await bootComposeRig();
      const wantingPhases: string[] = [];
      const idlePhases: string[] = [];
      const wanting = scriptedLayer(
        "wanting",
        () => ({ needsFrame: false, activeAnimation: false, wantsCompute: true }),
        wantingPhases,
      );
      const idle = scriptedLayer("idle", () => ({ needsFrame: false, activeAnimation: false }), idlePhases);
      rig.engine.addLayer(wanting.layer);
      rig.engine.addLayer(idle.layer);
      await flushMicrotasks();
      rig.engine.requestFrame();
      rig.runFrame();
      expect(wantingPhases).toContain("compute");
      expect(idlePhases).not.toContain("compute");
      rig.engine.dispose();
    });

    it("exposes a counter set in update through stats().counters and keeps its last value", async () => {
      const rig = await bootComposeRig();
      expect(rig.engine.stats().counters).toEqual({});
      let updates = 0;
      const { layer } = scriptedLayer(
        "counter",
        (ctx) => {
          updates += 1;
          if (updates === 1) {
            ctx.stats.setCounter("route.legs", 9);
          }
          return { needsFrame: false, activeAnimation: false };
        },
        [],
      );
      rig.engine.addLayer(layer);
      await flushMicrotasks();
      rig.engine.requestFrame();
      rig.settle();
      expect(rig.engine.stats().counters["route.legs"]).toBe(9);
      rig.engine.requestFrame();
      rig.settle();
      expect(updates).toBeGreaterThan(1);
      expect(rig.engine.stats().counters["route.legs"]).toBe(9);
      rig.engine.dispose();
    });

    it("returns counters as a frozen copy that later writes do not change", async () => {
      const rig = await bootComposeRig();
      const { layer, context } = scriptedLayer("counter", () => ({ needsFrame: false, activeAnimation: false }), []);
      rig.engine.addLayer(layer);
      await flushMicrotasks();
      context().stats.setCounter("route.legs", 1);
      const first = rig.engine.stats().counters;
      expect(Object.isFrozen(first)).toBe(true);
      context().stats.setCounter("route.legs", 2);
      context().stats.setCounter("walkability.cells", 5);
      expect(first).toEqual({ "route.legs": 1 });
      expect(rig.engine.stats().counters).toEqual({ "route.legs": 2, "walkability.cells": 5 });
      rig.engine.dispose();
    });

    it("rejects a bad counter name or a non-finite value with RangeError and records nothing", async () => {
      const rig = await bootComposeRig();
      const { layer, context } = scriptedLayer("counter", () => ({ needsFrame: false, activeAnimation: false }), []);
      rig.engine.addLayer(layer);
      await flushMicrotasks();
      const { stats } = context();
      for (const name of [
        "",
        "route",
        "Route.legs",
        "route.Legs.",
        ".legs",
        "route..legs",
        "route.le gs",
        "1route.legs",
        "route.legs-2",
      ]) {
        expect(() => {
          stats.setCounter(name, 1);
        }, name).toThrow(RangeError);
      }
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(() => {
          stats.setCounter("route.legs", value);
        }).toThrow(RangeError);
      }
      expect(rig.engine.stats().counters).toEqual({});
      stats.setCounter("route.legs.total", 0);
      stats.setCounter("walkability.cells2", -3.5);
      expect(rig.engine.stats().counters).toEqual({ "route.legs.total": 0, "walkability.cells2": -3.5 });
      rig.engine.dispose();
    });

    it("keeps 0 rAF frames after settle when a layer only sets counters", async () => {
      const rig = await bootComposeRig();
      let value = 0;
      const { layer, context } = scriptedLayer(
        "counter-only",
        (ctx) => {
          value += 1;
          ctx.stats.setCounter("route.legs", value);
          return { needsFrame: false, activeAnimation: false };
        },
        [],
      );
      rig.engine.addLayer(layer);
      await flushMicrotasks();
      rig.engine.requestFrame();
      rig.settle();
      context().stats.setCounter("route.legs", 42);
      context().stats.setCounter("walkability.cells", 7);
      expect(rig.rafCallbacks).toHaveLength(0);
      expect(rig.engine.stats().counters["route.legs"]).toBe(42);
      rig.engine.dispose();
    });
  });

  describe("Truthful FPS telemetry, idle baseline reset, and allocation-free RollingWindow (P1-5)", () => {
    it("computes fps from RAF-to-RAF presentation interval while keeping CPU frameMs and resetting baseline across idle", () => {
      let scheduled: ((ts: number) => void) | undefined;
      let cpuNow = 0;
      let keepRunning = true;
      let renders = 0;

      const host: FrameHost = {
        requestAnimationFrame: (cb) => {
          scheduled = cb;
          return 1;
        },
        cancelAnimationFrame: () => {
          scheduled = undefined;
        },
        nowMs: () => cpuNow,
      };

      const stats = new FrameStatsAggregator(120);
      const frameBudgets = resolveFrameBudgets();
      const budgets = {
        options: frameBudgets,
        upload: new UploadByteBudget(frameBudgets),
        cpu: new CpuBudget({ budgets: frameBudgets, now: () => cpuNow }),
      };

      const steps: FrameSteps = {
        begin: (tick) =>
          ({
            index: tick.index,
            timeSeconds: tick.timeSeconds,
            deltaSeconds: tick.deltaSeconds,
            viewportWidth: 1600,
            viewportHeight: 900,
            camera: {} as FrameInfo["camera"],
            reducedMotion: false,
          }) satisfies FrameInfo,
        advance: () => undefined,
        plan: () => undefined,
        complete: () => undefined,
        upload: () => 0,
        render: () => {
          // Simulate 0.5 ms CPU frame work.
          cpuNow += 0.5;
          renders += 1;
          return { drawCalls: 1, visibleTiles: 4, drawnTiles: 4, visibleInstances: 0, drawnInstances: 0 };
        },
      };

      const facts = (): FrameFacts => ({
        cameraTransitionActive: keepRunning,
        cameraInertiaActive: false,
        animationActive: false,
        pendingUploads: 0,
        layerNeedsFrame: false,
      });

      const loop = createFrameLoop({
        clock: new EngineClock({}),
        host,
        steps,
        budgets,
        facts,
        stats,
        logger: createSilentLogger(),
        onFatal: () => undefined,
      });

      /**
       * Fires the currently scheduled RAF callback at `rafTsMs`.
       *
       * @param rafTsMs - Synthetic RAF timestamp in milliseconds.
       */
      const fireRaf = (rafTsMs: number): void => {
        const cb = scheduled;
        scheduled = undefined;
        expect(cb).toBeDefined();
        cb?.(rafTsMs);
      };

      // Boot frame 1: baseline only, never reports false 2000 FPS from 0.5 ms CPU work.
      loop.requestFrame();
      fireRaf(1000);
      expect(stats.snapshot().frameTime.fps).toBe(0);
      expect(stats.snapshot().frameTime.avgMs).toBeCloseTo(0.5, 4);

      // 10 continuous 60 Hz frames (16.6667 ms RAF interval, 0.5 ms CPU time).
      let ts = 1000;
      for (let i = 0; i < 10; i += 1) {
        ts += 1000 / 60;
        fireRaf(ts);
      }
      const activeSnap = stats.snapshot();
      expect(activeSnap.frameTime.fps).toBeCloseTo(60, 1);
      expect(activeSnap.frameTime.avgMs).toBeCloseTo(0.5, 4);
      expect(activeSnap.longestTaskMs).toBeCloseTo(0.5, 4);

      // Go idle: next frame sees keepRunning = false, stops scheduling (0 idle submits!).
      keepRunning = false;
      ts += 1000 / 60;
      fireRaf(ts);
      expect(loop.running).toBe(false);
      expect(scheduled).toBeUndefined();
      const rendersAtIdle = renders;

      // 5 seconds pass while idle -> 0 frames run, 0 submits.
      expect(renders).toBe(rendersAtIdle);

      // Resume after a 5000 ms idle pause: baseline resets, FPS window is NOT poisoned by 5000 ms!
      keepRunning = true;
      loop.requestFrame();
      ts += 5000;
      fireRaf(ts);
      expect(stats.snapshot().frameTime.fps).toBeCloseTo(60, 1);

      // Follow with a > MAX_PRESENT_INTERVAL_MS tab pause (e.g. 2000 ms) while active: also ignored for FPS!
      ts += MAX_PRESENT_INTERVAL_MS + 1500;
      fireRaf(ts);
      ts += 1000 / 60;
      fireRaf(ts);
      expect(stats.snapshot().frameTime.fps).toBeCloseTo(60, 1);

      loop.dispose();
    });

    it("keeps RollingWindow mean/max/min/percentile exact and allocation-free without calling values()", () => {
      const win = new RollingWindow(4);
      expect(Number.isNaN(win.mean())).toBe(true);
      expect(Number.isNaN(win.max())).toBe(true);
      expect(Number.isNaN(win.min())).toBe(true);

      win.push(10);
      win.push(20);
      win.push(30);
      win.push(40);
      // Wrap around: drops 10, holds [20, 30, 40, 50].
      win.push(50);

      const valuesSpy = vi.spyOn(win, "values");
      expect(win.mean()).toBe(35);
      expect(win.max()).toBe(50);
      expect(win.min()).toBe(20);
      expect(win.percentile(50)).toBe(35);
      expect(valuesSpy).not.toHaveBeenCalled();

      // values() itself still returns oldest-first order.
      expect(win.values()).toEqual([20, 30, 40, 50]);
    });
  });
});
