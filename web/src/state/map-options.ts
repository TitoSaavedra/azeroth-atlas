import { log } from "../log";
import {
  DEFAULT_FOLIAGE_SETTINGS,
  normalizeFoliageSettings,
  type FoliageRenderSettings,
} from "../map/foliage-layer";

/** Persisted viewer layer and foliage options stored in `localStorage`. */
export interface PersistedMapOptions {
  readonly buildingsVisible: boolean;
  readonly buildingTextures: boolean;
  readonly treesVisible: boolean;
  readonly waterAnimated: boolean;
  readonly fpsVisible: boolean;
  /** "Show loading chunks" debug overlay (Development section). Always starts on; a toggle lasts only for the session. */
  readonly chunkDebugVisible: boolean;
  readonly foliage: FoliageRenderSettings;
}

/** Default viewer options applied on a first visit and when resetting defaults. */
export const DEFAULT_MAP_OPTIONS: PersistedMapOptions = {
  buildingsVisible: true,
  buildingTextures: true,
  treesVisible: true,
  waterAnimated: true,
  fpsVisible: true,
  chunkDebugVisible: true,
  foliage: { ...DEFAULT_FOLIAGE_SETTINGS },
};

/** `localStorage` key storing serialized {@link PersistedMapOptions}. */
export const MAP_OPTIONS_STORAGE_KEY = "wowmap.options.v3";

/**
 * Pick a boolean from an untrusted object or fall back to the default value.
 *
 * @param record - Parsed JSON record.
 * @param key - Field name.
 * @param fallback - Default boolean when absent or non-boolean.
 * @returns Validated boolean.
 */
function readBool(record: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = record[key];
  return typeof value === "boolean" ? value : fallback;
}

/**
 * Validate and normalize an unknown JSON value into {@link PersistedMapOptions}.
 *
 * @param raw - Parsed JSON value.
 * @returns Safe options object with all fields clamped and defaulted.
 */
export function parseMapOptions(raw: unknown): PersistedMapOptions {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ...DEFAULT_MAP_OPTIONS,
      foliage: { ...DEFAULT_FOLIAGE_SETTINGS },
    };
  }
  const record = raw as Record<string, unknown>;
  const rawFoliage = record.foliage;
  const foliagePartial =
    typeof rawFoliage === "object" && rawFoliage !== null && !Array.isArray(rawFoliage)
      ? (rawFoliage as Partial<FoliageRenderSettings>)
      : undefined;

  return {
    buildingsVisible: readBool(record, "buildingsVisible", DEFAULT_MAP_OPTIONS.buildingsVisible),
    buildingTextures: readBool(record, "buildingTextures", DEFAULT_MAP_OPTIONS.buildingTextures),
    treesVisible: readBool(record, "treesVisible", DEFAULT_MAP_OPTIONS.treesVisible),
    waterAnimated: readBool(record, "waterAnimated", DEFAULT_MAP_OPTIONS.waterAnimated),
    fpsVisible: readBool(record, "fpsVisible", DEFAULT_MAP_OPTIONS.fpsVisible),
    // Never restored from storage: the owner wants the loading-chunks overlay on at every start.
    chunkDebugVisible: DEFAULT_MAP_OPTIONS.chunkDebugVisible,
    foliage: normalizeFoliageSettings(DEFAULT_FOLIAGE_SETTINGS, foliagePartial),
  };
}

/**
 * Read persisted viewer options from `localStorage`, falling back to {@link DEFAULT_MAP_OPTIONS}.
 *
 * @returns Normalized options from storage or defaults when storage is empty/unavailable/corrupt.
 */
export function readStoredMapOptions(): PersistedMapOptions {
  try {
    const raw = localStorage.getItem(MAP_OPTIONS_STORAGE_KEY);
    if (raw === null) {
      return {
        ...DEFAULT_MAP_OPTIONS,
        foliage: { ...DEFAULT_FOLIAGE_SETTINGS },
      };
    }
    return parseMapOptions(JSON.parse(raw) as unknown);
  } catch (error: unknown) {
    log.debug("could not read map options from localStorage; using defaults", { err: error });
    return {
      ...DEFAULT_MAP_OPTIONS,
      foliage: { ...DEFAULT_FOLIAGE_SETTINGS },
    };
  }
}

/**
 * Persist viewer options in `localStorage`.
 *
 * @param options - Current options snapshot to store.
 */
export function storeMapOptions(options: PersistedMapOptions): void {
  try {
    localStorage.setItem(MAP_OPTIONS_STORAGE_KEY, JSON.stringify(options));
  } catch (error: unknown) {
    log.debug("could not persist map options to localStorage", { err: error });
  }
}
