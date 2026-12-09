import type { CameraPose, CameraState, Engine, EngineEvent, EngineStats, GpuDeviceHandle } from "@wowmap/engine";
import { log } from "./log";

/*
 * EngineBridge is the only module that imports `@wowmap/engine` (spec U13). Components send typed commands to it and
 * receive typed events. The UI never holds an engine object and never reads engine internals.
 *
 * The engine names used here are the public ones of `packages/engine/src/index.ts`: `requestGpuDevice`, `createEngine`,
 * the types below, `Engine.camera` (`state`, `setState`, `flyTo`, `tiltTo`), `Engine.clock.setReducedMotion`,
 * `Engine.setLayerVisible`, `Engine.stats`, `Engine.requestFrame` and `Engine.dispose`. The bridge adds no layers itself:
 * the map runs with zero layers until the layers are registered through `Engine.addLayer`.
 */

/** Layer ids the UI can switch on and off. Each equals the `Layer.id` the engine layer reports. */
export type EngineLayerId = "buildings" | "foliage" | "grid" | "loading-chunks";

/** Where the engine loads its assets from. `version` is the import time in milliseconds (`importedAtMs`). */
export interface AssetSource {
  /** Base URL of the tile volume. Empty string: same origin. */
  readonly baseUrl: string;
  /** Import time of the world in milliseconds, used as the asset version in every tile URL. */
  readonly version: number;
}

/**
 * A camera goal in the UI's terms. Every field is optional; the missing ones keep their value. The bridge translates it to
 * the engine pose ({@link CameraPose}), so the UI never uses the engine's field names.
 */
export interface ViewGoal {
  /** Centre in yards, `[x, y]` with y pointing south. */
  readonly centre?: readonly [number, number];
  /** Tile zoom: `0` shows the whole grid in one 512 px tile. */
  readonly zoom?: number;
  /** Bearing in degrees. `0` is north. */
  readonly bearingDeg?: number;
}

/** The subset of engine statistics the UI shows. Built by `toUiStats`, so the UI does not depend on the engine shape. */
export interface UiStats {
  /** Frames per second over the engine's sampling window. */
  readonly fps: number;
  /** Uploads still waiting for the frame budget, all resource classes. Zero when the map is idle. */
  readonly pendingUploads: number;
}

/** Events the bridge emits to the UI. */
export type BridgeEvent =
  | { readonly type: "ready" }
  | { readonly type: "stats"; readonly stats: UiStats }
  | { readonly type: "camera-changed"; readonly camera: CameraState }
  | { readonly type: "budget-exceeded"; readonly budget: "upload-bytes" | "cpu-ms"; readonly used: number }
  | { readonly type: "device-lost" }
  | { readonly type: "device-restored" }
  | { readonly type: "error"; readonly code: string };

/** A subscriber of {@link BridgeEvent}s. */
export type BridgeListener = (event: BridgeEvent) => void;

/** Error raised by the bridge itself. Engine errors keep the `code` they carry. */
export class EngineBridgeError extends Error {
  /** Stable error code, for example `webgpu-unavailable`. Mapped to a translated message by the UI. */
  readonly code: string;

  /**
   * Build a bridge error.
   *
   * @param code - Stable error code.
   * @param message - English description for the console. Never shown to the person.
   */
  constructor(code: string, message: string) {
    super(message);
    this.name = "EngineBridgeError";
    this.code = code;
  }
}

/** Interval between two statistics samples, in milliseconds. The camera is not sampled: it arrives as an event. */
const STATS_INTERVAL_MS = 1000;

/**
 * Whether the browser exposes WebGPU. Checked before the engine chunk is requested, so an unsupported browser never
 * downloads the engine.
 *
 * @returns `true` when `navigator.gpu` exists.
 */
export function supportsWebGpu(): boolean {
  return typeof navigator !== "undefined" && "gpu" in navigator;
}

/**
 * Read the error code of anything thrown or rejected.
 *
 * @param error - The thrown value.
 * @returns The `code` property when it is a string, otherwise `"unknown"`.
 */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return "unknown";
}

/**
 * Map the engine statistics to the subset the UI uses.
 *
 * @param stats - A snapshot from `engine.stats()`.
 * @returns The UI statistics.
 * @remarks This is the only place that reads the engine statistics shape. Change it when the engine names change.
 */
export function toUiStats(stats: EngineStats): UiStats {
  const pendingUploads = Object.values(stats.uploadQueueLength).reduce<number>((sum, count) => sum + (count ?? 0), 0);
  return { fps: stats.frameTime.fps, pendingUploads };
}

/**
 * Translate a UI camera goal to the engine pose. Only the fields the goal sets are in the pose.
 *
 * @param goal - The goal from the UI.
 * @returns A partial engine pose with the engine field names.
 */
