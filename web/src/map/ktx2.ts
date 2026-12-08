/**
 * KTX2 `TEXTURE_2D_ARRAY` decoding through the official Basis Universal transcoder.
 *
 * The foliage baker writes UASTC KTX2 arrays. Browsers cannot sample UASTC directly, so the wasm transcoder
 * converts the layers to BC7 (desktop) or ASTC 4x4 (mobile), and the result is uploaded with `compressedTexImage3D`.
 * Atlas pages are uploaded at mip level 0 only (the shader samples mip 0 and the array has no other levels on the
 * GPU), so the transcoder takes a `maxLevels` cap. The transcoder is served as a static asset from `/basis/`; it is the
 * unmodified build shipped with three.js (MIT, see `public/basis/README.md`).
 *
 * In browsers with Web Workers, {@link transcodeKtx2ArrayAsync} delegates transcoding to a pool of two ES module
 * workers (`ktx2-worker.ts`) using zero-copy `ArrayBuffer` transfers so the main thread stays responsive while
 * pages stream in. In environments without `Worker` (such as Node/Vitest) or if a worker fails to initialize, it
 * automatically falls back to transcoding on the main thread.
 */

import { log } from "../log";
import { admitUpload, type GpuUploadBudget } from "./gpu-upload-budget";

/** GPU formats the transcoder can target. */
export type Ktx2TargetName = "bc7" | "astc" | "rgba8";

/** Compression target plus the constants needed to transcode and upload it. */
export interface Ktx2Target {
  readonly name: Ktx2TargetName;
  /** Basis Universal `cTF*` format id passed to `transcodeImage`. */
  readonly basisFormat: number;
  /** WebGL internal format passed to `compressedTexImage3D` (`0` for plain RGBA8). */
  readonly glInternalFormat: number;
}

