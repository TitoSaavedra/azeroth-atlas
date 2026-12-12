import type { Budgets } from "./budgets.js";

/** Resource classes. Each class has its own VRAM budget and LRU list (map-renderer F6). */
export type ResourceClass =
  | "imagery"
  | "dem"
  | "building-texture"
  | "foliage-page"
  | "instance-buffer"
  | "near-mesh"
  | "glyph-atlas"
  | "icon-atlas"
  | "id-buffer"
  | "walkability";

/** Fields shared by every descriptor. The registry stores descriptors; it never owns GPU objects (design section 6). */
export interface ResourceDescriptorBase {
  /** Unique id, for example `imagery/8/12/34`. */
  readonly id: string;
  /** Resource class. */
  readonly class: ResourceClass;
  /** Asset URL the bytes come from, without the version query. */
  readonly sourceUrl: string;
  /** Asset version (`importedAtMs`). A new version means new content. */
  readonly version: number;
  /** Bytes the resource occupies in VRAM. Counted against the class budget. */
  readonly bytes: number;
}

/** A texture descriptor. `mipLevelCount` lists only the levels that are sampled (design section 6). */
export interface TextureDescriptor extends ResourceDescriptorBase {
  readonly kind: "texture";
  /** Width in texels. */
  readonly width: number;
  /** Height in texels. */
  readonly height: number;
  /** Array layers (`texture_2d_array`). `1` for a plain 2D texture. */
  readonly layers: number;
  /** Number of mip levels to allocate. */
  readonly mipLevelCount: number;
  /** Texture format. */
  readonly format: GPUTextureFormat;
}

/** A buffer descriptor. */
export interface BufferDescriptor extends ResourceDescriptorBase {
  readonly kind: "buffer";
  /** Size in bytes. */
  readonly size: number;
  /** Usage flags, combined with `GPUBufferUsage` values. */
  readonly usage: number;
}

/** Any descriptor. */
export type ResourceDescriptor = TextureDescriptor | BufferDescriptor;

/**
 * Registry of descriptors (design section 6). Stores what each resource is, so the pools can recreate it after a
 * device loss in dependency order.
 */
export interface ResourceRegistry {
  /**
   * Adds or replaces a descriptor and accounts its bytes in the class budget. When the class is over budget, the least
   * recently used descriptors of that class that were not touched this frame are evicted first; each is released
   * through the eviction callback. Registering the same id again replaces the descriptor.
   *
   * @param descriptor - The descriptor.
   * @returns `true` when the descriptor is stored. `false` when it cannot fit even after evicting everything evictable;
   * nothing is stored in that case.
   */
  register(descriptor: ResourceDescriptor): boolean;
  /**
   * Removes a descriptor and its byte accounting. It does not destroy the GPU object; the caller releases it through the
   * pool.
   *
   * @param id - The resource id. Unknown ids are ignored.
   */
  remove(id: string): void;
  /**
   * Returns a descriptor by id without marking it as used.
   *
   * @param id - The resource id.
   * @returns The descriptor, or `undefined`.
   */
  get(id: string): ResourceDescriptor | undefined;
  /**
   * Returns a descriptor and marks it as used in the current frame, so it is not evicted this frame. Layers call it for
   * every resource they draw or upload.
   *
   * @param id - The resource id.
   * @returns The descriptor, or `undefined` when it is not registered (for example it was evicted and must be
   * registered again).
   */
  touch(id: string): ResourceDescriptor | undefined;
  /**
   * Starts a frame for the per-class LRUs. Called once per frame before any layer runs.
   */
  beginFrame(): void;
  /**
   * Returns all descriptors in dependency order: buffers first, then textures.
   *
   * @returns A new array.
   */
  inCreationOrder(): readonly ResourceDescriptor[];
  /**
   * Sums the registered bytes per class.
   *
   * @returns Bytes per resource class.
   */
  bytesByClass(): Readonly<Record<ResourceClass, number>>;
}

/**
 * A texture pool: owns the `GPUTexture` objects (design section 6). A texture is bound only when every allocated layer
 * and level is written in full.
 */
