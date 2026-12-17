import type { MapFrame } from "../tiles/client-frame.js";
import type { WalkIndexCell } from "../tiles/walk-index.js";
import type { EngineError } from "./errors.js";

/** Decode job kinds (map-renderer W2). */
export type JobKind =
  "ktx2" | "webp" | "wmb2" | "wti1" | "wmsh" | "png-terrain" | "json" | "coast" | "wwlk" | "walk-index";

/**
 * Which JSON index a `json` job reads. The worker validates the text against the matching reader (design section 5);
 * `raw` only parses the JSON.
 */
export type JsonIndexKind = "foliage-index" | "buildings-index" | "raw";

/** Fields every job has. The URL already carries the asset version as its query (design section 5). */
export interface DecodeJobBase {
  /** Asset URL, without the version query. */
  readonly url: string;
  /** Asset version (`importedAtMs`). Sent as the `v` query and checked by the decoder. */
  readonly version: number;
}

/** A KTX2 texture job. */
export interface Ktx2DecodeJob extends DecodeJobBase {
  /** Discriminator. */
  readonly kind: "ktx2";
  /**
   * How many top mip levels to transcode. Only sampled levels are uploaded (design section 6), so the caller passes the
   * descriptor's `mipLevelCount`. All levels when absent.
   */
  readonly levels?: number;
}

/**
 * An image job: `webp` gives an `ImageBitmap` by default (or RGBA8 pixels when `output: "rgba8"`), `png-terrain` gives
 * RGBA8 pixels.
 */
export interface ImageDecodeJob extends DecodeJobBase {
  /** Discriminator. */
  readonly kind: "webp" | "png-terrain";
  /**
   * Output representation for `webp` jobs: `"bitmap"` (default) returns a transferable `ImageBitmap`, while `"rgba8"`
   * extracts interleaved RGBA8 pixels. Ignored for `png-terrain`, which always returns RGBA8 pixels.
   */
  readonly output?: "bitmap" | "rgba8";
  /** Optional target width in pixels for `createImageBitmap` resizing when both resize dimensions are positive integers. */
  readonly resizeWidth?: number;
  /** Optional target height in pixels for `createImageBitmap` resizing when both resize dimensions are positive integers. */
  readonly resizeHeight?: number;
}

/** A binary job whose payload is decoded by a pure format reader (`wmb2`, `wti1`, `wmsh`) or returned raw (`coast`). */
export interface BinaryDecodeJob extends DecodeJobBase {
  /** Discriminator. */
  readonly kind: "wmb2" | "wti1" | "wmsh" | "coast";
}

/** A JSON job. The worker parses the text and validates it against the index named by `index`. */
export interface JsonDecodeJob extends DecodeJobBase {
  /** Discriminator. */
  readonly kind: "json";
  /** The index the text is. `foliage-index` and `buildings-index` are validated; `raw` is only parsed. */
  readonly index: JsonIndexKind;
}

/**
 * A walk cell job. The file is content-addressed, so the job carries no `version` and the URL gets no `v` query. The
 * worker fetches `url`, checks the SHA-256 against `cell.sha256`, parses the file and converts it to draw data. Result:
 * `WwlkCellPayload`, `{ error: "hash_mismatch" }`, or `null` for a 204 or 404.
 */
export interface WwlkDecodeJob {
  /** Discriminator. */
  readonly kind: "wwlk";
  /** Full URL of the `.wwlk` file. */
  readonly url: string;
  /** The walk index entry of the cell, with its map id. */
  readonly cell: WalkIndexCell & { readonly mapId: number };
  /** Frame of the cell's map. */
  readonly frame: MapFrame;
  /** Omit the raster from the result. */
  readonly structuresOnly: boolean;
}

/**
 * A walk index job: the worker fetches `url` (served `no-cache`, no `v` query) and returns the validated `WalkIndex`,
 * or `null` for a 204 or 404.
 */
export interface WalkIndexDecodeJob {
  /** Discriminator. */
  readonly kind: "walk-index";
  /** Full URL of the walk `index.json`. */
  readonly url: string;
  /** Map the index must belong to. */
  readonly mapId: number;
}

/** One job for a worker, discriminated by `kind`. */
export type DecodeJob =
  Ktx2DecodeJob | ImageDecodeJob | BinaryDecodeJob | JsonDecodeJob | WwlkDecodeJob | WalkIndexDecodeJob;

/** Texture target a `ktx2` job transcodes to, chosen from the capabilities (decision D3). */
export type TranscodeTarget = "bc7-rgba" | "astc-4x4" | "etc2-rgba8" | "rgba32";

/** A successful decode. `payload` is the decoder's typed output; the caller knows the type from the job kind. */
export interface DecodeSuccess<T = unknown> {
  /** Discriminator. */
  readonly ok: true;
  /** The payload. Typed arrays and image bitmaps in it were transferred to the main thread. */
  readonly payload: T;
  /** Worker-side time of the decode in milliseconds. */
  readonly durationMs: number;
}

/** A failed decode. Stale results (the job was cancelled) are never delivered, so there is no stale variant. */
export interface DecodeFailure {
  /** Discriminator. */
  readonly ok: false;
  /** The error, with code `worker-failed`. */
  readonly error: EngineError;
}

/** Outcome of one job. */
export type DecodeOutcome<T = unknown> = DecodeSuccess<T> | DecodeFailure;

/**
 * Pool of decode workers (map-renderer W1 to W4). The main thread never parses binary formats or transcodes textures.
 */
export interface WorkerPool {
  /** Number of workers. */
  readonly size: number;
  /** Workers without a job. */
  readonly idle: number;
  /**
   * Runs one job on an idle worker. Aborting the signal marks the job stale: the worker is told to cancel, and the
   * result is discarded when it arrives.
   *
   * @param job - The job.
   * @param target - Transcode target for `ktx2` jobs; ignored for other kinds.
   * @param signal - Aborts the job. An aborted job resolves with `ok: false` and code `worker-failed`.
   * @param traceparent - W3C trace context of the caller, forwarded to the worker's log records.
   * @returns The outcome.
   */
  run(job: DecodeJob, target: TranscodeTarget, signal: AbortSignal, traceparent?: string): Promise<DecodeOutcome>;
  /**
   * Terminates every worker. Pending jobs resolve with `ok: false`.
   */
  dispose(): void;
}
