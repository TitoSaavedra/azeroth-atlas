import type { LogLevel } from '../core/logger.js';
import type { DecodeJob, JobKind, JsonIndexKind, TranscodeTarget } from '../core/workers.js';
import type { Ktx2Result, Ktx2Transcoder } from './basis.js';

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
  parseKtx2Header(bytes: Uint8Array): { readonly width: number; readonly height: number; readonly layers: number; readonly levels: number };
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
   * @returns The bitmap.
   */
  decodeToBitmap(bytes: ArrayBuffer, mime: string): Promise<ImageBitmap>;
  /**
   * Decodes an image to RGBA8 pixels, row by row from the top.
   *
   * @param bytes - The encoded image.
   * @param mime - MIME type of the image.
   * @returns Size and pixels.
   */
  decodeToRgba8(bytes: ArrayBuffer, mime: string): Promise<{ readonly width: number; readonly height: number; readonly data: Uint8Array }>;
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

/** MIME type of each image kind. */
const MIME: Readonly<Partial<Record<JobKind, string>>> = {
  webp: 'image/webp',
  'png-terrain': 'image/png',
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
  const separator = url.includes('?') ? '&' : '?';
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
  const startedMs = deps.now();
  deps.log('debug', 'decode.start', { kind: job.kind, version: job.version });

  const bytes = await deps.fetchBytes(withVersion(job.url, job.version), signal);
  if (bytes === null) {
    deps.log('info', 'decode.asset-missing', { kind: job.kind });
    return null;
  }
  throwIfAborted(signal);

  let payload: unknown;
  switch (job.kind) {
    case 'ktx2': {
      const header = deps.decoders.parseKtx2Header(new Uint8Array(bytes));
      const levels = Math.min(job.levels ?? header.levels, header.levels);
      const result: Ktx2Result = await deps.transcoder.transcode(new Uint8Array(bytes), target, levels);
      payload = result;
      break;
    }
    case 'webp':
    case 'png-terrain':
      payload = await decodeImage(job.kind, bytes, deps.images);
      break;
    case 'wmb2':
      payload = deps.decoders.decodeWmb2(bytes);
      break;
    case 'wti1':
      payload = deps.decoders.decodeWti1(bytes);
      break;
    case 'wmsh':
      payload = deps.decoders.decodeWmsh(bytes);
      break;
    case 'json':
      payload = deps.decoders.parseIndexJson(job.index, new TextDecoder().decode(bytes));
      break;
  }

  deps.log('debug', 'decode.end', { kind: job.kind, durationMs: deps.now() - startedMs });
  return payload;
}

/**
 * Decodes an image job with the MIME type of its kind. `webp` gives a bitmap; `png-terrain` gives RGBA8 pixels.
 *
 * @param kind - The job kind.
 * @param bytes - Encoded image.
 * @param images - Browser image decoders.
 * @returns The bitmap or the RGBA8 result.
 */
function decodeImage(kind: JobKind, bytes: ArrayBuffer, images: ImageDecoders): Promise<unknown> {
  const mime = MIME[kind] ?? 'application/octet-stream';
  if (kind === 'png-terrain') {
    return images.decodeToRgba8(bytes, mime);
  }
  return images.decodeToBitmap(bytes, mime);
}

/**
 * Throws the abort reason when the signal has aborted, so a cancelled job stops between steps.
 *
 * @param signal - The job's signal.
 * @throws {DOMException} `AbortError` when aborted.
 */
export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException('the job was cancelled', 'AbortError');
  }
}
