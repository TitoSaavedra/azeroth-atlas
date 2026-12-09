/**
 * Tween: a scalar moved from one value to another over engine-clock time, with an easing and callbacks.
 *
 * A tween holds no timer. Its owner calls {@link Tween.step} with the clock time once per frame. A zero duration (reduced
 * motion) completes on the first step with the end value.
 *
 * This module is pure.
 */

import { type Easing, linear } from "./easing.js";

/** Options of {@link Tween}. */
export interface TweenOptions {
  /** Start value. */
  readonly from: number;
  /** End value. */
  readonly to: number;
  /** Duration in seconds on the engine clock, `>= 0`. `0` completes on the first step. */
  readonly durationSec: number;
  /** Engine clock time in seconds at which the tween starts. */
  readonly startSec: number;
  /** Easing of the progress. Defaults to linear. */
  readonly easing?: Easing;
  /** Called with the eased value after every step, including the last one. */
  readonly onUpdate?: (value: number) => void;
  /** Called once when the tween finishes, after the last update. Not called when cancelled. */
  readonly onDone?: () => void;
}

/**
 * A scalar tween on the engine clock.
 */
export class Tween {
  /** Options given at construction. */
  private readonly options: TweenOptions;
  /** Easing in use. */
  private readonly easing: Easing;
  /** `true` once the tween has finished or was cancelled. */
  private finished = false;
  /** Last value reported to `onUpdate`. */
  private value: number;

  /**
   * Creates a tween. It does not report a value until the first {@link Tween.step}.
   *
   * @param options - Values, timing, easing and callbacks.
   * @throws {RangeError} When the duration is negative or a value is not finite.
   */
  constructor(options: TweenOptions) {
    if (!Number.isFinite(options.durationSec) || options.durationSec < 0) {
      throw new RangeError(`tween duration must be a non-negative number, got ${options.durationSec}`);
    }
    if (!Number.isFinite(options.from) || !Number.isFinite(options.to) || !Number.isFinite(options.startSec)) {
      throw new RangeError("tween values and start time must be finite");
    }
    this.options = options;
    this.easing = options.easing ?? linear;
    this.value = options.from;
  }

  /**
   * Advances the tween to a clock time and reports the value.
   *
   * @param nowSec - Engine clock time in seconds.
   * @returns `true` when the tween has finished on this step (or had already finished).
   */
  step(nowSec: number): boolean {
    if (this.finished) {
      return true;
    }
    const { from, to, durationSec, startSec, onUpdate, onDone } = this.options;
    const progress = durationSec === 0 ? 1 : Math.min(1, Math.max(0, (nowSec - startSec) / durationSec));
    this.value = progress >= 1 ? to : from + (to - from) * this.easing(progress);
    onUpdate?.(this.value);
    if (progress >= 1) {
      this.finished = true;
      onDone?.();
      return true;
    }
    return false;
  }

  /**
   * Stops the tween without calling `onDone`. The last reported value stays.
   */
  cancel(): void {
    this.finished = true;
  }

  /**
   * Returns the last value reported to `onUpdate`, or the start value before the first step.
   *
   * @returns The current tween value.
   */
  current(): number {
    return this.value;
  }

  /**
   * Tells whether the tween has finished or was cancelled.
   *
   * @returns `true` when the tween no longer needs frames.
   */
  isFinished(): boolean {
    return this.finished;
  }
}
