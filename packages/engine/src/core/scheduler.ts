import type { DecodeJob, DecodeOutcome } from "./workers.js";

/** Priority band for critical bootstrap or control requests. */
export const PRIORITY_BAND_CRITICAL = 0;

/** Priority band for coarse imagery overview tiles. */
export const PRIORITY_BAND_IMAGERY_OVERVIEW = 1_000_000;

/** Priority band for standard imagery tiles. */
export const PRIORITY_BAND_IMAGERY = 2_000_000;

/** Priority band for terrain DEM tiles. */
export const PRIORITY_BAND_DEM = 3_000_000;

/** Priority band for building mesh tiles. */
export const PRIORITY_BAND_BUILDINGS_MESH = 4_000_000;

/** Priority band for building texture assets. */
export const PRIORITY_BAND_BUILDINGS_TEX = 5_000_000;

/** Priority band for route overlay requests; runs after imagery and terrain DEM. */
export const PRIORITY_BAND_ROUTE = 6_000_000;

/** Priority band for walkability overlay requests; runs after imagery and terrain DEM. */
export const PRIORITY_BAND_WALKABILITY = 7_000_000;

/** Maximum local priority offset within a single priority band. */
const MAX_LOCAL_PRIORITY = 999_999;

/**
 * Combines a coarse priority band with a layer-local priority offset so lower-numbered bands always sort ahead of
 * higher-numbered bands.
 *
 * Finite `localPriority` values are clamped to `[0, 999_999]` (negative values clamp to `0`, values above `999_999`
 * clamp to `999_999`). Non-finite values (`NaN`, `Infinity`, `-Infinity`) are treated as `999_999` so malformed
 * priorities sort at the back of their band.
 *
 * @param band - Coarse band base (for example {@link PRIORITY_BAND_IMAGERY}).
 * @param localPriority - Layer-local priority offset where lower values run first.
 * @returns Combined numeric priority (`band + clampedLocalPriority`).
 */
export function schedulerPriority(band: number, localPriority: number): number {
  let clamped: number;
  if (!Number.isFinite(localPriority)) {
    clamped = MAX_LOCAL_PRIORITY;
  } else if (localPriority < 0) {
    clamped = 0;
  } else if (localPriority > MAX_LOCAL_PRIORITY) {
    clamped = MAX_LOCAL_PRIORITY;
  } else {
    clamped = localPriority;
  }
  return band + clamped;
}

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
