import type { FrameInfo } from "./layer.js";

/** Time of one frame, computed by the frame loop from the clock. */
export interface FrameTick {
  /** Frame counter since the engine started. */
  readonly index: number;
  /** Scaled engine time in seconds. */
  readonly timeSeconds: number;
  /** Scaled frame delta in seconds. */
  readonly deltaSeconds: number;
}

/** Counts reported by the render step, for the stats sink. */
export interface FrameCounters {
  /** Draw calls issued. */
  readonly drawCalls: number;
  /** Tiles selected as visible. */
  readonly visibleTiles: number;
  /** Tiles that issued draws. */
  readonly drawnTiles: number;
  /** Instances selected as visible. */
  readonly visibleInstances: number;
  /** Instances drawn. */
  readonly drawnInstances: number;
}

/**
 * The steps of one frame (map-renderer F1, in order). The frame loop calls them and times them; the composition root
 * supplies the implementation.
 */
export interface FrameSteps {
  /**
   * Step 0: builds the frame and resizes targets when the canvas changed.
   *
   * @param tick - Time of the frame.
   * @returns The frame description for layers.
   */
  begin(tick: FrameTick): FrameInfo;
  /**
   * Steps 2 and 3: queued input, camera transitions, registered animations.
   *
   * @param frame - The frame.
   */
  advance(frame: FrameInfo): void;
  /**
   * Step 4: `update` of every visible, ready layer.
   *
   * @param frame - The frame.
   */
  plan(frame: FrameInfo): void;
  /**
   * Step 5: delivers finished worker results.
   */
  complete(): void;
  /**
   * Step 6: writes uploads under the byte and CPU budgets. The frame loop resets the CPU budget right before this step.
   *
   * @returns Bytes written in this frame.
   */
  upload(): number;
  /**
   * Steps 7 and 8: encodes every phase, submits once.
   *
   * @param frame - The frame.
   * @returns Counts for the stats sink.
   */
  render(frame: FrameInfo): FrameCounters;
}
