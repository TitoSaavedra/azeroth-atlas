import { EngineError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { TextureDescriptor, TexturePool, UploadQueue } from "../core/resources.js";
import { blockSize, mipExtent, planRowChunks } from "./chunking.js";
import { withValidationScope } from "./error-scope.js";

/**
 * Dependencies of {@link createTexturePool}.
 */
export interface TexturePoolDeps {
  /** Returns the current device. Read at each GPU call, so a restored device is used after a loss. */
  readonly gpu: () => GPUDevice;
  /** Byte-budgeted write queue. */
  readonly uploads: UploadQueue;
  /** Logger of the resource component. */
  readonly logger: Logger;
  /** Largest single write call in bytes (map-renderer F4). */
  readonly maxWriteBytes: number;
}

/** A texture the pool owns, with the subresources written so far. */
interface TextureEntry {
  /** The descriptor the texture was created from. */
  readonly descriptor: TextureDescriptor;
  /** The GPU texture. */
  readonly texture: GPUTexture;
  /** Subresource keys (`layer:mip`) that have been written in full. */
  readonly written: Set<string>;
}

/**
 * Creates the texture pool (map-renderer M1 and M2). A texture is allocated with exactly its mip levels. Each
 * subresource is written in full, in row chunks no larger than the write limit. `isReady` turns true only when every
 * layer and level is complete, so a partly written texture is never bound.
 *
 * @param deps - Device accessor, registry, queue, logger and write limit.
 * @returns The pool.
 */
export function createTexturePool(deps: TexturePoolDeps): TexturePool {
  const entries = new Map<string, TextureEntry>();

  return {
    allocate(descriptor: TextureDescriptor): GPUTexture {
      const existing = entries.get(descriptor.id);
      if (existing !== undefined && sameShape(existing.descriptor, descriptor)) {
        return existing.texture;
      }
      existing?.texture.destroy();

      const gpu = deps.gpu();
      const usage =
        descriptor.format === "rgba8unorm"
          ? GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT
          : GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST;
      const texture = withValidationScope(gpu, deps.logger, descriptor.id, () =>
        gpu.createTexture({
          label: descriptor.id,
          size: { width: descriptor.width, height: descriptor.height, depthOrArrayLayers: descriptor.layers },
          format: descriptor.format,
          mipLevelCount: descriptor.mipLevelCount,
          dimension: "2d",
          usage,
        }),
      );
      entries.set(descriptor.id, { descriptor, texture, written: new Set() });
      deps.logger.debug("texture.allocated", {
        id: descriptor.id,
        bytes: descriptor.bytes,
        mipLevels: descriptor.mipLevelCount,
        layers: descriptor.layers,
      });
      return texture;
    },

    writeSubresource(
      id: string,
      layer: number,
      mip: number,
      data: Uint8Array,
      bytesPerRow: number,
      blockRows: number,
    ): void {
      const entry = entries.get(id);
      if (entry === undefined) {
        throw new EngineError("resource-missing", "texture is not allocated", { id });
      }
      const { descriptor } = entry;
      if (layer < 0 || layer >= descriptor.layers || mip < 0 || mip >= descriptor.mipLevelCount) {
        throw new RangeError(`subresource ${String(layer)}:${String(mip)} is outside texture ${id}`);
      }

      const key = `${String(layer)}:${String(mip)}`;
      entry.written.delete(key);
      const block = blockSize(descriptor.format);
      const width = mipExtent(descriptor.width, mip);
      const height = mipExtent(descriptor.height, mip);
      const chunks = planRowChunks(blockRows, bytesPerRow, deps.maxWriteBytes);
      if (chunks.length === 0) {
        entry.written.add(key);
        return;
      }

      let remaining = chunks.length;
      for (const chunk of chunks) {
        const originY = chunk.startRow * block.height;
        const heightTexels = Math.min(chunk.rows * block.height, height - originY);
        deps.uploads.enqueue({
          id,
          class: descriptor.class,
          bytes: chunk.byteLength,
          run: () => {
            if (entries.get(id) !== entry) {
              return;
            }
            deps
              .gpu()
              .queue.writeTexture(
                { texture: entry.texture, mipLevel: mip, origin: { x: 0, y: originY, z: layer } },
                data.buffer,
                { offset: data.byteOffset + chunk.byteOffset, bytesPerRow, rowsPerImage: chunk.rows },
                { width, height: heightTexels, depthOrArrayLayers: 1 },
              );
            remaining -= 1;
            if (remaining === 0) {
              entry.written.add(key);
            }
          },
        });
      }
    },

    isReady(id: string): boolean {
      const entry = entries.get(id);
      if (entry === undefined) {
        return false;
      }
      return entry.written.size === entry.descriptor.layers * entry.descriptor.mipLevelCount;
    },

    get(id: string): GPUTexture | undefined {
      return entries.get(id)?.texture;
    },

    release(id: string): void {
      const entry = entries.get(id);
      if (entry === undefined) {
        return;
      }
      deps.uploads.cancel((job) => job.id === id);
      entry.texture.destroy();
      entries.delete(id);
    },

    discardAll(): void {
      for (const entry of entries.values()) {
        entry.texture.destroy();
      }
      entries.clear();
    },
  };
}

/**
 * Tells whether two descriptors describe the same GPU object, so an allocation can reuse it.
 *
 * @param a - Existing descriptor.
 * @param b - Requested descriptor.
 * @returns `true` when size, layers, mips and format all match.
 */
function sameShape(a: TextureDescriptor, b: TextureDescriptor): boolean {
  return (
    a.width === b.width &&
    a.height === b.height &&
    a.layers === b.layers &&
    a.mipLevelCount === b.mipLevelCount &&
    a.format === b.format
  );
}
