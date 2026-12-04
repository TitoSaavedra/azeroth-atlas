/**
 * Pure frame-rate calculation and threshold classification helpers for {@link FpsBadge}.
 */

/** Sampling interval in milliseconds between displayed FPS updates. */
export const FPS_SAMPLE_WINDOW_MS = 500;

/** Minimum FPS considered healthy (green/neutral). */
export const FPS_GOOD_MIN = 45;

/** Minimum FPS before dropping into the low/red state. */
export const FPS_WARN_MIN = 25;

/** Visual health bucket for the displayed FPS value. */
export type FpsTone = "good" | "warn" | "low";

/**
 * Compute the rounded integer frames per second over a sampling window.
 *
 * @param frames - Number of rendered frames counted during the window.
 * @param elapsedMs - Elapsed window duration in milliseconds.
 * @returns Rounded non-negative integer FPS, or `null` when the inputs are invalid or non-positive.
 */
export function computeFps(frames: number, elapsedMs: number): number | null {
  if (!Number.isFinite(frames) || !Number.isFinite(elapsedMs) || frames < 0 || elapsedMs <= 0) {
    return null;
  }
  return Math.round((frames * 1000) / elapsedMs);
}

/**
 * Map a measured FPS value to its subtle status tone.
 *
 * @param fps - Measured frames per second.
 * @returns `"good"` for `>= 45`, `"warn"` for `25..44`, and `"low"` for `< 25`.
 */
export function fpsTone(fps: number): FpsTone {
  if (fps >= FPS_GOOD_MIN) {
    return "good";
  }
  if (fps >= FPS_WARN_MIN) {
    return "warn";
  }
  return "low";
}
