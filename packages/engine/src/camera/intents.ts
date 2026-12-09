/**
 * Input intents turned into camera state changes: pan, zoom about an anchor, rotate, tilt and keyboard panning.
 *
 * The intent union is the one of `core/camera.ts`. Intents are applied in order to a state and the result is clamped to
 * the viewport limits. Pan keeps the ground point under the pointer fixed, so a drag follows the pointer exactly on the
 * ground plane. Zoom about an anchor keeps the ground point under the anchor fixed (one correction step, exact for the
 * planar view and close for tilt).
 *
 * This module is pure.
 */

import type { CameraIntent } from "../core/camera.js";
import { KEYBOARD_MAX_DT_SEC, KEYBOARD_PAN_PX_PER_SEC, KEYBOARD_SHIFT_MULTIPLIER } from "./constants.js";
import { clampCameraState } from "./limits.js";
import { type CameraState, type ViewportSize } from "./state.js";
import { computeCameraGeometry, screenToGround } from "./view.js";

/** A content drag in pixels: the content under the pointer moves by `(dxPx, dyPx)`. */
export interface PixelDrag {
  /** Horizontal drag in pixels; positive moves the content right. */
  readonly dxPx: number;
  /** Vertical drag in pixels; positive moves the content down. */
  readonly dyPx: number;
}

/**
 * Applies a list of intents in order and clamps the result to the viewport limits.
 *
 * @param state - State before the intents.
 * @param intents - Intents in the order they arrived.
 * @param viewport - Drawing surface size in pixels.
 * @param deltaSeconds - Frame time in seconds, used by keyboard intents. Clamped to 0.1 s.
 * @returns The new frozen, clamped state. The input is not modified.
 * @throws {RangeError} When an intent value, the frame time or the viewport is not finite or not positive.
 */
export function applyCameraIntents(
  state: CameraState,
  intents: readonly CameraIntent[],
  viewport: ViewportSize,
  deltaSeconds: number,
): CameraState {
  let next = clampCameraState(state, viewport);
  for (const intent of intents) {
    next = clampCameraState(applyIntent(next, intent, viewport, deltaSeconds), viewport);
  }
  return next;
}

/**
 * Converts one intent to a pixel drag, for intents that move the view by dragging. Zoom, rotate and tilt are not drags.
 *
 * @param intent - Intent to convert.
 * @param deltaSeconds - Frame time in seconds, used by keyboard intents.
 * @returns The drag, or `null` when the intent is not a drag.
 * @throws {RangeError} When the frame time is not finite.
 */
export function intentDrag(intent: CameraIntent, deltaSeconds: number): PixelDrag | null {
  switch (intent.kind) {
    case "pan":
      return { dxPx: checkFinite(intent.dxPx, "pan dxPx"), dyPx: checkFinite(intent.dyPx, "pan dyPx") };
    case "keys": {
      const dt = clampFrameTime(deltaSeconds);
      const speed = KEYBOARD_PAN_PX_PER_SEC * (intent.shift ? KEYBOARD_SHIFT_MULTIPLIER : 1) * dt;
      let dirX = checkFinite(intent.dirX, "keys dirX");
      let dirY = checkFinite(intent.dirY, "keys dirY");
      const length = Math.hypot(dirX, dirY);
      if (length > 1) {
        dirX /= length;
        dirY /= length;
      }
      // The keys move the view in the given direction, so the content moves the opposite way.
      return { dxPx: -dirX * speed, dyPx: -dirY * speed };
    }
    default:
      return null;
  }
}

/**
 * Applies one intent to a state, without clamping.
 *
 * @param state - State before the intent.
 * @param intent - Intent to apply.
 * @param viewport - Drawing surface size in pixels.
 * @param deltaSeconds - Frame time in seconds.
 * @returns The new state.
 * @throws {RangeError} When an intent value is not finite.
 */
