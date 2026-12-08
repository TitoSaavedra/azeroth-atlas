import type { MapsResponse } from "../api/types";
import type { ViewOption } from "../components/view-option";
import { mapNameKey, t } from "../i18n/i18n.svelte";
import {
  DEFAULT_FOLIAGE_SETTINGS,
  normalizeFoliageSettings,
  type FoliageRenderSettings,
} from "../map/foliage-layer";
import { rectForView, type CameraController, type ViewId } from "../map/world-geometry";
import { deriveWorldView, fitPaddingForView, orderedViewIds, parseViewKey, type WorldView } from "../map/world-view";
import { DEFAULT_MAP_OPTIONS, readStoredMapOptions, storeMapOptions } from "./map-options";

/**
 * Camera view mode: `"2d"` flat overhead or `"3d"` tilted 2.5D relief.
 */
export type ViewMode = "2d" | "3d";

/**
 * Loading state of `GET /api/maps`.
 */
export type LoadState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; response: MapsResponse };

/**
 * What the map page shows and where the camera goes.
 *
 * The top bar picks a view, and the camera is flown there through the controller the map hands over. This is the only place
 * that holds view state; the components only render it.
 */
export class MapViewState {
  readonly #initialOptions = readStoredMapOptions();

  load = $state<LoadState>({ kind: "loading" });
  selection = $state<ViewId>("world");
  gridVisible = $state(false);
  viewMode = $state<ViewMode>("2d");
  buildingsVisible = $state(this.#initialOptions.buildingsVisible);
  buildingTextures = $state(this.#initialOptions.buildingTextures);
  treesVisible = $state(this.#initialOptions.treesVisible);
  waterAnimated = $state(this.#initialOptions.waterAnimated);
  fpsVisible = $state(this.#initialOptions.fpsVisible);
  chunkDebugVisible = $state(this.#initialOptions.chunkDebugVisible);
  foliageSettings = $state<FoliageRenderSettings>(this.#initialOptions.foliage);

  readonly view = $derived.by((): WorldView | null => {
    return this.load.kind === "ready" ? deriveWorldView(this.load.response) : null;
  });

  // The picker orders continents west-to-east with World in the middle so the buttons mirror the map layout.
  readonly views = $derived.by((): ViewOption[] => {
    const view = this.view;
    if (view?.kind !== "world") {
      return [];
    }
    return orderedViewIds(view.maps).map((id) =>
      id === "world" ? { key: "world", label: t("view.world") } : { key: String(id), label: mapLabel(id) },
    );
  });

  #camera: CameraController | null = null;

  /** Persist all user-configurable options to `localStorage`. */
  #persist(): void {
    storeMapOptions({
      buildingsVisible: this.buildingsVisible,
      buildingTextures: this.buildingTextures,
      treesVisible: this.treesVisible,
      waterAnimated: this.waterAnimated,
      fpsVisible: this.fpsVisible,
      chunkDebugVisible: this.chunkDebugVisible,
      foliage: this.foliageSettings,
    });
  }

  /**
   * Store the camera the map handed over, or forget it when the map goes away.
   *
   * @param camera - The camera controller, or null.
   */
  setCamera(camera: CameraController | null): void {
    this.#camera = camera;
  }

  /**
   * Toggle the visibility of the world coordinate grid overlay.
   */
  toggleGrid(): void {
    this.gridVisible = !this.gridVisible;
  }

  /**
   * Toggle between `"2d"` flat overhead and `"3d"` 2.5D terrain relief modes.
   */
  toggleViewMode(): void {
    this.viewMode = this.viewMode === "2d" ? "3d" : "2d";
  }

  /**
   * Toggle visibility of the 3D buildings layer.
   */
  toggleBuildings(): void {
    this.buildingsVisible = !this.buildingsVisible;
    this.#persist();
  }

  /**
   * Toggle photo textures on 3D buildings (OFF uses flat shaded material colours).
   */
  toggleBuildingTextures(): void {
    this.buildingTextures = !this.buildingTextures;
    this.#persist();
  }

  /**
   * Toggle visibility of foliage impostors and near 3D tree meshes.
   */
  toggleTrees(): void {
    this.treesVisible = !this.treesVisible;
    this.#persist();
  }

  /**
   * Toggle the 60 Hz water animation loop.
   */
  toggleWaterAnimated(): void {
    this.waterAnimated = !this.waterAnimated;
    this.#persist();
  }

  /**
   * Toggle visibility of the bottom-right FPS counter badge.
   */
  toggleFps(): void {
    this.fpsVisible = !this.fpsVisible;
    this.#persist();
  }

  /**
   * Toggle the "Show loading chunks" debug overlay (Development section of the Options menu).
   */
  toggleChunkDebug(): void {
    this.chunkDebugVisible = !this.chunkDebugVisible;
    this.#persist();
  }

  /**
   * Merge and persist partial foliage rendering options.
   *
   * @param partial - Settings fields to update.
   */
  updateFoliageSettings(partial: Partial<FoliageRenderSettings>): void {
    this.foliageSettings = normalizeFoliageSettings(this.foliageSettings, partial);
    this.#persist();
  }

  /**
   * Restore all layer and foliage rendering options to their factory defaults and persist them.
   */
  resetOptions(): void {
    this.buildingsVisible = DEFAULT_MAP_OPTIONS.buildingsVisible;
    this.buildingTextures = DEFAULT_MAP_OPTIONS.buildingTextures;
    this.treesVisible = DEFAULT_MAP_OPTIONS.treesVisible;
    this.waterAnimated = DEFAULT_MAP_OPTIONS.waterAnimated;
    this.fpsVisible = DEFAULT_MAP_OPTIONS.fpsVisible;
    this.chunkDebugVisible = DEFAULT_MAP_OPTIONS.chunkDebugVisible;
    this.foliageSettings = { ...DEFAULT_FOLIAGE_SETTINGS };
    this.#persist();
  }

  /**
   * Synchronise the active view mode (`"2d"` or `"3d"`), e.g. from manual camera pitching.
   *
   * @param mode - Next active view mode.
   */
  setViewMode(mode: ViewMode): void {
    this.viewMode = mode;
  }

  /**
   * Select a view and fly the camera to it when the world is shown.
   *
   * @param key - A picker key (see `viewKey`).
   */
  choose(key: string): void {
    const next = parseViewKey(key);
    this.selection = next;
    const view = this.view;
    if (view?.kind === "world") {
      this.#camera?.flyTo(rectForView(next, view.world.sizeAdt, view.maps), fitPaddingForView(next));
    }
  }
}

/**
 * Translate the name of a map, or its id when it has no name.
 *
 * @param id - Map id.
 * @returns The translated name.
 */
function mapLabel(id: number): string {
  const key = mapNameKey(id);
  return key ? t(key) : t("map.unnamed", { id });
}