/** One mip level of a texture array, with every layer concatenated in layer order. */
export interface Ktx2Level {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

/** A transcoded KTX2 array ready for upload. */
export interface Ktx2ArrayTexture {
  readonly width: number;
  readonly height: number;
  readonly layers: number;
  readonly levels: readonly Ktx2Level[];
  readonly target: Ktx2Target;
  /** Total GPU buffer size across all transcoded mip levels, in bytes. */
  readonly vramBytes: number;
  /** Wall-clock time spent transcoding every mip level and layer, in milliseconds. */
  readonly transcodeMs: number;
}

/** Request payload posted to the KTX2 transcoding Web Worker. */
export interface Ktx2WorkerRequest {
  readonly id: number;
  readonly buffer: ArrayBuffer;
  readonly target: Ktx2Target;
  /** Mip levels to transcode, counted from level 0; see {@link transcodeKtx2Array}. */
  readonly maxLevels: number;
}

/** Response payload posted back by the KTX2 transcoding Web Worker. */
export interface Ktx2WorkerResponse {
  readonly id: number;
  readonly result?: Ktx2ArrayTexture;
  readonly error?: string;
  /** True when Basis WASM initialization itself failed in the worker; `buffer` is transferred back for fallback. */
  readonly fatal?: boolean;
  readonly buffer?: ArrayBuffer;
}

/** `COMPRESSED_RGBA_BPTC_UNORM`. */
export const GL_COMPRESSED_RGBA_BPTC_UNORM = 0x8e8c;
/** `COMPRESSED_RGBA_ASTC_4x4_KHR`. */
export const GL_COMPRESSED_RGBA_ASTC_4x4 = 0x93b0;

const BASIS_BC7 = 6;
const BASIS_ASTC_4X4 = 10;
const BASIS_RGBA32 = 13;
const WORKER_POOL_SIZE = 2;

/** Minimal surface of the Emscripten `KTX2File` class. */
interface BasisKtx2File {
  isValid(): boolean;
  getWidth(): number;
  getHeight(): number;
  getLevels(): number;
  getLayers(): number;
  getImageLevelInfo(level: number, layer: number, face: number): { origWidth: number; origHeight: number };
  getImageTranscodedSizeInBytes(level: number, layer: number, face: number, format: number): number;
  startTranscoding(): boolean;
  transcodeImage(
    destination: Uint8Array,
    level: number,
    layer: number,
    face: number,
    format: number,
    channel0: number,
    channel1: number,
    channel2: number,
  ): boolean;
  close(): void;
  delete(): void;
}

/** Minimal surface of the Basis Universal wasm module. */
export interface BasisModule {
  readonly KTX2File: new (bytes: Uint8Array) => BasisKtx2File;
  initializeBasis(): void;
}

type BasisFactory = (module?: Record<string, unknown>) => Promise<BasisModule>;

interface GlobalWithBasis {
  BASIS?: BasisFactory;
}

declare global {
  interface Window {
    BASIS?: BasisFactory;
  }
}

interface PendingJob {
  readonly id: number;
  readonly buffer: ArrayBuffer;
  readonly target: Ktx2Target;
  readonly maxLevels: number;
  readonly resolve: (texture: Ktx2ArrayTexture) => void;
  readonly reject: (reason: unknown) => void;
}

interface WorkerSlot {
  readonly worker: Worker;
  activeJobId: number | null;
}

let modulePromise: Promise<BasisModule> | null = null;
let workerPool: WorkerSlot[] | null = null;
let workerPoolDisabled = false;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();
const jobQueue: PendingJob[] = [];

/**
 * Pick the best format the context supports.
 *
 * @param gl - WebGL2 context that will sample the arrays.
 * @returns BC7 when `EXT_texture_compression_bptc` is present, ASTC when available, otherwise plain RGBA8 (large
 *   but universally supported).
 */
export function detectKtx2Target(gl: WebGL2RenderingContext): Ktx2Target {
  if (gl.getExtension("EXT_texture_compression_bptc") !== null) {
    return { name: "bc7", basisFormat: BASIS_BC7, glInternalFormat: GL_COMPRESSED_RGBA_BPTC_UNORM };
  }
  if (gl.getExtension("WEBGL_compressed_texture_astc") !== null) {
    return { name: "astc", basisFormat: BASIS_ASTC_4X4, glInternalFormat: GL_COMPRESSED_RGBA_ASTC_4x4 };
  }
  return { name: "rgba8", basisFormat: BASIS_RGBA32, glInternalFormat: 0 };
}

/**
 * Load the Basis Universal factory via `<script>` on the main thread or `fetch` + `wasmBinary` inside a Web Worker.
 *
 * @returns Initialized Basis WASM module.
 * @throws Error when the transcoder script or WASM binary cannot be fetched or initialized.
 */
async function initBasisModule(): Promise<BasisModule> {
  const globalObj = globalThis as unknown as GlobalWithBasis;
  const existingFactory =
    (typeof window !== "undefined" ? window.BASIS : undefined) ?? globalObj.BASIS;
  if (existingFactory !== undefined) {
    const module = await existingFactory({});
    module.initializeBasis();
    return module;
  }

  if (typeof document !== "undefined") {
    const factory = await new Promise<BasisFactory>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = "/basis/basis_transcoder.js";
      script.async = true;
      script.onload = () => {
        const loaded = window.BASIS;
        if (loaded === undefined) {
          reject(new Error("basis_transcoder.js did not define the BASIS factory"));
          return;
        }
        resolve(loaded);
      };
      script.onerror = () => reject(new Error("could not load /basis/basis_transcoder.js"));
      document.head.appendChild(script);
    });
    const module = await factory({});
    module.initializeBasis();
    return module;
  }

  const [jsResponse, wasmResponse] = await Promise.all([
    fetch("/basis/basis_transcoder.js", { credentials: "same-origin" }),
    fetch("/basis/basis_transcoder.wasm", { credentials: "same-origin" }),
  ]);
  if (!jsResponse.ok) {
    throw new Error(`could not fetch /basis/basis_transcoder.js: ${jsResponse.status}`);
  }
  if (!wasmResponse.ok) {
    throw new Error(`could not fetch /basis/basis_transcoder.wasm: ${wasmResponse.status}`);
  }
  const [source, wasmBinary] = await Promise.all([jsResponse.text(), wasmResponse.arrayBuffer()]);
  const factory = (new Function(`${source}\nreturn BASIS;`) as () => BasisFactory)();
  const module = await factory({
    wasmBinary,
    locateFile: (path: string) => `/basis/${path}`,
  });
  module.initializeBasis();
  return module;
}

