import type { CameraState } from "@wowmap/engine";
import type { BridgeEvent, UiStats } from "../engine-bridge";
import { log } from "../log";
import { systemPrefersReducedMotion } from "../motion";
import type { ViewKey } from "../world-view";

/** localStorage key of the options the person changed. */
const OPTIONS_STORAGE_KEY = "wowmap.options";

/**
 * Options of the map and the interface. Persisted in localStorage.
 */
export interface MapOptions {
  /** Show the 3D buildings layer (spec U8). */
  buildings: boolean;
  /** Show the trees and foliage impostors layer. */
  trees: boolean;
  /** Show the coordinate grid overlay. */
  grid: boolean;
  /** Animate the water. Off gives zero idle cost (spec A5). */
  water: boolean;
  /** Show the FPS badge. */
  fps: boolean;
  /** Show the loading-chunks overlay (spec O2). On by default in development, off in production. */
  loadingChunks: boolean;
  /** Reduced-motion override. `null` follows the system preference (spec U7). */
  reducedMotion: boolean | null;
}

/** Options of a fresh install. */
export function defaultOptions(): MapOptions {
  return {
    buildings: true,
    trees: true,
    grid: false,
    water: true,
    fps: false,
    loadingChunks: import.meta.env.DEV,
    reducedMotion: null,
  };
}

/**
 * Read the stored options. Unknown or mistyped fields fall back to their defaults.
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
    const flag = (key: "buildings" | "trees" | "grid" | "water" | "fps" | "loadingChunks"): boolean => {
      const value = stored[key];
      return typeof value === "boolean" ? value : defaults[key];
    };
    const reduced = stored.reducedMotion;
    return {
      buildings: flag("buildings"),
      trees: flag("trees"),
      grid: flag("grid"),
      water: flag("water"),
      fps: flag("fps"),
      loadingChunks: flag("loadingChunks"),
      reducedMotion: typeof reduced === "boolean" ? reduced : null,
    };
  } catch (error) {
    log.warn("could not read the stored options", { err: error });
    return defaults;
  }
}

/**
 * Save the options. A failure is logged and the options keep working for this session.
 *
 * @param options - The options to store.
 */
export function writeOptions(options: MapOptions): void {
  try {
    localStorage.setItem(OPTIONS_STORAGE_KEY, JSON.stringify(options));
  } catch (error) {
    log.warn("could not persist the options", { err: error });
  }
}

/** Where the engine is in its life. */
export type EnginePhase = "starting" | "ready" | "failed";

/**
 * Reactive UI state of the map page. Engine state arrives as {@link BridgeEvent}s and is copied here. The UI never
 * mutates engine objects.
 */
export class MapUiState {
  /** Options, persisted on every change. */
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

  /** Latest camera state reported by the bridge. */
  camera = $state<CameraState | null>(null);

  /** Latest statistics reported by the bridge. */
  stats = $state<UiStats | null>(null);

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
   * @returns `true` while the engine is starting or requests are waiting.
   */
  get loading(): boolean {
    return this.enginePhase === "starting" || (this.stats?.pendingRequests ?? 0) > 0;
  }

  /**
   * Change one option and persist the result.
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
        this.stats = event.stats;
        return;
      case "camera-changed":
        this.camera = event.camera;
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
