import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCamera } from "../camera/index.js";
import { screenToWorld } from "../camera/projection.js";
import { vec3 } from "../camera/matrix.js";
import { computeCameraGeometry, projectWorldPoint } from "../camera/view.js";
import type { FrameInfo, LayerPassContext } from "../core/layer.js";
import type { Logger } from "../core/logger.js";
import { createRegistry } from "../resources/registry.js";
import { DEFAULT_VRAM_BUDGET_MB } from "../resources/vram-lru.js";
import {
  PICK_DEPTH_OFFSET_BYTES,
  PICK_DEPTH_TEXTURE_ID,
  PICK_ID_FORMAT,
  PICK_ID_TEXTURE_ID,
  PICK_STAGING_BUFFER_ID,
  PICK_STAGING_BYTES,
  PICK_STAGING_TOTAL_BYTES,
  createGpuPickService,
} from "./pick-service.js";
import { createPickTable } from "./pick-table.js";
import { PICK_DEPTH_SOURCE, type PickDepthSource } from "../tiles/overlay-variants.js";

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
 * @param debugLines - Optional sink that receives every `debug` call.
 * @returns Silent logger instance.
 */
function createSilentLogger(debugLines?: { event: string; fields: Record<string, unknown> }[]): Logger {
  const logger: Logger = {
    debug: (event: string, fields?: Record<string, unknown>) => {
      debugLines?.push({ event, fields: fields ?? {} });
    },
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
 * @param readbackDepth - Mutable holder for the simulated `float32` depth read at the depth offset.
 * @param readbackDepth.current - Current simulated depth.
 * @returns Fake device, command encoder, and spies.
 */
function createFakePickGpu(readbackId: { current: number }, readbackDepth: { current: number } = { current: 0 }) {
  const createdTextures: GPUTextureDescriptor[] = [];
  const createdTextureObjects: GPUTexture[] = [];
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
      const texture = {
        label: desc.label,
        destroy: vi.fn(),
        createView: vi.fn(() => ({ texture }) as unknown as GPUTextureView),
      } as unknown as GPUTexture;
      createdTextureObjects.push(texture);
      return texture;
    }),
    createBuffer: vi.fn((desc: GPUBufferDescriptor) => {
      createdBuffers.push(desc);
      return {
        label: desc.label,
        destroy: stagingDestroy,
        mapAsync,
        getMappedRange: vi.fn(() => {
          const buf = new ArrayBuffer(PICK_STAGING_TOTAL_BYTES);
          new Uint32Array(buf, 0, 1)[0] = readbackId.current;
          new Float32Array(buf, PICK_DEPTH_OFFSET_BYTES, 1)[0] = readbackDepth.current;
          return buf;
        }),
        unmap: stagingUnmap,
      } as unknown as GPUBuffer;
    }),
    pushErrorScope: vi.fn(),
    popErrorScope: vi.fn(() => Promise.resolve(null)),
  } as unknown as GPUDevice;

  const depthTexture = { label: "depth-target" } as unknown as GPUTexture;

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
    depthTexture,
    encoder,
    createdTextures,
    createdTextureObjects,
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
      depthTexture: () => gpuRig.depthTexture,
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
      depthTexture: () => gpuRig.depthTexture,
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
    expect(gpuRig.createdBuffers[0]?.size).toBe(PICK_STAGING_TOTAL_BYTES);
    expect(registry.get(PICK_ID_TEXTURE_ID)?.class).toBe("id-buffer");
    expect(registry.get(PICK_STAGING_BUFFER_ID)?.class).toBe("id-buffer");
    expect(gpuRig.copyCalls).toHaveLength(2);
    expect(gpuRig.copyCalls[0]?.destination.offset).toBe(0);
    expect(gpuRig.copyCalls[0]?.destination.bytesPerRow).toBe(PICK_STAGING_BYTES);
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
      depthTexture: () => gpuRig.depthTexture,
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

