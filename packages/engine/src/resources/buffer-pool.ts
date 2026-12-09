import { EngineError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { BufferDescriptor, BufferPool, UploadQueue } from "../core/resources.js";
import { withValidationScope } from "./error-scope.js";

/**
 * Dependencies of {@link createBufferPool}.
 */
export interface BufferPoolDeps {
  /** Returns the current device. Read at each GPU call, so a restored device is used after a loss. */
  readonly gpu: () => GPUDevice;
  /** Byte-budgeted write queue. */
  readonly uploads: UploadQueue;
  /** Logger of the resource component. */
  readonly logger: Logger;
  /** Largest single write call in bytes (map-renderer M2). Rounded down to a multiple of 4. */
  readonly maxWriteBytes: number;
}

/** A buffer the pool owns. */
interface BufferEntry {
  /** The descriptor the buffer was created from. */
  readonly descriptor: BufferDescriptor;
  /** The GPU buffer. */
  readonly buffer: GPUBuffer;
}

/**
 * Creates the buffer pool. Writes are split into chunks of at most the write limit, and every chunk is queued as a
 * byte-budgeted upload.
 *
 * @param deps - Device accessor, queue, logger and write limit.
 * @returns The pool.
 */
export function createBufferPool(deps: BufferPoolDeps): BufferPool {
  const entries = new Map<string, BufferEntry>();
  const chunkBytes = Math.max(4, Math.floor(deps.maxWriteBytes / 4) * 4);

  return {
    allocate(descriptor: BufferDescriptor): GPUBuffer {
      const existing = entries.get(descriptor.id);
      if (
        existing !== undefined &&
        existing.descriptor.size === descriptor.size &&
        existing.descriptor.usage === descriptor.usage
      ) {
        return existing.buffer;
      }
      existing?.buffer.destroy();

      const gpu = deps.gpu();
      const buffer = withValidationScope(gpu, deps.logger, descriptor.id, () =>
        gpu.createBuffer({ label: descriptor.id, size: descriptor.size, usage: descriptor.usage }),
      );
      entries.set(descriptor.id, { descriptor, buffer });
      deps.logger.debug("buffer.allocated", { id: descriptor.id, bytes: descriptor.bytes });
      return buffer;
    },

    write(id: string, offset: number, data: Uint8Array): void {
      const entry = entries.get(id);
      if (entry === undefined) {
        throw new EngineError("resource-missing", "buffer is not allocated", { id });
      }
      if (offset % 4 !== 0 || data.byteLength % 4 !== 0) {
        throw new RangeError("buffer writes need a 4-byte aligned offset and length");
      }
      if (offset < 0 || offset + data.byteLength > entry.descriptor.size) {
        throw new RangeError(`write of ${String(data.byteLength)} bytes at ${String(offset)} is outside buffer ${id}`);
      }

      for (let start = 0; start < data.byteLength; start += chunkBytes) {
        const length = Math.min(chunkBytes, data.byteLength - start);
        deps.uploads.enqueue({
          id,
          class: entry.descriptor.class,
          bytes: length,
          run: () => {
            if (entries.get(id) !== entry) {
              return;
            }
            deps.gpu().queue.writeBuffer(entry.buffer, offset + start, data.buffer, data.byteOffset + start, length);
          },
        });
      }
    },

    get(id: string): GPUBuffer | undefined {
      return entries.get(id)?.buffer;
    },

    release(id: string): void {
      const entry = entries.get(id);
      if (entry === undefined) {
        return;
      }
      deps.uploads.cancel((job) => job.id === id);
      entry.buffer.destroy();
      entries.delete(id);
    },

    discardAll(): void {
      for (const entry of entries.values()) {
        entry.buffer.destroy();
      }
      entries.clear();
    },
  };
}
