/**
 * GPU picking service (`engine-adapter`): owns an `r32uint` offscreen ID texture (accounted in the `"id-buffer"` VRAM
 * class) and a 256-byte `COPY_DST | MAP_READ` staging buffer.
 *
 * Zero overhead on normal frames: the picking render pass is recorded ONLY when at least one `pick(x, y)` request is
 * queued. Readback uses non-blocking `mapAsync(GPUMapMode.READ)` after queue submission (1-frame latency; the render
 * loop never awaits `mapAsync`).
 */

import { screenToWorld } from "../camera/projection.js";
import type { CameraState } from "../core/camera.js";
import type { FrameInfo, LayerPassContext } from "../core/layer.js";
import type { Logger } from "../core/logger.js";
import type { PickResult, PickService } from "../core/picking.js";
import type { BufferDescriptor, ResourceRegistry, TextureDescriptor } from "../core/resources.js";
import { withValidationScope } from "../resources/error-scope.js";
import { DEPTH_FORMAT } from "../resources/render-targets.js";
import { createPickTable, type PickTable } from "./pick-table.js";

/** Pixel format of the offscreen picking ID texture. */
export const PICK_ID_FORMAT: GPUTextureFormat = "r32uint";

/** Registry resource ID of the offscreen `r32uint` ID texture. */
export const PICK_ID_TEXTURE_ID = "picking/id-buffer";

/** Registry resource ID of the 256-byte pixel readback staging buffer. */
export const PICK_STAGING_BUFFER_ID = "picking/staging";

/** Byte size and `bytesPerRow` alignment of the single-pixel staging buffer. */
export const PICK_STAGING_BYTES = 256;

/** Dependencies injected into {@link createGpuPickService}. */
export interface GpuPickServiceDeps {
  /** Returns the current GPU device. */
  readonly gpu: () => GPUDevice;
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
 * @param deps - Device accessor, resource registry, DPR reader, wake callback, and logger.
 * @returns The GPU pick service.
 */
export function createGpuPickService(deps: GpuPickServiceDeps): GpuPickService {
  const getDpr = deps.dpr ?? (() => 1);
  const table: PickTable = createPickTable();
  const queue: PendingPick[] = [];

  let idTexture: GPUTexture | undefined;
  let idTextureView: GPUTextureView | undefined;
  let idWidth = 0;
  let idHeight = 0;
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
   * Ensures the 256-byte `COPY_DST | MAP_READ` staging buffer exists and is registered in `"id-buffer"`.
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
      bytes: PICK_STAGING_BYTES,
      size: PICK_STAGING_BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    };
    if (!deps.registry.register(desc)) {
      deps.logger.warn("picking.staging-budget-exceeded", { bytes: PICK_STAGING_BYTES });
      return null;
    }
    stagingBuffer = withValidationScope(device, deps.logger, PICK_STAGING_BUFFER_ID, () =>
      device.createBuffer({
        label: PICK_STAGING_BUFFER_ID,
        size: PICK_STAGING_BYTES,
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
      if (target === null || staging === null) {
        request.resolve(null);
        return false;
      }

      table.reset();
      const renderPass = encoder.beginRenderPass({
        label: "picking-render",
        colorAttachments: [
          {
            view: target.view,
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
            loadOp: "clear",
            storeOp: "store",
          },
        ],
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

      staging.mapAsync(GPUMapMode.READ, 0, PICK_STAGING_BYTES).then(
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
          try {
            const view = new Uint32Array(staging.getMappedRange(0, 4));
            pickId = view[0] ?? 0;
          } finally {
            staging.unmap();
          }

          inFlight = undefined;
          const entry = table.lookup(pickId);
          if (entry === null) {
            active.resolve(null);
          } else {
            const world = screenToWorld(active.cameraState, active.viewport, active.exactPx, active.exactPy);
            active.resolve({
              layerId: entry.layerId,
              featureId: entry.featureId,
              worldX: world?.x ?? active.cameraState.centerX,
              worldY: world?.y ?? active.cameraState.centerY,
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
      destroyStagingBuffer();
      table.reset();
    },
  };
}
