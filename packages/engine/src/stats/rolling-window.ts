/**
 * Rolling window of the most recent numbers, with mean, extremes and percentiles.
 *
 * The window is a fixed-size ring buffer. Pushing into a full window drops the oldest value.
 *
 * This module is pure.
 */

import { percentileOfSorted } from "./percentile.js";

/**
 * Fixed-capacity window of numbers.
 */
export class RollingWindow {
  /** Ring buffer storage. */
  private readonly buffer: Float64Array;
  /** Index where the next value goes. */
  private next = 0;
  /** Number of values held, at most the capacity. */
  private filled = 0;

  /**
   * Creates an empty window.
   *
   * @param capacity - Maximum number of values, a positive integer.
   * @throws {RangeError} When the capacity is not a positive integer.
   */
  constructor(capacity: number) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`window capacity must be a positive integer, got ${String(capacity)}`);
    }
    this.buffer = new Float64Array(capacity);
  }

  /**
   * Adds a value, dropping the oldest one when the window is full.
   *
   * @param value - Finite value to add.
   * @throws {RangeError} When the value is not finite.
   */
  push(value: number): void {
    if (!Number.isFinite(value)) {
      throw new RangeError(`window value must be finite, got ${String(value)}`);
    }
    this.buffer[this.next] = value;
    this.next = (this.next + 1) % this.buffer.length;
    if (this.filled < this.buffer.length) {
      this.filled += 1;
    }
  }

  /**
   * Returns the number of values held.
   *
   * @returns The count, at most the capacity.
   */
  count(): number {
    return this.filled;
  }

  /**
   * Returns the held values, oldest first.
   *
   * @returns A new array with the values.
   */
  values(): number[] {
    const out: number[] = [];
    const start = this.filled < this.buffer.length ? 0 : this.next;
    for (let i = 0; i < this.filled; i++) {
      out.push(this.buffer[(start + i) % this.buffer.length] as number);
    }
    return out;
  }

  /**
   * Returns the arithmetic mean of the held values without allocating an intermediate array.
   *
   * @returns The mean, `NaN` when the window is empty.
   */
  mean(): number {
    if (this.filled === 0) {
      return Number.NaN;
    }
    let sum = 0;
    for (let i = 0; i < this.filled; i += 1) {
      sum += this.buffer[i] as number;
    }
    return sum / this.filled;
  }

  /**
   * Returns the largest held value without allocating an intermediate array.
   *
   * @returns The maximum, `NaN` when the window is empty.
   */
  max(): number {
    if (this.filled === 0) {
      return Number.NaN;
    }
    let best = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < this.filled; i += 1) {
      const value = this.buffer[i] as number;
      if (value > best) {
        best = value;
      }
    }
    return best;
  }

  /**
   * Returns the smallest held value without allocating an intermediate array.
   *
   * @returns The minimum, `NaN` when the window is empty.
   */
  min(): number {
    if (this.filled === 0) {
      return Number.NaN;
    }
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < this.filled; i += 1) {
      const value = this.buffer[i] as number;
      if (value < best) {
        best = value;
      }
    }
    return best;
  }

  /**
   * Returns a percentile of the held values.
   *
   * @param percent - Percentile in `[0, 100]`.
   * @returns The interpolated percentile, `NaN` when the window is empty.
   * @throws {RangeError} When `percent` is outside `[0, 100]`.
   */
  percentile(percent: number): number {
    const sorted = new Float64Array(this.filled);
    sorted.set(this.buffer.subarray(0, this.filled));
    sorted.sort();
    return percentileOfSorted(sorted, percent);
  }

  /**
   * Removes every value.
   */
  clear(): void {
    this.next = 0;
    this.filled = 0;
  }
}