/**
 * Load and initialize the Basis Universal transcoder once per execution context (main thread or worker).
 *
 * @returns The initialized wasm module.
 * @throws Error when the script cannot be fetched or initialized.
 */
export function loadBasisTranscoder(): Promise<BasisModule> {
  if (modulePromise !== null) {
    return modulePromise;
  }
  modulePromise = initBasisModule().catch((error: unknown) => {
    modulePromise = null;
    throw error;
  });
  return modulePromise;
}

/**
 * Transcode every level and layer of a UASTC KTX2 array and collect VRAM and timing metrics.
 *
 * @param buffer - Raw `.ktx2` bytes.
 * @param module - Initialized Basis module.
 * @param target - Compression target chosen with {@link detectKtx2Target}.
 * @param maxLevels - Maximum number of mip levels to transcode, counted from level 0. Atlas pages pass `1`, so the
 *   higher mips are never decoded (less worker CPU and memory) and `vramBytes` covers level 0 only. Defaults to every
 *   level in the file. Values below 1 (or NaN) are treated as 1, because the array always needs its base level.
 * @returns The transcoded array with `vramBytes` and `transcodeMs`.
 * @throws Error when the file is invalid, the target is unsupported or a layer fails to transcode.
 */
export function transcodeKtx2Array(
  buffer: ArrayBuffer,
  module: BasisModule,
  target: Ktx2Target,
  maxLevels: number = Number.POSITIVE_INFINITY,
): Ktx2ArrayTexture {
  const startedMs = performance.now();
  const file = new module.KTX2File(new Uint8Array(buffer));
  try {
    if (!file.isValid()) {
      throw new Error("invalid or unsupported KTX2 file");
    }
    const layers = Math.max(1, file.getLayers());
    // `Math.floor(NaN) || 1` maps NaN to 1; `Math.max(1, ...)` maps every value below 1 to 1.
    const levelLimit = Math.max(1, Math.floor(maxLevels) || 1);
    const levelCount = Math.min(file.getLevels(), levelLimit);
    if (!file.startTranscoding()) {
      throw new Error("KTX2 transcoder rejected the file");
    }
    const levels: Ktx2Level[] = [];
    let vramBytes = 0;
    for (let level = 0; level < levelCount; level += 1) {
      const info = file.getImageLevelInfo(level, 0, 0);
      const parts: Uint8Array[] = [];
      let total = 0;
      for (let layer = 0; layer < layers; layer += 1) {
        const size = file.getImageTranscodedSizeInBytes(level, layer, 0, target.basisFormat);
        const decoded = new Uint8Array(size);
        if (!file.transcodeImage(decoded, level, layer, 0, target.basisFormat, 0, -1, -1)) {
          throw new Error(`KTX2 transcode failed at level ${level}, layer ${layer}`);
        }
        parts.push(decoded);
        total += size;
      }
      const data = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        data.set(part, offset);
        offset += part.length;
      }
      vramBytes += data.byteLength;
      levels.push({ width: info.origWidth, height: info.origHeight, data });
    }
    return {
      width: file.getWidth(),
      height: file.getHeight(),
      layers,
      levels,
      target,
      vramBytes,
      transcodeMs: performance.now() - startedMs,
    };
  } finally {
    file.close();
    file.delete();
  }
}

/**
 * Transcode on the main thread when Web Workers are unavailable or disabled.
 *
 * @param buffer - Raw `.ktx2` bytes.
 * @param target - Compression target chosen with {@link detectKtx2Target}.
 * @param maxLevels - Mip level cap, passed to {@link transcodeKtx2Array}.
 * @returns The transcoded array.
 */
async function transcodeOnMainThread(
  buffer: ArrayBuffer,
  target: Ktx2Target,
  maxLevels: number,
): Promise<Ktx2ArrayTexture> {
  const module = await loadBasisTranscoder();
  return transcodeKtx2Array(buffer, module, target, maxLevels);
}

/**
 * Terminate all pool workers and disable the pool after an unrecoverable worker failure.
 */
