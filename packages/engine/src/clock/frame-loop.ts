import type { Budgets } from '../core/budgets.js';
import type { Clock } from '../core/clock.js';
import { EngineError } from '../core/errors.js';
import type { FrameSteps, FrameTick } from '../core/frame.js';
import type { Logger } from '../core/logger.js';
import type { StatsSink } from '../core/stats.js';

/** Consecutive frames that threw before the loop stops and reports a fatal error. */
export const MAX_CONSECUTIVE_FRAME_ERRORS = 5;

/**
 * The browser's frame scheduling, injected so the loop can be tested without a window.
 */
export interface FrameHost {
  /**
   * Schedules a callback for the next paint.
   *
   * @param callback - Receives the raw frame timestamp in milliseconds.
   * @returns A handle for {@link FrameHost.cancelAnimationFrame}.
   */
  requestAnimationFrame(callback: (timestampMs: number) => void): number;
  /**
   * Cancels a scheduled callback.
   *
   * @param handle - The handle returned by `requestAnimationFrame`.
   */
  cancelAnimationFrame(handle: number): void;
  /**
   * Monotonic time in milliseconds, used to time the phases of a frame.
   *
   * @returns The time.
   */
  nowMs(): number;
}

/**
 * The on-demand frame loop (map-renderer A3 and A4). A frame is scheduled only while something needs one; when nothing
 * does, no callback is scheduled and nothing is submitted.
 */
export interface FrameLoop {
  /** Asks for one more frame. Cheap when a frame is already scheduled. */
  requestFrame(): void;
  /**
   * Registers a check that keeps the loop running while it returns `true` (animations, uploads, completions).
   *
   * @param probe - Returns `true` when the source needs a frame. Read after each frame.
   * @returns A function that removes the probe.
   */
  registerActivity(probe: () => boolean): () => void;
  /** `true` while a frame callback is scheduled. */
  readonly running: boolean;
  /** Frames that ran since the loop started. */
  readonly framesRun: number;
  /** Cancels the scheduled callback and removes every probe. */
  dispose(): void;
}

/**
 * Dependencies of {@link createFrameLoop}.
 */
export interface FrameLoopDeps {
  /** The engine clock. */
  readonly clock: Clock;
  /** Frame scheduling and time. */
  readonly host: FrameHost;
  /** The steps of one frame. */
  readonly steps: FrameSteps;
  /** Per-frame budgets. The loop resets them at the start of each frame. */
  readonly budgets: Budgets;
  /** Receives per-frame measurements. */
  readonly stats: StatsSink;
  /** Logger of the frame component. */
  readonly logger: Logger;
  /** Called once when the loop stops after repeated failures. */
  readonly onFatal: (error: EngineError) => void;
}

/**
 * Decides whether another frame is scheduled after the current one. Pure: the inputs are the probe results and the
 * explicit request flag.
 *
 * @param probeResults - Results of every registered probe, read after the frame.
 * @param requested - `true` when {@link FrameLoop.requestFrame} was called during the frame.
 * @returns `true` when a frame must run next.
 */
export function shouldRunNextFrame(probeResults: readonly boolean[], requested: boolean): boolean {
  return requested || probeResults.some((active) => active);
}

/**
 * Creates the frame loop.
 *
 * @param deps - Clock, host, steps, budgets, stats, logger and the fatal-error callback.
 * @returns The loop. It does not start until {@link FrameLoop.requestFrame} is called.
 */
