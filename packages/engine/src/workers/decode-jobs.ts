import type { LogLevel } from "../core/logger.js";
import type {
  DecodeJob,
  ImageDecodeJob,
  JobKind,
  JsonIndexKind,
  TranscodeTarget,
  WalkIndexDecodeJob,
  WwlkDecodeJob,
} from "../core/workers.js";
import type { WwlkExpected, WwlkTile } from "../formats/wwlk.js";
import { buildWalkCell, type WwlkCellPayload } from "../tiles/walk-cell.js";
import type { WalkIndex } from "../tiles/walk-index.js";
import type { Ktx2Result, Ktx2Transcoder, TranscodedImage } from "./basis.js";

/** Answer of a `wwlk` job whose bytes do not hash to the index entry. */
export interface WwlkHashMismatch {
  readonly error: "hash_mismatch";
}

/** Vulkan format enum `VK_FORMAT_R8G8B8A8_UNORM`. */
const VK_FORMAT_R8G8B8A8_UNORM = 37;

/** Vulkan format enum `VK_FORMAT_R8G8B8A8_SRGB`. */
const VK_FORMAT_R8G8B8A8_SRGB = 43;

/** Minimal level index entry returned by `parseKtx2Header` for direct RGBA8 KTX2 extraction. */
export interface Ktx2LevelSlice {
  /** Offset of the level data from the start of the file. */
  readonly byteOffset: number;
  /** Stored length after supercompression. */
  readonly byteLength: number;
  /** Uncompressed length in bytes. */
  readonly uncompressedByteLength: number;
}

/**
 * The pure decoders of `formats/` as the worker uses them (map-renderer W5: one implementation, shared with the unit
 * tests). Each one throws a typed error for an unknown version or a malformed file.
 */
export interface FormatDecoders {
  /**
   * Reads and validates the KTX2 header. Rejects unknown versions.
   *
   * @param bytes - The file.
   * @returns Size, layer and level counts.
   */
  parseKtx2Header(bytes: Uint8Array): {
    readonly width: number;
    readonly height: number;
    readonly layers: number;
    readonly levels: number;
    readonly vkFormat?: number;
    readonly supercompression?: "none" | "basislz" | "zstd" | "zlib";
    readonly levelIndex?: readonly Ktx2LevelSlice[];
  };
  /**
   * Decodes a `WTI1` instance tile.
   *
   * @param bytes - The file.
   * @returns The decoded tile.
   */
  decodeWti1(bytes: ArrayBuffer): unknown;
  /**
   * Decodes a `WMSH` near mesh.
   *
   * @param bytes - The file.
   * @returns The decoded mesh.
   */
  decodeWmsh(bytes: ArrayBuffer): unknown;
  /**
   * Decodes a `WMB2` building tile (v2 or v3).
   *
   * @param bytes - The file.
   * @returns The decoded tile.
   */
  decodeWmb2(bytes: ArrayBuffer): unknown;
  /**
   * Parses an index JSON text off the main thread and validates it against the index it names: the version and the shape
   * of `foliage-index` and `buildings-index` (`formats/index-json.ts`). `raw` only parses.
   *
   * @param index - Which index the text is.
   * @param text - The JSON text.
   * @returns The validated index, or the parsed JSON for `raw`.
   * @throws {FormatError} When the text is not JSON, or the version or the shape is wrong.
   */
  parseIndexJson(index: JsonIndexKind, text: string): unknown;
  /**
   * Parses a `WWLK` v1 file.
   *
   * @param bytes - The file.
   * @param expected - The cell the file must describe.
   * @returns The decoded tile.
   * @throws {FormatError} When the file is malformed or describes another cell.
   */
  parseWwlk(bytes: Uint8Array, expected: WwlkExpected): WwlkTile;
  /**
   * Parses and validates a walk `index.json` text.
   *
   * @param text - The JSON text.
   * @param mapId - The map the index must belong to.
   * @returns The index.
   * @throws {FormatError} When the text is not JSON or breaks a rule of the format.
   */
  parseWalkIndex(text: string, mapId: number): WalkIndex;
}

/**
 * Image decoding through browser APIs. Lives in the worker because it needs `createImageBitmap` and `OffscreenCanvas`.
 */
