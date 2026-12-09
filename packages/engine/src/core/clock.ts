/**
 * The engine clock: the single time source for animation (map-renderer A1). The implementation is the `EngineClock` class
 * in `clock/engine-clock.ts`. This file names the type the core uses and the part the public facade exposes. Times are in
 * seconds; `advance` takes the raw frame timestamp in milliseconds.
 */
import type { EngineClock as ClockImplementation } from '../clock/engine-clock.js';

/** The engine clock the core drives: it advances once per frame and scales and pauses time. */
export type Clock = ClockImplementation;

/** The part of the clock that the public `Engine.clock` exposes. */
export type EngineClock = Pick<
  Clock,
  'now' | 'paused' | 'timeScale' | 'reducedMotion' | 'pause' | 'resume' | 'setTimeScale' | 'setReducedMotion'
>;
