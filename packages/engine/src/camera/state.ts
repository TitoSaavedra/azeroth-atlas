/**
 * Camera state (float64) and viewport size.
 *
 * The state is the single source of camera truth on the CPU: a centre in world yards, a continuous zoom, a bearing and
 * a pitch. Layers never receive these values; they receive eye-relative matrices built by `view.ts`.
 *
 * This module is pure.
 */

import type { CameraState } from "../core/camera.js";
import { WORLD_EXTENT_YARDS } from "../tiles/world-grid.js";

export type { CameraState };

/** Size of the drawing surface in CSS or device pixels. */
export interface ViewportSize {
  /** Width in pixels, positive. */
  readonly widthPx: number;
  /** Height in pixels, positive. */
  readonly heightPx: number;
}

/**
 * Creates a camera state, filling missing fields with the default pose: the centre of the world, zoom 0, bearing 0 and
 * pitch 0.
 *
 * @param overrides - Fields to set. Missing fields take their defaults.
 * @returns A frozen camera state.
 * @throws {RangeError} When a field is not finite.
 */
export function createCameraState(overrides: Partial<CameraState> = {}): CameraState {
  const state: CameraState = {
    centerX: overrides.centerX ?? WORLD_EXTENT_YARDS / 2,
    centerY: overrides.centerY ?? WORLD_EXTENT_YARDS / 2,
    zoom: overrides.zoom ?? 0,
    bearingDeg: overrides.bearingDeg ?? 0,
    pitchDeg: overrides.pitchDeg ?? 0,
  };
  for (const [name, value] of Object.entries(state) as [keyof CameraState, number][]) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`camera ${name} must be finite, got ${value}`);
    }
  }
  return Object.freeze(state);
}

/**
 * Validates a viewport size.
 *
 * @param viewport - Viewport to check.
 * @throws {RangeError} When the width or height is not a positive finite number.
 */
export function assertViewport(viewport: ViewportSize): void {
  if (!(viewport.widthPx > 0) || !Number.isFinite(viewport.widthPx)) {
    throw new RangeError(`viewport width must be positive and finite, got ${viewport.widthPx}`);
  }
  if (!(viewport.heightPx > 0) || !Number.isFinite(viewport.heightPx)) {
    throw new RangeError(`viewport height must be positive and finite, got ${viewport.heightPx}`);
  }
}
