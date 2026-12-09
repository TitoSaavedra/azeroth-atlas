/**
 * Per-frame budgets as the engine core sees them: the option values and the two budget interfaces. The byte and CPU
 * accounting lives in the pure `budget/` module, which implements these interfaces. The composition root builds them.
 */

/** Per-frame budgets (map-renderer F2 to F4). Every field is a positive finite number. */
export interface FrameBudgets {
  /** Upload bytes per frame, shared by every layer (F2). */
  readonly uploadBytesPerFrame: number;
  /** CPU milliseconds per frame for uploads and decodes on the main thread (F3). */
  readonly cpuMsPerFrame: number;
  /** Largest single write call in bytes (F4). Must not exceed `uploadBytesPerFrame`. */
  readonly maxWriteBytes: number;
}

/** Defaults of {@link FrameBudgets}: 2 MiB of uploads, 4 ms of CPU and 1 MiB per write call. */
export const DEFAULT_FRAME_BUDGETS: FrameBudgets = Object.freeze({
  uploadBytesPerFrame: 2 * 1024 * 1024,
  cpuMsPerFrame: 4,
  maxWriteBytes: 1024 * 1024,
});

/** Byte budget for uploads, reset at the start of every frame. Implemented by `budget/upload-budget.ts`. */
export interface UploadBudget {
  /** Bytes still available in this frame, never negative. */
  readonly remainingBytes: number;
  /** Resets the accounting for a new frame. */
  beginFrame(): void;
  /**
   * Tells whether a write of this size fits in what is left of the frame. Writes at or below the small-write threshold
   * always fit and are not charged.
   *
   * @param bytes - Size of the write, `>= 0`.
   * @returns `true` when the write fits.
   */
  canTake(bytes: number): boolean;
  /**
   * Charges a write to the frame. A write that does not fit is still charged, so the overrun is visible; callers check
   * {@link UploadBudget.canTake} first unless the write is the first of the frame.
   *
   * @param bytes - Size of the write, `>= 0`.
   * @returns `true` when the write fitted before this call.
   * @throws {RangeError} When the size is negative or not finite.
   */
  take(bytes: number): boolean;
}

/** CPU time budget for uploads and decodes on the main thread. Implemented by `budget/cpu-budget.ts`. */
export interface CpuBudget {
  /** Milliseconds still available in this frame, never negative. */
  readonly remainingMs: number;
  /** Resets the budget for a new frame. */
  beginFrame(): void;
  /**
   * Tells whether another item may start. The first item of a frame always may.
   *
   * @returns `true` when the next item can start now.
   */
  canStartItem(): boolean;
  /**
   * Runs one item, times it and charges its duration to the frame.
   *
   * @typeParam T - Return type of the work.
   * @param work - Function to run.
   * @returns The value returned by `work`.
   * @throws Whatever `work` throws; the time is still charged.
   */
  measure<T>(work: () => T): T;
}

/**
 * The budgets as one object, built by the composition root.
 */
export interface Budgets {
  /** The options the budgets were created with. */
  readonly options: FrameBudgets;
  /** Byte budget for uploads, shared by every layer. */
  readonly upload: UploadBudget;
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
