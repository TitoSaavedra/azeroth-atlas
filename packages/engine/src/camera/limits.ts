/**
 * Zoom, pitch and centre limits of the camera, recomputed from the viewport.
 *
 * At the minimum zoom the whole grid fills the smaller side of the viewport. The maximum zoom is the last imagery level
 * plus the overzoom limit. The centre stays on the world grid.
 *
 * This module is pure.
 */

import { IMAGERY_TILE_PX, WORLD_EXTENT_YARDS } from "../tiles/world-grid.js";
import { MAX_PITCH_DEG, MAX_ZOOM } from "./constants.js";
import { assertViewport, type CameraState, createCameraState, type ViewportSize } from "./state.js";

/** Zoom range allowed for one viewport. */
export interface ZoomLimits {
  /** Lowest zoom: the grid fills the smaller viewport side. */
  readonly minZoom: number;
  /** Highest zoom: the last imagery level plus the overzoom limit. */
  readonly maxZoom: number;
}

/**
 * Computes the zoom range for a viewport. Recompute it on every resize.
 *
 * @param viewport - Drawing surface size in pixels.
 * @returns The zoom limits. `minZoom` never exceeds `maxZoom`.
 * @throws {RangeError} When the viewport is not positive and finite.
 */
export function zoomLimitsForViewport(viewport: ViewportSize): ZoomLimits {
  assertViewport(viewport);
  const fitZoom = Math.log2(Math.min(viewport.widthPx, viewport.heightPx) / IMAGERY_TILE_PX);
  return { minZoom: Math.min(fitZoom, MAX_ZOOM), maxZoom: MAX_ZOOM };
}

/**
 * Clamps a camera state to the limits of a viewport: zoom, pitch and centre. The bearing is unbounded and is only checked
 * for finiteness.
 *
 * @param state - Camera state to clamp.
 * @param viewport - Drawing surface size in pixels.
 * @returns A new, frozen camera state within the limits.
 * @throws {RangeError} When the viewport or a state field is not finite.
 */
export function clampCameraState(state: CameraState, viewport: ViewportSize): CameraState {
  const zoom = zoomLimitsForViewport(viewport);
  return createCameraState({
    centerX: clamp(state.centerX, 0, WORLD_EXTENT_YARDS),
    centerY: clamp(state.centerY, 0, WORLD_EXTENT_YARDS),
    zoom: clamp(state.zoom, zoom.minZoom, zoom.maxZoom),
    bearingDeg: state.bearingDeg,
    pitchDeg: clamp(state.pitchDeg, 0, MAX_PITCH_DEG),
  });
}

/**
 * Clamps a number to a closed interval.
 *
 * @param value - Value to clamp.
 * @param low - Lower bound.
 * @param high - Upper bound.
 * @returns `value` limited to `[low, high]`.
 */
function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}
