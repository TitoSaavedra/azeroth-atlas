/**
 * Percentiles and summary statistics of a list of numbers, by linear interpolation between closest ranks.
 *
 * This module is pure.
 */

/** Summary of a list of numbers. */
export interface Summary {
  /** Number of values. */
  readonly count: number;
  /** Smallest value, `NaN` when empty. */
  readonly min: number;
  /** Largest value, `NaN` when empty. */
  readonly max: number;
  /** Arithmetic mean, `NaN` when empty. */
  readonly mean: number;
  /** 5th percentile, `NaN` when empty. */
  readonly p5: number;
  /** Median, `NaN` when empty. */
  readonly p50: number;
  /** 95th percentile, `NaN` when empty. */
  readonly p95: number;
}

/**
 * Returns a percentile of values that are already sorted in ascending order.
 *
 * @param sorted - Values in ascending order.
 * @param percent - Percentile in `[0, 100]`.
 * @returns The interpolated value, `NaN` when `sorted` is empty.
 * @throws {RangeError} When `percent` is outside `[0, 100]` or not finite.
 */
export function percentileOfSorted(sorted: ArrayLike<number>, percent: number): number {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new RangeError(`percentile must be in [0, 100], got ${percent}`);
  }
  const count = sorted.length;
  if (count === 0) {
    return Number.NaN;
  }
  if (count === 1) {
    return sorted[0] as number;
  }
  const rank = (percent / 100) * (count - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const lowValue = sorted[low] as number;
  const highValue = sorted[high] as number;
  return lowValue + (highValue - lowValue) * (rank - low);
}

/**
 * Summarises a list of numbers. The input is not modified.
 *
 * @param values - Values to summarise.
 * @returns The count, extremes, mean and the 5th, 50th and 95th percentiles.
 */
export function summarize(values: ArrayLike<number>): Summary {
  const count = values.length;
  if (count === 0) {
    return {
      count: 0,
      min: Number.NaN,
      max: Number.NaN,
      mean: Number.NaN,
      p5: Number.NaN,
      p50: Number.NaN,
      p95: Number.NaN,
    };
  }
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (let i = 0; i < count; i++) {
    sum += sorted[i] as number;
  }
  return {
    count,
    min: sorted[0] as number,
    max: sorted[count - 1] as number,
    mean: sum / count,
    p5: percentileOfSorted(sorted, 5),
    p50: percentileOfSorted(sorted, 50),
    p95: percentileOfSorted(sorted, 95),
  };
}
