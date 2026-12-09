/**
 * Validation and merging of per-frame budgets. The budget type and its defaults live in `core/budgets.ts`; this module
 * checks the values a caller passes in.
 *
 * This module is pure.
 */

import { DEFAULT_FRAME_BUDGETS, type FrameBudgets } from "../core/budgets.js";

/**
 * Merges partial budgets over the defaults and validates the result.
 *
 * @param partial - Budgets to override. Missing fields keep their defaults.
 * @returns A frozen, complete set of budgets.
 * @throws {RangeError} When a budget is not a positive finite number, or the largest write is bigger than the frame's
 * upload budget.
 */
export function resolveFrameBudgets(partial: Partial<FrameBudgets> = {}): FrameBudgets {
  const overrides: Partial<Record<keyof FrameBudgets, number>> = {};
  for (const [key, value] of Object.entries(partial) as [keyof FrameBudgets, number | undefined][]) {
    if (value !== undefined) {
      overrides[key] = value;
    }
  }
  const budgets: FrameBudgets = { ...DEFAULT_FRAME_BUDGETS, ...overrides };
  for (const [name, value] of Object.entries(budgets) as [keyof FrameBudgets, number][]) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`frame budget ${name} must be a positive finite number, got ${value}`);
    }
  }
  if (budgets.maxWriteBytes > budgets.uploadBytesPerFrame) {
    throw new RangeError("maxWriteBytes must not exceed uploadBytesPerFrame");
  }
  return Object.freeze(budgets);
}
