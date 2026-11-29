<script lang="ts">
  import type { RenderableMap } from "../map/terrain-geometry";
  import { createTerrainMap } from "../map/terrain-map";
  import { log } from "../log";
  import { t } from "../i18n/i18n.svelte";

  // Presentational wrapper: it receives a map and draws it. It never fetches data.
  let { map }: { map: RenderableMap } = $props();

  let container: HTMLDivElement | undefined = $state();

  $effect(() => {
    if (!container) {
      return;
    }
    try {
      const leaflet = createTerrainMap(container, map);
      return () => leaflet.remove();
    } catch (error) {
      log.error("could not create terrain map", { err: error, mapId: map.id });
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
