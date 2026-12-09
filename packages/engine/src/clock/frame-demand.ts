/**
 * Frame demand: the pure decision of whether the next frame must run, and why.
 *
 * The frame loop collects the facts of the frame (camera transition, inertia, active animations, pending uploads, layer
 * requests) and asks this module. Rendering stays idle when nothing demands a frame: no `requestAnimationFrame` is
 * scheduled and no command buffer is submitted (spec A3, A4). The reasons feed the stats counters.
 *
 * This module is pure.
 */

/** A reason a frame must run. */
export type FrameDemandReason =
  | "camera-transition"
  | "camera-inertia"
  | "animation"
  | "pending-upload"
  | "layer-needs-frame"
  | "explicit-request";

/** Facts about the engine at the end of a frame, used to decide whether another frame is needed. */
export interface FrameDemandInput {
  /** A camera transition (fly-to or tilt) is running. */
  readonly cameraTransitionActive: boolean;
  /** Pan or zoom inertia is above its stop threshold. */
  readonly cameraInertiaActive: boolean;
  /** At least one registered animation is active (see `AnimationRegistry`). */
  readonly animationActive: boolean;
  /** Number of uploads waiting for budget or for their completion. */
  readonly pendingUploads: number;
  /** At least one visible layer reported `needsFrame` for the next frame. */
  readonly layerNeedsFrame: boolean;
  /** `requestFrame()` was called since the last frame. */
  readonly explicitRequest: boolean;
}

/**
 * The facts the engine reads after each frame. The explicit request is not one of them: the frame loop tracks it itself.
 */
export type FrameFacts = Omit<FrameDemandInput, "explicitRequest">;

/** Result of {@link evaluateFrameDemand}. */
export interface FrameDemand {
  /** `true` when the next frame must be scheduled. */
  readonly shouldRun: boolean;
  /** Every reason that holds, in a fixed order. Empty when `shouldRun` is `false`. */
  readonly reasons: readonly FrameDemandReason[];
}

/**
 * Decides whether the next frame must run.
 *
 * @param input - Facts about the engine at the end of the frame.
 * @returns The decision and its reasons.
 */
export function evaluateFrameDemand(input: FrameDemandInput): FrameDemand {
  const reasons: FrameDemandReason[] = [];
  if (input.cameraTransitionActive) {
    reasons.push("camera-transition");
  }
  if (input.cameraInertiaActive) {
    reasons.push("camera-inertia");
  }
  if (input.animationActive) {
    reasons.push("animation");
  }
  if (input.pendingUploads > 0) {
    reasons.push("pending-upload");
  }
  if (input.layerNeedsFrame) {
    reasons.push("layer-needs-frame");
  }
  if (input.explicitRequest) {
    reasons.push("explicit-request");
  }
  return { shouldRun: reasons.length > 0, reasons };
}