export function toCameraPose(goal: ViewGoal): CameraPose {
  return {
    ...(goal.centre === undefined ? {} : { centerX: goal.centre[0], centerY: goal.centre[1] }),
    ...(goal.zoom === undefined ? {} : { zoom: goal.zoom }),
    ...(goal.bearingDeg === undefined ? {} : { bearingDeg: goal.bearingDeg }),
  };
}

/**
 * Typed façade over the engine. One instance lives for the page.
 *
 * Lifecycle: {@link EngineBridge.prepare} starts the GPU request at boot, before the canvas exists. {@link
 * EngineBridge.attach} creates the engine once the canvas is mounted. {@link EngineBridge.dispose} releases it.
 */
export class EngineBridge {
  /** Resolves with the GPU device, or rejects with `webgpu-unavailable` when the browser has no WebGPU adapter. */
  readonly device: Promise<GpuDeviceHandle>;

  readonly #engineModule: Promise<typeof import("@wowmap/engine")> | null;
  readonly #listeners = new Set<BridgeListener>();
  #engine: Engine | null = null;
  #attaching: Promise<void> | null = null;
  #statsTimer: number | null = null;

  /**
   * Use {@link EngineBridge.prepare} instead.
   *
   * @param engineModule - The lazily loaded engine module, or `null` when WebGPU is missing.
   * @param device - The pending GPU device request.
   */
  private constructor(engineModule: Promise<typeof import("@wowmap/engine")> | null, device: Promise<GpuDeviceHandle>) {
    this.#engineModule = engineModule;
    this.device = device;
    // Every rejection is logged here once. Callers that await `device` still receive it.
    device.catch((error: unknown) => {
      const code = errorCode(error);
      if (code === "webgpu-unavailable") {
        log.warn("WebGPU is not available", { code });
      } else {
        log.error("GPU device request failed", { code, err: error });
      }
    });
  }

  /**
   * Start the engine chunk download and the GPU device request. Call this at boot, before the canvas is mounted, so
   * both run in parallel with the UI (spec L1, L2). Without `navigator.gpu` the engine chunk is never requested.
   *
   * @returns The bridge. Its `device` promise tells whether WebGPU works.
   */
  static prepare(): EngineBridge {
    if (!supportsWebGpu()) {
      const failed = Promise.reject(new EngineBridgeError("webgpu-unavailable", "navigator.gpu is not present"));
      return new EngineBridge(null, failed);
    }
    const started = performance.now();
    const engineModule = import("@wowmap/engine");
    const device = engineModule.then(async (engine) => {
      const handle = await engine.requestGpuDevice();
      log.info("GPU device ready", { durationMs: Math.round(performance.now() - started) });
      return handle;
    });
    return new EngineBridge(engineModule, device);
  }

