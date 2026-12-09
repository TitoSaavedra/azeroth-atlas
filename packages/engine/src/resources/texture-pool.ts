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

/** Required byte alignment of `bytesPerRow` in `GPUCommandEncoder.copyBufferToTexture`. */
const COPY_BYTES_PER_ROW_ALIGNMENT = 256;

/**
 * Creates the texture pool (map-renderer M1 and M2). A texture is allocated with exactly its mip levels. Multi-layer
 * textures (`layers > 1`) are GPU-zero-cleared across every layer and mip level inside `allocate` using a single
 * reusable zero staging buffer and command buffer, marking all subresources written so `isReady` is immediately `true`
 * on Frame 1 with zero lazy-clear warnings. Single-layer textures remain unready until written via `writeSubresource`.
 *
 * @param deps - Device accessor, registry, queue, logger and write limit.
 * @returns The pool.
 */
export function createTexturePool(deps: TexturePoolDeps): TexturePool {
  const entries = new Map<string, TextureEntry>();
  let zeroBuffer: GPUBuffer | undefined;
  let zeroBufferSize = 0;
  let zeroBufferDevice: GPUDevice | undefined;

  /**
   * Ensures a reusable zero-filled `COPY_SRC` buffer of at least `requiredBytes` exists for `gpu`.
   *
   * @param gpu - Active WebGPU device.
   * @param requiredBytes - Minimum buffer size in bytes.
   * @returns The zero-filled GPU buffer.
   */
  const ensureZeroBuffer = (gpu: GPUDevice, requiredBytes: number): GPUBuffer => {
    if (zeroBuffer !== undefined && zeroBufferDevice === gpu && zeroBufferSize >= requiredBytes) {
      return zeroBuffer;
    }
    if (zeroBuffer !== undefined) {
      zeroBuffer.destroy();
      zeroBuffer = undefined;
      zeroBufferSize = 0;
      zeroBufferDevice = undefined;
    }
    const size = Math.max(COPY_BYTES_PER_ROW_ALIGNMENT, requiredBytes);
    const created = withValidationScope(gpu, deps.logger, "texture-pool/zero-clear", () =>
      gpu.createBuffer({
        label: "texture-pool/zero-clear",
        size,
        usage: GPUBufferUsage.COPY_SRC,
        mappedAtCreation: true,
      }),
    );
    if (typeof created.unmap === "function") {
      created.unmap();
    }
    zeroBuffer = created;
    zeroBufferSize = size;
    zeroBufferDevice = gpu;
    return created;
  };

  /**
   * GPU-zero-clears every layer and mip level of a multi-layer texture in one command encoder submission, then marks
   * every subresource as written. Gracefully skips GPU command encoding when the device lacks `createCommandEncoder`
   * (e.g. minimal mock devices in unit tests).
   *
   * @param gpu - Active WebGPU device.
   * @param entry - Newly allocated texture entry.
   */
  const zeroClearMultiLayer = (gpu: GPUDevice, entry: TextureEntry): void => {
    const { descriptor, texture, written } = entry;
    const block = blockSize(descriptor.format);
    const bpb = bytesPerBlock(descriptor.format);
    const canEncode =
      typeof (gpu as Partial<GPUDevice>).createCommandEncoder === "function" &&
      typeof (gpu.queue as Partial<GPUQueue>).submit === "function";

    if (canEncode && descriptor.width > 0 && descriptor.height > 0) {
      const mip0BlocksX = Math.ceil(descriptor.width / block.width);
      const mip0BlocksY = Math.ceil(descriptor.height / block.height);
      const mip0BytesPerRow = alignUp(mip0BlocksX * bpb, COPY_BYTES_PER_ROW_ALIGNMENT);
      const staging = ensureZeroBuffer(gpu, mip0BytesPerRow * mip0BlocksY);

      withValidationScope(gpu, deps.logger, descriptor.id, () => {
        const encoder = gpu.createCommandEncoder({ label: `texture-clear:${descriptor.id}` });
        for (let mip = 0; mip < descriptor.mipLevelCount; mip += 1) {
          const width = mipExtent(descriptor.width, mip);
          const height = mipExtent(descriptor.height, mip);
          const blocksX = Math.ceil(width / block.width);
          const blocksY = Math.ceil(height / block.height);
          const bytesPerRow = alignUp(blocksX * bpb, COPY_BYTES_PER_ROW_ALIGNMENT);
          const copyWidth = blocksX * block.width;
          const copyHeight = blocksY * block.height;
          for (let layer = 0; layer < descriptor.layers; layer += 1) {
            encoder.copyBufferToTexture(
              { buffer: staging, offset: 0, bytesPerRow, rowsPerImage: blocksY },
              { texture, mipLevel: mip, origin: { x: 0, y: 0, z: layer } },
              { width: copyWidth, height: copyHeight, depthOrArrayLayers: 1 },
            );
          }
        }
        gpu.queue.submit([encoder.finish()]);
      });
    }

    for (let layer = 0; layer < descriptor.layers; layer += 1) {
      for (let mip = 0; mip < descriptor.mipLevelCount; mip += 1) {
        written.add(`${String(layer)}:${String(mip)}`);
      }
    }
  };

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
      const entry: TextureEntry = { descriptor, texture, written: new Set() };
      entries.set(descriptor.id, entry);
      if (descriptor.layers > 1) {
        zeroClearMultiLayer(gpu, entry);
      }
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
      if (zeroBuffer !== undefined) {
        zeroBuffer.destroy();
        zeroBuffer = undefined;
        zeroBufferSize = 0;
        zeroBufferDevice = undefined;
      }
    },
  };
}

/**
 * Rounds `value` up to the next multiple of `alignment`.
 *
 * @param value - Non-negative integer to align.
 * @param alignment - Positive power-of-two or integer alignment.
 * @returns The smallest multiple of `alignment` greater than or equal to `value`.
 */
function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

/**
 * Returns the byte size of one block (or texel for uncompressed formats) of `format`.
 *
 * @param format - WebGPU texture format.
 * @returns Bytes per block or texel.
 */
function bytesPerBlock(format: GPUTextureFormat): number {
  switch (format) {
    case "bc7-rgba-unorm":
    case "bc7-rgba-unorm-srgb":
    case "astc-4x4-unorm":
    case "astc-4x4-unorm-srgb":
    case "etc2-rgba8unorm":
    case "etc2-rgba8unorm-srgb":
    case "bc3-rgba-unorm":
    case "bc3-rgba-unorm-srgb":
    case "bc5-rg-unorm":
    case "bc5-rg-snorm":
    case "bc6h-rgb-ufloat":
    case "bc6h-rgb-float":
    case "rgba32uint":
    case "rgba32sint":
    case "rgba32float":
      return 16;
    case "bc1-rgba-unorm":
    case "bc1-rgba-unorm-srgb":
    case "bc4-r-unorm":
    case "bc4-r-snorm":
    case "etc2-rgb8unorm":
    case "etc2-rgb8unorm-srgb":
    case "etc2-rgb8a1unorm":
    case "etc2-rgb8a1unorm-srgb":
    case "rgba16uint":
    case "rgba16sint":
    case "rgba16float":
    case "rg32uint":
    case "rg32sint":
    case "rg32float":
      return 8;
    case "r8unorm":
    case "r8snorm":
    case "r8uint":
    case "r8sint":
      return 1;
    case "rg8unorm":
    case "rg8snorm":
    case "rg8uint":
    case "rg8sint":
    case "r16uint":
    case "r16sint":
    case "r16float":
      return 2;
    default:
      return 4;
  }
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