function teardownWorkerPool(): void {
  workerPoolDisabled = true;
  if (workerPool !== null) {
    for (const slot of workerPool) {
      slot.worker.terminate();
    }
    workerPool = null;
  }
}

/**
 * Dispatch queued jobs onto idle workers in the pool.
 */
function pumpWorkerQueue(): void {
  if (workerPool === null || workerPoolDisabled) {
    return;
  }
  for (const slot of workerPool) {
    if (slot.activeJobId !== null) {
      continue;
    }
    const job = jobQueue.shift();
    if (job === undefined) {
      return;
    }
    slot.activeJobId = job.id;
    pendingJobs.set(job.id, job);
    const request: Ktx2WorkerRequest = {
      id: job.id,
      buffer: job.buffer,
      target: job.target,
      maxLevels: job.maxLevels,
    };
    try {
      slot.worker.postMessage(request, [job.buffer]);
    } catch (error: unknown) {
      log.warn("ktx2 worker postMessage failed; falling back to main thread", { err: error });
      pendingJobs.delete(job.id);
      slot.activeJobId = null;
      teardownWorkerPool();
      transcodeOnMainThread(job.buffer, job.target, job.maxLevels).then(job.resolve, job.reject);
      drainQueueOnMainThread();
      return;
    }
  }
}

/**
 * Flush any remaining queued jobs onto the main thread after a worker pool teardown.
 */
function drainQueueOnMainThread(): void {
  while (jobQueue.length > 0) {
    const queued = jobQueue.shift();
    if (queued !== undefined) {
      transcodeOnMainThread(queued.buffer, queued.target, queued.maxLevels).then(queued.resolve, queued.reject);
    }
  }
}

/**
 * Lazily initialize the 2-worker KTX2 transcoding pool.
 *
 * @returns The active worker pool, or `null` when workers are unavailable or creation fails.
 */
function getOrCreateWorkerPool(): WorkerSlot[] | null {
  if (workerPoolDisabled || typeof Worker === "undefined") {
    return null;
  }
  if (workerPool !== null) {
    return workerPool;
  }
  try {
    const slots: WorkerSlot[] = [];
    for (let index = 0; index < WORKER_POOL_SIZE; index += 1) {
      const worker = new Worker(new URL("./ktx2-worker.ts", import.meta.url), { type: "module" });
      const slot: WorkerSlot = { worker, activeJobId: null };
      worker.onmessage = (event: MessageEvent<Ktx2WorkerResponse>) => {
        const message = event.data;
        const job = pendingJobs.get(message.id);
        pendingJobs.delete(message.id);
        if (slot.activeJobId === message.id) {
          slot.activeJobId = null;
        }
        if (job === undefined) {
          pumpWorkerQueue();
          return;
        }
        if (message.fatal && message.buffer !== undefined) {
          teardownWorkerPool();
          transcodeOnMainThread(message.buffer, job.target, job.maxLevels).then(job.resolve, job.reject);
          drainQueueOnMainThread();
          return;
        }
        if (message.error !== undefined) {
          job.reject(new Error(message.error));
        } else if (message.result !== undefined) {
          job.resolve(message.result);
        } else {
          job.reject(new Error("KTX2 worker returned an empty response"));
        }
        pumpWorkerQueue();
      };
      worker.onerror = (event: ErrorEvent) => {
        const failedJobId = slot.activeJobId;
        slot.activeJobId = null;
        teardownWorkerPool();
        if (failedJobId !== null) {
          const failedJob = pendingJobs.get(failedJobId);
          pendingJobs.delete(failedJobId);
          if (failedJob !== undefined) {
            failedJob.reject(new Error(event.message || "KTX2 worker error"));
          }
        }
        for (const [id, orphan] of pendingJobs) {
          pendingJobs.delete(id);
          orphan.reject(new Error(event.message || "KTX2 worker pool terminated"));
        }
        drainQueueOnMainThread();
      };
      slots.push(slot);
    }
    workerPool = slots;
    return workerPool;
  } catch (error: unknown) {
    log.warn("ktx2 worker pool init failed; falling back to main thread", { err: error });
    teardownWorkerPool();
    return null;
  }
}

