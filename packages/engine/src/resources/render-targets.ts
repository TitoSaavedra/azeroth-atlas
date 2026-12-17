import type { Logger } from "../core/logger.js";
import { PICK_DEPTH_SOURCE, type PickDepthSource } from "../tiles/overlay-variants.js";
import { withValidationScope } from "./error-scope.js";

/** Depth format of the engine: 32-bit float, reversed-Z (map-renderer C6). */
export const DEPTH_FORMAT: GPUTextureFormat = "depth32float";

/**
 * Depth target sized to the canvas. Owned by the engine, recreated when the canvas size changes.
 */
export interface RenderTargets {
  /** View of the depth texture for render passes. Valid until the next resize. */
  readonly depthView: GPUTextureView;
  /** The depth texture itself, for the pick depth copy. Valid until the next resize. */
  readonly depthTexture: GPUTexture;
  /** Width of the current depth texture in device pixels. */
  readonly width: number;
  /** Height of the current depth texture in device pixels. */
  readonly height: number;
  /**
   * Recreates the depth texture when the size differs.
   *
   * @param width - Canvas width in device pixels. Values below 1 are raised to 1.
   * @param height - Canvas height in device pixels. Values below 1 are raised to 1.
   */
  resize(width: number, height: number): void;
  /** Destroys the depth texture. */
  dispose(): void;
}

/**
 * Creates the depth target.
 *
 * @param gpu - Returns the current device.
 * @param logger - Logger of the engine component.
 * @param source - Pick depth source: `"depth-copy"` adds `COPY_SRC` to the depth texture usage.
 * @returns The render targets. Call `resize` once before the first frame.
 */
export function createRenderTargets(
  gpu: () => GPUDevice,
  logger: Logger,
  source: PickDepthSource = PICK_DEPTH_SOURCE,
): RenderTargets {
  let texture: GPUTexture | undefined;
  let view: GPUTextureView | undefined;
  let width = 0;
  let height = 0;

  /**
   * Destroys the current depth texture, if any.
   */
  const destroy = (): void => {
    texture?.destroy();
    texture = undefined;
    view = undefined;
  };

  return {
    get depthView(): GPUTextureView {
      if (view === undefined) {
        throw new Error("render targets are not sized; call resize first");
      }
      return view;
    },
    get depthTexture(): GPUTexture {
      if (texture === undefined) {
        throw new Error("render targets are not sized; call resize first");
      }
      return texture;
    },
    get width(): number {
      return width;
    },
    get height(): number {
      return height;
    },
    resize(nextWidth: number, nextHeight: number): void {
      const w = Math.max(1, Math.floor(nextWidth));
      const h = Math.max(1, Math.floor(nextHeight));
      if (w === width && h === height && texture !== undefined) {
        return;
      }
      destroy();
      const device = gpu();
      const usage =
        source === "depth-copy"
          ? GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
          : GPUTextureUsage.RENDER_ATTACHMENT;
      texture = withValidationScope(device, logger, "depth-target", () =>
        device.createTexture({
          label: "depth-target",
          size: { width: w, height: h, depthOrArrayLayers: 1 },
          format: DEPTH_FORMAT,
          usage,
        }),
      );
      view = texture.createView();
      width = w;
      height = h;
      logger.debug("render-targets.resized", { width: w, height: h });
    },
    dispose(): void {
      destroy();
      width = 0;
      height = 0;
    },
  };
}
