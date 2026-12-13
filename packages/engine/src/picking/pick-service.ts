/**
 * GPU picking service (`engine-adapter`): owns an `r32uint` offscreen ID texture (accounted in the `"id-buffer"` VRAM
 * class) and a 512-byte `COPY_DST | MAP_READ` staging buffer: the id at offset 0 and the depth at offset 256. The depth
 * comes from a copy of the depth texture (`"depth-copy"`) or from a second `r32float` colour attachment (`"r32float"`).
 *
 * Zero overhead on normal frames: the picking render pass is recorded ONLY when at least one `pick(x, y)` request is
 * queued. Readback uses non-blocking `mapAsync(GPUMapMode.READ)` after queue submission (1-frame latency; the render
 * loop never awaits `mapAsync`).
 */

import { screenToWorld } from "../camera/projection.js";
import { computeCameraGeometry, screenDepthToWorld } from "../camera/view.js";
import type { CameraState } from "../core/camera.js";
import type { FrameInfo, LayerPassContext } from "../core/layer.js";
import type { Logger } from "../core/logger.js";
import type { PickResult, PickService } from "../core/picking.js";
import type { BufferDescriptor, ResourceRegistry, TextureDescriptor } from "../core/resources.js";
import { withValidationScope } from "../resources/error-scope.js";
import { DEPTH_FORMAT } from "../resources/render-targets.js";
import { PICK_DEPTH_SOURCE, type PickDepthSource } from "../tiles/overlay-variants.js";
import { createPickTable, type PickTable } from "./pick-table.js";

/** Pixel format of the offscreen picking ID texture. */
export const PICK_ID_FORMAT: GPUTextureFormat = "r32uint";

/** Registry resource ID of the offscreen `r32uint` ID texture. */
export const PICK_ID_TEXTURE_ID = "picking/id-buffer";

/** Registry resource ID of the 256-byte pixel readback staging buffer. */
export const PICK_STAGING_BUFFER_ID = "picking/staging";

/** Pixel format of the `"r32float"` variant's fragment depth attachment. */
export const PICK_DEPTH_FORMAT: GPUTextureFormat = "r32float";

/** Registry resource ID of the `r32float` depth texture (`"r32float"` variant only). */
export const PICK_DEPTH_TEXTURE_ID = "picking/depth-buffer";

/** Row pitch and region size of the single-pixel staging buffer: one region per copied texel. */
export const PICK_STAGING_BYTES = 256;

/** Byte offset of the depth texel inside the staging buffer. */
export const PICK_DEPTH_OFFSET_BYTES = 256;

/** Byte size of the staging buffer: the id region and the depth region. */
export const PICK_STAGING_TOTAL_BYTES = 512;

/** Dependencies injected into {@link createGpuPickService}. */
export interface GpuPickServiceDeps {
  /** Returns the current GPU device. */
  readonly gpu: () => GPUDevice;
  /** Returns the engine depth texture (`depth32float`), the copy source of the `"depth-copy"` variant. */
  readonly depthTexture: () => GPUTexture;
  /** Resource registry tracking `"id-buffer"` VRAM usage. */
  readonly registry: ResourceRegistry;
  /** Returns the current effective device pixel ratio (`>= 1`). Defaults to `() => 1`. */
  readonly dpr?: () => number;
  /** Wakes the frame loop when a pick is queued or when another queued pick can run after readback finishes. */
  readonly wake: () => void;
  /** Component logger. */
  readonly logger: Logger;
}

