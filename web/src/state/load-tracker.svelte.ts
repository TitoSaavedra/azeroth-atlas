import { readable, writable, type Readable } from "svelte/store";
import { log } from "../log";

/** Default delay (ms) before showing the loading bar so fast loads never flicker. */
export const LOAD_BAR_SHOW_DELAY_MS = 250;

/** Minimum duration (ms) the loading bar stays visible once shown. */
export const LOAD_BAR_MIN_VISIBLE_MS = 400;

/** Safety timeout (ms) after which a stalled loading epoch closes with a warning. */
export const LOAD_BAR_SAFETY_TIMEOUT_MS = 30_000;

/**
 * Progress snapshot reported by a registered loading source.
 */
export interface LoadSourceProgress {
  /** Number of items still in flight or queued. */
  readonly pending: number;
  /** Number of items completed (including failed/aborted items). */
  readonly done: number;
  /** Optional count of failed items. */
  readonly failed?: number;
}

/**
 * Public reactive state exposed by {@link createLoadTracker}.
 */
export interface LoadTrackerState {
  /** Monotonic progress ratio in `[0, 1]`. */
  readonly progress: number;
  /** Whether the loading bar should currently be visible. */
  readonly visible: boolean;
  /** i18n key of the source with the highest pending count, or `null` when idle. */
  readonly activeLabelKey: string | null;
  /** Total pending items across all registered sources. */
  readonly totalPending: number;
}

/**
 * Unified loading tracker handle for registering sources and reading reactive progress.
 */
export interface LoadTracker {
  /** Readable store for the loading bar UI. */
  readonly store: Readable<LoadTrackerState>;
  /** Current snapshot of {@link LoadTrackerState}. */
  readonly state: LoadTrackerState;
  /**
   * Register a loading source and return an `unregister` cleanup callback.
   *
   * @param id - Unique source identifier (e.g. `"map"`, `"buildings"`, `"foliage"`).
   * @param labelKey - i18n key shown when this source dominates pending work.
   * @returns Cleanup function that removes the source and recomputes totals.
   */
  register(id: string, labelKey: string): () => void;
  /**
   * Update progress for a registered source.
   *
   * @param id - Source identifier passed to {@link register}.
   * @param progress - Current pending/done counts for the source.
   */
  update(id: string, progress: LoadSourceProgress): void;
  /**
   * Cancel all pending timers and reset state. Safe to call on unmount.
   */
  dispose(): void;
}

interface SourceEntry {
  readonly labelKey: string;
  pending: number;
  done: number;
  failed: number;
}

const INITIAL_STATE: LoadTrackerState = {
  progress: 0,
  visible: false,
  activeLabelKey: null,
  totalPending: 0,
};

/**
 * Create a unified reactive loading tracker that aggregates multiple independent
 * sources into monotonic epochs with anti-flicker delays and a 30s safety timeout.
 *
 * @returns A {@link LoadTracker} instance.
 */
export function createLoadTracker(): LoadTracker {
  const sources = new Map<string, SourceEntry>();
  const internal = writable<LoadTrackerState>(INITIAL_STATE);
  let current: LoadTrackerState = INITIAL_STATE;

  let epochActive = false;
  let epochStartedAt = 0;
  let visibleSince = 0;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let safetyTimer: ReturnType<typeof setTimeout> | null = null;
  let rafScheduled = false;

  function emit(next: Partial<LoadTrackerState>): void {
    current = { ...current, ...next };
    internal.set(current);
  }

  function clearTimer(timer: ReturnType<typeof setTimeout> | null): null {
    if (timer !== null) {
      clearTimeout(timer);
    }
    return null;
  }

  function recompute(): void {
    let pendingSum = 0;
    let doneSum = 0;
    let topPending = 0;
    let topLabel: string | null = null;

    for (const entry of sources.values()) {
      const p = Math.max(0, entry.pending);
      const d = Math.max(0, entry.done);
      pendingSum += p;
      doneSum += d;
      if (p > topPending) {
        topPending = p;
        topLabel = entry.labelKey;
      }
    }

    if (pendingSum > 0) {
      hideTimer = clearTimer(hideTimer);
      let nextProgress = current.progress;

      if (!epochActive) {
        epochActive = true;
        epochStartedAt = performance.now();
        nextProgress = 0;
        log.info("load epoch started", { pending: pendingSum, source: topLabel });

        if (!current.visible && showTimer === null) {
          showTimer = setTimeout(() => {
            showTimer = null;
            if (epochActive) {
              visibleSince = performance.now();
              emit({ visible: true });
            }
          }, LOAD_BAR_SHOW_DELAY_MS);
        }

        safetyTimer = clearTimer(safetyTimer);
        safetyTimer = setTimeout(() => {
          safetyTimer = null;
          if (epochActive) {
            log.warn("load epoch safety timeout reached", {
              durationMs: Math.round(performance.now() - epochStartedAt),
              pending: current.totalPending,
            });
            for (const entry of sources.values()) {
              entry.pending = 0;
            }
            recompute();
          }
        }, LOAD_BAR_SAFETY_TIMEOUT_MS);
      }

      const total = pendingSum + doneSum;
      const ratio = total > 0 ? doneSum / total : 0;
      nextProgress = Math.min(0.99, Math.max(nextProgress, ratio));
      emit({
        totalPending: pendingSum,
        activeLabelKey: topLabel,
        progress: nextProgress,
      });
      return;
    }

    if (epochActive) {
      epochActive = false;
      safetyTimer = clearTimer(safetyTimer);
      showTimer = clearTimer(showTimer);
      log.info("load epoch finished", {
        durationMs: Math.round(performance.now() - epochStartedAt),
      });

      if (current.visible) {
        emit({ totalPending: 0, activeLabelKey: null, progress: 1 });
        const elapsedVisible = performance.now() - visibleSince;
        const remainingVisible = Math.max(0, LOAD_BAR_MIN_VISIBLE_MS - elapsedVisible);
        hideTimer = clearTimer(hideTimer);
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (!epochActive) {
            emit({ visible: false, progress: 0 });
          }
        }, remainingVisible);
      } else {
        emit({ totalPending: 0, activeLabelKey: null, progress: 0 });
      }
    } else {
      emit({ totalPending: 0, activeLabelKey: null });
    }
  }

  function scheduleRecompute(): void {
    if (rafScheduled) {
      return;
    }
    rafScheduled = true;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        rafScheduled = false;
        recompute();
      });
    } else {
      rafScheduled = false;
      recompute();
    }
  }

  const store: Readable<LoadTrackerState> = readable(INITIAL_STATE, (set) => {
    return internal.subscribe(set);
  });

  return {
    store,
    get state() {
      return current;
    },
    register(id, labelKey) {
      sources.set(id, { labelKey, pending: 0, done: 0, failed: 0 });
      return () => {
        if (sources.delete(id)) {
          scheduleRecompute();
        }
      };
    },
    update(id, next) {
      const entry = sources.get(id);
      if (entry === undefined) {
        return;
      }
      entry.pending = next.pending;
      entry.done = next.done;
      entry.failed = next.failed ?? 0;
      scheduleRecompute();
    },
    dispose() {
      showTimer = clearTimer(showTimer);
      hideTimer = clearTimer(hideTimer);
      safetyTimer = clearTimer(safetyTimer);
      sources.clear();
      epochActive = false;
      emit(INITIAL_STATE);
    },
  };
}