export interface TexturePool {
  /**
   * Creates the GPU texture for a descriptor, with exactly the mip levels it holds. Idempotent for the same id.
   *
   * @param descriptor - A texture descriptor.
   * @returns The GPU texture.
   * @throws Nothing; GPU validation errors are reported through the device.
   */
  allocate(descriptor: TextureDescriptor): GPUTexture;
  /**
   * Queues a write of one whole subresource (layer and mip). The write is split into chunks of at most the write limit.
   * The subresource counts as written when every chunk has run.
   *
   * @param id - Texture id.
   * @param layer - Array layer.
   * @param mip - Mip level.
   * @param data - Block-compressed or RGBA8 bytes for the whole subresource.
   * @param bytesPerRow - Bytes per row of blocks (or texels for RGBA8).
   * @param blockRows - Rows of blocks (or texels) in the subresource.
   */
  writeSubresource(
    id: string,
    layer: number,
    mip: number,
    data: Uint8Array,
    bytesPerRow: number,
    blockRows: number,
  ): void;
  /**
   * Tells whether every subresource of a texture has been written.
   *
   * @param id - Texture id.
   * @returns `true` when the texture may be bound.
   */
  isReady(id: string): boolean;
  /**
   * Returns the GPU texture.
   *
   * @param id - Texture id.
   * @returns The texture, or `undefined` when it does not exist.
   */
  get(id: string): GPUTexture | undefined;
  /**
   * Destroys the GPU texture and forgets it.
   *
   * @param id - Texture id. Unknown ids are ignored.
   */
  release(id: string): void;
  /**
   * Destroys every GPU texture without touching the registry (device loss).
   */
  discardAll(): void;
}

/**
 * A buffer pool: owns the `GPUBuffer` objects (design section 3).
 */
export interface BufferPool {
  /**
   * Creates the GPU buffer for a descriptor. Idempotent for the same id.
   *
   * @param descriptor - A buffer descriptor.
   * @returns The GPU buffer.
   */
  allocate(descriptor: BufferDescriptor): GPUBuffer;
  /**
   * Queues a write, split into chunks of at most the write limit.
   *
   * @param id - Buffer id.
   * @param offset - Byte offset in the buffer.
   * @param data - Bytes to write.
   */
  write(id: string, offset: number, data: Uint8Array): void;
  /**
   * Returns the GPU buffer.
   *
   * @param id - Buffer id.
   * @returns The buffer, or `undefined`.
   */
  get(id: string): GPUBuffer | undefined;
  /**
   * Destroys the GPU buffer and forgets it.
   *
   * @param id - Buffer id. Unknown ids are ignored.
   */
  release(id: string): void;
  /**
   * Destroys every GPU buffer without touching the registry (device loss).
   */
  discardAll(): void;
}

/** A single byte-budgeted write waiting for the frame loop. */
export interface UploadJob {
  /** Resource id, for logs. */
  readonly id: string;
  /** Resource class, for the per-class queue length. */
  readonly class: ResourceClass;
  /** Bytes of the write. */
  readonly bytes: number;
  /**
   * Performs the write. Called once, on the main thread, during the upload step.
   *
   * @returns `false` when the job was a stale or skipped no-op that did not perform a GPU upload and should not be
   * charged against the frame's upload byte budget; `true` or `undefined` when the upload ran.
   */
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
  run(): boolean | void;
  /**
   * Optional cleanup callback invoked when the job is removed by `UploadQueue.cancel` or `UploadQueue.clear` before
   * running (for example to close a queued `ImageBitmap`).
   */
  readonly onCancel?: () => void;
}

/** Result of one upload step. */
export interface UploadDrainResult {
  /** Jobs that ran in this step. */
  readonly ran: number;
  /** Bytes written in this step. */
  readonly bytes: number;
  /** Jobs still waiting. */
  readonly pending: number;
}

/**
 * Queue of byte-budgeted writes (map-renderer F2 and F3). The first job of a frame always runs.
 */
export interface UploadQueue {
  /**
   * Adds a job at the end of the queue.
   *
   * @param job - The job.
   */
  enqueue(job: UploadJob): void;
  /**
   * Runs jobs while the byte and CPU budgets allow. Stops at the first job that does not fit, except the first one of
   * the frame.
   *
   * @param budgets - The frame's byte and CPU budgets. Only `upload` and `cpu` are read.
   * @returns What ran in this step.
   */
  drain(budgets: Pick<Budgets, "upload" | "cpu">): UploadDrainResult;
  /**
   * Removes queued jobs that match a predicate, for example the writes of a tile that left the view.
   *
   * @param predicate - Returns `true` for jobs to drop.
   * @returns The number of removed jobs.
   */
  cancel(predicate: (job: UploadJob) => boolean): number;
  /** Jobs waiting. */
  readonly pending: number;
  /**
   * Waiting job count per class.
   *
   * @returns Counts per class.
   */
  pendingByClass(): Readonly<Partial<Record<ResourceClass, number>>>;
  /** Drops every waiting job (device loss). */
  clear(): void;
}
