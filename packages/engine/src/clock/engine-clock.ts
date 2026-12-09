/**
 * Engine clock: scaled, pausable time driven by raw timestamps that the caller passes in. It implements the `Clock`
 * interface of `core/clock.ts`.
 *
 * The clock never reads a global time source. The frame loop passes the raw `requestAnimationFrame` timestamp of each
 * frame to {@link EngineClock.advance}; the composition root reads the platform reduced-motion preference and passes it
 * in. Every animated value reads `now()` from this clock, so pause and time scale apply to all of them.
 *
 * This module is pure.
 */

import type { Clock } from "../core/clock.js";

/** Largest frame step the clock accepts, in seconds. Longer gaps (a background tab, a debugger) are cut to this. */
export const MAX_CLOCK_STEP_SEC = 0.25;

/** Options of {@link EngineClock}. */
export interface EngineClockOptions {
  /** Initial time scale, `>= 0`. Defaults to `1`. */
  readonly timeScale?: number;
  /** Initial reduced-motion flag. Defaults to `false`. */
  readonly reducedMotion?: boolean;
  /** Whether the clock starts paused. Defaults to `false`. */
  readonly paused?: boolean;
  /** Largest step accepted by {@link EngineClock.advance}, in seconds. Defaults to {@link MAX_CLOCK_STEP_SEC}. */
  readonly maxStepSec?: number;
}

/**
 * Scaled, pausable engine time. Time advances only through {@link EngineClock.advance}.
 */
export class EngineClock implements Clock {
  /** Scaled time in seconds. Advances only while the clock runs. */
  private scaledSec = 0;
  /** Last raw timestamp in seconds, `null` before the first advance. */
  private lastRawSec: number | null = null;
  /** Scaled step of the last advance, in seconds. */
  private stepSec = 0;
  /** Largest accepted raw step in seconds. */
  private readonly maxStepSec: number;

  /** Whether time is paused. */
  private isPausedState: boolean;
  /** Multiplier applied to raw steps, `>= 0`. */
  private scale: number;
  /** Whether motion is reduced. */
  private reduced: boolean;

  /**
   * Creates a clock.
   *
   * @param options - Initial state and limits.
   * @throws {RangeError} When the time scale or the maximum step is negative or not finite.
   */
  constructor(options: EngineClockOptions = {}) {
    const timeScale = options.timeScale ?? 1;
    const maxStepSec = options.maxStepSec ?? MAX_CLOCK_STEP_SEC;
    if (!Number.isFinite(timeScale) || timeScale < 0) {
      throw new RangeError(`time scale must be a non-negative number, got ${timeScale}`);
    }
    if (!Number.isFinite(maxStepSec) || maxStepSec <= 0) {
      throw new RangeError(`maximum step must be positive, got ${maxStepSec}`);
    }
    this.scale = timeScale;
    this.reduced = options.reducedMotion ?? false;
    this.isPausedState = options.paused ?? false;
    this.maxStepSec = maxStepSec;
  }

  /**
   * `true` while the clock is paused.
   *
   * @returns Whether the clock is currently paused.
   */
  get paused(): boolean {
    return this.isPausedState;
  }

  /**
   * Multiplier applied to elapsed time.
   *
   * @returns Current time scale factor.
   */
  get timeScale(): number {
    return this.scale;
  }

  /**
   * `true` when animations must be static.
   *
   * @returns Whether reduced motion is active.
   */
  get reducedMotion(): boolean {
    return this.reduced;
  }

  /**
   * Returns the scaled time as of the last {@link EngineClock.advance}.
   *
   * @returns Time in seconds.
   */
  now(): number {
    return this.scaledSec;
  }

  /**
   * Advances the clock to a raw frame timestamp. The first call only records the timestamp. Later calls add the raw step,
   * clamped to the maximum step, multiplied by the time scale. A paused clock keeps tracking the raw time, so resuming
   * does not jump.
   *
   * @param rawMs - Raw timestamp in milliseconds, as given by `requestAnimationFrame`. A value earlier than the previous one
   * adds no time.
   * @returns The new scaled time in seconds.
   * @throws {RangeError} When the timestamp is not finite.
   */
  advance(rawMs: number): number {
    if (!Number.isFinite(rawMs)) {
      throw new RangeError(`raw timestamp must be finite, got ${rawMs}`);
    }
    const rawSec = rawMs / 1000;
    const rawStep = this.lastRawSec === null ? 0 : Math.min(this.maxStepSec, Math.max(0, rawSec - this.lastRawSec));
    this.lastRawSec = rawSec;
    this.stepSec = this.isPausedState ? 0 : rawStep * this.scale;
    this.scaledSec += this.stepSec;
    return this.scaledSec;
  }

  /**
   * Returns the scaled step of the last advance.
   *
   * @returns Step in seconds, `0` while paused.
   */
  lastStepSec(): number {
    return this.stepSec;
  }

  /** Stops scaled time from advancing. The raw time is still tracked. */
  pause(): void {
    this.isPausedState = true;
  }

  /** Resumes scaled time. */
  resume(): void {
    this.isPausedState = false;
  }

  /**
   * Sets the time multiplier.
   *
   * @param scale - Finite, non-negative multiplier. `0` freezes time without pausing the raw tracking.
   * @throws {RangeError} When the scale is negative or not finite.
   */
  setTimeScale(scale: number): void {
    if (!Number.isFinite(scale) || scale < 0) {
      throw new RangeError(`time scale must be a non-negative number, got ${scale}`);
    }
    this.scale = scale;
  }

  /**
   * Turns reduced motion on or off. Under reduced motion, {@link EngineClock.durationSec} returns zero.
   *
   * @param on - `true` to request static animation.
   */
  setReducedMotion(on: boolean): void {
    this.reduced = on;
  }

  /**
   * Converts a designed duration to the duration to use now. Reduced motion makes every animation instant.
   *
   * @param durationMs - Designed duration in milliseconds, `>= 0`.
   * @returns The duration in seconds, `0` under reduced motion.
   * @throws {RangeError} When the duration is negative or not finite.
   */
  durationSec(durationMs: number): number {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new RangeError(`duration must be a non-negative number of milliseconds, got ${durationMs}`);
    }
    return this.reduced ? 0 : durationMs / 1000;
  }
}
