import { EngineError } from "../core/errors.js";
import type { Logger } from "../core/logger.js";
import type { DecodeJob, DecodeOutcome, TranscodeTarget, WorkerPool } from "../core/workers.js";
import { closeClosablePayload } from "./decode-jobs.js";
import {
  PROTOCOL_VERSION,
  type CancelMessage,
  type DecodeRequestMessage,
  type WorkerInbound,
  type WorkerOutbound,
} from "./protocol.js";

/**
 * The part of a `Worker` the pool uses. A fake implements it in tests.
 */
export interface WorkerLike {
  /**
   * Sends a message to the worker.
   *
   * @param message - The message.
   * @param transfer - Objects to transfer rather than copy.
   */
  postMessage(message: WorkerInbound, transfer?: Transferable[]): void;
  /** Stops the worker. */
  terminate(): void;
  /** Receives messages from the worker. */
  onmessage: ((event: MessageEvent<WorkerOutbound>) => void) | null;
  /** Receives uncaught errors of the worker. */
  onerror: ((event: ErrorEvent) => void) | null;
}

/**
 * Pool size rule (map-renderer W1): one worker per hardware thread, minus one for the main thread, and at least one.
 *
 * @param hardwareConcurrency - Logical processors reported by the browser.
 * @returns The number of workers.
 */
export function workerPoolSize(hardwareConcurrency: number): number {
  if (!Number.isFinite(hardwareConcurrency) || hardwareConcurrency < 1) {
    return 1;
  }
  return Math.max(1, Math.floor(hardwareConcurrency) - 1);
}

/** Default maximum number of concurrent fetch/decode jobs pipelined per worker to saturate HTTP/2. */
export const DEFAULT_MAX_CONCURRENT_PER_WORKER = 4;

/** Upper bound on decode worker count created by the engine composition root. */
export const MAX_DECODE_WORKERS = 8;

/** Maximum concurrent in-flight decode jobs pipelined per worker in the engine composition root. */
export const DECODE_MAX_CONCURRENT_PER_WORKER = 2;

/**
 * Options of {@link createWorkerPool}.
 */
export interface WorkerPoolOptions {
  /** Number of workers, from {@link workerPoolSize}. */
  readonly size: number;
  /**
   * Maximum concurrent in-flight jobs allowed per worker. Defaults to {@link DEFAULT_MAX_CONCURRENT_PER_WORKER}.
   * Values below 1 are clamped to 1.
   */
  readonly maxConcurrentPerWorker?: number;
  /**
   * Creates one worker. Called again when a worker crashes.
   *
   * @param index - Slot index.
   * @returns The worker.
   */
  readonly createWorker: (index: number) => WorkerLike;
  /** Logger of the worker component. Worker log records are re-emitted through it. */
  readonly logger: Logger;
}

/** A job the pool has posted to a worker and not yet finished. */
interface RunningJob {
  /** Job id. */
  readonly id: number;
  /** Resolves the caller's promise exactly once. */
  readonly settle: (outcome: DecodeOutcome) => void;
  /** Removes the abort listener once the job is finished. */
  readonly detach: () => void;
  /** `true` after the signal aborted; the worker slot remains occupied until the worker answers. */
  stale: boolean;
}

/** One worker and the bounded set of jobs currently in flight on it. */
interface Slot {
  /** Slot index. */
  readonly index: number;
  /** The worker. Replaced after a crash. */
  worker: WorkerLike;
  /** Active jobs keyed by job id. */
  readonly jobs: Map<number, RunningJob>;
}

/**
 * Resolves the per-worker concurrency bound from options.
 *
 * @param requested - Optional caller override.
 * @returns A positive integer concurrency bound.
 */
function resolveConcurrency(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested < 1) {
    return requested === undefined ? DEFAULT_MAX_CONCURRENT_PER_WORKER : 1;
  }
  return Math.max(1, Math.floor(requested));
}

/**
 * Creates the worker pool (map-renderer W1 to W5). Each worker pipelines up to `maxConcurrentPerWorker` concurrent jobs
 * (default 4) so network fetches overlap over HTTP/2 while spreading work least-loaded-first across workers. A job whose
 * signal aborts is marked stale: the worker is told to cancel and its result is ignored.
 *
 * @param options - Size, concurrency limit, worker factory and logger.
 * @returns The pool.
 */
