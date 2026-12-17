import type { Camera, CameraState } from "./camera.js";
import type { EngineClock } from "./clock.js";
import type { FrameBudgets } from "./budgets.js";
import type { EngineEvent } from "./events.js";
import type { GpuCapabilities } from "./device.js";
import type { PickResult } from "./picking.js";
import type { Layer } from "./layer.js";
import type { LogLevel, LogSink } from "./logger.js";
import type { EngineStats } from "./stats.js";

/** Telemetry settings (design section 20.9). */
export interface TelemetryOptions {
  /**
   * `development` mirrors logs to the console and exports spans and logs over OTLP/HTTP to the local collector.
   * `production` writes logs to the console only. Defaults to `production`.
   */
  readonly mode?: "development" | "production";
  /** Base URL of the OTLP/HTTP receiver. Used in development only. Defaults to `http://127.0.0.1:4318`. */
  readonly otlpBaseUrl?: string;
}

/**
 * Options of `createEngine`. Passed once; the engine never reads globals for configuration.
 */
export interface EngineOptions {
  /** The canvas the engine draws to. */
  readonly canvas: HTMLCanvasElement;
  /** Where assets live and which version they are. */
  readonly assets: { readonly baseUrl: string; readonly version: number };
  /** Initial clock settings. */
  readonly clock?: { readonly timeScale?: number; readonly reducedMotion?: boolean };
  /** Frame budgets. Missing fields keep the defaults. */
  readonly budgets?: Partial<FrameBudgets>;
  /** Initial camera pose. */
  readonly camera?: Partial<CameraState>;
  /** Receives engine events. */
  readonly events?: (event: EngineEvent) => void;
  /** Destination of log records. Defaults to the console (plus OTLP in development). */
  readonly logSink?: LogSink;
  /** Minimum log severity emitted to sinks. Defaults to `"debug"` in development and `"info"` in production. */
  readonly logLevel?: LogLevel;
  /** Telemetry settings. */
  readonly telemetry?: TelemetryOptions;
}

/**
 * The engine handle. The only object the application holds (design section 3). It exposes no internal field.
 */
export interface Engine {
  /** Capabilities of the granted device. */
  readonly capabilities: GpuCapabilities;
  /** The camera. */
  readonly camera: Camera;
  /** The engine clock. */
  readonly clock: EngineClock;
  /**
   * Adds a layer and starts its `init`. Visibility starts as `true` once the layer is ready.
   *
   * @param layer - The layer. Its `id` must be unique.
   */
  addLayer(layer: Layer): void;
  /**
   * Disposes a layer and removes it. Unknown ids are ignored.
   *
   * @param id - The layer id.
   */
  removeLayer(id: string): void;
  /**
   * Shows or hides a layer. A hidden layer costs no `update` and no `encode` (map-renderer F8).
   *
   * @param id - The layer id. Unknown ids are ignored.
   * @param visible - `true` to show the layer.
   */
  setLayerVisible(id: string, visible: boolean): void;
  /**
   * Picks the feature under a pixel. Stub until phase D: resolves `null`.
   *
   * @param x - Canvas X in CSS pixels.
   * @param y - Canvas Y in CSS pixels.
   * @returns The picked feature, or `null`.
   */
  pick(x: number, y: number): Promise<PickResult | null>;
  /**
   * Returns a snapshot of the stats. The snapshot is a copy.
   *
   * @returns The stats.
   */
  stats(): EngineStats;
  /** Asks for one frame, for example after a UI change that the engine must show. */
  requestFrame(): void;
  /**
   * Stops the frame loop, disposes layers, pools and workers, and destroys the device. Calls after this throw
   * `engine-disposed`.
   */
  dispose(): void;
}