  /**
   * Subscribe to bridge events.
   *
   * @param listener - Called with each event.
   * @returns A function that removes the subscription.
   */
  on(listener: BridgeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Create the engine on the canvas. Safe to call more than once: the second call returns the first attempt.
   *
   * @param canvas - The canvas the engine draws into.
   * @param assets - Asset location and version.
   * @param reducedMotion - Initial reduced-motion state of the engine clock.
   * @returns A promise that resolves when the engine exists.
   * @throws EngineBridgeError with code `webgpu-unavailable` when WebGPU is missing. Engine errors pass through with
   *   their own code. Every failure is logged and emitted as an `error` event.
   */
  attach(canvas: HTMLCanvasElement, assets: AssetSource, reducedMotion: boolean): Promise<void> {
    if (!this.#attaching) {
      this.#attaching = this.#create(canvas, assets, reducedMotion).catch((error: unknown) => {
        this.#attaching = null;
        this.#emit({ type: "error", code: errorCode(error) });
        throw error;
      });
    }
    return this.#attaching;
  }

  /**
   * Read the current camera pose.
   *
   * @returns The camera pose, or `null` before the engine exists.
   */
  getCamera(): CameraState | null {
    return this.#engine ? this.#engine.camera.state : null;
  }

  /**
   * Move the camera without animation.
   *
   * @param goal - Fields to set. Omitted fields keep their value.
   */
  setCamera(goal: ViewGoal): void {
    this.#requireEngine("setCamera")?.camera.setState(toCameraPose(goal));
  }

  /**
   * Fly the camera to a goal on the engine clock. The fly-to uses the `emphasized` easing (spec A6). A user gesture
   * cancels it. A cancelled flight is not an error.
   *
   * @param goal - Fields to reach. Omitted fields keep their value.
   * @param durationMs - Flight duration in milliseconds. `0` jumps.
   * @returns A promise that resolves when the flight ends or is cancelled.
   */
  async flyTo(goal: ViewGoal, durationMs: number): Promise<void> {
    const engine = this.#requireEngine("flyTo");
    if (!engine) {
      return;
    }
    try {
      await engine.camera.flyTo(toCameraPose(goal), durationMs, "emphasized");
    } catch (error) {
      log.warn("camera flight failed", { err: error, code: errorCode(error) });
    }
  }

  /**
   * Animate the camera pitch (0 is the 2D view, 52 is the 2.5D view).
   *
   * @param pitchDeg - Target pitch in degrees, from 0 to 60.
   * @param durationMs - Animation duration in milliseconds. `0` is instant.
   */
  tiltTo(pitchDeg: number, durationMs: number): void {
    this.#requireEngine("tiltTo")?.camera.tiltTo(pitchDeg, durationMs);
  }

  /**
   * Show or hide an engine layer. No reload.
   *
   * @param id - The layer to switch.
   * @param visible - `true` to show the layer.
   */
  setLayerVisible(id: EngineLayerId, visible: boolean): void {
    this.#requireEngine("setLayerVisible")?.setLayerVisible(id, visible);
  }

  /**
   * Set the reduced-motion state of the engine clock (spec A2).
   *
   * @param reduced - `true` for reduced motion.
   */
  setReducedMotion(reduced: boolean): void {
    this.#requireEngine("setReducedMotion")?.clock.setReducedMotion(reduced);
  }

  /**
   * Stop the statistics timer, release the engine and drop every listener. The bridge cannot be used afterwards.
   */
  dispose(): void {
    if (this.#statsTimer !== null) {
      window.clearInterval(this.#statsTimer);
      this.#statsTimer = null;
    }
    this.#engine?.dispose();
    this.#engine = null;
    this.#attaching = null;
    this.#listeners.clear();
  }

  /**
   * Build the engine: load the module, wait for the device, create the engine and start the statistics timer.
   *
   * @param canvas - The canvas the engine draws into.
   * @param assets - Asset location and version.
   * @param reducedMotion - Initial reduced-motion state.
   * @returns A promise that resolves when the engine is ready.
   * @throws EngineBridgeError when the engine chunk is unavailable. Engine errors pass through.
   */
  async #create(canvas: HTMLCanvasElement, assets: AssetSource, reducedMotion: boolean): Promise<void> {
    const started = performance.now();
    if (!this.#engineModule) {
      throw new EngineBridgeError("webgpu-unavailable", "navigator.gpu is not present");
    }
    const engineModule = await this.#engineModule;
    const device = await this.device;
    const engine = await engineModule.createEngine(
      {
        canvas,
        assets,
        clock: { reducedMotion },
        events: (event: EngineEvent) => this.#onEngineEvent(event),
      },
      device,
    );
    this.#engine = engine;
    this.#statsTimer = window.setInterval(() => this.#sampleStats(), STATS_INTERVAL_MS);
    log.info("engine created", { durationMs: Math.round(performance.now() - started) });
    this.#emit({ type: "ready" });
  }

  /**
   * Translate an engine event into a bridge event.
   *
   * @param event - The event the engine emitted.
   */
  #onEngineEvent(event: EngineEvent): void {
    switch (event.type) {
      case "camera-changed":
        this.#emit({ type: "camera-changed", camera: event.camera });
        return;
      case "budget-exceeded":
        log.debug("frame budget exceeded", { budget: event.budget, used: event.used });
        this.#emit({ type: "budget-exceeded", budget: event.budget, used: event.used });
        return;
      case "device-lost":
        log.error("GPU device lost", { code: "device-lost" });
        this.#emit({ type: "device-lost" });
        return;
      case "device-restored":
        log.info("GPU device restored");
        this.#emit({ type: "device-restored" });
        return;
      case "error":
        log.error("engine error", { code: errorCode(event.error) });
        this.#emit({ type: "error", code: errorCode(event.error) });
        return;
      case "ready":
        return;
    }
  }

  /**
   * Send the statistics once per interval. Runs only while the page is visible. It uses a timer, not
   * `requestAnimationFrame`, so it never keeps the engine's frame loop awake (spec A4).
   */
  #sampleStats(): void {
    if (document.visibilityState !== "visible" || !this.#engine) {
      return;
    }
    this.#emit({ type: "stats", stats: toUiStats(this.#engine.stats()) });
  }

  /**
   * Return the engine for a command, or log a warning when it does not exist yet. A command sent too early is never
   * dropped silently.
   *
   * @param command - Name of the command, for the log.
   * @returns The engine, or `null` when it is not attached.
   */
  #requireEngine(command: string): Engine | null {
    if (!this.#engine) {
      log.warn("engine command before the engine is ready", { command });
    }
    return this.#engine;
  }

  /**
   * Send an event to every listener. A throwing listener is logged and does not stop the others.
   *
   * @param event - The event to send.
   */
  #emit(event: BridgeEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        log.error("bridge listener failed", { err: error, event: event.type });
      }
    }
  }
}
