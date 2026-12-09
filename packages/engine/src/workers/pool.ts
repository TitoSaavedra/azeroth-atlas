import { EngineError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import type { DecodeJob, DecodeOutcome, TranscodeTarget, WorkerPool } from '../core/workers.js';
import { PROTOCOL_VERSION, type CancelMessage, type DecodeRequestMessage, type WorkerInbound, type WorkerOutbound } from './protocol.js';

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

/**
 * Options of {@link createWorkerPool}.
 */
export interface WorkerPoolOptions {
  /** Number of workers, from {@link workerPoolSize}. */
  readonly size: number;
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
  /** `true` after the signal aborted; the worker is still busy until it answers. */
  stale: boolean;
}

/** One worker and the job it runs. */
interface Slot {
  /** Slot index. */
  readonly index: number;
  /** The worker. Replaced after a crash. */
  worker: WorkerLike;
  /** The running job, or `undefined` when idle. */
  job: RunningJob | undefined;
}

/**
 * Creates the worker pool (map-renderer W1 to W5). Each worker runs one job at a time. A job whose signal aborts is
 * stale: the worker is told to cancel and its result is ignored.
 *
 * @param options - Size, worker factory and logger.
 * @returns The pool.
 */
export function createWorkerPool(options: WorkerPoolOptions): WorkerPool {
  let nextId = 1;
  let disposed = false;
  const slots: Slot[] = [];

  /**
   * Finishes a job: frees the slot, detaches the abort listener and settles the promise unless the job is stale.
   *
   * @param slot - The slot that ran the job.
   * @param outcome - The outcome from the worker.
   */
  const finish = (slot: Slot, outcome: DecodeOutcome): void => {
    const job = slot.job;
    slot.job = undefined;
    if (job === undefined) {
      return;
    }
    job.detach();
    if (!job.stale) {
      job.settle(outcome);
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
    if (message.type === 'log') {
      relayLog(options.logger, message);
      return;
    }
    const job = slot.job;
    if (job === undefined || job.id !== message.id) {
      options.logger.warn('worker.unexpected-result', { id: message.id, slot: slot.index });
      return;
    }
    if (message.ok) {
      finish(slot, { ok: true, payload: message.payload, durationMs: message.durationMs });
      return;
    }
    if (message.code === 'cancelled') {
      finish(slot, failure('the job was cancelled', 'worker-failed', { id: job.id }));
      return;
    }
    finish(slot, failure(message.message, 'worker-failed', { id: job.id }));
  };

  /**
   * Handles an uncaught error of a worker. The job fails, and the slot gets a new worker.
   *
   * @param slot - The crashed slot.
   * @param event - The error event.
   */
  const onCrash = (slot: Slot, event: ErrorEvent): void => {
    options.logger.error('worker.crashed', new Error(event.message || 'worker error'), { slot: slot.index });
    const job = slot.job;
    slot.worker.terminate();
    slot.worker = createAndWire(slot.index);
    if (job !== undefined) {
      finish(slot, failure('the worker crashed', 'worker-failed', { id: job.id }));
    }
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

  for (let index = 0; index < Math.max(1, options.size); index++) {
    const slot: Slot = { index, worker: undefined as unknown as WorkerLike, job: undefined };
    slots.push(slot);
    slot.worker = createAndWire(index);
  }

  return {
    get size(): number {
      return slots.length;
    },
    get idle(): number {
      return slots.filter((slot) => slot.job === undefined).length;
    },
    run(job: DecodeJob, target: TranscodeTarget, signal: AbortSignal, traceparent?: string): Promise<DecodeOutcome> {
      if (disposed) {
        return Promise.resolve(failure('the worker pool is disposed', 'worker-failed', {}));
      }
      if (signal.aborted) {
        return Promise.resolve(failure('the job was cancelled before it started', 'worker-failed', {}));
      }
      const slot = slots.find((candidate) => candidate.job === undefined);
      if (slot === undefined) {
        return Promise.resolve(failure('no idle worker; the scheduler must check idle first', 'worker-failed', {}));
      }

      const id = nextId;
      nextId += 1;
      return new Promise<DecodeOutcome>((resolve) => {
        const onAbort = (): void => {
          const running = slot.job;
          if (running === undefined || running.id !== id || running.stale) {
            return;
          }
          running.stale = true;
          slot.worker.postMessage({ type: 'cancel', id } satisfies CancelMessage);
          running.detach();
          resolve(failure('the job was cancelled', 'worker-failed', { id }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        const running: RunningJob = {
          id,
          settle: resolve,
          detach: () => signal.removeEventListener('abort', onAbort),
          stale: false,
        };
        slot.job = running;
        const message: DecodeRequestMessage = {
          type: 'decode',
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
      for (const slot of slots) {
        const running = slot.job;
        slot.job = undefined;
        running?.detach();
        running?.settle(failure('the worker pool was disposed', 'worker-failed', {}));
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
function failure(message: string, code: 'worker-failed', details: Record<string, string | number | boolean>): DecodeOutcome {
  return { ok: false, error: new EngineError(code, message, details) };
}

/**
 * Re-emits a worker log record through the main-thread logger at its level.
 *
 * @param logger - The worker logger.
 * @param message - The log message.
 */
function relayLog(logger: Logger, message: Extract<WorkerOutbound, { type: 'log' }>): void {
  switch (message.level) {
    case 'debug':
      logger.debug(message.event, message.fields);
      return;
    case 'info':
      logger.info(message.event, message.fields);
      return;
    case 'warn':
      logger.warn(message.event, message.fields);
      return;
    case 'error':
      logger.error(message.event, new Error(String(message.fields.message ?? message.event)), message.fields);
      return;
  }
}
