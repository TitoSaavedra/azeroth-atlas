/**
 * CPU time budget of one frame for uploads and decodes on the main thread. It implements the `CpuBudget` interface of
 * `core/budgets.ts`.
 *
 * Time is recorded with {@link CpuBudget.spend}. When the caller passes a clock function, {@link CpuBudget.measure} times
 * a piece of work and records it. The clock is injected by the composition root, so this module reads no global time
 * source. The first item of a frame may always start, so a slow item cannot block the queue forever.
 *
 * This module is pure.
 */

import type { CpuBudget as CpuBudgetContract, FrameBudgets } from "../core/budgets.js";
import { resolveFrameBudgets } from "./frame-budgets.js";

/** Options of {@link CpuBudget}. */
export interface CpuBudgetOptions {
  /** Budgets. Only `cpuMsPerFrame` is used here. Missing fields take their defaults. */
  readonly budgets?: Partial<FrameBudgets>;
  /** Clock in milliseconds, injected by the composition root (for example `performance.now`). Needed by `measure`. */
  readonly now?: () => number;
}

/**
 * Per-frame CPU time budget for queued work.
 */
export class CpuBudget implements CpuBudgetContract {
  /** Budget per frame in milliseconds. */
  private readonly capacity: number;
  /** Optional injected clock in milliseconds. */
  private readonly now: (() => number) | undefined;
  /** Milliseconds spent this frame. */
  private spent = 0;
  /** Number of items started this frame through {@link CpuBudget.measure}. */
  private items = 0;

  /**
   * Creates a CPU budget.
   *
   * @param options - Budgets and the optional injected clock.
   * @throws {RangeError} When the budget is not positive and finite.
   */
  constructor(options: CpuBudgetOptions = {}) {
    this.capacity = resolveFrameBudgets(options.budgets).cpuMsPerFrame;
    this.now = options.now;
  }

  /** Milliseconds allowed per frame. */
  get capacityMs(): number {
    return this.capacity;
  }

  /** Milliseconds still available in this frame (never negative). */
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
   * Records CPU time spent in this frame.
   *
   * @param ms - Milliseconds spent. Negative and non-finite values are ignored.
   */
  spend(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) {
      this.spent += ms;
    }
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
   * Runs a piece of work, times it with the injected clock and records the duration. Call it only when
   * {@link CpuBudget.canStartItem} returned `true`.
   *
   * @typeParam T - Return type of the work.
   * @param work - Function to run.
   * @returns The value returned by `work`.
   * @throws {RangeError} When no clock was injected.
   */
  measure<T>(work: () => T): T {
    if (this.now === undefined) {
      throw new RangeError("CpuBudget.measure needs an injected clock");
    }
    const start = this.now();
    this.items += 1;
    try {
      return work();
    } finally {
      this.spend(this.now() - start);
    }
  }

  /**
   * Returns the number of items measured this frame.
   *
   * @returns The count.
   */
  itemsStarted(): number {
    return this.items;
  }
}
