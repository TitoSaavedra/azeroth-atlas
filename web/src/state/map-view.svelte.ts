import type { MapsResponse } from "../api/types";
import type { ViewOption } from "../components/view-option";
import { mapNameKey, t } from "../i18n/i18n.svelte";
import { boundsForView, type CameraController, type ViewId } from "../map/world-geometry";
import { deriveWorldView, parseViewKey, type WorldView } from "../map/world-view";

/** Loading state of `GET /api/maps`. */
export type LoadState = { kind: "loading" } | { kind: "error" } | { kind: "ready"; response: MapsResponse };

/**
 * What the map page shows and where the camera goes. The top bar picks a view, and the camera is flown there through
 * the controller the map hands over. This is the only place that holds view state; the components only render it.
 */
export class MapViewState {
  load = $state<LoadState>({ kind: "loading" });
  selection = $state<ViewId>("world");

  readonly view = $derived.by((): WorldView | null => {
    return this.load.kind === "ready" ? deriveWorldView(this.load.response) : null;
  });

  // The picker shows the world and every continent that has complete data, the same ones the camera can fly to.
  readonly views = $derived.by((): ViewOption[] => {
    const view = this.view;
    if (view?.kind !== "world") {
      return [];
    }
    return [
      { key: "world", label: t("view.world") },
      ...view.maps.map((map) => ({ key: String(map.id), label: mapLabel(map.id) })),
    ];
  });

  #camera: CameraController | null = null;

  setCamera(camera: CameraController | null): void {
    this.#camera = camera;
  }

  choose(key: string): void {
    const next = parseViewKey(key);
    this.selection = next;
    const view = this.view;
    if (view?.kind === "world") {
      this.#camera?.flyTo(boundsForView(next, view.world.sizeAdt, view.maps));
    }
  }
}

function mapLabel(id: number): string {
  const key = mapNameKey(id);
  return key ? t(key) : t("map.unnamed", { id });
}
