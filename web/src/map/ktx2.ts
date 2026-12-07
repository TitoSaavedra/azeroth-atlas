/**
 * KTX2 `TEXTURE_2D_ARRAY` decoding through the official Basis Universal transcoder.
 *
 * The foliage baker writes UASTC KTX2 arrays. Browsers cannot sample UASTC directly, so the wasm transcoder
 * converts every mip level and layer to BC7 (desktop) or ASTC 4x4 (mobile), and the result is uploaded with
 * `compressedTexImage3D`. The transcoder is served as a static asset from `/basis/`; it is the unmodified build
 * shipped with three.js (MIT, see `public/basis/README.md`).
 */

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

/** `COMPRESSED_RGBA_BPTC_UNORM`. */
export const GL_COMPRESSED_RGBA_BPTC_UNORM = 0x8e8c;
/** `COMPRESSED_RGBA_ASTC_4x4_KHR`. */
export const GL_COMPRESSED_RGBA_ASTC_4x4 = 0x93b0;

const BASIS_BC7 = 6;
const BASIS_ASTC_4X4 = 10;
const BASIS_RGBA32 = 13;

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

declare global {
  interface Window {
    BASIS?: BasisFactory;
  }
}

let modulePromise: Promise<BasisModule> | null = null;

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
 * Load and initialize the Basis Universal transcoder once per page.
 *
 * @returns The initialized wasm module.
 * @throws Error when the script cannot be fetched or initialized.
 */
export function loadBasisTranscoder(): Promise<BasisModule> {
  if (modulePromise !== null) {
    return modulePromise;
  }
  modulePromise = new Promise<BasisModule>((resolve, reject) => {
    const factory = window.BASIS;
    if (factory !== undefined) {
      resolvePromise(factory, resolve, reject);
      return;
    }
    const script = document.createElement("script");
    script.src = "/basis/basis_transcoder.js";
    script.async = true;
    script.onload = () => {
      const loaded = window.BASIS;
      if (loaded === undefined) {
        reject(new Error("basis_transcoder.js did not define the BASIS factory"));
        return;
      }
      resolvePromise(loaded, resolve, reject);
    };
    script.onerror = () => reject(new Error("could not load /basis/basis_transcoder.js"));
    document.head.appendChild(script);
  }).then((module) => {
    module.initializeBasis();
    return module;
  });
  return modulePromise;
}

/**
 * Run the transcoder factory and forward its result to a promise executor.
 *
 * @param factory - Global `BASIS` factory.
 * @param resolve - Promise resolver.
 * @param reject - Promise rejecter.
 */
function resolvePromise(
  factory: BasisFactory,
  resolve: (module: BasisModule) => void,
  reject: (reason: unknown) => void,
): void {
  factory({}).then(resolve, reject);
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
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, Math.max(0, texture.levels.length - 1));
  } finally {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, typeof prevUnpack === "number" ? prevUnpack : 4);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  }
  return handle;
}
