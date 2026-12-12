import type { ResourceClass } from "./resources.js";

/** Measurements of one rendered frame, reported by the frame loop. */
export interface FrameSample {
  /** Total frame time on the main thread in milliseconds. */
  readonly frameMs: number;
  /** CPU time per phase in milliseconds, keyed by phase name (`update`, `completions`, `uploads`, `encode`, `submit`). */
  readonly phasesMs: Readonly<Record<string, number>>;
  /** Upload bytes written in this frame. */
  readonly uploadBytes: number;
  /** Draw calls issued in this frame. */
  readonly drawCalls: number;
  /** Tiles selected as visible. */
  readonly visibleTiles: number;
  /** Tiles that issued draws. */
  readonly drawnTiles: number;
  /** Instances selected as visible (foliage and other instanced layers). */
  readonly visibleInstances: number;
  /** Instances drawn. */
  readonly drawnInstances: number;
}

/** Frame-time summary over the stats window (map-renderer O1). */
export interface FrameTimeSummary {
  /** Average frame time in milliseconds. */
  readonly avgMs: number;
  /** 5th percentile frame time in milliseconds (the slowest 5 percent are above this). */
  readonly p5Ms: number;
  /** Largest frame time in milliseconds. */
  readonly maxMs: number;
  /** Frames per second from the average. */
  readonly fps: number;
}

/** Stats that do not depend on resources. Produced by the `stats/` module. */
export interface StatsSnapshot {
  /** Frame time over the window. */
  readonly frameTime: FrameTimeSummary;
  /** Average CPU time per phase in milliseconds. */
  readonly cpuPhasesMs: Readonly<Record<string, number>>;
  /** Average GPU time per pass in milliseconds, or `null` when `timestamp-query` is missing. */
  readonly gpuPassMs: Readonly<Record<string, number>> | null;
  /** Average upload bytes per rendered frame. */
  readonly uploadBytesPerFrame: number;
  /** Visible tiles in the last frame. */
  readonly visibleTiles: number;
  /** Drawn tiles in the last frame. */
  readonly drawnTiles: number;
  /** Visible instances in the last frame. */
  readonly visibleInstances: number;
  /** Drawn instances in the last frame. */
  readonly drawnInstances: number;
  /** Draw calls in the last frame. */
  readonly drawCalls: number;
  /** Frames that ran since the engine started. */
  readonly framesRendered: number;
  /** Time from engine start to the first imagery frame in milliseconds, or `null` before it happens. */
  readonly firstImageryFrameMs: number | null;
  /** Longest main-thread task in the window, in milliseconds. */
  readonly longestTaskMs: number;
  /** Warnings such as the RGBA8 fallback. */
  readonly warnings: readonly string[];
}

/** Public stats snapshot, returned by `Engine.stats()`. */
export interface EngineStats extends StatsSnapshot {
  /** Bytes in VRAM per resource class. */
  readonly vramBytes: Readonly<Record<ResourceClass, number>>;
  /** Total VRAM bytes in use. */
  readonly vramTotalBytes: number;
  /** Uploads waiting per resource class. */
  readonly uploadQueueLength: Readonly<Partial<Record<ResourceClass, number>>>;
  /** Named counters set by layers through `RenderContext.stats.setCounter`, each at its last value. */
  readonly counters: Readonly<Record<string, number>>;
}

/**
 * Collects frame measurements and produces summaries (map-renderer O1). The pure aggregation, `FrameStatsAggregator`
 * in `stats/frame-stats.ts`, implements this interface. The contract lives here so the core does not depend on `stats/`.
 */
export interface StatsSink {
  /**
   * Records one frame.
   *
   * @param sample - The frame measurements.
   */
  recordFrame(sample: FrameSample): void;
  /**
   * Records a main-thread task duration for the longest-task figure.
   *
   * @param ms - Task duration in milliseconds.
   */
  recordLongTask(ms: number): void;
  /**
   * Marks a one-time milestone, such as the first imagery frame.
   *
   * @param name - Milestone name, for example `first-imagery-frame`.
   * @param atMs - Time from engine start in milliseconds.
   */
  markMilestone(name: string, atMs: number): void;
  /**
   * Adds a warning shown in the stats snapshot.
   *
   * @param message - English warning text.
   */
  addWarning(message: string): void;
  /**
   * Returns the current summary.
   *
   * @returns The snapshot without resource figures.
   */
  snapshot(): StatsSnapshot;
}