describe("picking/pick-service depth variants", () => {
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

  /**
   * Builds a service over a fake device for one depth variant and one simulated readback.
   *
   * @param source - Depth source variant under test.
   * @param id - Simulated pick id.
   * @param depth - Simulated depth value.
   * @returns The rig, service, registry and captured debug log lines.
   */
  function buildRig(source: "depth-copy" | "r32float", id: number, depth: number) {
    const gpuRig = createFakePickGpu({ current: id }, { current: depth });
    const debugLines: { event: string; fields: Record<string, unknown> }[] = [];
    const logger = createSilentLogger(debugLines);
    const registry = createRegistry({ budgetsMb: DEFAULT_VRAM_BUDGET_MB, logger, onEvict: () => undefined });
    const service = createGpuPickService(
      { gpu: () => gpuRig.device, depthTexture: () => gpuRig.depthTexture, registry, wake: vi.fn(), logger },
      source,
    );
    return { gpuRig, service, registry, debugLines };
  }

  /**
   * Runs one pick through encode, submit and readback.
   *
   * @param rig - Rig from {@link buildRig}.
   * @param rig.gpuRig - Fake GPU harness.
   * @param rig.service - Service under test.
   * @param x - CSS X.
   * @param y - CSS Y.
   * @returns The pick result.
   */
  async function runPick(
    rig: { gpuRig: ReturnType<typeof createFakePickGpu>; service: ReturnType<typeof createGpuPickService> },
    x = 400,
    y = 300,
  ) {
    const promise = rig.service.pick(x, y);
    rig.service.encode(rig.gpuRig.encoder, makeFrame(800, 600), {} as GPUTextureView, (pass) => {
      pass.pick?.register("terrain", 5);
    });
    rig.service.onSubmitted();
    await rig.gpuRig.flushMap();
    return promise;
  }

  it("depth-copy: sizes the staging buffer and its registry entry to 512 bytes", async () => {
    const rig = buildRig("depth-copy", 1, 0.5);
    await runPick(rig);
    expect(rig.gpuRig.createdBuffers[0]?.size).toBe(512);
    expect(rig.registry.get(PICK_STAGING_BUFFER_ID)?.bytes).toBe(512);
  });

  it("depth-copy: copies the id texel to offset 0", async () => {
    const rig = buildRig("depth-copy", 1, 0.5);
    await runPick(rig);
    expect(rig.gpuRig.copyCalls[0]?.destination.offset).toBe(0);
    expect(rig.gpuRig.copyCalls[0]?.source.origin).toEqual({ x: 400, y: 300, z: 0 });
  });

  it("depth-copy: copies the depth texel to offset 256 from the depth texture and adds no attachment", async () => {
    const rig = buildRig("depth-copy", 1, 0.5);
    await runPick(rig);
    const { gpuRig, registry } = rig;
    expect(gpuRig.copyCalls).toHaveLength(2);
    const depthCopy = gpuRig.copyCalls[1];
    expect(depthCopy?.source.aspect).toBe("depth-only");
    expect(depthCopy?.source.texture).toBe(gpuRig.depthTexture);
    expect(depthCopy?.source.origin).toEqual({ x: 400, y: 300, z: 0 });
    expect(depthCopy?.destination.offset).toBe(256);
    expect(depthCopy?.destination.bytesPerRow).toBe(256);
    expect(depthCopy?.copySize).toEqual({ width: 1, height: 1, depthOrArrayLayers: 1 });
    expect(gpuRig.renderPassDescriptors[0]?.colorAttachments).toHaveLength(1);
    expect(gpuRig.createdTextures).toHaveLength(1);
    expect(registry.get(PICK_DEPTH_TEXTURE_ID)).toBeUndefined();
  });

  it("r32float: adds a second r32float attachment and copies it to offset 256", async () => {
    const rig = buildRig("r32float", 1, 0.5);
    await runPick(rig);
    const { gpuRig, registry } = rig;
    expect(gpuRig.renderPassDescriptors[0]?.colorAttachments).toHaveLength(2);
    expect(gpuRig.createdTextures.map((t) => t.format)).toEqual(["r32uint", "r32float"]);
    expect(registry.get(PICK_DEPTH_TEXTURE_ID)?.class).toBe("id-buffer");
    expect(gpuRig.copyCalls).toHaveLength(2);
    const depthCopy = gpuRig.copyCalls[1];
    const attachedDepthView = gpuRig.renderPassDescriptors[0]?.colorAttachments as unknown as
      Iterable<{ view: { texture: GPUTexture } }> | undefined;
    const attachments = Array.from(attachedDepthView ?? []);
    expect(attachments[1]?.view.texture).toBe(depthCopy?.source.texture);
    expect(attachments[0]?.view.texture).toBe(gpuRig.copyCalls[0]?.source.texture);
    const depthColorTexture =
      gpuRig.createdTextureObjects[gpuRig.createdTextures.findIndex((t) => t.format === "r32float")];
    expect(depthColorTexture).toBeDefined();
    expect(depthCopy?.source.texture).toBe(depthColorTexture);
    expect(depthCopy?.source.texture).not.toBe(gpuRig.copyCalls[0]?.source.texture);
    expect(depthCopy?.source.texture).not.toBe(gpuRig.depthTexture);
    expect(depthCopy?.source.aspect).toBeUndefined();
    expect(depthCopy?.destination.offset).toBe(256);
    expect(depthCopy?.destination.bytesPerRow).toBe(256);
    rig.service.dispose();
    expect(registry.get(PICK_DEPTH_TEXTURE_ID)).toBeUndefined();
  });

  it("logs pick.depth_copy_probe with the variant and the read depth, 0 over background", async () => {
    const terrain = buildRig("depth-copy", 1, 0.25);
    await runPick(terrain);
    expect(terrain.debugLines).toContainEqual({
      event: "pick.depth_copy_probe",
      fields: { source: "depth-copy", depth: 0.25 },
    });

    const background = buildRig("r32float", 0, 0);
    expect(await runPick(background)).toBeNull();
    expect(background.debugLines).toContainEqual({
      event: "pick.depth_copy_probe",
      fields: { source: "r32float", depth: 0 },
    });
  });

  it("resolves surface null with the z = 0 fallback when the depth is 0", async () => {
    const rig = buildRig("depth-copy", 1, 0);
    const result = await runPick(rig);
    expect(result?.surface).toBeNull();
    expect(result?.worldX).toBeCloseTo(12000, 0);
    expect(result?.worldY).toBeCloseTo(24000, 0);
  });

  it("resolves surface from the unprojected depth and mirrors it in worldX and worldY", async () => {
    const frame = makeFrame(800, 600);
    const geometry = computeCameraGeometry(frame.camera.state, { widthPx: 800, heightPx: 600 });
    // A depth nearer than the ground under the pixel: the surface is above z = 0 and off the ground intersection.
    const depth = Math.fround((geometry.nearYards / geometry.distanceYards) * 1.2);
    const rig = buildRig("depth-copy", 1, depth);
    const result = await runPick(rig, 500, 300);
    const surface = result?.surface;
    expect(surface).not.toBeNull();
    // Independent check: projecting the picked surface back must land on the clicked pixel at the read depth.
    const reprojected = projectWorldPoint(
      geometry,
      vec3(surface?.x ?? Number.NaN, surface?.y ?? Number.NaN, surface?.displayedZ ?? Number.NaN),
    );
    expect(reprojected).not.toBeNull();
    expect(Math.abs((reprojected?.x ?? Infinity) - 500)).toBeLessThan(1e-3);
    expect(Math.abs((reprojected?.y ?? Infinity) - 300)).toBeLessThan(1e-3);
    expect(Math.abs((reprojected?.depth ?? Infinity) - depth)).toBeLessThan(1e-6);
    expect(result?.worldX).toBe(result?.surface?.x);
    expect(result?.worldY).toBe(result?.surface?.y);
    expect(result?.surface?.displayedZ).toBeGreaterThan(1);
    const ground = screenToWorld(frame.camera.state, { widthPx: 800, heightPx: 600 }, 500, 300);
    expect(
      Math.abs((result?.worldX ?? 0) - (ground?.x ?? 0)) + Math.abs((result?.worldY ?? 0) - (ground?.y ?? 0)),
    ).toBeGreaterThan(1e-3);
  });

  it("falls back to the ground intersection when the depth is above 1 or not finite", async () => {
    for (const depth of [1.5, Number.NaN]) {
      const rig = buildRig("depth-copy", 1, depth);
      const result = await runPick(rig);
      expect(result?.surface).toBeNull();
      expect(result?.worldX).toBeCloseTo(12000, 0);
    }
  });

  it("picks at the last viewport pixel and copies from that texel", async () => {
    const rig = buildRig("depth-copy", 1, 0.5);
    const result = await runPick(rig, 799, 599);
    expect(rig.gpuRig.copyCalls[1]?.source.origin).toEqual({ x: 799, y: 599, z: 0 });
    expect(result).not.toBeNull();
  });
  it("defaults to the variant named by PICK_DEPTH_SOURCE when no source is given", async () => {
    const run = async (source?: PickDepthSource) => {
      const gpuRig = createFakePickGpu({ current: 1 }, { current: 0.5 });
      const logger = createSilentLogger();
      const registry = createRegistry({ budgetsMb: DEFAULT_VRAM_BUDGET_MB, logger, onEvict: () => undefined });
      const deps = {
        gpu: () => gpuRig.device,
        depthTexture: () => gpuRig.depthTexture,
        registry,
        wake: vi.fn(),
        logger,
      };
      const service = source === undefined ? createGpuPickService(deps) : createGpuPickService(deps, source);
      const promise = service.pick(400, 300);
      service.encode(gpuRig.encoder, makeFrame(800, 600), {} as GPUTextureView, (pass) => {
        pass.pick?.register("terrain", 5);
      });
      service.onSubmitted();
      await gpuRig.flushMap();
      await promise;
      const attachmentCount = Array.from(gpuRig.renderPassDescriptors[0]?.colorAttachments ?? []).length;
      const depthCopy = gpuRig.copyCalls[1];
      return {
        formats: gpuRig.createdTextures.map((t) => t.format),
        attachmentCount,
        depthFromDepthTexture: depthCopy?.source.texture === gpuRig.depthTexture,
        aspect: depthCopy?.source.aspect,
      };
    };
    const byDefault = await run();
    const explicit = await run(PICK_DEPTH_SOURCE);
    expect(byDefault).toEqual(explicit);
    const expected =
      PICK_DEPTH_SOURCE === "depth-copy"
        ? { formats: ["r32uint"], attachmentCount: 1, depthFromDepthTexture: true, aspect: "depth-only" }
        : { formats: ["r32uint", "r32float"], attachmentCount: 2, depthFromDepthTexture: false, aspect: undefined };
    expect(byDefault).toEqual(expected);
  });

  it("r32float: reallocates the depth attachment at the new viewport size and destroys the old one", async () => {
    const rig = buildRig("r32float", 1, 0.5);
    await runPick(rig);
    const first = rig.gpuRig.createdTextureObjects[1];
    const promise = rig.service.pick(400, 300);
    rig.service.encode(rig.gpuRig.encoder, makeFrame(1024, 768), {} as GPUTextureView, (pass) => {
      pass.pick?.register("terrain", 5);
    });
    rig.service.onSubmitted();
    await rig.gpuRig.flushMap();
    await promise;
    const depthColorSizes = rig.gpuRig.createdTextures.filter((t) => t.format === "r32float").map((t) => t.size);
    expect(depthColorSizes).toEqual([
      { width: 800, height: 600, depthOrArrayLayers: 1 },
      { width: 1024, height: 768, depthOrArrayLayers: 1 },
    ]);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- vi.fn spy on the fake texture
    expect(first?.destroy).toHaveBeenCalledTimes(1);
  });

  it("r32float: resolves null with a warning when the depth attachment exceeds the VRAM budget", async () => {
    const warnings: string[] = [];
    const gpuRig = createFakePickGpu({ current: 1 }, { current: 0.5 });
    const logger = { ...createSilentLogger(), warn: (event: string) => void warnings.push(event) } as Logger;
    // 2 MB holds one 800x600 r32 texture (1.83 MB) plus the staging buffer, not a second texture.
    const registry = createRegistry({
      budgetsMb: { ...DEFAULT_VRAM_BUDGET_MB, "id-buffer": 2 },
      logger,
      onEvict: () => undefined,
    });
    const service = createGpuPickService(
      { gpu: () => gpuRig.device, depthTexture: () => gpuRig.depthTexture, registry, wake: vi.fn(), logger },
      "r32float",
    );
    const promise = service.pick(400, 300);
    const encoded = service.encode(gpuRig.encoder, makeFrame(800, 600), {} as GPUTextureView, vi.fn());
    expect(encoded).toBe(false);
    expect(await promise).toBeNull();
    expect(gpuRig.createdTextures.filter((t) => t.format === "r32float")).toHaveLength(0);
    expect(warnings).toContain("picking.depth-buffer-budget-exceeded");
  });
});
