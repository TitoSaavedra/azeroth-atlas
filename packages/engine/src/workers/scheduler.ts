import type { Logger } from '../core/logger.js';
import type { ScheduleRequest, Scheduler } from '../core/scheduler.js';
import type { DecodeOutcome, TranscodeTarget, WorkerPool } from '../core/workers.js';

/**
 * Dependencies of {@link createScheduler}.
 */
export interface SchedulerDeps {
  /** The worker pool that runs the jobs. */
  readonly pool: WorkerPool;
  /** Transcode target for `ktx2` jobs, from the capabilities. */
  readonly target: () => TranscodeTarget;
  /** Trace context of the current span, forwarded with each job. */
  readonly traceparent: () => string | undefined;
  /** Wakes the frame loop when a result is ready for delivery. */
  readonly wake: () => void;
  /** Logger of the scheduler. */
  readonly logger: Logger;
}

/** A request waiting for a worker, with its arrival order. */
interface Queued {
  /** The request. */
  readonly request: ScheduleRequest;
  /** Arrival sequence, so equal priorities keep their order. */
  readonly sequence: number;
}

/** A finished job waiting for the next frame. */
interface Completed {
  /** The request that asked for the job. */
  readonly request: ScheduleRequest;
  /** The outcome. */
  readonly outcome: DecodeOutcome;
}

/**
 * Inserts a queued request keeping the queue sorted by priority, then arrival.
 *
 * @param queue - The sorted queue, modified in place.
 * @param item - The request to insert.
 */
function insertSorted(queue: Queued[], item: Queued): void {
  let low = 0;
  let high = queue.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const other = queue[mid];
    if (other !== undefined && (other.request.priority < item.request.priority ||
      (other.request.priority === item.request.priority && other.sequence < item.sequence))) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  queue.splice(low, 0, item);
}

/**
 * Creates the main-thread scheduler (map-renderer F5, design section 5). Requests are dispatched in priority order to
 * idle workers. Aborted requests are dropped before dispatch and their results are never delivered. Finished results
 * wait for the frame's completion step.
 *
 * @param deps - Pool, target, trace context, wake callback and logger.
 * @returns The scheduler.
 */
export function createScheduler(deps: SchedulerDeps): Scheduler {
  let queue: Queued[] = [];
  let completed: Completed[] = [];
  let sequence = 0;
  let running = 0;
  let disposed = false;

  /**
   * Dispatches queued requests to idle workers.
   */
  const pump = (): void => {
    while (!disposed && deps.pool.idle > 0) {
      const next = queue.shift();
      if (next === undefined) {
        return;
      }
      const { request } = next;
      if (request.signal.aborted) {
        continue;
      }
      running += 1;
      const target = deps.target();
      void deps.pool
        .run(request.job, target, request.signal, deps.traceparent())
        .then((outcome: DecodeOutcome) => {
          running -= 1;
          if (!request.signal.aborted && !disposed) {
            completed.push({ request, outcome });
            deps.wake();
          }
          pump();
        })
        .catch((cause: unknown) => {
          running -= 1;
          deps.logger.error('scheduler.dispatch-failed', cause, { kind: request.job.kind });
          pump();
        });
    }
  };

  return {
    request(request: ScheduleRequest): void {
      if (disposed || request.signal.aborted) {
        return;
      }
      sequence += 1;
      insertSorted(queue, { request, sequence });
      pump();
    },
    drainCompletions(): number {
      if (completed.length === 0) {
        return 0;
      }
      const batch = completed;
      completed = [];
      for (const { request, outcome } of batch) {
        try {
          request.onResult(outcome);
        } catch (cause: unknown) {
          deps.logger.error('scheduler.result-handler-failed', cause, { kind: request.job.kind });
        }
      }
      return batch.length;
    },
    get hasCompletions(): boolean {
      return completed.length > 0;
    },
    get queued(): number {
      return queue.length;
    },
    get inFlight(): number {
      return running;
    },
    dispose(): void {
      disposed = true;
      queue = [];
      completed = [];
    },
  };
}