export interface ImageDecoders {
  /**
   * Decodes an image to an `ImageBitmap` (transferable).
   *
   * @param bytes - The encoded image.
   * @param mime - MIME type of the image.
   * @param options - Optional bitmap decode options (for example resize dimensions).
   * @returns The bitmap.
   */
  decodeToBitmap(bytes: ArrayBuffer, mime: string, options?: ImageBitmapOptions): Promise<ImageBitmap>;
  /**
   * Decodes an image to RGBA8 pixels, row by row from the top.
   *
   * @param bytes - The encoded image.
   * @param mime - MIME type of the image.
   * @returns Size and pixels.
   */
  decodeToRgba8(
    bytes: ArrayBuffer,
    mime: string,
  ): Promise<{ readonly width: number; readonly height: number; readonly data: Uint8Array }>;
}

/**
 * Everything a job needs from its environment. The worker wires the real implementations; tests wire fakes.
 */
export interface JobDeps {
  /**
   * Fetches a versioned URL.
   *
   * @param url - URL including the `v` query.
   * @param signal - Aborts the fetch.
   * @returns The bytes, or `null` when the server answers 204 (asset missing).
   */
  fetchBytes(url: string, signal: AbortSignal): Promise<ArrayBuffer | null>;
  /**
   * Fetches a content-addressed URL (no `v` query).
   *
   * @param url - The URL.
   * @param signal - Aborts the fetch.
   * @returns The bytes, or `null` when the server answers 204 or 404.
   * @throws {Error} On any other non-2xx status.
   */
  fetchContentAddressed(url: string, signal: AbortSignal): Promise<ArrayBuffer | null>;
  /**
   * SHA-256 of bytes.
   *
   * @param bytes - The bytes.
   * @returns 64 lowercase hex characters.
   */
  sha256Hex(bytes: ArrayBuffer): Promise<string>;
  /** Pure format decoders. */
  readonly decoders: FormatDecoders;
  /** Browser image decoders. */
  readonly images: ImageDecoders;
  /** Basis transcoder for KTX2. */
  readonly transcoder: Ktx2Transcoder;
  /**
   * Records a worker log line; the main thread re-emits it.
   *
   * @param level - Severity.
   * @param event - Event name.
   * @param fields - Flat fields.
   */
  log(level: LogLevel, event: string, fields: Record<string, unknown>): void;
  /**
   * Monotonic time in milliseconds.
   *
   * @returns The time.
   */
  now(): number;
}

/** Default side length in pixels of the persistent worker canvas reused across DEM PNG decodes. */
export const DEFAULT_DECODE_CANVAS_SIZE = 512;

/** Minimal 2D canvas context surface needed to extract RGBA8 pixels from an `ImageBitmap`. */
export interface DecodeCanvasContext2D {
  /**
   * Clears a rectangle to transparent black before drawing the next tile.
   *
   * @param x - Left edge in pixels.
   * @param y - Top edge in pixels.
   * @param w - Width in pixels.
   * @param h - Height in pixels.
   */
  clearRect(x: number, y: number, w: number, h: number): void;
  /**
   * Draws the decoded bitmap onto the canvas.
   *
   * @param image - Decoded bitmap.
   * @param dx - Destination X in pixels.
   * @param dy - Destination Y in pixels.
   */
  drawImage(image: ImageBitmap, dx: number, dy: number): void;
  /**
   * Reads RGBA8 pixels from the canvas.
   *
   * @param sx - Source X in pixels.
   * @param sy - Source Y in pixels.
   * @param sw - Source width in pixels.
   * @param sh - Source height in pixels.
   * @returns Image data containing a `Uint8ClampedArray` pixel buffer.
   */
  getImageData(sx: number, sy: number, sw: number, sh: number): { readonly data: Uint8ClampedArray };
}

/** Minimal `OffscreenCanvas` surface needed for persistent worker-side RGBA8 decoding. */
export interface DecodeCanvasLike {
  /** Canvas width in pixels. */
  width: number;
  /** Canvas height in pixels. */
  height: number;
  /**
   * Acquires the 2D drawing context.
   *
   * @param contextId - Context type (`"2d"`).
   * @param options - Context creation options.
   * @param options.willReadFrequently - Hint that pixels are read back frequently with `getImageData`.
   * @returns The 2D context, or `null` when unavailable.
   */
  getContext(contextId: "2d", options: { readonly willReadFrequently: true }): DecodeCanvasContext2D | null;
}

