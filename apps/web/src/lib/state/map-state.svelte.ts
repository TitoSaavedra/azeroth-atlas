import type { CameraState } from "@wowmap/engine";
import type { BridgeEvent, UiStats } from "../engine-bridge";
import { log } from "../log";
import { systemPrefersReducedMotion } from "../motion";
import type { ViewKey } from "../world-view";

/** localStorage key of the options the person changed. */
const OPTIONS_STORAGE_KEY = "wowmap.options";

/**
 * Options of the map and the interface. The persisted ones are saved in localStorage; `loadingChunks` is session-only.
 */
export interface MapOptions {
  /** Show the 3D buildings layer (spec U8). */
  buildings: boolean;
  /** Show the trees and foliage impostors layer. */
  trees: boolean;
  /** Show the coordinate grid overlay. */
  grid: boolean;
  /** Show the FPS badge. */
  fps: boolean;
  /**
   * Show the loading-chunks overlay (spec O2). On at every launch in every build. It is not read from or written to
   * storage, so a session change never carries over to the next launch.
   */
  loadingChunks: boolean;
  /** Reduced-motion override. `null` follows the system preference (spec U7). */
  reducedMotion: boolean | null;
}

/**
 * Options of a fresh install, and of every launch for the session-only options.
 *
 * @returns Default persisted and session-only map options.
 */
export function defaultOptions(): MapOptions {
  return {
    buildings: true,
    trees: true,
    grid: false,
    fps: false,
    loadingChunks: true,
    reducedMotion: null,
  };
}

/**
 * Read the stored options. Unknown or mistyped fields fall back to their defaults. `loadingChunks` is never read from
 * storage: it is always the default.
 *
 * @returns The stored options merged over the defaults.
 */
export function readOptions(): MapOptions {
  const defaults = defaultOptions();
  try {
    const raw = localStorage.getItem(OPTIONS_STORAGE_KEY);
    if (!raw) {
      return defaults;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) {
      return defaults;
    }
    const stored = parsed as Partial<Record<keyof MapOptions, unknown>>;
    const flag = (key: "buildings" | "trees" | "grid" | "fps"): boolean => {
      const value = stored[key];
      return typeof value === "boolean" ? value : defaults[key];
    };
    const reduced = stored.reducedMotion;
    return {
      buildings: flag("buildings"),
      trees: flag("trees"),
      grid: flag("grid"),
      fps: flag("fps"),
      loadingChunks: defaults.loadingChunks,
      reducedMotion: typeof reduced === "boolean" ? reduced : null,
    };
  } catch (error) {
    log.warn("could not read the stored options", { err: error });
    return defaults;
  }
}

/**
 * Save the persisted options. `loadingChunks` is left out on purpose. A failure is logged and the options keep working for
 * this session.
 *
 * @param options - The options to store. Only the persisted fields are written.
 */
export function writeOptions(options: MapOptions): void {
  const persisted = {
    buildings: options.buildings,
    trees: options.trees,
    grid: options.grid,
    fps: options.fps,
    reducedMotion: options.reducedMotion,
  };
  try {
    localStorage.setItem(OPTIONS_STORAGE_KEY, JSON.stringify(persisted));
  } catch (error) {
    log.warn("could not persist the options", { err: error });
  }
}

/** Where the engine is in its life. */
export type EnginePhase = "starting" | "ready" | "failed";

/**
 * Checks whether two camera poses have identical scalar fields.
 *
 * @param a - Existing camera pose.
 * @param b - Incoming camera pose.
 * @returns `true` when every field matches.
 */
function sameCameraPose(a: CameraState, b: CameraState): boolean {
  return (
    a.centerX === b.centerX &&
    a.centerY === b.centerY &&
    a.zoom === b.zoom &&
    a.bearingDeg === b.bearingDeg &&
    a.pitchDeg === b.pitchDeg
  );
}

/**
 * Checks whether two UI statistics snapshots are identical.
 *
 * @param a - Existing UI statistics.
 * @param b - Incoming UI statistics.
 * @returns `true` when every field matches.
 */
function sameUiStats(a: UiStats, b: UiStats): boolean {
  return a.fps === b.fps && a.pendingUploads === b.pendingUploads;
}

/**
 * Reactive UI state of the map page. Engine state arrives as {@link BridgeEvent}s and is copied here. The UI never
 * mutates engine objects.
 */
export class MapUiState {
  /** Options. The persisted ones are saved on every change. */
  options = $state<MapOptions>(readOptions());

  /** The selected view: the whole world or one continent. */
  view = $state<ViewKey>("world");

  /** 2.5D (true, pitch 52 degrees) or 2D (false, pitch 0). */
  tilted = $state(false);

  /** The system reduced-motion preference. Updated by the App when the preference changes. */
  systemReducedMotion = $state(systemPrefersReducedMotion());

  /** Engine phase. `failed` is set for WebGPU, device and engine errors. */
  enginePhase = $state<EnginePhase>("starting");

  /** Error code of the last engine failure, or `null`. The UI maps it to a translated message. */
  engineErrorCode = $state<string | null>(null);

  /** `true` while the GPU device is lost and being restored. */
  deviceLost = $state(false);

  /** Latest camera pose reported by the engine through the bridge. Stored raw because poses are replaced wholesale. */
  camera = $state.raw<CameraState | null>(null);

  /** Latest statistics reported by the bridge. Stored raw because snapshots are replaced wholesale. */
  stats = $state.raw<UiStats | null>(null);

  /**
   * Whether motion is reduced: the person's override when set, otherwise the system preference.
   *
   * @returns `true` when animations must be reduced.
   */
  get reducedMotion(): boolean {
    return this.options.reducedMotion ?? this.systemReducedMotion;
  }

  /**
   * Whether the bridge is still loading the map, so the bottom loading pill shows.
   *
   * @returns `true` while the engine is starting or uploads are waiting.
   */
  get loading(): boolean {
    return this.enginePhase === "starting" || (this.stats?.pendingUploads ?? 0) > 0;
  }

  /**
   * Change one option and persist the persisted ones.
   *
   * @param key - The option to change.
   * @param value - The new value.
   */
  setOption<K extends keyof MapOptions>(key: K, value: MapOptions[K]): void {
    this.options = { ...this.options, [key]: value };
    writeOptions(this.options);
  }

  /** Restore the default options and persist them. */
  resetOptions(): void {
    this.options = defaultOptions();
    writeOptions(this.options);
  }

  /**
   * Copy a bridge event into the UI state.
   *
   * @param event - The event from {@link EngineBridge}.
   */
  apply(event: BridgeEvent): void {
    switch (event.type) {
      case "ready":
        this.enginePhase = "ready";
        this.engineErrorCode = null;
        return;
      case "stats":
        if (this.stats !== null && sameUiStats(this.stats, event.stats)) {
          return;
        }
        this.stats = event.stats;
        return;
      case "camera-changed":
        if (this.camera !== null && sameCameraPose(this.camera, event.camera)) {
          return;
        }
        this.camera = event.camera;
        return;
      case "budget-exceeded":
        // Informational: the engine moves the work to the next frame. The bridge logs it.
        return;
      case "device-lost":
        this.deviceLost = true;
        return;
      case "device-restored":
        this.deviceLost = false;
        return;
      case "error":
        this.enginePhase = "failed";
        this.engineErrorCode = event.code;
        return;
    }
  }

  /**
   * Mark the engine as failed before it was created (for example when WebGPU is missing).
   *
   * @param code - Error code of the failure.
   */
  markFailed(code: string): void {
    this.enginePhase = "failed";
    this.engineErrorCode = code;
  }
}
