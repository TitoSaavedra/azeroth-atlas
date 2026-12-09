/**
 * Frame statistics aggregation. It implements the `StatsSink` interface of `core/stats.ts`: frame time and FPS over a
 * rolling window, per-phase CPU time, upload and draw counters, the longest main-thread task, the first imagery frame
 * and the warnings.
 *
 * The aggregator takes numbers that the frame loop measured. It reads no clock and calls no GPU API. GPU timestamp
 * results come from the adapter in `stats/gpu-timing.ts` and are not part of this pure aggregation (`gpuPassMs` is
 * `null` here).
 *
 * This module is pure.
 */

import type { FrameSample, StatsSink, StatsSnapshot } from "../core/stats.js";
import { summarize } from "./percentile.js";
import { RollingWindow } from "./rolling-window.js";

/** Default window length in frames, about 1.7 s at 144 FPS. */
export const DEFAULT_STATS_WINDOW_FRAMES = 240;

/** Milestone name that sets `firstImageryFrameMs`. */
export const FIRST_IMAGERY_MILESTONE = "first-imagery-frame";

/**
 * Extended frame sample carrying the RAF-to-RAF presentation interval alongside CPU frame time.
 *
 * When `presentIntervalMs` is a positive number, it is recorded in the presentation-interval window used for
 * `frameTime.fps`. When `presentIntervalMs` is `null` (first frame after boot or resume from idle), no interval is
 * added so idle pauses never poison the FPS window. When omitted (`undefined`), legacy callers without interval
 * tracking fall back to CPU `frameMs`.
 */
export interface FrameSampleWithInterval extends FrameSample {
  /** RAF-to-RAF presentation interval in milliseconds, `null` on baseline-reset frames, or omitted for legacy callers. */
  readonly presentIntervalMs?: number | null;
}

/**
 * Aggregates frame samples over a rolling window and keeps the one-off timings and warnings.
 */
export class FrameStatsAggregator implements StatsSink {
  /** CPU frame times of the window, in milliseconds. */
  private readonly frameTimes: RollingWindow;
  /** RAF-to-RAF presentation intervals of the window, in milliseconds. */
  private readonly presentIntervals: RollingWindow;
  /** Whether the producer supplies `presentIntervalMs` (suppresses false CPU-only FPS on single baseline frames). */
  private tracksPresentIntervals = false;
  /** Per-phase CPU windows, created on first use. */
  private readonly phases = new Map<string, RollingWindow>();
  /** Longest task per frame of the window, in milliseconds. */
  private readonly tasks: RollingWindow;
  /** Upload bytes per frame of the window. */
  private readonly uploads: RollingWindow;
  /** Window length in frames. */
  private readonly windowFrames: number;
  /** Frames rendered since creation. */
  private rendered = 0;
  /** Frames skipped by the idle rule since creation. */
  private skipped = 0;
  /** Last recorded frame, `undefined` before the first frame. */
  private last: FrameSample | undefined;
  /** Milliseconds from engine start to the first imagery frame, `null` until it happens. */
  private firstImagery: number | null = null;
  /** Warnings in the order they were added, without duplicates. */
  private readonly warningList: string[] = [];

  /**
   * Creates an aggregator.
   *
   * @param windowFrames - Number of frames in the rolling window, a positive integer. Defaults to
   * {@link DEFAULT_STATS_WINDOW_FRAMES}.
   * @throws {RangeError} When the window length is not a positive integer.
   */
  constructor(windowFrames: number = DEFAULT_STATS_WINDOW_FRAMES) {
    this.windowFrames = windowFrames;
    this.frameTimes = new RollingWindow(windowFrames);
    this.presentIntervals = new RollingWindow(windowFrames);
    this.tasks = new RollingWindow(windowFrames);
    this.uploads = new RollingWindow(windowFrames);
  }

