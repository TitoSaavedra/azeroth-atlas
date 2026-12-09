/**
 * Camera constants shared by the camera modules.
 *
 * Values follow `spec-delta.md` (map-renderer, Camera and Frame loop) and `design.md` section 4. Tuning values that the
 * spec leaves open are marked as such.
 *
 * This module is pure.
 */

import { IMAGERY_MAX_DATA_ZOOM, OVERZOOM_MAX_LEVELS } from "../tiles/world-grid.js";

/** Largest camera pitch in degrees. The tilt factor is `pitch / MAX_PITCH_DEG`. */
export const MAX_PITCH_DEG = 60;

/**
 * Vertical field of view in degrees at tilt factor 1. The field of view shrinks toward zero as the tilt factor goes to
 * zero, which makes the 2D view effectively orthographic. Tuning value.
 */
export const TILT_MAX_FOV_DEG = 40;

/**
 * Smallest tilt factor used in the projection math. It keeps the camera distance finite at pitch 0 while the view
 * stays effectively orthographic.
 */
export const MIN_TILT_FACTOR = 1e-3;

/**
 * Near plane as a fraction of the camera distance. Tuning value: small enough that terrain close to the eye is not
 * clipped at high zoom, large enough for reversed-Z depth precision at low zoom.
 */
export const NEAR_DISTANCE_FRACTION = 0.05;

/** Lowest near plane in yards, so the near plane never reaches zero. */
export const MIN_NEAR_YARDS = 0.5;

/** Highest zoom level of the camera. It is the last imagery level plus the overzoom limit. */
export const MAX_ZOOM = IMAGERY_MAX_DATA_ZOOM + OVERZOOM_MAX_LEVELS;

/** Keyboard pan speed in pixels per second, before the Shift multiplier (spec C7). */
export const KEYBOARD_PAN_PX_PER_SEC = 650;

/** Keyboard pan multiplier while Shift is held (spec C7). */
export const KEYBOARD_SHIFT_MULTIPLIER = 2;

/** Largest frame time used for keyboard panning, in seconds (spec C7). */
export const KEYBOARD_MAX_DT_SEC = 0.1;

/** Exponential decay rate of pan and zoom inertia, per second. Tuning value. */
export const INERTIA_DECAY_PER_SEC = 6;

/** Inertia stops when the speed falls below this value in pixels per second. Tuning value. */
export const INERTIA_STOP_PX_PER_SEC = 4;

/** Ratio of the van Wijk fly-to path (`rho`). `sqrt(2)` is the value of the original paper. */
export const FLY_RHO = Math.SQRT2;
