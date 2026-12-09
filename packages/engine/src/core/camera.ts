/** Easing curves shared with the UI motion tokens (map-ui U18). */
export type EasingName = "standard" | "emphasized";

/**
 * Camera pose. World units are yards on the planar world grid (map-renderer C1). Values are float64 on the CPU;
 * float32 never holds world coordinates (C2).
 */
export interface CameraState {
  /** Centre X in yards. */
  readonly centerX: number;
  /** Centre Y in yards (y down, as in the `/tiles/world` XYZ scheme). */
  readonly centerY: number;
  /** Continuous zoom level. */
  readonly zoom: number;
  /** Bearing in degrees. Unbounded (C4). */
  readonly bearingDeg: number;
  /** Pitch in degrees, 0 to 60 (C4). */
  readonly pitchDeg: number;
}

/** A partial pose, used by `setState` and transitions. */
export type CameraPose = Partial<CameraState>;

/**
 * An input intent from the user or the UI (map-renderer C7). Intents are queued and applied in the input step.
 */
export type CameraIntent =
  | { readonly kind: "pan"; readonly dxPx: number; readonly dyPx: number }
  | { readonly kind: "zoom"; readonly factor: number; readonly anchorPxX: number; readonly anchorPxY: number }
  | { readonly kind: "rotate"; readonly deltaDeg: number }
  | { readonly kind: "tilt"; readonly deltaDeg: number }
  | { readonly kind: "keys"; readonly dirX: number; readonly dirY: number; readonly shift: boolean };

/** Clock values the camera needs for one frame. */
export interface CameraTick {
  /** Scaled engine time in seconds. */
  readonly timeSeconds: number;
  /** Scaled frame delta in seconds, clamped to 0.1 s (C7). */
  readonly deltaSeconds: number;
}

/**
 * The single camera (map-renderer C1 to C7). Implemented by the `camera/` pure module.
 */
export interface Camera {
  /** Current pose. */
  readonly state: CameraState;
  /** `true` while a fly-to or tilt transition drives the pose. The frame loop keeps running while it is `true`. */
  readonly transitionActive: boolean;
  /** `true` while pan inertia keeps the view moving. The frame loop keeps running while it is `true`. */
  readonly inertiaActive: boolean;
  /**
   * Sets the pose immediately, without a transition.
   *
   * @param pose - The fields to set. Missing fields keep their values. Limits are applied.
   */
  setState(pose: CameraPose): void;
  /**
   * Moves centre and zoom on a smooth zoom-and-pan path (map-renderer A6). Starting a transition replaces the running one.
   *
   * @param target - Target pose. Missing fields keep their current values.
   * @param durationMs - Duration in milliseconds.
   * @param easing - Easing curve.
   * @returns Resolves when the transition ends, or settles early when user input, `setState` or another transition
   * stops it. Never rejects for a stop.
   * @throws {RangeError} Through the returned promise, which rejects when the duration is negative or not finite, or a
   * pose value is not finite.
   */
  flyTo(target: CameraPose, durationMs: number, easing: EasingName): Promise<void>;
  /**
   * Animates the pitch.
   *
   * Starting a tilt replaces the running transition, which settles its `flyTo` promise.
   *
   * @param pitchDeg - Target pitch in degrees, clamped to 0 to 60.
   * @param durationMs - Duration in milliseconds.
   * @throws {RangeError} When the pitch is not finite.
   */
  tiltTo(pitchDeg: number, durationMs: number): void;
  /**
   * Queues an input intent for the next frame.
   *
   * @param intent - The intent.
   */
  intent(intent: CameraIntent): void;
  /**
   * Applies queued intents, then advances transitions and inertia.
   *
   * @param tick - Clock values for this frame.
   */
  update(tick: CameraTick): void;
  /**
   * Returns the view-projection matrix relative to an origin (RTC, map-renderer C2 and T4). The origin is subtracted in
   * float64 before the cast to float32.
   *
   * @param originX - Origin X in yards.
   * @param originY - Origin Y in yards.
   * @returns Column-major 4 x 4 matrix as 16 floats.
   */
  relativeMatrix(originX: number, originY: number): Float32Array;
  /**
   * Informs the camera of the canvas size. Recomputes zoom and pan limits (C5).
   *
   * @param width - Canvas width in device pixels.
   * @param height - Canvas height in device pixels.
   */
  resize(width: number, height: number): void;
}
