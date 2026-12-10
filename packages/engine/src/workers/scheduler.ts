/**
 * Main-thread scheduler in front of the worker pool (map-renderer F5, design section 5). This is a thin adapter: the
 * priority order, the cancellation and the staleness live in the pure `budget/request-scheduler.ts`. The adapter maps
 * each `ScheduleRequest` to one scheduler key, bridges its `AbortSignal` to the scheduler and to the pool, and holds
 * finished results until the frame's completion step.
 */

import type { Logger } from "../core/logger.js";
import type { ScheduleRequest, Scheduler } from "../core/scheduler.js";
import type { DecodeOutcome, TranscodeTarget, WorkerPool } from "../core/workers.js";
import { RequestScheduler } from "../budget/request-scheduler.js";
import { closeClosablePayload } from "./decode-jobs.js";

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

/** A request the adapter still tracks, until it completes or is cancelled. */
interface LiveRequest {
  /** The request as the layer gave it. */
  readonly request: ScheduleRequest;
  /** Listener that cancels the request when the layer aborts its signal. */
  readonly onAbort: () => void;
  /** Current lifecycle state used for O(1) queue and in-flight counts. */
  state: "queued" | "in-flight";
}

/** A finished job waiting for the next frame. */
interface Completed {
  /** The request that asked for the job. */
  readonly request: ScheduleRequest;
  /** The outcome. */
  readonly outcome: DecodeOutcome;
}

/**
 * Creates the main-thread scheduler. Requests are dispatched in priority order to idle workers. A request whose signal is
 * aborted is cancelled in the scheduler and its job is aborted in the worker pool, and its result is never delivered.
 * Finished results wait for the frame's completion step.
 *
 * @param deps - Pool, target, trace context, wake callback and logger.
 * @returns The scheduler.
 */
export function createScheduler(deps: SchedulerDeps): Scheduler {
  const scheduler = new RequestScheduler<number, ScheduleRequest>();
  const live = new Map<number, LiveRequest>();
  let completed: Completed[] = [];
  let nextKey = 1;
  let queuedCount = 0;
  let inFlightCount = 0;
  let disposed = false;

  /**
   * Stops tracking a request, updates O(1) counters, and removes its abort listener.
   *
   * @param key - Scheduler key of the request. Unknown keys are ignored.
   */
  const forget = (key: number): void => {
    const entry = live.get(key);
    if (entry !== undefined) {
      if (entry.state === "queued") {
        queuedCount -= 1;
      } else {
        inFlightCount -= 1;
      }
      entry.request.signal.removeEventListener("abort", entry.onAbort);
      live.delete(key);
    }
  };

  /**
   * Dispatches the most urgent pending requests to idle workers.
   */
  const pump = (): void => {
    while (!disposed && deps.pool.idle > 0) {
      const next = scheduler.take();
      if (next === undefined) {
        return;
      }
      const { key, payload: request, token } = next;
      const entry = live.get(key);
      if (entry !== undefined && entry.state === "queued") {
        entry.state = "in-flight";
        queuedCount -= 1;
        inFlightCount += 1;
      }
      const controller = new AbortController();
      token.onCancel(() => {
        controller.abort();
      });
      void deps.pool
        .run(request.job, deps.target(), controller.signal, deps.traceparent())
        .then((outcome: DecodeOutcome) => {
          const wanted = scheduler.isWanted(key);
          scheduler.complete(key);
          forget(key);
          if (wanted && !disposed) {
            completed.push({ request, outcome });
            deps.wake();
          } else if (outcome.ok) {
            closeClosablePayload(outcome.payload);
          }
        })
        .catch((cause: unknown) => {
          scheduler.complete(key);
          forget(key);
          if (token.isCancelled()) {
            deps.logger.debug("scheduler.cancelled", { kind: request.job.kind });
          } else {
            deps.logger.error("scheduler.dispatch-failed", cause, { kind: request.job.kind });
          }
        })
        .finally(pump);
    }
  };

  return {
    request(request: ScheduleRequest): void {
      if (disposed || request.signal.aborted) {
        return;
      }
      const key = nextKey;
      nextKey += 1;
      const onAbort = (): void => {
        scheduler.cancel(key);
        forget(key);
      };
      live.set(key, { request, onAbort, state: "queued" });
      queuedCount += 1;
      request.signal.addEventListener("abort", onAbort, { once: true });
      scheduler.request(key, request.priority, request);
      pump();
    },
    drainCompletions(): number {
      if (completed.length === 0) {
        return 0;
      }
      const batch = completed;
      completed = [];
      let delivered = 0;
      for (const { request, outcome } of batch) {
        if (request.signal.aborted) {
          if (outcome.ok) {
            closeClosablePayload(outcome.payload);
          }
          continue;
        }
        delivered += 1;
        try {
          request.onResult(outcome);
        } catch (cause: unknown) {
          deps.logger.error("scheduler.result-handler-failed", cause, { kind: request.job.kind });
        }
      }
      return delivered;
    },
    get hasCompletions(): boolean {
      return completed.length > 0;
    },
    get queued(): number {
      return queuedCount;
    },
    get inFlight(): number {
      return inFlightCount;
    },
    dispose(): void {
      disposed = true;
      for (const key of live.keys()) {
        scheduler.cancel(key);
        forget(key);
      }
      for (const item of completed) {
        if (item.outcome.ok) {
          closeClosablePayload(item.outcome.payload);
        }
      }
      completed = [];
    },
  };
}