function applyIntent(
  state: CameraState,
  intent: CameraIntent,
  viewport: ViewportSize,
  deltaSeconds: number,
): CameraState {
  switch (intent.kind) {
    case "pan":
    case "keys": {
      const drag = intentDrag(intent, deltaSeconds);
      return drag === null ? state : applyPanDrag(state, drag, viewport);
    }
    case "zoom":
      return applyZoom(state, intent, viewport);
    case "rotate":
      return { ...state, bearingDeg: state.bearingDeg + checkFinite(intent.deltaDeg, "rotate deltaDeg") };
    case "tilt":
      return { ...state, pitchDeg: state.pitchDeg + checkFinite(intent.deltaDeg, "tilt deltaDeg") };
  }
}

/**
 * Applies a pixel drag: the ground point under the view centre moves to the point that was under the centre minus the
 * drag, so the content follows the pointer.
 *
 * @param state - State before the drag.
 * @param drag - Pixel drag.
 * @param viewport - Drawing surface size in pixels.
 * @returns The dragged state (not yet clamped).
 */
function applyPanDrag(state: CameraState, drag: PixelDrag, viewport: ViewportSize): CameraState {
  const geometry = computeCameraGeometry(state, viewport);
  const cx = viewport.widthPx / 2;
  const cy = viewport.heightPx / 2;
  const from = screenToGround(geometry, cx, cy);
  const to = screenToGround(geometry, cx - drag.dxPx, cy - drag.dyPx);
  if (from === null || to === null) {
    return state;
  }
  return { ...state, centerX: state.centerX + (to.x - from.x), centerY: state.centerY + (to.y - from.y) };
}

/**
 * Applies a zoom intent. The scale changes by `log2(factor)` zoom levels. When an anchor is given, the ground point under
 * it stays under it after the zoom.
 *
 * @param state - State before the zoom.
 * @param intent - Zoom intent. `factor` is a multiplier of the scale and must be positive.
 * @param viewport - Drawing surface size in pixels.
 * @returns The zoomed state (not yet clamped).
 * @throws {RangeError} When the factor is not positive and finite, or the anchor is not finite.
 */
function applyZoom(
  state: CameraState,
  intent: Extract<CameraIntent, { kind: "zoom" }>,
  viewport: ViewportSize,
): CameraState {
  if (!(intent.factor > 0) || !Number.isFinite(intent.factor)) {
    throw new RangeError(`zoom factor must be positive and finite, got ${intent.factor}`);
  }
  const zoomed: CameraState = { ...state, zoom: state.zoom + Math.log2(intent.factor) };
  const anchorX = checkFinite(intent.anchorPxX, "zoom anchorPxX");
  const anchorY = checkFinite(intent.anchorPxY, "zoom anchorPxY");
  const before = screenToGround(computeCameraGeometry(state, viewport), anchorX, anchorY);
  const after = screenToGround(computeCameraGeometry(zoomed, viewport), anchorX, anchorY);
  if (before === null || after === null) {
    return zoomed;
  }
  return { ...zoomed, centerX: zoomed.centerX + (before.x - after.x), centerY: zoomed.centerY + (before.y - after.y) };
}

/**
 * Clamps a frame time to the keyboard maximum and rejects non-finite values.
 *
 * @param deltaSeconds - Frame time in seconds.
 * @returns The frame time in `[0, 0.1]`.
 * @throws {RangeError} When the frame time is not finite.
 */
function clampFrameTime(deltaSeconds: number): number {
  if (!Number.isFinite(deltaSeconds)) {
    throw new RangeError(`frame time must be finite, got ${deltaSeconds}`);
  }
  return Math.min(KEYBOARD_MAX_DT_SEC, Math.max(0, deltaSeconds));
}

/**
 * Checks that an intent value is finite.
 *
 * @param value - Value to check.
 * @param name - Name for the error message.
 * @returns The value.
 * @throws {RangeError} When the value is not finite.
 */
function checkFinite(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be finite, got ${value}`);
  }
  return value;
}