/**
 * Transcode a UASTC KTX2 array asynchronously using a pool of two Web Workers with zero-copy transfers.
 *
 * Falls back automatically to main-thread transcoding when `Worker` is unavailable (e.g. Node/Vitest) or if
 * worker initialization fails. Note that `buffer` may be transferred (detached) to the worker.
 *
 * @param buffer - Raw `.ktx2` bytes.
 * @param target - Compression target chosen with {@link detectKtx2Target}.
 * @param maxLevels - Mip level cap, forwarded to the worker or the main-thread transcoder. Defaults to every level.
 *   See {@link transcodeKtx2Array}.
 * @returns Promise resolving to the transcoded array ready for WebGL upload.
 */
export function transcodeKtx2ArrayAsync(
  buffer: ArrayBuffer,
  target: Ktx2Target,
  maxLevels: number = Number.POSITIVE_INFINITY,
): Promise<Ktx2ArrayTexture> {
  const pool = getOrCreateWorkerPool();
  if (pool === null) {
    return transcodeOnMainThread(buffer, target, maxLevels);
  }
  return new Promise<Ktx2ArrayTexture>((resolve, reject) => {
    const id = nextJobId;
    nextJobId += 1;
    jobQueue.push({ id, buffer, target, maxLevels, resolve, reject });
    pumpWorkerQueue();
  });
}

/**
 * Reset the cached worker pool and module promise. Intended strictly for unit tests.
 */
export function resetKtx2PoolForTests(): void {
  if (workerPool !== null) {
    for (const slot of workerPool) {
      slot.worker.terminate();
    }
    workerPool = null;
  }
  workerPoolDisabled = false;
  pendingJobs.clear();
  jobQueue.length = 0;
  modulePromise = null;
}

/**
 * Upload the base mip level of a transcoded array into an existing `TEXTURE_2D_ARRAY` handle.
 *
 * Only level 0 is sent. The storage is created by `compressedTexImage3D` (or `texImage3D` for `rgba8`) with the real
 * texel data, never by `texStorage3D`: Chrome and ANGLE zero-initialize every immutable texture that `texStorage3D`
 * allocates, and for a 256-layer BC7 array that clear alone kept the GPU process busy for seconds. Mip sampling is
 * pinned to level 0 (`BASE_LEVEL` and `MAX_LEVEL` both `0`), so the texture is complete with a single level.
 *
 * @param gl - WebGL2 context.
 * @param handle - Texture object created with `gl.createTexture()`. It is bound and filled by this call.
 * @param texture - Transcoded array whose base level is uploaded.
 * @throws Error when the array has no mip levels.
 */
function uploadBaseLevel(gl: WebGL2RenderingContext, handle: WebGLTexture, texture: Ktx2ArrayTexture): void {
  const base = texture.levels[0];
  if (base === undefined) {
    throw new Error("KTX2 array has no mip levels to upload");
  }
  const prevUnpack =
    typeof gl.getParameter === "function" ? (gl.getParameter(gl.UNPACK_ALIGNMENT) as unknown) : null;
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, handle);
  try {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    if (texture.target.name === "rgba8") {
      gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        gl.RGBA8,
        base.width,
        base.height,
        texture.layers,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        base.data,
      );
    } else {
      gl.compressedTexImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        texture.target.glInternalFormat,
        base.width,
        base.height,
        texture.layers,
        0,
        base.data,
      );
    }
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // Sample mip 0 only until baked KTX2 pages are regenerated with fixed albedo mipmaps.
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_BASE_LEVEL, 0);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, 0);
  } finally {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, typeof prevUnpack === "number" ? prevUnpack : 4);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  }
}

/**
 * Create a `TEXTURE_2D_ARRAY` that holds the base mip level of a transcoded array, in one synchronous upload.
 *
 * @param gl - WebGL2 context.
 * @param texture - Transcoded array from {@link transcodeKtx2Array}. Only its level 0 is uploaded.
 * @returns The uploaded texture; the caller owns it.
 * @throws Error when the context cannot allocate the texture or the array has no mip levels. A texture allocated
 *   before the failure is deleted.
 */
