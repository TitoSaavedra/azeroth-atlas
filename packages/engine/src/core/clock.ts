/**
 * The engine clock: the single time source for animation (map-renderer A1). The implementation is the `EngineClock` class
 * in `clock/engine-clock.ts`. This file defines the interface the core uses and the part the public facade exposes.
 * Times are in seconds; `advance` takes the raw frame timestamp in milliseconds.
 */

/** The engine clock the core drives: it advances once per frame and scales and pauses time. */
export interface Clock {
  /** `true` while the clock is paused. */
  readonly paused: boolean;
  /** Multiplier applied to elapsed time. */
  readonly timeScale: number;
  /** `true` when animations must be static. */
  readonly reducedMotion: boolean;
  /**
   * Returns the scaled time as of the last `advance`.
   *
   * @returns Time in seconds.
   */
  now(): number;
  /**
   * Advances the clock to a raw frame timestamp in milliseconds.
   *
   * @param rawMs - Raw frame timestamp in milliseconds.
   * @returns The new scaled time in seconds.
   */
  advance(rawMs: number): number;
  /**
   * Returns the scaled step of the last advance.
   *
   * @returns Step in seconds, `0` while paused.
   */
  lastStepSec(): number;
  /** Stops scaled time from advancing while continuing to track raw time. */
  pause(): void;
  /** Resumes scaled time. */
  resume(): void;
  /**
   * Sets the time multiplier.
   *
   * @param scale - Finite, non-negative multiplier.
   */
  setTimeScale(scale: number): void;
  /**
   * Turns reduced motion on or off.
   *
   * @param on - `true` to request static animation.
   */
  setReducedMotion(on: boolean): void;
  /**
   * Converts a designed duration in milliseconds to seconds under the current reduced-motion setting.
   *
   * @param durationMs - Designed duration in milliseconds, `>= 0`.
   * @returns The duration in seconds, `0` under reduced motion.
   */
  durationSec(durationMs: number): number;
}

/** The part of the clock that the public `Engine.clock` exposes. */
export type EngineClock = Pick<
  Clock,
  "now" | "paused" | "timeScale" | "reducedMotion" | "pause" | "resume" | "setTimeScale" | "setReducedMotion"
>;
