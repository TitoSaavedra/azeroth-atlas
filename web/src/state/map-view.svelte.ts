import type { MapsResponse } from "../api/types";
import type { ViewOption } from "../components/view-option";
import { mapNameKey, t } from "../i18n/i18n.svelte";
import { rectForView, type CameraController, type ViewId } from "../map/world-geometry";
import { deriveWorldView, fitPaddingForView, orderedViewIds, parseViewKey, type WorldView } from "../map/world-view";
import { readStoredMapStyle, storeMapStyle, type MapStyle } from "./map-style";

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
  load = $state<LoadState>({ kind: "loading" });
  selection = $state<ViewId>("world");
  gridVisible = $state(false);
  viewMode = $state<ViewMode>("2d");
  mapStyle = $state<MapStyle>(readStoredMapStyle());
  buildingsVisible = $state(true);
  treesVisible = $state(true);
  fpsVisible = $state(false);

  readonly view = $derived.by((): WorldView | null => {
    return this.load.kind === "ready" ? deriveWorldView(this.load.response) : null;
  });

  // The clean style is a cartographic preset: foliage is 3D detail, so it only shows in the realistic style.
  readonly effectiveTreesVisible = $derived(this.treesVisible && this.mapStyle === "realistic");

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
   * Toggle visibility of the 3D buildings layer (shown when 2.5D terrain mode is active).
   */
  toggleBuildings(): void {
    this.buildingsVisible = !this.buildingsVisible;
  }

  /**
   * Toggle visibility of 3D foliage/tree batches inside the buildings layer.
   */
  toggleTrees(): void {
    this.treesVisible = !this.treesVisible;
  }

  /**
   * Toggle visibility of the bottom-right FPS counter badge.
   */
  toggleFps(): void {
    this.fpsVisible = !this.fpsVisible;
  }

  /**
   * Switch the map between the clean cartographic style and the full realistic detail, and remember the choice.
   *
   * @param style - Style selected in the Options menu.
   */
  setMapStyle(style: MapStyle): void {
    if (this.mapStyle === style) {
      return;
    }
    this.mapStyle = style;
    storeMapStyle(style);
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
