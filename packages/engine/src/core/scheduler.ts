import type { DecodeJob, DecodeOutcome } from './workers.js';

/**
 * A request from a layer to decode one asset.
 */
export interface ScheduleRequest {
  /** What to decode. */
  readonly job: DecodeJob;
  /** Lower values run first. Layers use camera distance or screen-space error (map-renderer F5). */
  readonly priority: number;
  /** Aborting marks the request stale. Stale requests are dropped before dispatch or on arrival. */
  readonly signal: AbortSignal;
  /**
   * Receives the outcome. Called on the main thread, during the frame's completion step, never for stale requests.
   *
   * @param outcome - The decode outcome.
   */
  onResult(outcome: DecodeOutcome): void;
}

/**
 * Main-thread scheduler in front of the worker pool: priority order, cancellation and completion routing (design
 * section 5). Results are delivered in the frame, not in a worker callback.
 */
export interface Scheduler {
  /**
   * Queues a request. A request with an already aborted signal is dropped.
   *
   * @param request - The request.
   */
  request(request: ScheduleRequest): void;
  /**
   * Delivers finished results to their `onResult` callbacks.
   *
   * @returns The number of results delivered.
   */
  drainCompletions(): number;
  /** `true` when finished results are waiting for the next frame. */
  readonly hasCompletions: boolean;
  /** Requests waiting for a worker. */
  readonly queued: number;
  /** Requests running in workers. */
  readonly inFlight: number;
  /** Cancels everything and stops dispatching. */
  dispose(): void;
}