export function createFrameLoop(deps: FrameLoopDeps): FrameLoop {
  const probes = new Set<() => boolean>();
  let handle: number | undefined;
  let requested = false;
  let disposed = false;
  let stopped = false;
  let framesRun = 0;
  let frameIndex = 0;
  let previousNow: number | undefined;
  let consecutiveErrors = 0;

  /**
   * Schedules the next callback unless one is already scheduled or the loop is stopped.
   */
  const schedule = (): void => {
    if (handle === undefined && !disposed && !stopped) {
      handle = deps.host.requestAnimationFrame(onFrame);
    }
  };

  /**
   * Reads one probe. A probe that throws counts as inactive, so a broken probe cannot keep the loop awake forever.
   *
   * @param probe - The probe.
   * @returns Its result, or `false` when it throws.
   */
  const readProbe = (probe: () => boolean): boolean => {
    try {
      return probe();
    } catch (cause: unknown) {
      deps.logger.error('frame.probe-failed', cause);
      return false;
    }
  };

  /**
   * Runs one frame: time, steps, stats, then the decision to schedule the next one.
   *
   * @param rawTimestampMs - The timestamp given by `requestAnimationFrame`.
   */
  const onFrame = (rawTimestampMs: number): void => {
    handle = undefined;
    if (disposed) {
      return;
    }
    requested = false;
    const startMs = deps.host.nowMs();
    const phases: Record<string, number> = {};

    /**
     * Runs one step and adds its duration to the phase table.
     *
     * @param name - Phase name for the stats.
     * @param step - The work.
     * @returns The value of `step`.
     */
    const timed = <T>(name: string, step: () => T): T => {
      const t0 = deps.host.nowMs();
      try {
        return step();
      } finally {
        phases[name] = (phases[name] ?? 0) + (deps.host.nowMs() - t0);
      }
    };

    try {
      const now = deps.clock.advance(rawTimestampMs);
      const deltaSeconds = previousNow === undefined ? 0 : Math.max(0, now - previousNow);
      previousNow = now;
      const tick: FrameTick = { index: frameIndex, timeSeconds: now, deltaSeconds };
      frameIndex += 1;

      deps.budgets.upload.beginFrame();

      const frame = timed('begin', () => deps.steps.begin(tick));
      timed('advance', () => deps.steps.advance(frame));
      timed('update', () => deps.steps.plan(frame));
      timed('completions', () => deps.steps.complete());
      // The CPU budget covers uploads only: it starts here, after update and completions.
      deps.budgets.cpu.beginFrame();
      const uploadBytes = timed('uploads', () => deps.steps.upload());
      const counters = timed('encode', () => deps.steps.render(frame));

      framesRun += 1;
      consecutiveErrors = 0;
      const frameMs = deps.host.nowMs() - startMs;
      deps.stats.recordFrame({
        frameMs,
        phasesMs: phases,
        uploadBytes,
        drawCalls: counters.drawCalls,
        visibleTiles: counters.visibleTiles,
        drawnTiles: counters.drawnTiles,
        visibleInstances: counters.visibleInstances,
        drawnInstances: counters.drawnInstances,
      });
      deps.stats.recordLongTask(frameMs);
    } catch (cause: unknown) {
      consecutiveErrors += 1;
      deps.logger.error('frame.failed', cause, { consecutiveErrors });
      if (consecutiveErrors >= MAX_CONSECUTIVE_FRAME_ERRORS) {
        stopped = true;
        const fatal = new EngineError(
          'frame-loop-stopped',
          'the frame loop stopped after repeated failures',
          { consecutiveErrors },
          { cause },
        );
        deps.logger.error('frame.loop-stopped', fatal);
        deps.onFatal(fatal);
        return;
      }
    }

    const activity = [...probes].map(readProbe);
    if (shouldRunNextFrame(activity, requested)) {
      schedule();
    }
  };

  return {
    requestFrame(): void {
      requested = true;
      schedule();
    },
    registerActivity(probe: () => boolean): () => void {
      probes.add(probe);
      return () => {
        probes.delete(probe);
      };
    },
    get running(): boolean {
      return handle !== undefined;
    },
    get framesRun(): number {
      return framesRun;
    },
    dispose(): void {
      disposed = true;
      if (handle !== undefined) {
        deps.host.cancelAnimationFrame(handle);
        handle = undefined;
      }
      probes.clear();
    },
  };
}