  /**
   * Records one rendered frame.
   *
   * @param sample - Measurements of the frame, optionally including `presentIntervalMs`.
   * @throws {RangeError} When a frame time, presentation interval or phase time is not finite.
   */
  recordFrame(sample: FrameSampleWithInterval): void {
    this.frameTimes.push(sample.frameMs);
    if (sample.presentIntervalMs !== undefined) {
      this.tracksPresentIntervals = true;
      if (sample.presentIntervalMs !== null) {
        if (!Number.isFinite(sample.presentIntervalMs)) {
          throw new RangeError(`present interval must be finite, got ${String(sample.presentIntervalMs)}`);
        }
        if (sample.presentIntervalMs > 0) {
          this.presentIntervals.push(sample.presentIntervalMs);
        }
      }
    }
    this.uploads.push(sample.uploadBytes);
    for (const [name, ms] of Object.entries(sample.phasesMs)) {
      let phaseWindow = this.phases.get(name);
      if (phaseWindow === undefined) {
        phaseWindow = new RollingWindow(this.windowFrames);
        this.phases.set(name, phaseWindow);
      }
      phaseWindow.push(ms);
    }
    this.rendered += 1;
    this.last = sample;
  }

  /**
   * Records a main-thread task duration for the longest-task figure.
   *
   * @param ms - Task duration in milliseconds. Negative values are ignored.
   * @throws {RangeError} When the duration is not finite.
   */
  recordLongTask(ms: number): void {
    if (!Number.isFinite(ms)) {
      throw new RangeError(`task duration must be finite, got ${String(ms)}`);
    }
    if (ms < 0) {
      return;
    }
    this.tasks.push(ms);
  }

  /**
   * Marks a one-time milestone. Only {@link FIRST_IMAGERY_MILESTONE} is kept; other names are ignored. The first call
   * wins.
   *
   * @param name - Milestone name.
   * @param atMs - Time from engine start in milliseconds, `>= 0`.
   * @throws {RangeError} When the time is negative or not finite.
   */
  markMilestone(name: string, atMs: number): void {
    if (!Number.isFinite(atMs) || atMs < 0) {
      throw new RangeError(`milestone time must be a non-negative number, got ${String(atMs)}`);
    }
    if (name === FIRST_IMAGERY_MILESTONE && this.firstImagery === null) {
      this.firstImagery = atMs;
    }
  }

  /**
   * Adds a warning shown in the snapshot. Repeated messages are kept once.
   *
   * @param message - English warning text.
   */
  addWarning(message: string): void {
    if (!this.warningList.includes(message)) {
      this.warningList.push(message);
    }
  }

  /**
   * Records a frame that the idle rule skipped. It counts in {@link FrameStatsAggregator.skippedFrames} and does not
   * change the window.
   */
  recordSkippedFrame(): void {
    this.skipped += 1;
  }

  /**
   * Returns the number of frames skipped by the idle rule.
   *
   * @returns The count since creation.
   */
  skippedFrames(): number {
    return this.skipped;
  }

  /**
   * Returns the current summary. With no frames recorded, the timing figures are `0`.
   *
   * @returns A snapshot without resource figures.
   */
  snapshot(): StatsSnapshot {
    const frame = summarize(this.frameTimes.values());
    const cpuPhasesMs: Record<string, number> = {};
    for (const [name, phaseWindow] of this.phases) {
      cpuPhasesMs[name] = phaseWindow.mean();
    }
    const avgMs = Number.isNaN(frame.mean) ? 0 : frame.mean;
    let fps = 0;
    if (this.presentIntervals.count() > 0) {
      const avgPresentMs = this.presentIntervals.mean();
      fps = avgPresentMs > 0 ? 1000 / avgPresentMs : 0;
    } else if (!this.tracksPresentIntervals && avgMs > 0) {
      fps = 1000 / avgMs;
    }
    return {
      frameTime: {
        avgMs,
        p5Ms: Number.isNaN(frame.p5) ? 0 : frame.p5,
        maxMs: Number.isNaN(frame.max) ? 0 : frame.max,
        fps,
      },
      cpuPhasesMs,
      gpuPassMs: null,
      uploadBytesPerFrame: this.uploads.count() === 0 ? 0 : this.uploads.mean(),
      visibleTiles: this.last?.visibleTiles ?? 0,
      drawnTiles: this.last?.drawnTiles ?? 0,
      visibleInstances: this.last?.visibleInstances ?? 0,
      drawnInstances: this.last?.drawnInstances ?? 0,
      drawCalls: this.last?.drawCalls ?? 0,
      framesRendered: this.rendered,
      firstImageryFrameMs: this.firstImagery,
      longestTaskMs: this.tasks.count() === 0 ? 0 : this.tasks.max(),
      warnings: [...this.warningList],
    };
  }
}
