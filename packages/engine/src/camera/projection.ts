/**
 * Zoom, tilt and distance arithmetic of the camera.
 *
 * There is one perspective code path for every tilt. The tilt factor `t` in `[0, 1]` is `pitch / MAX_PITCH_DEG`. The
 * half field of view is `tan(half) = t * tan(TILT_MAX_FOV_DEG / 2)`, so `t = 0` is effectively orthographic. The camera
 * distance is chosen so that the screen scale at the centre of the view is the same for every tilt:
 * `pixelsPerYard(zoom)` at the centre, whatever the pitch.
 *
 * This module is pure.
 */

import { IMAGERY_TILE_PX, WORLD_EXTENT_YARDS } from "../tiles/world-grid.js";
import {
  MAX_PITCH_DEG,
  MIN_NEAR_YARDS,
  MIN_TILT_FACTOR,
  NEAR_DISTANCE_FRACTION,
  TILT_MAX_FOV_DEG,
} from "./constants.js";

/**
 * Converts a pitch in degrees to the tilt factor `t` in `[0, 1]`.
 *
 * @param pitchDeg - Pitch in degrees. Values outside `0..60` are clamped.
 * @returns `clamp(pitchDeg / 60, 0, 1)`.
 * @throws {RangeError} When `pitchDeg` is not finite.
 */
export function tiltFactorFromPitch(pitchDeg: number): number {
  if (!Number.isFinite(pitchDeg)) {
    throw new RangeError(`pitch must be finite, got ${pitchDeg}`);
  }
  return Math.min(1, Math.max(0, pitchDeg / MAX_PITCH_DEG));
}

/**
 * Returns `tan(fovY / 2)` for a tilt factor. The tilt factor is floored at {@link MIN_TILT_FACTOR} so the distance
 * stays finite.
 *
 * @param tilt - Tilt factor in `[0, 1]`.
 * @returns Half-angle tangent of the vertical field of view, positive.
 * @throws {RangeError} When `tilt` is not finite.
 */
export function tanHalfFovForTilt(tilt: number): number {
  if (!Number.isFinite(tilt)) {
    throw new RangeError(`tilt factor must be finite, got ${tilt}`);
  }
  const effective = Math.min(1, Math.max(MIN_TILT_FACTOR, tilt));
  return effective * Math.tan((TILT_MAX_FOV_DEG * Math.PI) / 360);
}

/**
 * Returns the screen scale at the centre of the view for a zoom level.
 *
 * @param zoom - Continuous zoom. `0` shows the whole grid over 512 px.
 * @returns Pixels per yard, `512 * 2^zoom / WORLD_EXTENT_YARDS`.
 * @throws {RangeError} When `zoom` is not finite.
 */
export function pixelsPerYardForZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) {
    throw new RangeError(`zoom must be finite, got ${zoom}`);
  }
  return (IMAGERY_TILE_PX * 2 ** zoom) / WORLD_EXTENT_YARDS;
}

/**
 * Returns the zoom level that gives a screen scale.
 *
 * @param pixelsPerYard - Screen scale, positive.
 * @returns The zoom, `log2(pixelsPerYard * WORLD_EXTENT_YARDS / 512)`.
 * @throws {RangeError} When the scale is not positive and finite.
 */
export function zoomForPixelsPerYard(pixelsPerYard: number): number {
  if (!(pixelsPerYard > 0) || !Number.isFinite(pixelsPerYard)) {
    throw new RangeError(`pixelsPerYard must be positive and finite, got ${pixelsPerYard}`);
  }
  return Math.log2((pixelsPerYard * WORLD_EXTENT_YARDS) / IMAGERY_TILE_PX);
}

/**
 * Returns the focal length in pixels of the viewport for a tilt factor.
 *
 * @param viewportHeightPx - Viewport height in pixels, positive.
 * @param tilt - Tilt factor in `[0, 1]`.
 * @returns `(viewportHeightPx / 2) / tan(fovY / 2)`.
 * @throws {RangeError} When the height is not positive or the tilt is not finite.
 */
export function focalLengthPx(viewportHeightPx: number, tilt: number): number {
  if (!(viewportHeightPx > 0) || !Number.isFinite(viewportHeightPx)) {
    throw new RangeError(`viewport height must be positive and finite, got ${viewportHeightPx}`);
  }
  return viewportHeightPx / 2 / tanHalfFovForTilt(tilt);
}

/**
 * Returns the camera distance from the centre of the view that keeps the screen scale at the centre constant.
 *
 * @param zoom - Continuous zoom.
 * @param viewportHeightPx - Viewport height in pixels, positive.
 * @param tilt - Tilt factor in `[0, 1]`.
 * @returns Distance in yards, `focalPx / pixelsPerYard`.
 * @throws {RangeError} When an argument is out of range.
 */
export function cameraDistanceYards(zoom: number, viewportHeightPx: number, tilt: number): number {
  return focalLengthPx(viewportHeightPx, tilt) / pixelsPerYardForZoom(zoom);
}

/**
 * Returns the near plane distance for a camera distance.
 *
 * @param distanceYards - Camera distance from the centre, positive.
 * @returns `max(MIN_NEAR_YARDS, distance * NEAR_DISTANCE_FRACTION)`.
 * @throws {RangeError} When the distance is not positive and finite.
 */
export function nearPlaneYards(distanceYards: number): number {
  if (!(distanceYards > 0) || !Number.isFinite(distanceYards)) {
    throw new RangeError(`distance must be positive and finite, got ${distanceYards}`);
  }
  return Math.max(MIN_NEAR_YARDS, distanceYards * NEAR_DISTANCE_FRACTION);
}
