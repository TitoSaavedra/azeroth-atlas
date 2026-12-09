import type { EngineError } from './errors.js';

/** Decode job kinds (map-renderer W2). */
export type JobKind = 'ktx2' | 'webp' | 'wmb2' | 'wti1' | 'wmsh' | 'png-terrain' | 'json';

/**
 * One job for a worker. The URL already carries the asset version as its query (design section 5).
 */
export interface DecodeJob {
  /** What to fetch and decode. */
  readonly kind: JobKind;
  /** Asset URL, without the version query. */
  readonly url: string;
  /** Asset version (`importedAtMs`). Sent as the `v` query and checked by the decoder. */
  readonly version: number;
  /**
   * For `ktx2` jobs: how many top mip levels to transcode. Only sampled levels are uploaded (design section 6), so the
   * caller passes the descriptor's `mipLevelCount`. All levels when absent.
   */
  readonly levels?: number;
}

/** Texture target a `ktx2` job transcodes to, chosen from the capabilities (decision D3). */
export type TranscodeTarget = 'bc7-rgba' | 'astc-4x4' | 'etc2-rgba8' | 'rgba32';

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
