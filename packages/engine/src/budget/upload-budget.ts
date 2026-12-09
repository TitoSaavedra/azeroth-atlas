/**
 * Upload byte budget of one frame, shared by every layer. It implements the `UploadBudget` interface of
 * `core/budgets.ts`.
 *
 * Writes above 64 KiB take bytes from the frame budget. Smaller writes are not charged. A write that does not fit is still
 * recorded, so the caller can see the overrun; the caller decides whether to run the first item of a frame anyway, so that
 * a large asset cannot stall forever. Writes are split at `maxWriteBytes` so that one call never blocks the GPU process
 * for long.
 *
 * This module is pure. It holds no GPU objects and reads no clock.
 */

import type { FrameBudgets, UploadBudget } from "../core/budgets.js";
import { resolveFrameBudgets } from "./frame-budgets.js";

/** Writes at or below this size do not take bytes from the frame budget (map-renderer F2). */
export const LARGE_WRITE_THRESHOLD_BYTES = 64 * 1024;

/** Byte accounting of the upload budget for the current frame. */
export interface UploadBudgetUsage {
  /** Bytes charged to the frame budget so far, including any overrun. */
  readonly chargedBytes: number;
  /** Bytes of small writes that were not charged. */
  readonly uncharged: number;
  /** Number of `take` calls this frame. */
  readonly takes: number;
}

/**
 * Byte budget for GPU uploads, reset at the start of every frame.
 */
export class UploadByteBudget implements UploadBudget {
  /** Budget in bytes per frame. */
  private readonly capacity: number;
  /** Largest single write in bytes. */
  private readonly maxWrite: number;
  /** Bytes charged this frame. */
  private charged = 0;
  /** Bytes of uncharged small writes this frame. */
  private uncharged = 0;
  /** Number of `take` calls this frame. */
  private takeCount = 0;

  /**
   * Creates a byte budget.
   *
   * @param budgets - Frame budgets. Missing fields take their defaults.
   * @throws {RangeError} When the budgets are invalid.
   */
  constructor(budgets: Partial<FrameBudgets> = {}) {
    const resolved = resolveFrameBudgets(budgets);
    this.capacity = resolved.uploadBytesPerFrame;
    this.maxWrite = resolved.maxWriteBytes;
  }

  /** Bytes allowed per frame. */
  get capacityBytes(): number {
    return this.capacity;
  }

  /** Bytes still available in this frame (never negative). */
  get remainingBytes(): number {
    return Math.max(0, this.capacity - this.charged);
  }

  /**
   * Resets the accounting for a new frame.
   */
  beginFrame(): void {
    this.charged = 0;
    this.uncharged = 0;
    this.takeCount = 0;
  }

  /**
   * Takes bytes for one write. Writes at or below {@link LARGE_WRITE_THRESHOLD_BYTES} are accepted and not charged. A
   * larger write is recorded even when it exceeds the budget.
   *
   * @param bytes - Bytes of the write, `>= 0`.
   * @returns `true` when the write fits in what was left before this call.
   * @throws {RangeError} When the size is negative or not finite.
   */
  take(bytes: number): boolean {
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new RangeError(`upload size must be a non-negative number of bytes, got ${bytes}`);
    }
    this.takeCount += 1;
    if (bytes <= LARGE_WRITE_THRESHOLD_BYTES) {
      this.uncharged += bytes;
      return true;
    }
    const fits = this.charged + bytes <= this.capacity;
    this.charged += bytes;
    return fits;
  }

  /**
   * Splits a write into pieces of at most `maxWriteBytes`. The caller takes each piece separately.
   *
   * @param totalBytes - Size of the write in bytes, `>= 0`.
   * @returns The piece sizes in order. Empty for a zero-byte write.
   * @throws {RangeError} When the size is negative or not finite.
   */
  splitWrite(totalBytes: number): number[] {
    if (!Number.isFinite(totalBytes) || totalBytes < 0) {
      throw new RangeError(`write size must be a non-negative number of bytes, got ${totalBytes}`);
    }
    const pieces: number[] = [];
    let remaining = totalBytes;
    while (remaining > 0) {
      const piece = Math.min(this.maxWrite, remaining);
      pieces.push(piece);
      remaining -= piece;
    }
    return pieces;
  }

  /**
   * Returns the accounting of the current frame.
   *
   * @returns Charged bytes, uncharged bytes and the number of takes.
   */
  usage(): UploadBudgetUsage {
    return { chargedBytes: this.charged, uncharged: this.uncharged, takes: this.takeCount };
  }
}
