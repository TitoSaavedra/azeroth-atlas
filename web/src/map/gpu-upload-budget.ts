/**
 * Per-frame byte allowance for WebGL texture and buffer uploads, shared by every map layer that uploads data.
 *
 * A large upload does not cost much CPU time on the main thread when Chrome's GPU process is idle, but once the
 * process is backed up the call blocks until it catches up. The stall grows with the bytes sent, so the limit counts
 * bytes rather than calls: each upload larger than {@link GPU_UPLOAD_GATE_MIN_BYTES} asks {@link GpuUploadBudget.request}
 * for its size first, and the budget grants uploads only while the frame's allowance is not spent.
 *
 * The first upload of every frame is always granted, even when it is larger than the whole allowance, so every frame
 * makes progress. Work that is refused stays queued; its layer asks for another repaint and resumes next frame.
 *
 * Frame boundary: the map calls {@link GpuUploadBudget.beginFrame} from MapLibre's `render` event. That event fires
 * right after the painter has drawn a frame, before the next frame starts, so every frame's layer renders start with a
 * fresh allowance. The alternative, a timestamp, would give two layers in one frame two different frames.
 */

/**
 * Default upload allowance per frame, in bytes (2 MiB). An atlas texture is uploaded in one call at mip 0 (a 256-layer
 * BC7 texture of 128 px is 4 MiB), so it is charged as one item: when it exceeds the allowance it still runs as the
 * first upload of its frame, and the next texture waits for the next frame.
 */
export const DEFAULT_GPU_UPLOAD_BYTES_PER_FRAME = 2 * 1024 * 1024;

/**
 * Uploads at or below this size (64 KiB) are never gated: they are too small to back up the GPU process, and gating
 * them would only add queueing delay.
 */
export const GPU_UPLOAD_GATE_MIN_BYTES = 64 * 1024;

/** Byte allowance of the upload frame, shared by the layers that upload data. */
export interface GpuUploadBudget {
  /**
   * Ask whether an upload of `bytes` may run in the current frame. When granted, the bytes are counted against the
   * frame allowance. The first grant of a frame always succeeds; later grants succeed only while the total stays
   * within the allowance.
   *
   * @param bytes - Size of the upload in bytes. Values below zero count as zero.
   * @returns True when the caller may upload now; false when the frame allowance is spent.
   */
  request(bytes: number): boolean;
  /**
   * Start a new frame: forget the bytes and grants counted so far. Called once per frame by the map.
   */
  beginFrame(): void;
  /** Allowance of one frame, in bytes. */
  readonly bytesPerFrame: number;
  /** Bytes granted so far in the current frame. */
  readonly bytesGranted: number;
  /** Number of uploads granted so far in the current frame. */
  readonly uploadsGranted: number;
}

/**
 * Create a per-frame upload allowance. It starts with an empty frame; the map must call
 * {@link GpuUploadBudget.beginFrame} at every frame boundary, otherwise the allowance is never replenished.
 *
 * @param bytesPerFrame - Allowance of one frame, in bytes. Defaults to {@link DEFAULT_GPU_UPLOAD_BYTES_PER_FRAME};
 * values below zero are treated as zero, so only the first upload of each frame is granted.
 * @returns The budget, with an empty frame.
 */
export function createGpuUploadBudget(bytesPerFrame: number = DEFAULT_GPU_UPLOAD_BYTES_PER_FRAME): GpuUploadBudget {
  const allowance = Math.max(0, bytesPerFrame);
  let grantedBytes = 0;
  let grantedUploads = 0;
  return {
    request(bytes: number): boolean {
      const size = Math.max(0, bytes);
      if (grantedUploads > 0 && grantedBytes + size > allowance) {
        return false;
      }
      grantedUploads += 1;
      grantedBytes += size;
      return true;
    },
    beginFrame(): void {
      grantedBytes = 0;
      grantedUploads = 0;
    },
    get bytesPerFrame(): number {
      return allowance;
    },
    get bytesGranted(): number {
      return grantedBytes;
    },
    get uploadsGranted(): number {
      return grantedUploads;
    },
  };
}

/**
 * Gate one upload on the frame allowance. Uploads of {@link GPU_UPLOAD_GATE_MIN_BYTES} or less pass without being
 * counted; larger uploads must be granted by the budget.
 *
 * @param budget - Allowance of the current frame.
 * @param bytes - Size of the upload in bytes.
 * @returns True when the upload may run now; false when it must wait for the next frame.
 */
export function admitUpload(budget: GpuUploadBudget, bytes: number): boolean {
  if (bytes <= GPU_UPLOAD_GATE_MIN_BYTES) {
    return true;
  }
  return budget.request(bytes);
}

/**
 * Run queued uploads in order while the frame allowance allows them. Stops at the first item that is refused, so the
 * queue keeps its order and the rest resumes in the next frame.
 *
 * @param queue - Items waiting for upload, oldest first. Each uploaded item is removed from the front of the queue.
 * @param budget - Allowance of the current frame.
 * @param bytesOf - Returns the upload size of one item in bytes.
 * @param upload - Performs the upload of one item. It must not throw; it handles its own errors.
 * @returns True when items are still waiting because the allowance ran out, so the caller asks for another frame.
 */
export function drainUploadQueue<T>(
  queue: T[],
  budget: GpuUploadBudget,
  bytesOf: (item: T) => number,
  upload: (item: T) => void,
): boolean {
  while (queue.length > 0) {
    const next = queue[0]!;
    if (!admitUpload(budget, bytesOf(next))) {
      return true;
    }
    queue.shift();
    upload(next);
  }
  return false;
}

/**
 * Bytes a mipmapped RGBA8 texture occupies on the GPU: the full mip chain is about one third more than the base level.
 *
 * @param width - Width of the base level in texels.
 * @param height - Height of the base level in texels.
 * @returns Size in bytes, rounded up.
 */
export function mippedRgbaBytes(width: number, height: number): number {
  return Math.ceil(width * height * 4 * (4 / 3));
}
