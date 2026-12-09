/**
 * The camera: the single owner of the pose (map-renderer C1 to C7). It composes the pure camera modules (state, limits,
 * intents, transitions, inertia and view matrices) behind the `Camera` contract of `core/camera.ts`.
 *
 * The camera holds no timers and no GPU objects. Time comes from the injected engine clock, and the frame loop wakes
 * through the injected `wake` callback whenever the pose can change.
 */

import type { Camera, CameraIntent, CameraPose, CameraState, EasingName, CameraTick } from "../core/camera.js";
import { resolveEasing } from "../clock/easing.js";
import { MAX_PITCH_DEG } from "./constants.js";
import { applyCameraIntents } from "./intents.js";
import { clampCameraState } from "./limits.js";
import { vec3, mat4ToFloat32 } from "./matrix.js";
import { createCameraState, assertViewport, type ViewportSize } from "./state.js";
import { CameraTransition } from "./transition.js";
import { stepInertia, type Velocity2D } from "./inertia.js";
import { computeCameraGeometry, originRelativeViewProjection, type CameraGeometry } from "./view.js";

/** Seconds without a pan intent after which pan inertia stops, so a held pointer does not keep coasting. */
const PAN_HOLD_RELEASE_SEC = 0.08;

/** Maximum distinct `(originX, originY)` relative matrices cached for one camera pose and viewport. */
const MAX_CACHED_RELATIVE_MATRICES = 8;

/**
 * Options of {@link createCamera}.
 */
export interface CameraOptions {
  /** Drawing surface size in pixels. The camera recomputes its limits when it changes. */
  readonly viewport: ViewportSize;
  /** Initial pose. Missing fields take the default pose of `createCameraState`. Pass `{}` for the default. */
  readonly initial: CameraPose;
  /** Engine clock time in seconds. Transitions start and run on it. */
  readonly now: () => number;
  /** Converts a duration in milliseconds to engine seconds (0 under reduced motion). */
  readonly durationSec: (durationMs: number) => number;
  /** Asks the frame loop for a frame. Called whenever the pose or the activity can change. */
  readonly wake: () => void;
}

/** The transition that drives the camera, with the promise settle of its `flyTo` (or a no-op for `tiltTo`). */
interface ActiveTransition {
  /** The transition sampled once per frame. */
  readonly transition: CameraTransition;
  /** Settles the promise of the `flyTo` that started it. */
  readonly settle: () => void;
}

/**
 * Creates the camera.
 *
 * Intents are queued and applied in `update`. Any intent, `setState` and a new transition stop the running transition:
 * the `flyTo` promise of a stopped transition settles without error. Pan intents build a velocity that keeps the view
 * moving after the pointer releases (inertia), and the velocity is dropped after {@link PAN_HOLD_RELEASE_SEC} without a
 * pan.
 *
 * @param options - Viewport, initial pose, clock functions and the wake callback.
 * @returns The camera.
 * @throws {RangeError} When the viewport or the initial pose is not valid.
 */