export function uploadKtx2Array(gl: WebGL2RenderingContext, texture: Ktx2ArrayTexture): WebGLTexture {
  const handle = gl.createTexture();
  if (handle === null) {
    throw new Error("could not allocate a WebGLTexture for a foliage atlas page");
  }
  try {
    uploadBaseLevel(gl, handle, texture);
  } catch (error: unknown) {
    gl.deleteTexture(handle);
    throw error;
  }
  return handle;
}

/**
 * Incremental `TEXTURE_2D_ARRAY` uploader. The texture object exists from creation; its storage is allocated and
 * filled by a single {@link Ktx2ArrayUploader.step} call.
 */
export interface Ktx2ArrayUploader {
  /**
   * WebGL texture handle, created when the uploader is made and filled by the first {@link Ktx2ArrayUploader.step}
   * call. Owned by the caller once `done` becomes `true`.
   */
  readonly handle: WebGLTexture;
  /** True once the base mip level has been uploaded. */
  readonly done: boolean;
  /**
   * Texel bytes that the next {@link Ktx2ArrayUploader.step} call sends to the GPU, computed without uploading: the
   * whole base level. `0` once the upload is complete or released.
   */
  readonly nextStepBytes: number;
  /**
   * Upload the base mip level with one `compressedTexImage3D` (or `texImage3D` for `rgba8`) call. A texture cannot be
   * split, because the storage takes the whole level in one call, so the step is charged as one item against the
   * frame's GPU upload allowance by {@link stepUploaderWithinBudget}.
   *
   * @returns True when the upload is complete; false only when the uploader was disposed before completing.
   * @throws Error when the array has no mip levels, which {@link createKtx2ArrayUploader} already rejects.
   */
  step(): boolean;
  /**
   * Release the underlying `WebGLTexture` if the upload has not completed yet. Does nothing after completion, when
   * the caller owns the texture.
   */
  dispose(): void;
}

/**
 * Create the uploader for a transcoded `TEXTURE_2D_ARRAY`.
 *
 * The texture object is created now, but the storage is allocated and filled only by {@link Ktx2ArrayUploader.step}.
 * The caller can therefore read {@link Ktx2ArrayUploader.nextStepBytes} and charge the whole base level against the
 * frame's GPU upload allowance before the upload runs (see {@link stepUploaderWithinBudget}).
 *
 * @param gl - WebGL2 context.
 * @param texture - Transcoded array from {@link transcodeKtx2Array}. Only its level 0 is uploaded.
 * @returns Uploader handle; its `handle` is valid until `dispose` or the caller takes ownership.
 * @throws Error when the context cannot allocate the texture or the array has no mip levels.
 */
export function createKtx2ArrayUploader(gl: WebGL2RenderingContext, texture: Ktx2ArrayTexture): Ktx2ArrayUploader {
  const base = texture.levels[0];
  if (base === undefined) {
    throw new Error("KTX2 array has no mip levels to upload");
  }
  const handle = gl.createTexture();
  if (handle === null) {
    throw new Error("could not allocate a WebGLTexture for a foliage atlas page");
  }

  let completed = false;
  let disposed = false;

  return {
    handle,
    get done(): boolean {
      return completed;
    },
    get nextStepBytes(): number {
      return completed || disposed ? 0 : base.data.byteLength;
    },
    step(): boolean {
      if (completed || disposed) {
        return completed;
      }
      uploadBaseLevel(gl, handle, texture);
      completed = true;
      return true;
    },
    dispose(): void {
      if (disposed || completed) {
        return;
      }
      disposed = true;
      gl.deleteTexture(handle);
    },
  };
}

/**
 * Run an uploader's step only when the frame's GPU upload allowance admits its size.
 *
 * @param uploader - Uploader whose next step may run.
 * @param budget - Allowance of the current frame; a granted step is counted against it.
 * @returns True when a step ran; false when the upload is complete or the allowance refused the next step, so the
 * caller asks for another frame. A zero-byte step is always admitted, so it cannot stall the queue.
 */
export function stepUploaderWithinBudget(uploader: Ktx2ArrayUploader, budget: GpuUploadBudget): boolean {
  if (uploader.done) {
    return false;
  }
  if (!admitUpload(budget, uploader.nextStepBytes)) {
    return false;
  }
  uploader.step();
  return true;
}
