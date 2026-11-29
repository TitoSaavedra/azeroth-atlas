<script lang="ts">
  import { untrack } from "svelte";
  import type { RenderableMap } from "../map/terrain-geometry";
  import { applyControlLabels, createTerrainMap, type ControlLabels } from "../map/terrain-map";
  import { log } from "../log";
  import { t } from "../i18n/i18n.svelte";

  // Presentational wrapper: it receives a map and draws it. It never fetches data.
  let { map }: { map: RenderableMap } = $props();

  let container: HTMLDivElement | undefined = $state();

  const labels = $derived<ControlLabels>({
    zoomIn: t("map.control.zoomIn"),
    zoomOut: t("map.control.zoomOut"),
    resetNorth: t("map.control.resetNorth"),
  });

  // Creates the map once per map. Labels are read untracked so that a language change
  // does not rebuild the map (and lose the view); the second effect relabels instead.
  $effect(() => {
    if (!container) {
      return;
    }
    try {
      const terrain = createTerrainMap(container, map, untrack(() => labels));
      return () => terrain.remove();
    } catch (error) {
      log.error("could not create terrain map", { err: error, mapId: map.id });
    }
  });

  $effect(() => {
    if (container) {
      applyControlLabels(container, labels);
    }
  });
</script>

<div
  class="terrain-map"
  bind:this={container}
  role="region"
  aria-label={t("map.terrain.aria")}
></div>

<style>
  .terrain-map {
    position: absolute;
    inset: 0;
    background: var(--map-bg);
  }
</style>
