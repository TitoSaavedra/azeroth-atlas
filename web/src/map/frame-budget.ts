/**
 * Per-frame main-thread time budget shared by the work items a render frame may run (tile uploads, lazy vertex
 * array creation, texture upload steps).
 *
 * A budget starts when the frame starts. Each work item asks {@link FrameBudget.canStart} before it runs: the first
 * item of a frame always starts, so every frame makes progress, and later items start only while the elapsed time
 * is below the budget. When an item is refused, the caller leaves the rest of the work for the next frame and asks
 * for a repaint.
 *
 * The clock is injectable so the rules can be tested with a fake clock.
 */

/** Gate that decides whether another work item may start in the current frame. */
export interface FrameBudget {
  /**
   * Ask whether one more work item may start now. The first call of a frame always returns `true`; later calls
   * return `false` once the elapsed time reaches the budget. Every `true` answer counts as one started item.
   *
   * @returns True when the caller may run one work item; false when the frame budget is spent.
   */
  canStart(): boolean;
  /**
   * Number of work items this frame has been granted so far.
   *
   * @returns Count of `true` answers returned by {@link FrameBudget.canStart}.
   */
  readonly started: number;
}

/**
 * Start the time budget of one frame.
 *
 * @param budgetMs - Milliseconds of main-thread time the frame may spend on optional work. Values below zero are
 * treated as zero, so only the first item of the frame runs.
 * @param now - Clock returning milliseconds. Defaults to `performance.now()`, read on every call so that tests can
 * replace the global.
 * @returns A budget whose clock starts now.
 */
export function createFrameBudget(
  budgetMs: number,
  now: () => number = () => performance.now(),
): FrameBudget {
  const limitMs = Math.max(0, budgetMs);
  const startMs = now();
  let started = 0;
  return {
    canStart(): boolean {
      if (started > 0 && now() - startMs >= limitMs) {
        return false;
      }
      started += 1;
      return true;
    },
    get started(): number {
      return started;
    },
  };
}
