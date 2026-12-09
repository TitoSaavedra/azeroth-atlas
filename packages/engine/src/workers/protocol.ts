import type { DecodeJob, TranscodeTarget } from "../core/workers.js";
import type { LogLevel } from "../core/logger.js";

/** Message protocol version. A worker and a main thread built from different versions must not talk. */
export const PROTOCOL_VERSION = 1;

/** Main thread to worker: run one decode job. */
export interface DecodeRequestMessage {
  /** Discriminator. */
  readonly type: "decode";
  /** Job id, unique per pool. */
  readonly id: number;
  /** Protocol version. */
  readonly protocol: number;
  /** What to fetch and decode. */
  readonly job: DecodeJob;
  /** Transcode target for `ktx2` jobs. */
  readonly target: TranscodeTarget;
  /** W3C trace context of the caller, for the worker's log records. */
  readonly traceparent: string | undefined;
}

/** Main thread to worker: stop a job. The worker still answers with a `cancelled` result. */
export interface CancelMessage {
  /** Discriminator. */
  readonly type: "cancel";
  /** Job id to cancel. */
  readonly id: number;
}

/** Any message from the main thread. */
export type WorkerInbound = DecodeRequestMessage | CancelMessage;

/** A finished job. Every decode request gets exactly one result, so the worker slot is always freed. */
export type ResultMessage =
  | {
      /** Discriminator. */
      readonly type: "result";
      /** Job id. */
      readonly id: number;
      /** Success marker. */
      readonly ok: true;
      /** Decoder output. Transferred buffers and bitmaps are listed in the transfer list. */
      readonly payload: unknown;
      /** Decode time in the worker, in milliseconds. */
      readonly durationMs: number;
    }
  | {
      /** Discriminator. */
      readonly type: "result";
      /** Job id. */
      readonly id: number;
      /** Failure marker. */
      readonly ok: false;
      /** `cancelled` when the job was stopped, `failed` for any other error. */
      readonly code: "cancelled" | "failed";
      /** English message without secrets. */
      readonly message: string;
    };

/** A log record from the worker, re-emitted by the main thread so it carries the caller's trace. */
export interface LogMessage {
  /** Discriminator. */
  readonly type: "log";
  /** Severity. */
  readonly level: LogLevel;
  /** Dotted English event name. */
  readonly event: string;
  /** Flat fields. */
  readonly fields: Readonly<Record<string, unknown>>;
}

/** Any message from the worker. */
export type WorkerOutbound = ResultMessage | LogMessage;

/**
 * Lists every transferable in a decoder payload, so the worker can transfer them instead of copying (map-renderer W3).
 * Walks objects and arrays; a shared buffer is listed once; cycles are not followed.
 *
 * @param payload - The decoder output.
 * @returns Transferable objects (ArrayBuffers and ImageBitmaps).
 */
export function collectTransferables(payload: unknown): Transferable[] {
  const found = new Set<Transferable>();
  const seen = new Set<object>();

  /**
   * Visits one value.
   *
   * @param value - Any value of the payload.
   * @param depth - Current nesting depth; deeper values are not visited.
   */
  const visit = (value: unknown, depth: number): void => {
    if (value === null || typeof value !== "object" || depth > 8 || seen.has(value)) {
      return;
    }
    seen.add(value);
    if (value instanceof ArrayBuffer) {
      found.add(value);
      return;
    }
    if (ArrayBuffer.isView(value)) {
      if (value.buffer instanceof ArrayBuffer) {
        found.add(value.buffer);
      }
      return;
    }
    if (typeof ImageBitmap !== "undefined" && value instanceof ImageBitmap) {
      found.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item, depth + 1);
      }
      return;
    }
    for (const inner of Object.values(value)) {
      visit(inner, depth + 1);
    }
  };

  visit(payload, 0);
  return [...found];
}
