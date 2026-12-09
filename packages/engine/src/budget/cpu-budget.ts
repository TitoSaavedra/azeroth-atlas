/**
 * CPU time budget of one frame for uploads and decodes on the main thread. It implements the `CpuBudget` interface of
 * `core/budgets.ts`.
 *
 * {@link CpuBudget.measure} runs one item, times it with the injected clock and charges the duration to the frame. The
 * first item of a frame may always start, so one slow item cannot block the queue forever. The clock is injected by the
 * composition root, so this module reads no global time source.
 *
 * This module is pure.
 */

import type { CpuBudget as CpuBudgetContract, FrameBudgets } from "../core/budgets.js";
import { resolveFrameBudgets } from "./frame-budgets.js";

/**
 * Options of {@link CpuBudget}.
 */
export interface CpuBudgetOptions {
  /** Budgets. Only `cpuMsPerFrame` is used here. Missing fields take their defaults. */
  readonly budgets?: Partial<FrameBudgets>;
  /** Clock in milliseconds, injected by the composition root (for example `performance.now`). */
  readonly now: () => number;
}

/**
 * Per-frame CPU time budget for queued work.
 */
export class CpuBudget implements CpuBudgetContract {
  /** Budget per frame in milliseconds. */
  private readonly capacity: number;
  /** Clock in milliseconds. */
  private readonly now: () => number;
  /** Milliseconds spent this frame. */
  private spent = 0;
  /** Number of items measured this frame. */
  private items = 0;

  /**
   * Creates a CPU budget.
   *
   * @param options - Budgets and the injected clock.
   * @throws {RangeError} When the budget is not positive and finite.
   */
  constructor(options: CpuBudgetOptions) {
    this.capacity = resolveFrameBudgets(options.budgets).cpuMsPerFrame;
    this.now = options.now;
  }

  /**
   * Milliseconds still available in this frame (never negative).
   *
   * @returns Remaining frame CPU budget in milliseconds.
   */
  get remainingMs(): number {
    return Math.max(0, this.capacity - this.spent);
  }

  /**
   * Resets the budget for a new frame.
   */
  beginFrame(): void {
    this.spent = 0;
    this.items = 0;
  }

  /**
   * Tells whether another item may start. The first item of a frame always may, so that one slow item cannot stop the
   * queue.
   *
   * @returns `true` when the next item can start now.
   */
  canStartItem(): boolean {
    return this.items === 0 || this.remainingMs > 0;
  }

  /**
   * Runs a piece of work, times it with the injected clock and charges the duration to the frame. Call it only when
   * {@link CpuBudget.canStartItem} returned `true`.
   *
   * @typeParam T - Return type of the work.
   * @param work - Function to run.
   * @returns The value returned by `work`.
   * @throws Whatever `work` throws. The time spent is still charged.
   */
  measure<T>(work: () => T): T {
    const start = this.now();
    this.items += 1;
    try {
      return work();
    } finally {
      this.spent += Math.max(0, this.now() - start);
    }
  }
}
