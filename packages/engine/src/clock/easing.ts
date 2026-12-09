/**
 * Easing functions: the motion token set of the UI (`standard`, `emphasized`) and a cubic-Bezier builder.
 *
 * Each easing maps progress in `[0, 1]` to eased progress in `[0, 1]` and is a pure function. The token values match the
 * motion tokens of `map-ui` (U18): `standard` is `cubic-bezier(0.2, 0, 0, 1)`, `emphasized` is `cubic-bezier(0.3, 0, 0, 1)`.
 * The name type {@link EasingName} is the one of `core/camera.ts`.
 *
 * This module is pure.
 */

import type { EasingName } from "../core/camera.js";

/** A function that eases progress in `[0, 1]` to eased progress in `[0, 1]`. */
export type Easing = (progress: number) => number;

/** Number of Newton iterations used when solving a cubic Bezier for its parameter. */
const NEWTON_ITERATIONS = 8;

/** Number of bisection steps used when Newton does not converge. */
const BISECTION_STEPS = 40;

/** Tolerance for the x solution of a cubic Bezier. */
const X_EPSILON = 1e-7;

/**
 * Builds the easing of a CSS-style cubic Bezier with control points `(x1, y1)` and `(x2, y2)`. The end points are fixed at
 * `(0, 0)` and `(1, 1)`. The x coordinate is solved for the Bezier parameter with Newton's method and bisection.
 *
 * @param x1 - X of the first control point, in `[0, 1]`.
 * @param y1 - Y of the first control point.
 * @param x2 - X of the second control point, in `[0, 1]`.
 * @param y2 - Y of the second control point.
 * @returns An easing function. Inputs outside `[0, 1]` are clamped.
 * @throws {RangeError} When an x control coordinate is outside `[0, 1]` or a value is not finite.
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): Easing {
  const values = [x1, y1, x2, y2];
  if (values.some((value) => !Number.isFinite(value))) {
    throw new RangeError("cubic-bezier control points must be finite");
  }
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
    throw new RangeError("cubic-bezier x control points must be in [0, 1]");
  }

  const sampleCurve = (a: number, b: number, t: number): number =>
    ((1 - 3 * b + 3 * a) * t + (3 * b - 6 * a)) * t * t + 3 * a * t;
  const sampleDerivative = (a: number, b: number, t: number): number =>
    3 * (1 - 3 * b + 3 * a) * t * t + 2 * (3 * b - 6 * a) * t + 3 * a;

  const solveParameter = (x: number): number => {
    let t = x;
    for (let i = 0; i < NEWTON_ITERATIONS; i++) {
      const error = sampleCurve(x1, x2, t) - x;
      if (Math.abs(error) < X_EPSILON) {
        return t;
      }
      const slope = sampleDerivative(x1, x2, t);
      if (Math.abs(slope) < 1e-12) {
        break;
      }
      t -= error / slope;
    }
    let low = 0;
    let high = 1;
    t = x;
    for (let i = 0; i < BISECTION_STEPS; i++) {
      const value = sampleCurve(x1, x2, t);
      if (Math.abs(value - x) < X_EPSILON) {
        return t;
      }
      if (value < x) {
        low = t;
      } else {
        high = t;
      }
      t = (low + high) / 2;
    }
    return t;
  };

  return (progress: number): number => {
    const x = Math.min(1, Math.max(0, progress));
    if (x === 0 || x === 1) {
      return x;
    }
    return sampleCurve(y1, y2, solveParameter(x));
  };
}

/**
 * Linear easing: returns the clamped progress unchanged.
 *
 * @param progress - Normalised progress in `[0, 1]`.
 * @returns Clamped progress in `[0, 1]`.
 */
export const linear: Easing = (progress) => Math.min(1, Math.max(0, progress));

/** The `standard` motion token, `cubic-bezier(0.2, 0, 0, 1)`. */
export const standard: Easing = cubicBezier(0.2, 0, 0, 1);

/** The `emphasized` motion token, `cubic-bezier(0.3, 0, 0, 1)`. */
export const emphasized: Easing = cubicBezier(0.3, 0, 0, 1);

/** Easings by the names of `core/camera.ts`. */
export const EASINGS: Readonly<Record<EasingName, Easing>> = Object.freeze({ standard, emphasized });

/**
 * Looks up an easing by its name.
 *
 * @param name - Easing name from `core/camera.ts`.
 * @returns The easing function.
 * @throws {RangeError} When the name is not one of the known easings.
 */
export function resolveEasing(name: EasingName): Easing {
  const easing: Easing | undefined = (EASINGS as Partial<Record<EasingName, Easing>>)[name];
  if (easing === undefined) {
    throw new RangeError(`unknown easing "${name}"`);
  }
  return easing;
}