/** Environment callbacks for {@link createReusableImageDecoders}. */
export interface ReusableImageDecodersOptions {
  /**
   * Decodes raw image bytes into an `ImageBitmap`.
   *
   * @param bytes - Encoded image bytes.
   * @param mime - MIME type of the encoded image.
   * @param options - Optional bitmap decode options.
   * @returns The decoded bitmap.
   */
  decodeBitmap(bytes: ArrayBuffer, mime: string, options?: ImageBitmapOptions): Promise<ImageBitmap>;
  /**
   * Constructs a worker offscreen canvas with the given initial dimensions.
   *
   * @param width - Initial width in pixels.
   * @param height - Initial height in pixels.
   * @returns The created canvas.
   */
  createCanvas(width: number, height: number): DecodeCanvasLike;
  /** Initial width of the persistent canvas. Defaults to {@link DEFAULT_DECODE_CANVAS_SIZE}. */
  readonly initialWidth?: number;
  /** Initial height of the persistent canvas. Defaults to {@link DEFAULT_DECODE_CANVAS_SIZE}. */
  readonly initialHeight?: number;
}

/**
 * Builds an {@link ImageDecoders} implementation that lazily allocates one persistent `OffscreenCanvas` (512 x 512 by
 * default) and its 2D context, resizing only when a tile's dimensions differ.
 *
 * @param options - Platform bitmap decoder and canvas constructor.
 * @returns Reusable image decoders for one worker thread.
 */
export function createReusableImageDecoders(options: ReusableImageDecodersOptions): ImageDecoders {
  const initialWidth = options.initialWidth ?? DEFAULT_DECODE_CANVAS_SIZE;
  const initialHeight = options.initialHeight ?? DEFAULT_DECODE_CANVAS_SIZE;
  let cachedCanvas: DecodeCanvasLike | null = null;
  let cachedContext: DecodeCanvasContext2D | null = null;

  /**
   * Returns the persistent 2D context sized to `(width, height)`, allocating it on first use.
   *
   * @param width - Required tile width in pixels.
   * @param height - Required tile height in pixels.
   * @returns Ready 2D context and whether a resize already cleared the backing store.
   * @throws {Error} When the worker cannot create a 2D context.
   */
  const acquireContext = (
    width: number,
    height: number,
  ): { readonly context: DecodeCanvasContext2D; readonly resized: boolean } => {
    if (cachedCanvas === null || cachedContext === null) {
      const canvas = options.createCanvas(initialWidth, initialHeight);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (context === null) {
        throw new Error("2D context is not available in the worker");
      }
      cachedCanvas = canvas;
      cachedContext = context;
    }
    let resized = false;
    if (cachedCanvas.width !== width || cachedCanvas.height !== height) {
      cachedCanvas.width = width;
      cachedCanvas.height = height;
      resized = true;
    }
    return { context: cachedContext, resized };
  };

  return {
    async decodeToBitmap(bytes: ArrayBuffer, mime: string, bitmapOptions?: ImageBitmapOptions): Promise<ImageBitmap> {
      if (bitmapOptions === undefined) {
        return options.decodeBitmap(bytes, mime);
      }
      return options.decodeBitmap(bytes, mime, bitmapOptions);
    },
    async decodeToRgba8(bytes: ArrayBuffer, mime: string) {
      const bitmap = await options.decodeBitmap(bytes, mime, { colorSpaceConversion: "none" });
      // Canvas access below is strictly synchronous, so concurrent fetches on this worker never interleave here.
      try {
        const width = bitmap.width;
        const height = bitmap.height;
        const { context, resized } = acquireContext(width, height);
        if (!resized) {
          context.clearRect(0, 0, width, height);
        }
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, width, height).data;
        return {
          width,
          height,
          data: new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength),
        };
      } finally {
        bitmap.close();
      }
    },
  };
}

