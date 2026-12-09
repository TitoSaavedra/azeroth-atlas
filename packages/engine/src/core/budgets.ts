/**
 * Per-frame budgets as the engine core sees them. The numbers and the byte and CPU accounting live in the pure `budget/`
 * module. This file re-exports the options type and the defaults, and names the object the composition root builds.
 */
import type { CpuBudget } from '../budget/cpu-budget.js';
import type { FrameBudgets } from '../budget/frame-budgets.js';
import type { UploadByteBudget } from '../budget/upload-budget.js';

export { DEFAULT_FRAME_BUDGETS } from '../budget/frame-budgets.js';
export type { FrameBudgets } from '../budget/frame-budgets.js';

/** The budgets as one object, built by the composition root from the `budget/` module. */
export interface Budgets {
  /** The options the budgets were created with. */
  readonly options: FrameBudgets;
  /** Byte budget for uploads, shared by every layer. */
  readonly upload: UploadByteBudget;
  /** CPU budget for uploads and decodes on the main thread. */
  readonly cpu: CpuBudget;
}

/**
 * Read-only budget numbers handed to layers during planning (map-renderer `Layer.update`).
 */
export interface FrameBudgetView {
  /** Upload bytes still available this frame. */
  readonly uploadBytesRemaining: number;
  /** CPU milliseconds still available this frame. */
  readonly cpuMsRemaining: number;
  /** Uploads waiting for budget, all classes. */
  readonly pendingUploads: number;
}