export function createWorkerPool(options: WorkerPoolOptions): WorkerPool {
  const maxConcurrent = resolveConcurrency(options.maxConcurrentPerWorker);
  const workerCount = Math.max(1, options.size);
  const totalCapacity = workerCount * maxConcurrent;
  let nextId = 1;
  let activeJobs = 0;
  let disposed = false;
  const slots: Slot[] = [];

  /**
   * Finishes one job on a slot: frees its capacity, detaches the abort listener and settles the promise unless stale.
   *
   * @param slot - The slot that ran the job.
   * @param id - Completed job id.
   * @param outcome - The outcome from the worker.
   */
  const finish = (slot: Slot, id: number, outcome: DecodeOutcome): void => {
    const job = slot.jobs.get(id);
    if (job === undefined) {
      return;
    }
    slot.jobs.delete(id);
    activeJobs -= 1;
    job.detach();
    if (!job.stale) {
      job.settle(outcome);
    } else if (outcome.ok) {
      closeClosablePayload(outcome.payload);
    }
  };

  /**
   * Handles a message from a worker.
   *
   * @param slot - The slot the message came from.
   * @param event - The message event.
   */
  const onMessage = (slot: Slot, event: MessageEvent<WorkerOutbound>): void => {
    const message = event.data;
    if (message.type === "log") {
      relayLog(options.logger, message);
      return;
    }
    const job = slot.jobs.get(message.id);
    if (job === undefined) {
      if (message.ok) {
        closeClosablePayload(message.payload);
      }
      options.logger.warn("worker.unexpected-result", { id: message.id, slot: slot.index });
      return;
    }
    if (message.ok) {
      finish(slot, message.id, { ok: true, payload: message.payload, durationMs: message.durationMs });
      return;
    }
    if (message.code === "cancelled") {
      finish(slot, message.id, failure("the job was cancelled", "worker-failed", { id: job.id }));
      return;
    }
    finish(slot, message.id, failure(message.message, "worker-failed", { id: job.id }));
  };

  /**
   * Handles an uncaught error of a worker. Every in-flight job on the slot fails, and the slot gets a fresh worker.
   *
   * @param slot - The crashed slot.
   * @param event - The error event.
   */
  const onCrash = (slot: Slot, event: ErrorEvent): void => {
    options.logger.error("worker.crashed", new Error(event.message || "worker error"), { slot: slot.index });
    const crashedJobs = [...slot.jobs.values()];
    slot.jobs.clear();
    activeJobs -= crashedJobs.length;
    slot.worker.terminate();
    slot.worker = createAndWire(slot.index);
    for (const job of crashedJobs) {
      job.detach();
      if (!job.stale) {
        job.settle(failure("the worker crashed", "worker-failed", { id: job.id }));
      }
    }
  };

  /**
   * Picks the least-loaded worker slot that still has spare concurrency capacity.
   *
   * @returns The selected slot, or `undefined` when every worker is at its concurrency cap.
   */
  const pickSlot = (): Slot | undefined => {
    let best: Slot | undefined;
    let bestLoad = maxConcurrent;
    for (let i = 0; i < slots.length; i++) {
      const candidate = slots[i] as Slot;
      const load = candidate.jobs.size;
      if (load < bestLoad) {
        best = candidate;
        bestLoad = load;
        if (load === 0) {
          return best;
        }
      }
    }
    return best;
  };

  /**
   * Creates a worker and connects its handlers to a slot.
   *
   * @param index - Slot index.
   * @returns The worker.
   */
  const createAndWire = (index: number): WorkerLike => {
    const slot = slots[index];
    const worker = options.createWorker(index);
    worker.onmessage = (event: MessageEvent<WorkerOutbound>) => {
      if (slot !== undefined) {
        onMessage(slot, event);
      }
    };
    worker.onerror = (event: ErrorEvent) => {
      if (slot !== undefined) {
        onCrash(slot, event);
      }
    };
    return worker;
  };

  for (let index = 0; index < workerCount; index++) {
    const slot: Slot = { index, worker: undefined as unknown as WorkerLike, jobs: new Map<number, RunningJob>() };
    slots.push(slot);
    slot.worker = createAndWire(index);
  }

  return {
    get size(): number {
      return slots.length;
    },
    get idle(): number {
      return disposed ? 0 : totalCapacity - activeJobs;
    },
    run(job: DecodeJob, target: TranscodeTarget, signal: AbortSignal, traceparent?: string): Promise<DecodeOutcome> {
      if (disposed) {
        return Promise.resolve(failure("the worker pool is disposed", "worker-failed", {}));
      }
      if (signal.aborted) {
        return Promise.resolve(failure("the job was cancelled before it started", "worker-failed", {}));
      }
      const slot = pickSlot();
      if (slot === undefined) {
        return Promise.resolve(failure("no idle worker; the scheduler must check idle first", "worker-failed", {}));
      }

      const id = nextId;
      nextId += 1;
      return new Promise<DecodeOutcome>((resolve) => {
        const onAbort = (): void => {
          const running = slot.jobs.get(id);
          if (running === undefined || running.stale) {
            return;
          }
          running.stale = true;
          slot.worker.postMessage({ type: "cancel", id } satisfies CancelMessage);
          running.detach();
          resolve(failure("the job was cancelled", "worker-failed", { id }));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        const running: RunningJob = {
          id,
          settle: resolve,
          detach: () => {
            signal.removeEventListener("abort", onAbort);
          },
          stale: false,
        };
        slot.jobs.set(id, running);
        activeJobs += 1;
        const message: DecodeRequestMessage = {
          type: "decode",
          id,
          protocol: PROTOCOL_VERSION,
          job,
          target,
          traceparent,
        };
        slot.worker.postMessage(message);
      });
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      activeJobs = 0;
      for (const slot of slots) {
        const runningJobs = [...slot.jobs.values()];
        slot.jobs.clear();
        for (const running of runningJobs) {
          running.detach();
          if (!running.stale) {
            running.settle(failure("the worker pool was disposed", "worker-failed", {}));
          }
        }
        slot.worker.terminate();
      }
    },
  };
}

/**
 * Builds a failed outcome.
 *
 * @param message - English message.
 * @param code - Engine error code.
 * @param details - Flat details.
 * @returns The failure.
 */
function failure(
  message: string,
  code: "worker-failed",
  details: Record<string, string | number | boolean>,
): DecodeOutcome {
  return { ok: false, error: new EngineError(code, message, details) };
}

/**
 * Re-emits a worker log record through the main-thread logger at its level.
 *
 * @param logger - The worker logger.
 * @param message - The log message.
 */
function relayLog(logger: Logger, message: Extract<WorkerOutbound, { type: "log" }>): void {
  switch (message.level) {
    case "debug":
      logger.debug(message.event, message.fields);
      return;
    case "info":
      logger.info(message.event, message.fields);
      return;
    case "warn":
      logger.warn(message.event, message.fields);
      return;
    case "error": {
      const errorText = typeof message.fields.message === "string" ? message.fields.message : message.event;
      logger.error(message.event, new Error(errorText), message.fields);
      return;
    }
  }
}
