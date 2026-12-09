/**
 * Upload byte budget of one frame, shared by every layer. It implements the `UploadBudget` interface of
 * `core/budgets.ts`.
 *
 * Writes above 64 KiB take bytes from the frame budget. Smaller writes are not charged. The caller decides whether the
 * first write of a frame runs even when it does not fit, so that one large asset cannot stall the queue forever.
 *
 * This module is pure. It holds no GPU objects and reads no clock.
 */

import type { FrameBudgets, UploadBudget } from "../core/budgets.js";
import { resolveFrameBudgets } from "./frame-budgets.js";

/** Writes at or below this size do not take bytes from the frame budget (map-renderer F2). */
export const LARGE_WRITE_THRESHOLD_BYTES = 64 * 1024;

/**
 * Byte budget for GPU uploads, reset at the start of every frame.
 */
export class UploadByteBudget implements UploadBudget {
  /** Budget in bytes per frame. */
  private readonly capacity: number;
  /** Bytes charged this frame. */
  private charged = 0;

  /**
   * Creates a byte budget.
   *
   * @param budgets - Frame budgets. Missing fields take their defaults.
   * @throws {RangeError} When the budgets are invalid.
   */
  constructor(budgets: Partial<FrameBudgets> = {}) {
    this.capacity = resolveFrameBudgets(budgets).uploadBytesPerFrame;
  }

  /**
   * Bytes still available in this frame (never negative).
   *
   * @returns Remaining upload byte budget for this frame.
   */
  get remainingBytes(): number {
    return Math.max(0, this.capacity - this.charged);
  }

  /**
   * Resets the accounting for a new frame.
   */
  beginFrame(): void {
    this.charged = 0;
  }

  /**
   * Tells whether a write fits in what is left of the frame. Writes at or below
   * {@link LARGE_WRITE_THRESHOLD_BYTES} always fit and are not charged.
   *
   * @param bytes - Bytes of the write, `>= 0`.
   * @returns `true` when the write fits.
   * @throws {RangeError} When the size is negative or not finite.
   */
  canTake(bytes: number): boolean {
    checkSize(bytes);
    return bytes <= LARGE_WRITE_THRESHOLD_BYTES || this.charged + bytes <= this.capacity;
  }

  /**
   * Charges one write to the frame. Writes at or below {@link LARGE_WRITE_THRESHOLD_BYTES} are not charged. A larger
   * write is charged even when it exceeds the budget, so the overrun is visible.
   *
   * @param bytes - Bytes of the write, `>= 0`.
   * @returns `true` when the write fitted before this call.
   * @throws {RangeError} When the size is negative or not finite.
   */
  take(bytes: number): boolean {
    const fits = this.canTake(bytes);
    if (bytes > LARGE_WRITE_THRESHOLD_BYTES) {
      this.charged += bytes;
    }
    return fits;
  }
}

/**
 * Checks a write size.
 *
 * @param bytes - Size to check.
 * @throws {RangeError} When the size is negative or not finite.
 */
function checkSize(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError(`upload size must be a non-negative number of bytes, got ${bytes}`);
  }
}