/** Internal engine-side interface extending {@link PickService} with frame-loop hooks. */
export interface GpuPickService extends PickService {
  /** `true` when at least one pick request is queued or waiting on readback. */
  readonly hasPending: boolean;
  /** `true` when a queued pick can be encoded into the current frame (no readback currently mapped). */
  canEncode(): boolean;
  /**
   * Records the `"picking"` render pass and single-pixel `copyTextureToBuffer` into `encoder`.
   * Does nothing when no pick is queued or a readback is already in flight.
   *
   * @param encoder - Current frame's command encoder.
   * @param frame - Current frame info.
   * @param depthView - Engine depth target view (`depth32float`, reversed-Z, cleared to `0`).
   * @param encodeLayers - Callback that invokes active layers with the `"picking"` {@link LayerPassContext}.
   * @returns `true` when a picking pass was recorded and requires {@link GpuPickService.onSubmitted} after submit.
   */
  encode(
    encoder: GPUCommandEncoder,
    frame: FrameInfo,
    depthView: GPUTextureView,
    encodeLayers: (pass: LayerPassContext) => void,
  ): boolean;
  /**
   * Starts non-blocking `mapAsync(GPUMapMode.READ)` on the staging buffer after `gpu.queue.submit(...)`.
   */
  onSubmitted(): void;
  /**
   * Releases GPU resources and resolves any in-flight readback with `null` on device loss/restore.
   */
  onDeviceRestored(): void;
}

/** Queued pick request awaiting a picking pass. */
interface PendingPick {
  /** CSS X coordinate in canvas pixels. */
  readonly x: number;
  /** CSS Y coordinate in canvas pixels. */
  readonly y: number;
  /** Promise resolver. */
  readonly resolve: (result: PickResult | null) => void;
}

/** In-flight pick whose copy command has been encoded and is awaiting submit/readback. */
interface InFlightPick {
  /** Promise resolver. */
  readonly resolve: (result: PickResult | null) => void;
  /** Exact horizontal device-pixel coordinate used for `screenToWorld`. */
  readonly exactPx: number;
  /** Exact vertical device-pixel coordinate used for `screenToWorld`. */
  readonly exactPy: number;
  /** Camera state snapshot at the time of the picking pass. */
  readonly cameraState: CameraState;
  /** Viewport size snapshot at the time of the picking pass. */
  readonly viewport: { readonly widthPx: number; readonly heightPx: number };
  /** Epoch counter to ignore completions after device restore or dispose. */
  readonly epoch: number;
  /** Whether `mapAsync` has been initiated. */
  mapping: boolean;
}

/**
 * Creates the GPU {@link GpuPickService}.
 *
 * @param deps - Device accessor, depth texture accessor, resource registry, DPR reader, wake callback, and logger.
 * @param source - Where the pick reads depth. Defaults to {@link PICK_DEPTH_SOURCE}.
 * @returns The GPU pick service.
 */
