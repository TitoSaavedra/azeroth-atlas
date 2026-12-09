/**
 * Pan and zoom inertia: an exponential decay of a 2D velocity that stops below a threshold.
 *
 * The caller feeds the returned velocity back as pan intents each frame. When `stopped` is true the caller drops the
 * velocity and the inertia no longer counts as activity for the frame loop.
 *
 * This module is pure.
 */

import { INERTIA_DECAY_PER_SEC, INERTIA_STOP_PX_PER_SEC } from "./constants.js";

/** A 2D velocity in pixels per second. */
export interface Velocity2D {
  /** Horizontal speed in pixels per second. */
  readonly x: number;
  /** Vertical speed in pixels per second. */
  readonly y: number;
}

/** Result of one inertia step. */
export interface InertiaStep {
  /** Velocity after the step. Zero once `stopped` is true. */
  readonly velocity: Velocity2D;
  /** `true` when the speed fell below the stop threshold on this step, or was already below it. */
  readonly stopped: boolean;
}

/**
 * Advances an inertia velocity by one frame. The velocity decays as `exp(-decay * dt)`. When the speed falls below the
 * threshold, the velocity is set to zero and `stopped` is returned as `true`.
 *
 * @param velocity - Velocity before the step, in pixels per second.
 * @param dtSec - Frame time in seconds, `>= 0`.
 * @param decayPerSec - Exponential decay rate per second, `> 0`. Defaults to {@link INERTIA_DECAY_PER_SEC}.
 * @param stopPxPerSec - Speed below which the inertia stops. Defaults to {@link INERTIA_STOP_PX_PER_SEC}.
 * @returns The velocity after the step and whether the inertia has stopped.
 * @throws {RangeError} When a value is not finite or a rate is not positive.
 */
export function stepInertia(
  velocity: Velocity2D,
  dtSec: number,
  decayPerSec: number = INERTIA_DECAY_PER_SEC,
  stopPxPerSec: number = INERTIA_STOP_PX_PER_SEC,
): InertiaStep {
  const values = [velocity.x, velocity.y, dtSec, decayPerSec, stopPxPerSec];
  if (values.some((value) => !Number.isFinite(value))) {
    throw new RangeError("inertia inputs must be finite");
  }
  if (dtSec < 0 || decayPerSec <= 0 || stopPxPerSec < 0) {
    throw new RangeError("inertia needs dt >= 0, decay > 0 and a non-negative stop speed");
  }
  const factor = Math.exp(-decayPerSec * dtSec);
  const next = { x: velocity.x * factor, y: velocity.y * factor };
  if (Math.hypot(next.x, next.y) < stopPxPerSec) {
    return { velocity: { x: 0, y: 0 }, stopped: true };
  }
  return { velocity: next, stopped: false };
}
