/** Motion token names, the same as the `--motion-duration-*` variables in `app.css`. */
export type MotionToken = "fast" | "base" | "slow";

/** Duration of each motion token in milliseconds. Mirrors `--motion-duration-*` in `app.css` (spec U18). */
export const MOTION_DURATION_MS: Readonly<Record<MotionToken, number>> = {
  fast: 120,
  base: 200,
  slow: 320,
};

/** Duration of a continent fly-to, in milliseconds (spec A6). */
export const CONTINENT_FLIGHT_MS = 1200;

/** Pitch of the 2.5D view in degrees (spec U6). The 2D view is pitch 0. */
export const TILT_PITCH_DEG = 52;

/** Media query of the system preference for reduced motion. */
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

/**
 * Return a transition duration from the motion tokens, or zero when motion is reduced (spec U19).
 *
 * @param token - Which motion token to use.
 * @param reduced - Whether motion is reduced (system preference or the person's override).
 * @returns The duration in milliseconds: `0` when `reduced` is `true`.
 */
export function motionDurationMs(token: MotionToken, reduced: boolean): number {
  return reduced ? 0 : MOTION_DURATION_MS[token];
}

/**
 * Read the system preference for reduced motion.
 *
 * @returns `true` when the operating system asks for reduced motion. `false` when the preference is unavailable.
 */
export function systemPrefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(REDUCED_MOTION_QUERY).matches
    : false;
}

/**
 * Subscribe to changes of the system reduced-motion preference.
 *
 * @param onChange - Called with the new value each time the preference changes.
 * @returns A function that removes the listener.
 */
export function watchSystemReducedMotion(onChange: (reduced: boolean) => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => undefined;
  }
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  const listener = (event: MediaQueryListEvent): void => {
    onChange(event.matches);
  };
  query.addEventListener("change", listener);
  return () => {
    query.removeEventListener("change", listener);
  };
}
