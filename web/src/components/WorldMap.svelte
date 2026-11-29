<script lang="ts">
  import { untrack } from "svelte";
  import type { CameraController, PlacedMap, WorldDescriptor } from "../map/world-geometry";
  import { applyControlLabels, createWorldMap, type ControlLabels } from "../map/world-map";
  import { log } from "../log";
  import { t } from "../i18n/i18n.svelte";

  // Presentational wrapper: it receives the world and draws it. It never fetches data. The camera is handed to the
  // parent through `onReady` (null when the map goes away), so the top bar can fly it without importing MapLibre.
  let {
    world,
    maps,
    onReady,
  }: {
    world: WorldDescriptor;
    maps: readonly PlacedMap[];
    onReady: (camera: CameraController | null) => void;
  } = $props();

  let container: HTMLDivElement | undefined = $state();

  const labels = $derived<ControlLabels>({
    zoomIn: t("map.control.zoomIn"),
    zoomOut: t("map.control.zoomOut"),
    resetNorth: t("map.control.resetNorth"),
  });

  // Creates the map once per world import. Labels are read untracked so that a language change does not rebuild the
  // map (and lose the view); the second effect relabels instead.
  $effect(() => {
    if (!container) {
      return;
    }
    try {
      const handle = createWorldMap(container, world, maps, untrack(() => labels));
      untrack(() => onReady(handle));
      return () => {
        untrack(() => onReady(null));
        handle.remove();
      };
    } catch (error) {
      log.error("could not create world map", { err: error });
    }
  });

  $effect(() => {
    if (container) {
      applyControlLabels(container, labels);
    }
  });
</script>

<div
  class="world-map"
  bind:this={container}
  role="region"
  aria-label={t("map.world.aria")}
></div>

<style>
  .world-map {
    position: absolute;
    inset: 0;
    background: var(--map-bg);
  }
</style>
