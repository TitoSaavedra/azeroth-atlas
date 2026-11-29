/**
 * Pure timing rules of the animated water: the frame cap, the animation clock and the reduced-motion case. No
 * MapLibre or WebGL import here, so the rules can be tested on their own.
 */

/** Lowest frame rate the water is allowed to run at. */
export const WATER_MIN_FPS = 30;
/** Highest frame rate the water is allowed to run at. */
export const WATER_MAX_FPS = 60;
/** Default frame rate: smooth enough for slow water, and cheap on the GPU. */
export const WATER_DEFAULT_FPS = 45;

/**
 * Clamp a requested frame rate into the allowed range.
 *
 * @param fps - The requested frames per second. Non-finite values fall back to the default.
 * @returns The frame rate between {@link WATER_MIN_FPS} and {@link WATER_MAX_FPS}.
 */
export function clampFps(fps: number): number {
  if (!Number.isFinite(fps)) {
    return WATER_DEFAULT_FPS;
  }
  return Math.min(WATER_MAX_FPS, Math.max(WATER_MIN_FPS, fps));
}

/**
 * Time between two water frames for a frame rate.
 *
 * @param fps - The requested frames per second, clamped with {@link clampFps}.
 * @returns The interval in milliseconds.
 */
export function frameIntervalMs(fps: number): number {
  return 1000 / clampFps(fps);
}

/**
 * Tell whether enough time has passed to draw the next water frame.
 *
 * @param nowMs - The current time in milliseconds, as given by `requestAnimationFrame`.
 * @param lastRenderMs - The time of the last drawn frame, or null when none was drawn yet.
 * @param intervalMs - The minimum time between two frames (see {@link frameIntervalMs}).
 * @returns True when the frame should be drawn now.
 */
export function shouldRenderFrame(nowMs: number, lastRenderMs: number | null, intervalMs: number): boolean {
  return lastRenderMs === null || nowMs - lastRenderMs >= intervalMs;
}

/**
 * The clock of the water shader, in seconds since the water started. Motion-sensitive users get a frozen clock at
 * zero, so the water renders one static frame.
 *
 * @param nowMs - The current time in milliseconds.
 * @param originMs - The time the water started, in milliseconds.
 * @param reducedMotion - True when the user asked for less motion.
 * @param speed - Speed multiplier of the water flow. Defaults to 1.
 * @returns The shader time in seconds, never negative.
 */
export function animationTimeSeconds(nowMs: number, originMs: number, reducedMotion: boolean, speed = 1): number {
  if (reducedMotion) {
    return 0;
  }
  return Math.max(0, ((nowMs - originMs) / 1000) * speed);
}
