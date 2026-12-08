/**
 * KTX2 `TEXTURE_2D_ARRAY` decoding through the official Basis Universal transcoder.
 *
 * The foliage baker writes UASTC KTX2 arrays. Browsers cannot sample UASTC directly, so the wasm transcoder
 * converts every mip level and layer to BC7 (desktop) or ASTC 4x4 (mobile), and the result is uploaded with
 * `compressedTexImage3D`. The transcoder is served as a static asset from `/basis/`; it is the unmodified build
 * shipped with three.js (MIT, see `public/basis/README.md`).
 *
 * In browsers with Web Workers, {@link transcodeKtx2ArrayAsync} delegates transcoding to a pool of two ES module
 * workers (`ktx2-worker.ts`) using zero-copy `ArrayBuffer` transfers so the main thread stays responsive while
 * pages stream in. In environments without `Worker` (such as Node/Vitest) or if a worker fails to initialize, it
 * automatically falls back to transcoding on the main thread.
 */

import { log } from "../log";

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
 * @returns The transcoded array with `vramBytes` and `transcodeMs`.
 * @throws Error when the file is invalid, the target is unsupported or a layer fails to transcode.
 */
export function transcodeKtx2Array(
  buffer: ArrayBuffer,
  module: BasisModule,
  target: Ktx2Target,
): Ktx2ArrayTexture {
  const startedMs = performance.now();
  const file = new module.KTX2File(new Uint8Array(buffer));
  try {
    if (!file.isValid()) {
      throw new Error("invalid or unsupported KTX2 file");
    }
    const layers = Math.max(1, file.getLayers());
    const levelCount = file.getLevels();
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
 * @returns The transcoded array.
 */
async function transcodeOnMainThread(buffer: ArrayBuffer, target: Ktx2Target): Promise<Ktx2ArrayTexture> {
  const module = await loadBasisTranscoder();
  return transcodeKtx2Array(buffer, module, target);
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
    };
    try {
      slot.worker.postMessage(request, [job.buffer]);
    } catch (error: unknown) {
      log.warn("ktx2 worker postMessage failed; falling back to main thread", { err: error });
      pendingJobs.delete(job.id);
      slot.activeJobId = null;
      teardownWorkerPool();
      transcodeOnMainThread(job.buffer, job.target).then(job.resolve, job.reject);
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
      transcodeOnMainThread(queued.buffer, queued.target).then(queued.resolve, queued.reject);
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
          transcodeOnMainThread(message.buffer, job.target).then(job.resolve, job.reject);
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
 * @returns Promise resolving to the transcoded array ready for WebGL upload.
 */
export function transcodeKtx2ArrayAsync(buffer: ArrayBuffer, target: Ktx2Target): Promise<Ktx2ArrayTexture> {
  const pool = getOrCreateWorkerPool();
  if (pool === null) {
    return transcodeOnMainThread(buffer, target);
  }
  return new Promise<Ktx2ArrayTexture>((resolve, reject) => {
    const id = nextJobId;
    nextJobId += 1;
    jobQueue.push({ id, buffer, target, resolve, reject });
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
 * Upload a transcoded array as a mipmapped `TEXTURE_2D_ARRAY`.
 *
 * @param gl - WebGL2 context.
 * @param texture - Transcoded array from {@link transcodeKtx2Array}.
 * @returns The uploaded texture; the caller owns it.
 * @throws Error when the context cannot allocate the texture.
 */
export function uploadKtx2Array(gl: WebGL2RenderingContext, texture: Ktx2ArrayTexture): WebGLTexture {
  const handle = gl.createTexture();
  if (handle === null) {
    throw new Error("could not allocate a WebGLTexture for a foliage atlas page");
  }
  const prevUnpack =
    typeof gl.getParameter === "function" ? (gl.getParameter(gl.UNPACK_ALIGNMENT) as unknown) : null;
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, handle);
  try {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    texture.levels.forEach((level, index) => {
      if (texture.target.name === "rgba8") {
        gl.texImage3D(
          gl.TEXTURE_2D_ARRAY,
          index,
          gl.RGBA8,
          level.width,
          level.height,
          texture.layers,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          level.data,
        );
        return;
      }
      gl.compressedTexImage3D(
        gl.TEXTURE_2D_ARRAY,
        index,
        texture.target.glInternalFormat,
        level.width,
        level.height,
        texture.layers,
        0,
        level.data,
      );
    });
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Sample mip 0 only until baked KTX2 pages are regenerated with fixed albedo mipmaps.
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, 0);
  } finally {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, typeof prevUnpack === "number" ? prevUnpack : 4);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  }
  return handle;
}

/**
 * Incremental `TEXTURE_2D_ARRAY` uploader that streams layers in bounded slices across frames.
 */
export interface Ktx2ArrayUploader {
  /** Allocated WebGL texture handle (owned by the caller once `done` becomes `true`). */
  readonly handle: WebGLTexture;
  /** True once all mip levels and layers have been uploaded. */
  readonly done: boolean;
  /**
   * Upload up to `layersPerStep` layers across every mip level.
   *
   * @returns True when the upload is complete; false if further steps remain.
   */
  step(): boolean;
  /**
   * Release the underlying `WebGLTexture` if the incremental upload has not completed yet.
   */
  dispose(): void;
}

/** Default number of `TEXTURE_2D_ARRAY` layers uploaded per frame slice. */
const DEFAULT_LAYERS_PER_STEP = 256;

/**
 * Create a time-sliced uploader for a transcoded `TEXTURE_2D_ARRAY`.
 *
 * Pre-allocates immutable mip storage via `texStorage3D` and uploads `layersPerStep` layers per `step()` call
 * using `compressedTexSubImage3D` (or `texSubImage3D` for `rgba8`), avoiding multi-megabyte single-frame stalls.
 * Falls back cleanly to {@link uploadKtx2Array} when `texStorage3D` or `compressedTexSubImage3D` (or
 * `texSubImage3D` for `rgba8`) is unavailable, such as in lightweight WebGL2 test mocks.
 *
 * @param gl - WebGL2 context.
 * @param texture - Transcoded array from {@link transcodeKtx2Array}.
 * @param layersPerStep - Maximum number of array layers uploaded per `step()` call. Defaults to `256`.
 * @returns Incremental uploader handle.
 * @throws Error when the context cannot allocate the texture.
 */
export function createKtx2ArrayUploader(
  gl: WebGL2RenderingContext,
  texture: Ktx2ArrayTexture,
  layersPerStep = DEFAULT_LAYERS_PER_STEP,
): Ktx2ArrayUploader {
  const canTimeSlice =
    texture.levels.length > 0 &&
    texture.layers > 0 &&
    typeof gl.texStorage3D === "function" &&
    typeof gl.compressedTexSubImage3D === "function" &&
    (texture.target.name !== "rgba8" || typeof gl.texSubImage3D === "function");

  if (!canTimeSlice) {
    const handle = uploadKtx2Array(gl, texture);
    return {
      handle,
      get done(): boolean {
        return true;
      },
      step(): boolean {
        return true;
      },
      dispose(): void {
        // Already complete and owned by the caller.
      },
    };
  }

  const handle = gl.createTexture();
  if (handle === null) {
    throw new Error("could not allocate a WebGLTexture for a foliage atlas page");
  }

  const stepSize = Math.max(1, Math.floor(layersPerStep));
  const level0 = texture.levels[0]!;
  const internalFormat = texture.target.name === "rgba8" ? gl.RGBA8 : texture.target.glInternalFormat;

  gl.bindTexture(gl.TEXTURE_2D_ARRAY, handle);
  try {
    gl.texStorage3D(
      gl.TEXTURE_2D_ARRAY,
      texture.levels.length,
      internalFormat,
      level0.width,
      level0.height,
      texture.layers,
    );
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // Sample mip 0 only until baked KTX2 pages are regenerated with fixed albedo mipmaps.
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, 0);
  } catch (error: unknown) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
    gl.deleteTexture(handle);
    throw error;
  }
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);

  let uploadedLayers = 0;
  let completed = false;
  let disposed = false;

  return {
    handle,
    get done(): boolean {
      return completed;
    },
    step(): boolean {
      if (completed || disposed) {
        return completed;
      }
      const count = Math.min(stepSize, texture.layers - uploadedLayers);
      if (count <= 0) {
        completed = true;
        return true;
      }
      const prevUnpack =
        typeof gl.getParameter === "function" ? (gl.getParameter(gl.UNPACK_ALIGNMENT) as unknown) : null;
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, handle);
      try {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        for (let levelIndex = 0; levelIndex < texture.levels.length; levelIndex += 1) {
          const level = texture.levels[levelIndex]!;
          const bytesPerLayer = Math.floor(level.data.byteLength / texture.layers);
          const slice = level.data.subarray(
            uploadedLayers * bytesPerLayer,
            (uploadedLayers + count) * bytesPerLayer,
          );
          if (texture.target.name === "rgba8") {
            gl.texSubImage3D(
              gl.TEXTURE_2D_ARRAY,
              levelIndex,
              0,
              0,
              uploadedLayers,
              level.width,
              level.height,
              count,
              gl.RGBA,
              gl.UNSIGNED_BYTE,
              slice,
            );
          } else {
            gl.compressedTexSubImage3D(
              gl.TEXTURE_2D_ARRAY,
              levelIndex,
              0,
              0,
              uploadedLayers,
              level.width,
              level.height,
              count,
              texture.target.glInternalFormat,
              slice,
            );
          }
        }
      } finally {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, typeof prevUnpack === "number" ? prevUnpack : 4);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
      }
      uploadedLayers += count;
      if (uploadedLayers >= texture.layers) {
        completed = true;
      }
      return completed;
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
