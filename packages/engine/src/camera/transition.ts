/**
 * Camera transition on the engine clock: a fly-to or tilt move with an easing curve, sampled at a given time.
 *
 * The transition holds no timer. The caller passes the clock time on every sample, so the transition follows the
 * engine clock (pause and time scale apply). A zero duration (reduced motion) completes on the first sample.
 *
 * This module is pure.
 */

import { createFlyPath, type FlyPath } from "./fly-to.js";
import { type CameraState, type ViewportSize } from "./state.js";

/** Result of sampling a transition. */
export interface TransitionSample {
  /** Camera state at the sampled time. */
  readonly state: CameraState;
  /** `true` when the transition has reached its end (or was cancelled and no longer drives the camera). */
  readonly done: boolean;
}

/** Options of {@link CameraTransition}. */
export interface CameraTransitionOptions {
  /** State at the start of the move. */
  readonly from: CameraState;
  /** State at the end of the move. */
  readonly to: CameraState;
  /** Drawing surface size in pixels. */
  readonly viewport: ViewportSize;
  /** Duration in seconds on the engine clock. `0` completes on the first sample. */
  readonly durationSec: number;
  /** Engine clock time in seconds at which the transition starts. */
  readonly startSec: number;
  /** Easing applied to the progress, a function from `[0, 1]` to `[0, 1]`. */
  readonly easing: (progress: number) => number;
}

/**
 * A fly-to or tilt move that the frame loop samples once per frame. It is cancelled by user input.
 */
export class CameraTransition {
  /** Path between the start and end states. */
  private readonly path: FlyPath;
  /** Options given at construction. */
  private readonly options: CameraTransitionOptions;
  /** `true` after the transition was cancelled. */
  private cancelled = false;
  /** State returned by the last sample, reported again after cancellation. */
  private lastState: CameraState;

  /**
   * Creates a transition and computes its path.
   *
   * @param options - Start and end states, viewport, timing and easing.
   * @throws {RangeError} When the duration is negative or not finite, or the states are invalid.
   */
  constructor(options: CameraTransitionOptions) {
    if (!Number.isFinite(options.durationSec) || options.durationSec < 0) {
      throw new RangeError(`transition duration must be a non-negative number, got ${options.durationSec}`);
    }
    if (!Number.isFinite(options.startSec)) {
      throw new RangeError(`transition start time must be finite, got ${options.startSec}`);
    }
    this.options = options;
    this.lastState = options.from;
    this.path = createFlyPath(options.from, options.to, options.viewport);
  }

  /**
   * Samples the transition at a clock time.
   *
   * @param nowSec - Engine clock time in seconds.
   * @returns The state at that time and whether the transition is finished.
   */
  sample(nowSec: number): TransitionSample {
    const { to, durationSec, startSec, easing } = this.options;
    if (this.cancelled) {
      return { state: this.lastState, done: true };
    }
    if (durationSec === 0 || nowSec >= startSec + durationSec) {
      this.lastState = to;
      return { state: to, done: true };
    }
    const progress = Math.max(0, (nowSec - startSec) / durationSec);
    const eased = easing(Math.min(1, progress));
    this.lastState = this.path.sample(eased);
    return { state: this.lastState, done: false };
  }

  /**
   * Cancels the transition. Later samples report `done` with the start state, and the caller stops driving the camera
   * from it. User input calls this to take over the camera.
   */
  cancel(): void {
    this.cancelled = true;
  }

  /**
   * Tells whether the transition was cancelled.
   *
   * @returns `true` after {@link CameraTransition.cancel} was called.
   */
  isCancelled(): boolean {
    return this.cancelled;
  }
}