/** MIME type of each image kind. */
const MIME: Readonly<Partial<Record<JobKind, string>>> = {
  webp: "image/webp",
  "png-terrain": "image/png",
};

/**
 * Adds the asset version as the `v` query (design section 5). The version is the import time, so a new import changes
 * every URL and the browser cache cannot serve stale tiles.
 *
 * @param url - URL without the version.
 * @param version - Asset version.
 * @returns The URL with `v=<version>`.
 */
export function withVersion(url: string, version: number): string {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}v=${encodeURIComponent(String(version))}`;
}

/**
 * Runs one decode job: fetch, then the decoder of its kind.
 *
 * @param job - The job.
 * @param target - Transcode target for `ktx2`.
 * @param signal - Aborts the fetch and the work between steps.
 * @param deps - Environment.
 * @returns The payload, or `null` when the asset is missing.
 * @throws {DOMException} `AbortError` when the signal aborts.
 * @throws Any error of a decoder; the worker reports it as a failed result.
 */
export async function runDecodeJob(
  job: DecodeJob,
  target: TranscodeTarget,
  signal: AbortSignal,
  deps: JobDeps,
): Promise<unknown> {
  if (job.kind === "wwlk") {
    return runWwlkJob(job, signal, deps);
  }
  if (job.kind === "walk-index") {
    return runWalkIndexJob(job, signal, deps);
  }
  const bytes = await deps.fetchBytes(withVersion(job.url, job.version), signal);
  if (bytes === null) {
    deps.log("info", "decode.asset-missing", { kind: job.kind });
    return null;
  }
  throwIfAborted(signal);

  let payload: unknown;
  switch (job.kind) {
    case "ktx2": {
      const rawBytes = new Uint8Array(bytes);
      const header = deps.decoders.parseKtx2Header(rawBytes);
      const levels = Math.min(job.levels ?? header.levels, header.levels);
      if (
        (header.vkFormat === VK_FORMAT_R8G8B8A8_UNORM || header.vkFormat === VK_FORMAT_R8G8B8A8_SRGB) &&
        header.levelIndex !== undefined
      ) {
        payload = await decodeUncompressedRgba8Ktx2(rawBytes, header, levels, signal);
      } else {
        const result: Ktx2Result = await deps.transcoder.transcode(rawBytes, target, levels);
        payload = result;
      }
      break;
    }
    case "webp":
    case "png-terrain":
      payload = await decodeImage(job, bytes, deps.images);
      break;
    case "wmb2":
      payload = deps.decoders.decodeWmb2(bytes);
      break;
    case "wti1":
      payload = deps.decoders.decodeWti1(bytes);
      break;
    case "wmsh":
      payload = deps.decoders.decodeWmsh(bytes);
      break;
    case "coast":
      payload = bytes;
      break;
    case "json":
      payload = deps.decoders.parseIndexJson(job.index, new TextDecoder().decode(bytes));
      break;
  }

  return payload;
}

/** The part of `fetch` that {@link fetchContentAddressedWith} uses. */
export type FetchLike = (
  url: string,
  init: { readonly signal: AbortSignal },
) => Promise<{ readonly status: number; readonly ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;

/**
 * Fetches a content-addressed URL: 204 and 404 give `null`, any other non-2xx status throws.
 *
 * @param fetchImpl - `fetch` or a fake.
 * @param url - The URL, fetched as given.
 * @param signal - Aborts the fetch.
 * @returns The bytes, or `null` for 204 or 404.
 * @throws {Error} When the server answers with another error status.
 */
export async function fetchContentAddressedWith(
  fetchImpl: FetchLike,
  url: string,
  signal: AbortSignal,
): Promise<ArrayBuffer | null> {
  const response = await fetchImpl(url, { signal });
  if (response.status === 204 || response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`asset request failed with status ${String(response.status)}`);
  }
  return response.arrayBuffer();
}

/**
 * Runs a `wwlk` job: fetch, hash check, parse, convert.
 *
 * @param job - The job.
 * @param signal - Aborts the fetch and the work between steps.
 * @param deps - Environment.
 * @returns The cell payload, `{ error: "hash_mismatch" }`, or `null` when the file is missing.
 * @throws {DOMException} `AbortError` when the signal aborts.
 * @throws {FormatError} When the file does not parse.
 */
async function runWwlkJob(
  job: WwlkDecodeJob,
  signal: AbortSignal,
  deps: JobDeps,
): Promise<WwlkCellPayload | WwlkHashMismatch | null> {
  const bytes = await deps.fetchContentAddressed(job.url, signal);
  if (bytes === null) {
    deps.log("info", "decode.asset-missing", { kind: job.kind });
    return null;
  }
  throwIfAborted(signal);
  const digest = await deps.sha256Hex(bytes);
  throwIfAborted(signal);
  if (digest !== job.cell.sha256) {
    return { error: "hash_mismatch" };
  }
  const { cell } = job;
  const tile = deps.decoders.parseWwlk(new Uint8Array(bytes), {
    mapId: cell.mapId,
    ax: cell.ax,
    ay: cell.ay,
    wx: cell.wx,
    wy: cell.wy,
  });
  return buildWalkCell(tile, job.frame, job.structuresOnly);
}

/**
 * Runs a `walk-index` job: fetch and validate.
 *
 * @param job - The job.
 * @param signal - Aborts the fetch.
 * @param deps - Environment.
 * @returns The index, or `null` when it is missing.
 * @throws {DOMException} `AbortError` when the signal aborts.
 * @throws {FormatError} When the index breaks a rule.
 */
async function runWalkIndexJob(job: WalkIndexDecodeJob, signal: AbortSignal, deps: JobDeps): Promise<WalkIndex | null> {
  const bytes = await deps.fetchContentAddressed(job.url, signal);
  if (bytes === null) {
    deps.log("info", "decode.asset-missing", { kind: job.kind });
    return null;
  }
  throwIfAborted(signal);
  return deps.decoders.parseWalkIndex(new TextDecoder().decode(bytes), job.mapId);
}

/**
 * Decodes an image job with the MIME type of its kind. `png-terrain` and `webp` with `output: "rgba8"` give RGBA8
 * pixels; other `webp` jobs give an `ImageBitmap`.
 *
 * @param job - The image decode job.
 * @param bytes - Encoded image.
 * @param images - Browser image decoders.
 * @returns The bitmap or the RGBA8 result.
 */
function decodeImage(job: ImageDecodeJob, bytes: ArrayBuffer, images: ImageDecoders): Promise<unknown> {
  const mime = MIME[job.kind] ?? "application/octet-stream";
  if (job.kind === "png-terrain" || job.output === "rgba8") {
    return images.decodeToRgba8(bytes, mime);
  }
  const hasResize =
    typeof job.resizeWidth === "number" &&
    typeof job.resizeHeight === "number" &&
    Number.isInteger(job.resizeWidth) &&
    Number.isInteger(job.resizeHeight) &&
    job.resizeWidth > 0 &&
    job.resizeHeight > 0;
  if (hasResize) {
    return images.decodeToBitmap(bytes, mime, {
      resizeWidth: job.resizeWidth,
      resizeHeight: job.resizeHeight,
      resizeQuality: "medium",
    });
  }
  return images.decodeToBitmap(bytes, mime);
}

/**
 * Releases a discarded decode payload if it exposes a `close()` method (such as an `ImageBitmap`).
 * Errors thrown by `close()` are ignored so cleanup paths stay safe on already-closed or detached handles.
 *
 * @param payload - Discarded worker decode payload.
 */
export function closeClosablePayload(payload: unknown): void {
  if (typeof payload !== "object" || payload === null || !("close" in payload)) {
    return;
  }
  const closable = (payload as { readonly close: unknown }).close;
  if (typeof closable !== "function") {
    return;
  }
  try {
    (closable as () => void).call(payload);
  } catch {
    // Ignore close errors on already-closed or detached bitmap handles.
  }
}

/**
 * Throws the abort reason when the signal has aborted, so a cancelled job stops between steps.
 *
 * @param signal - The job's signal.
 * @throws {DOMException} `AbortError` when aborted.
 */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("the job was cancelled", "AbortError");
  }
}

/**
 * Decompresses a ZLIB-compressed (RFC 1950 `"deflate"`) byte slice using the standard Web Streams `DecompressionStream`.
 *
 * @param compressed - Compressed payload bytes.
 * @returns Inflated bytes.
 * @throws {Error} When `DecompressionStream` is unavailable or inflation fails.
 */
async function inflateZlib(compressed: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new Error("DecompressionStream is not available to decompress ZLIB KTX2 payloads");
  }
  const stream = new DecompressionStream("deflate");
  const writer = stream.writable.getWriter();
  // Copy into a standalone ArrayBuffer so Web Streams never receives a SharedArrayBuffer or oversized backing view.
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const writePromise = writer.write(copy).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  const reader = stream.readable.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      totalLength += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  await writePromise;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Parsed KTX2 header subset consumed by {@link decodeUncompressedRgba8Ktx2}. */
interface Ktx2HeaderMetadata {
  /** Level 0 width in texels. */
  readonly width: number;
  /** Level 0 height in texels. */
  readonly height: number;
  /** Array layer count (`>= 1`). */
  readonly layers: number;
  /** Supercompression scheme name. */
  readonly supercompression?: "none" | "basislz" | "zstd" | "zlib";
  /** Level index entries. */
  readonly levelIndex?: readonly Ktx2LevelSlice[];
}

/**
 * Extracts uncompressed RGBA8 mip levels from a KTX2 container (`VK_FORMAT_R8G8B8A8_UNORM` or `R8G8B8A8_SRGB`) with
 * `"none"` or `"zlib"` supercompression, bypassing the Basis Universal WASM transcoder.
 *
 * @param rawBytes - Full KTX2 file bytes.
 * @param header - Parsed KTX2 header metadata including `levelIndex`.
 * @param levels - Number of top mip levels to decode.
 * @param signal - Abort signal checked between mip levels.
 * @returns Decoded {@link Ktx2Result} with `format: "rgba8"`.
 * @throws {Error} When supercompression is unsupported or level byte lengths do not match RGBA8 dimensions.
 */
async function decodeUncompressedRgba8Ktx2(
  rawBytes: Uint8Array,
  header: Ktx2HeaderMetadata,
  levels: number,
  signal: AbortSignal,
): Promise<Ktx2Result> {
  const scheme = header.supercompression ?? "none";
  if (scheme !== "none" && scheme !== "zlib") {
    throw new Error(`unsupported KTX2 RGBA8 supercompression scheme: ${scheme}`);
  }
  const levelIndex = header.levelIndex ?? [];
  const images: TranscodedImage[] = [];

  for (let level = 0; level < levels; level += 1) {
    throwIfAborted(signal);
    const entry = levelIndex[level];
    if (entry === undefined) {
      throw new Error(`KTX2 level index missing level ${String(level)}`);
    }
    const stored = rawBytes.subarray(entry.byteOffset, entry.byteOffset + entry.byteLength);
    let inflated: Uint8Array;
    if (scheme === "zlib") {
      inflated = await inflateZlib(stored);
    } else {
      inflated = new Uint8Array(stored.byteLength);
      inflated.set(stored);
    }

    const width = Math.max(1, header.width >> level);
    const height = Math.max(1, header.height >> level);
    const bytesPerRow = width * 4;
    const layerBytes = bytesPerRow * height;
    const expectedTotal = layerBytes * header.layers;
    if (inflated.byteLength < expectedTotal) {
      throw new Error(
        `KTX2 RGBA8 level ${String(level)} is truncated: expected ${String(expectedTotal)} bytes, got ${String(inflated.byteLength)}`,
      );
    }

    for (let layer = 0; layer < header.layers; layer += 1) {
      let sliceBytes: Uint8Array;
      if (header.layers === 1 && inflated.byteLength === layerBytes) {
        sliceBytes = inflated;
      } else {
        const start = layer * layerBytes;
        sliceBytes = new Uint8Array(layerBytes);
        sliceBytes.set(inflated.subarray(start, start + layerBytes));
      }
      images.push({
        level,
        layer,
        width,
        height,
        bytesPerRow,
        blockRows: height,
        bytes: sliceBytes,
      });
    }
  }

  return {
    width: header.width,
    height: header.height,
    layers: header.layers,
    levels,
    format: "rgba8",
    images,
  };
}
