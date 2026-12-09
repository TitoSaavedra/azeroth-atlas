/**
 * Fly-to path between two camera states: a smooth zoom-and-pan curve, after van Wijk and Nuij (2003).
 *
 * The centre moves along a straight line. Zoom follows the curve that makes the motion look like a fly-over: it zooms
 * out when the distance is large and in again near the target. Bearing takes the shorter way round. Pitch is linear.
 * The path is parameterised by arc length, so the speed is constant along the curve; easing is applied by the caller
 * before `sample`.
 *
 * This module is pure.
 */

import { WORLD_EXTENT_YARDS, IMAGERY_TILE_PX } from "../tiles/world-grid.js";
import { FLY_RHO } from "./constants.js";
import { type CameraState, type ViewportSize, assertViewport } from "./state.js";

/** A sampled fly-to path. */
export interface FlyPath {
  /** Total arc length of the path in the van Wijk parameter, `0` for a straight zoom. */
  readonly arcLength: number;
  /**
   * Returns the camera state at a fraction of the path.
   *
   * @param tau - Fraction of the path in `[0, 1]`. Values outside are clamped. `0` returns the start, `1` the end.
   * @returns The camera state. The end state is returned exactly.
   */
  sample(tau: number): CameraState;
}

/**
 * Builds a fly-to path between two states for a viewport.
 *
 * The view width in yards at zoom `z` is `w(z) = k * 2^-z` with `k = viewportWidthPx * WORLD_EXTENT / 512`. The van Wijk
 * curve is computed on the centre distance and `w`. When the centres coincide, the path is a straight zoom in
 * `z`.
 *
 * @param from - Start state.
 * @param to - End state. Its bearing and pitch are reached by the shorter bearing turn and a linear pitch change.
 * @param viewport - Drawing surface size in pixels.
 * @returns The path.
 * @throws {RangeError} When the viewport or a state is not finite or not positive.
 */
export function createFlyPath(from: CameraState, to: CameraState, viewport: ViewportSize): FlyPath {
  assertViewport(viewport);
  const k = (viewport.widthPx * WORLD_EXTENT_YARDS) / IMAGERY_TILE_PX;
  const dx = to.centerX - from.centerX;
  const dy = to.centerY - from.centerY;
  const d = Math.hypot(dx, dy);
  const w0 = k * 2 ** -from.zoom;
  const w1 = k * 2 ** -to.zoom;
  const bearingDelta = shortestBearingDelta(from.bearingDeg, to.bearingDeg);
  const rho2 = FLY_RHO * FLY_RHO;
  const rho4 = rho2 * rho2;

  const curve = d > 1e-9 ? vanWijkCurve(w0, w1, d, rho2, rho4) : null;
  const arcLength = curve === null ? 0 : curve.arcLength;

  const sample = (tau: number): CameraState => {
    const t = Math.min(1, Math.max(0, tau));
    if (t === 0) {
      return from;
    }
    if (t === 1) {
      return to;
    }
    const bearingDeg = from.bearingDeg + bearingDelta * t;
    const pitchDeg = from.pitchDeg + (to.pitchDeg - from.pitchDeg) * t;
    if (curve === null) {
      return {
        centerX: from.centerX,
        centerY: from.centerY,
        zoom: from.zoom + (to.zoom - from.zoom) * t,
        bearingDeg,
        pitchDeg,
      };
    }
    const s = t * curve.arcLength;
    const { u, w } = curve.at(s);
    const zoom = Math.log2(k / w);
    return {
      centerX: from.centerX + (dx * u) / d,
      centerY: from.centerY + (dy * u) / d,
      zoom,
      bearingDeg,
      pitchDeg,
    };
  };

  return { arcLength, sample };
}

/**
 * Van Wijk curve parameters and the evaluation function for the zoom-and-pan path.
 */
interface VanWijkCurve {
  /** Total arc length `S`. */
  readonly arcLength: number;
  /** Evaluates the path at arc length `s`: `u` is the distance travelled along the centre line, `w` the view width. */
  at(s: number): { u: number; w: number };
}

/**
 * Computes the van Wijk curve between two view widths over a centre distance `d`.
 *
 * @param w0 - View width at the start, in yards, positive.
 * @param w1 - View width at the end, in yards, positive.
 * @param d - Centre distance in yards, positive.
 * @param rho2 - `rho` squared.
 * @param rho4 - `rho` to the fourth power.
 * @returns The curve. Falls back to a straight zoom when the parameters are degenerate.
 */
function vanWijkCurve(w0: number, w1: number, d: number, rho2: number, rho4: number): VanWijkCurve | null {
  const rho = Math.sqrt(rho2);
  const difference = w1 * w1 - w0 * w0;
  const b0 = (difference + rho4 * d * d) / (2 * w0 * rho2 * d);
  const b1 = (difference - rho4 * d * d) / (2 * w1 * rho2 * d);
  const r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0);
  const r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1);
  const arcLength = (r1 - r0) / rho;
  if (!Number.isFinite(arcLength) || arcLength <= 1e-12) {
    return null;
  }
  const cosh0 = Math.cosh(r0);
  const sinh0 = Math.sinh(r0);
  return {
    arcLength,
    at(s: number) {
      const angle = r0 + rho * s;
      return {
        u: (w0 / rho2) * (cosh0 * Math.tanh(angle) - sinh0),
        w: (w0 * cosh0) / Math.cosh(angle),
      };
    },
  };
}

/**
 * Returns the signed bearing change with the smallest magnitude, in degrees, in `(-180, 180]`.
 *
 * @param from - Start bearing in degrees.
 * @param to - End bearing in degrees.
 * @returns The change to add to `from` to reach `to` the short way round.
 */
export function shortestBearingDelta(from: number, to: number): number {
  let delta = (to - from) % 360;
  if (delta > 180) {
    delta -= 360;
  } else if (delta <= -180) {
    delta += 360;
  }
  return delta;
}