export function createCamera(options: CameraOptions): Camera {
  assertViewport(options.viewport);
  let viewport: ViewportSize = options.viewport;
  let current: CameraState = clampCameraState(createCameraState(options.initial), viewport);
  let pendingIntents: CameraIntent[] = [];
  let active: ActiveTransition | undefined;
  let velocity: Velocity2D = { x: 0, y: 0 };
  let secondsSincePan = Number.POSITIVE_INFINITY;

  // Per-(state, viewport) cache for geometry and relative matrices shared across layers in one frame.
  let cachedGeometry: CameraGeometry | undefined;
  let cachedCenterX = Number.NaN;
  let cachedCenterY = Number.NaN;
  let cachedZoom = Number.NaN;
  let cachedBearingDeg = Number.NaN;
  let cachedPitchDeg = Number.NaN;
  let cachedWidthPx = Number.NaN;
  let cachedHeightPx = Number.NaN;
  const cachedOriginXs = new Float64Array(MAX_CACHED_RELATIVE_MATRICES);
  const cachedOriginYs = new Float64Array(MAX_CACHED_RELATIVE_MATRICES);
  const cachedMatrices: Float32Array[] = [];
  let cachedMatrixCount = 0;

  /**
   * Returns the cached {@link CameraGeometry} for the current pose and viewport, recomputing and clearing the
   * origin-relative matrix cache whenever the pose or viewport changes.
   *
   * @returns Current frame camera geometry.
   */
  const currentGeometry = (): CameraGeometry => {
    const isSame =
      cachedGeometry !== undefined &&
      cachedCenterX === current.centerX &&
      cachedCenterY === current.centerY &&
      cachedZoom === current.zoom &&
      cachedBearingDeg === current.bearingDeg &&
      cachedPitchDeg === current.pitchDeg &&
      cachedWidthPx === viewport.widthPx &&
      cachedHeightPx === viewport.heightPx;
    if (isSame && cachedGeometry !== undefined) {
      return cachedGeometry;
    }
    const geometry = computeCameraGeometry(current, viewport);
    cachedGeometry = geometry;
    cachedCenterX = current.centerX;
    cachedCenterY = current.centerY;
    cachedZoom = current.zoom;
    cachedBearingDeg = current.bearingDeg;
    cachedPitchDeg = current.pitchDeg;
    cachedWidthPx = viewport.widthPx;
    cachedHeightPx = viewport.heightPx;
    cachedMatrixCount = 0;
    return geometry;
  };

  /**
   * Stops the running transition, if any, and settles its promise.
   */
  const stopTransition = (): void => {
    const running = active;
    if (running !== undefined) {
      active = undefined;
      running.transition.cancel();
      running.settle();
    }
  };

  /**
   * Starts a transition from the current pose to a target pose, replacing any running transition.
   *
   * @param target - Target pose, already clamped.
   * @param durationMs - Duration in milliseconds.
   * @param easing - Easing curve.
   * @param settle - Called when the transition ends or is stopped.
   */
  const startTransition = (target: CameraState, durationMs: number, easing: EasingName, settle: () => void): void => {
    const transition = new CameraTransition({
      from: current,
      to: target,
      viewport,
      durationSec: options.durationSec(durationMs),
      startSec: options.now(),
      easing: resolveEasing(easing),
    });
    stopTransition();
    velocity = { x: 0, y: 0 };
    active = { transition, settle };
    options.wake();
  };

  return {
    get state(): CameraState {
      return current;
    },
    get transitionActive(): boolean {
      return active !== undefined;
    },
    get inertiaActive(): boolean {
      return velocity.x !== 0 || velocity.y !== 0;
    },
    setState(pose: CameraPose): void {
      stopTransition();
      velocity = { x: 0, y: 0 };
      current = clampCameraState(createCameraState({ ...current, ...pose }), viewport);
      options.wake();
    },
    flyTo(target: CameraPose, durationMs: number, easing: EasingName): Promise<void> {
      return new Promise<void>((resolve) => {
        const goal = clampCameraState(createCameraState({ ...current, ...target }), viewport);
        startTransition(goal, durationMs, easing, () => {
          resolve();
        });
      });
    },
    tiltTo(pitchDeg: number, durationMs: number): void {
      if (!Number.isFinite(pitchDeg)) {
        throw new RangeError(`tilt pitch must be finite, got ${String(pitchDeg)}`);
      }
      const pitch = Math.min(MAX_PITCH_DEG, Math.max(0, pitchDeg));
      const goal = clampCameraState(createCameraState({ ...current, pitchDeg: pitch }), viewport);
      startTransition(goal, durationMs, "standard", () => undefined);
    },
    intent(intent: CameraIntent): void {
      stopTransition();
      pendingIntents.push(intent);
      options.wake();
    },
    update(tick: CameraTick): void {
      let next = applyCameraIntents(current, pendingIntents, viewport, tick.deltaSeconds);
      next = applyPanInertia(next, pendingIntents, tick.deltaSeconds);
      pendingIntents = [];

      const running = active;
      if (running !== undefined) {
        const sample = running.transition.sample(tick.timeSeconds);
        next = sample.state;
        if (sample.done) {
          active = undefined;
          running.settle();
        }
      }
      current = clampCameraState(next, viewport);
    },
    relativeMatrix(originX: number, originY: number): Float32Array {
      const geometry = currentGeometry();
      for (let i = 0; i < cachedMatrixCount; i++) {
        if (cachedOriginXs[i] === originX && cachedOriginYs[i] === originY) {
          return cachedMatrices[i] as Float32Array;
        }
      }
      const matrix = mat4ToFloat32(originRelativeViewProjection(geometry, vec3(originX, originY, 0)));
      if (cachedMatrixCount < MAX_CACHED_RELATIVE_MATRICES) {
        cachedOriginXs[cachedMatrixCount] = originX;
        cachedOriginYs[cachedMatrixCount] = originY;
        cachedMatrices[cachedMatrixCount] = matrix;
        cachedMatrixCount += 1;
      }
      return matrix;
    },
    resize(width: number, height: number): void {
      const next: ViewportSize = { widthPx: width, heightPx: height };
      assertViewport(next);
      viewport = next;
      current = clampCameraState(current, viewport);
      options.wake();
    },
  };

  /**
   * Updates the pan velocity from this frame's pan intents, or decays it when no pan arrived, and applies the coast of
   * the velocity for this frame.
   *
   * @param state - State after the queued intents.
   * @param intents - Intents applied this frame.
   * @param deltaSeconds - Frame time in seconds.
   * @returns The state with the inertia coast applied.
   */
  function applyPanInertia(state: CameraState, intents: readonly CameraIntent[], deltaSeconds: number): CameraState {
    const pans = intents.filter((intent): intent is Extract<CameraIntent, { kind: "pan" }> => intent.kind === "pan");
    if (pans.length > 0) {
      secondsSincePan = 0;
      if (deltaSeconds > 0) {
        const sum = pans.reduce((acc, pan) => ({ x: acc.x + pan.dxPx, y: acc.y + pan.dyPx }), { x: 0, y: 0 });
        velocity = { x: sum.x / deltaSeconds, y: sum.y / deltaSeconds };
      }
      return state;
    }
    secondsSincePan += deltaSeconds;
    if (secondsSincePan > PAN_HOLD_RELEASE_SEC) {
      velocity = { x: 0, y: 0 };
      return state;
    }
    const step = stepInertia(velocity, deltaSeconds);
    velocity = step.velocity;
    if (step.stopped) {
      return state;
    }
    return applyCameraIntents(
      state,
      [{ kind: "pan", dxPx: step.velocity.x * deltaSeconds, dyPx: step.velocity.y * deltaSeconds }],
      viewport,
      deltaSeconds,
    );
  }
}