export function createGpuPickService(
  deps: GpuPickServiceDeps,
  source: PickDepthSource = PICK_DEPTH_SOURCE,
): GpuPickService {
  const getDpr = deps.dpr ?? (() => 1);
  const table: PickTable = createPickTable();
  const queue: PendingPick[] = [];

  let idTexture: GPUTexture | undefined;
  let idTextureView: GPUTextureView | undefined;
  let idWidth = 0;
  let idHeight = 0;
  let depthColorTexture: GPUTexture | undefined;
  let depthColorView: GPUTextureView | undefined;
  let depthColorWidth = 0;
  let depthColorHeight = 0;
  let stagingBuffer: GPUBuffer | undefined;
  let inFlight: InFlightPick | undefined;
  let disposed = false;
  let epoch = 0;

  /**
   * Destroys the offscreen ID texture and removes its registry descriptor.
   */
  const destroyIdTexture = (): void => {
    idTexture?.destroy();
    idTexture = undefined;
    idTextureView = undefined;
    idWidth = 0;
    idHeight = 0;
    deps.registry.remove(PICK_ID_TEXTURE_ID);
  };

  /**
   * Destroys the `r32float` depth texture and removes its registry descriptor.
   */
  const destroyDepthColorTexture = (): void => {
    depthColorTexture?.destroy();
    depthColorTexture = undefined;
    depthColorView = undefined;
    depthColorWidth = 0;
    depthColorHeight = 0;
    deps.registry.remove(PICK_DEPTH_TEXTURE_ID);
  };

  /**
   * Destroys the staging buffer and removes its registry descriptor.
   */
  const destroyStagingBuffer = (): void => {
    stagingBuffer?.destroy();
    stagingBuffer = undefined;
    deps.registry.remove(PICK_STAGING_BUFFER_ID);
  };

  /**
   * Ensures the `r32uint` ID texture matches `(width, height)` and is registered in `"id-buffer"`.
   *
   * @param device - Active GPU device.
   * @param width - Viewport width in device pixels.
   * @param height - Viewport height in device pixels.
   * @returns Texture and view, or `null` when VRAM registration fails.
   */
  const ensureIdTexture = (
    device: GPUDevice,
    width: number,
    height: number,
  ): { readonly texture: GPUTexture; readonly view: GPUTextureView } | null => {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (idTexture !== undefined && idTextureView !== undefined && idWidth === w && idHeight === h) {
      deps.registry.touch(PICK_ID_TEXTURE_ID);
      return { texture: idTexture, view: idTextureView };
    }
    destroyIdTexture();
    const bytes = w * h * 4;
    const desc: TextureDescriptor = {
      kind: "texture",
      id: PICK_ID_TEXTURE_ID,
      class: "id-buffer",
      sourceUrl: "picking/id-buffer",
      version: 0,
      bytes,
      width: w,
      height: h,
      layers: 1,
      mipLevelCount: 1,
      format: PICK_ID_FORMAT,
    };
    if (!deps.registry.register(desc)) {
      deps.logger.warn("picking.id-buffer-budget-exceeded", { width: w, height: h, bytes });
      return null;
    }
    const created = withValidationScope(device, deps.logger, PICK_ID_TEXTURE_ID, () =>
      device.createTexture({
        label: PICK_ID_TEXTURE_ID,
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: PICK_ID_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      }),
    );
    idTexture = created;
    idTextureView = created.createView();
    idWidth = w;
    idHeight = h;
    return { texture: idTexture, view: idTextureView };
  };

  /**
   * Ensures the `r32float` fragment depth texture matches `(width, height)` and is registered in `"id-buffer"`.
   *
   * @param device - Active GPU device.
   * @param width - Viewport width in device pixels.
   * @param height - Viewport height in device pixels.
   * @returns Texture and view, or `null` when VRAM registration fails.
   */
  const ensureDepthColorTexture = (
    device: GPUDevice,
    width: number,
    height: number,
  ): { readonly texture: GPUTexture; readonly view: GPUTextureView } | null => {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (
      depthColorTexture !== undefined &&
      depthColorView !== undefined &&
      depthColorWidth === w &&
      depthColorHeight === h
    ) {
      deps.registry.touch(PICK_DEPTH_TEXTURE_ID);
      return { texture: depthColorTexture, view: depthColorView };
    }
    destroyDepthColorTexture();
    const bytes = w * h * 4;
    const desc: TextureDescriptor = {
      kind: "texture",
      id: PICK_DEPTH_TEXTURE_ID,
      class: "id-buffer",
      sourceUrl: "picking/depth-buffer",
      version: 0,
      bytes,
      width: w,
      height: h,
      layers: 1,
      mipLevelCount: 1,
      format: PICK_DEPTH_FORMAT,
    };
    if (!deps.registry.register(desc)) {
      deps.logger.warn("picking.depth-buffer-budget-exceeded", { width: w, height: h, bytes });
      return null;
    }
    const created = withValidationScope(device, deps.logger, PICK_DEPTH_TEXTURE_ID, () =>
      device.createTexture({
        label: PICK_DEPTH_TEXTURE_ID,
        size: { width: w, height: h, depthOrArrayLayers: 1 },
        format: PICK_DEPTH_FORMAT,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      }),
    );
    depthColorTexture = created;
    depthColorView = created.createView();
    depthColorWidth = w;
    depthColorHeight = h;
    return { texture: depthColorTexture, view: depthColorView };
  };

  /**
   * Ensures the 512-byte `COPY_DST | MAP_READ` staging buffer exists and is registered in `"id-buffer"`.
   *
   * @param device - Active GPU device.
   * @returns The staging buffer, or `null` when VRAM registration fails.
   */
  const ensureStagingBuffer = (device: GPUDevice): GPUBuffer | null => {
    if (stagingBuffer !== undefined) {
      deps.registry.touch(PICK_STAGING_BUFFER_ID);
      return stagingBuffer;
    }
    const desc: BufferDescriptor = {
      kind: "buffer",
      id: PICK_STAGING_BUFFER_ID,
      class: "id-buffer",
      sourceUrl: "picking/staging",
      version: 0,
      bytes: PICK_STAGING_TOTAL_BYTES,
      size: PICK_STAGING_TOTAL_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    };
    if (!deps.registry.register(desc)) {
      deps.logger.warn("picking.staging-budget-exceeded", { bytes: PICK_STAGING_TOTAL_BYTES });
      return null;
    }
    stagingBuffer = withValidationScope(device, deps.logger, PICK_STAGING_BUFFER_ID, () =>
      device.createBuffer({
        label: PICK_STAGING_BUFFER_ID,
        size: PICK_STAGING_TOTAL_BYTES,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      }),
    );
    return stagingBuffer;
  };

  return {
    get hasPending(): boolean {
      return queue.length > 0;
    },

    canEncode(): boolean {
      return !disposed && inFlight === undefined && queue.length > 0;
    },

    pick(x: number, y: number): Promise<PickResult | null> {
      if (disposed || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
        return Promise.resolve(null);
      }
      return new Promise<PickResult | null>((resolve) => {
        queue.push({ x, y, resolve });
        deps.wake();
      });
    },

    encode(
      encoder: GPUCommandEncoder,
      frame: FrameInfo,
      depthView: GPUTextureView,
      encodeLayers: (pass: LayerPassContext) => void,
    ): boolean {
      if (disposed || inFlight !== undefined || queue.length === 0) {
        return false;
      }

      const dpr = getDpr();
      let request: PendingPick | undefined;
      let px = 0;
      let py = 0;
      let exactPx = 0;
      let exactPy = 0;

      // Drop any out-of-bounds queued picks immediately without incurring a GPU pass.
      while (queue.length > 0) {
        const candidate = queue.shift();
        if (candidate === undefined) {
          break;
        }
        const scaledX = candidate.x * dpr;
        const scaledY = candidate.y * dpr;
        const devX = Math.floor(scaledX);
        const devY = Math.floor(scaledY);
        if (devX < 0 || devY < 0 || devX >= frame.viewportWidth || devY >= frame.viewportHeight) {
          candidate.resolve(null);
          continue;
        }
        request = candidate;
        px = devX;
        py = devY;
        exactPx = scaledX;
        exactPy = scaledY;
        break;
      }

      if (request === undefined) {
        return false;
      }

      const device = deps.gpu();
      const target = ensureIdTexture(device, frame.viewportWidth, frame.viewportHeight);
      const staging = ensureStagingBuffer(device);
      const depthColor =
        source === "r32float" ? ensureDepthColorTexture(device, frame.viewportWidth, frame.viewportHeight) : null;
      if (target === null || staging === null || (source === "r32float" && depthColor === null)) {
        request.resolve(null);
        return false;
      }
      const colorAttachments: GPURenderPassColorAttachment[] = [
        {
          view: target.view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ];
      if (depthColor !== null) {
        colorAttachments.push({
          view: depthColor.view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        });
      }

      table.reset();
      const renderPass = encoder.beginRenderPass({
        label: "picking-render",
        colorAttachments,
        depthStencilAttachment: {
          view: depthView,
          depthClearValue: 0,
          depthLoadOp: "clear",
          depthStoreOp: "store",
        },
      });

      const passContext: LayerPassContext = {
        phase: "picking",
        encoder,
        renderPass,
        computePass: null,
        colorFormat: PICK_ID_FORMAT,
        depthFormat: DEPTH_FORMAT,
        pick: table,
      };
      encodeLayers(passContext);
      renderPass.end();

      encoder.copyTextureToBuffer(
        { texture: target.texture, mipLevel: 0, origin: { x: px, y: py, z: 0 } },
        { buffer: staging, offset: 0, bytesPerRow: PICK_STAGING_BYTES, rowsPerImage: 1 },
        { width: 1, height: 1, depthOrArrayLayers: 1 },
      );
      if (depthColor !== null) {
        encoder.copyTextureToBuffer(
          { texture: depthColor.texture, mipLevel: 0, origin: { x: px, y: py, z: 0 } },
          { buffer: staging, offset: PICK_DEPTH_OFFSET_BYTES, bytesPerRow: PICK_STAGING_BYTES, rowsPerImage: 1 },
          { width: 1, height: 1, depthOrArrayLayers: 1 },
        );
      } else {
        encoder.copyTextureToBuffer(
          { texture: deps.depthTexture(), mipLevel: 0, origin: { x: px, y: py, z: 0 }, aspect: "depth-only" },
          { buffer: staging, offset: PICK_DEPTH_OFFSET_BYTES, bytesPerRow: PICK_STAGING_BYTES, rowsPerImage: 1 },
          { width: 1, height: 1, depthOrArrayLayers: 1 },
        );
      }

      inFlight = {
        resolve: request.resolve,
        exactPx,
        exactPy,
        cameraState: { ...frame.camera.state },
        viewport: { widthPx: frame.viewportWidth, heightPx: frame.viewportHeight },
        epoch,
        mapping: false,
      };
      return true;
    },

    onSubmitted(): void {
      const active = inFlight;
      const staging = stagingBuffer;
      if (disposed || active === undefined || active.mapping || staging === undefined) {
        return;
      }
      active.mapping = true;
      const capturedEpoch = active.epoch;

      staging.mapAsync(GPUMapMode.READ, 0, PICK_STAGING_TOTAL_BYTES).then(
        () => {
          if (disposed || capturedEpoch !== epoch || inFlight !== active) {
            try {
              staging.unmap();
            } catch {
              // Ignore unmap errors on destroyed/replaced buffers.
            }
            return;
          }
          let pickId = 0;
          let depth = 0;
          try {
            const range = staging.getMappedRange(0, PICK_STAGING_TOTAL_BYTES);
            pickId = new Uint32Array(range, 0, 1)[0] ?? 0;
            depth = new Float32Array(range, PICK_DEPTH_OFFSET_BYTES, 1)[0] ?? 0;
          } finally {
            staging.unmap();
          }

          inFlight = undefined;
          deps.logger.debug("pick.depth_copy_probe", { source, depth });
          const entry = table.lookup(pickId);
          if (entry === null) {
            active.resolve(null);
          } else {
            const point =
              depth > 0
                ? screenDepthToWorld(
                    computeCameraGeometry(active.cameraState, active.viewport),
                    active.exactPx,
                    active.exactPy,
                    depth,
                  )
                : null;
            const surface = point === null ? null : { x: point.x, y: point.y, displayedZ: point.z };
            const world =
              surface === null
                ? screenToWorld(active.cameraState, active.viewport, active.exactPx, active.exactPy)
                : null;
            active.resolve({
              layerId: entry.layerId,
              featureId: entry.featureId,
              worldX: surface?.x ?? world?.x ?? active.cameraState.centerX,
              worldY: surface?.y ?? world?.y ?? active.cameraState.centerY,
              surface,
            });
          }

          if (queue.length > 0) {
            deps.wake();
          }
        },
        (cause: unknown) => {
          if (capturedEpoch !== epoch || inFlight !== active) {
            return;
          }
          inFlight = undefined;
          deps.logger.error("picking.readback-failed", cause, {});
          active.resolve(null);
          if (queue.length > 0) {
            deps.wake();
          }
        },
      );
    },

    onDeviceRestored(): void {
      epoch += 1;
      if (inFlight !== undefined) {
        const pending = inFlight;
        inFlight = undefined;
        pending.resolve(null);
      }
      destroyIdTexture();
      destroyDepthColorTexture();
      destroyStagingBuffer();
      table.reset();
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      epoch += 1;
      if (inFlight !== undefined) {
        const pending = inFlight;
        inFlight = undefined;
        pending.resolve(null);
      }
      while (queue.length > 0) {
        const item = queue.shift();
        item?.resolve(null);
      }
      destroyIdTexture();
      destroyDepthColorTexture();
      destroyStagingBuffer();
      table.reset();
    },
  };
}
