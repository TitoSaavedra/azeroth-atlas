<script lang="ts">
  import { untrack } from "svelte";
  import type { GridCursorInfo } from "../map/grid-math";
  import type { CameraController, PlacedMap, WorldDescriptor } from "../map/world-geometry";
  import { applyControlLabels, createWorldMap, type ControlLabels, type WorldMapHandle } from "../map/world-map";
  import { log } from "../log";
  import { mapNameKey, t } from "../i18n/i18n.svelte";

  // Presentational wrapper: it receives the world and draws it. It never fetches data. The camera is handed to the
  // parent through `onReady` (null when the map goes away), so the top bar can fly it without importing MapLibre.
  let {
    world,
    maps,
    gridVisible = false,
    onReady,
  }: {
    world: WorldDescriptor;
    maps: readonly PlacedMap[];
    gridVisible?: boolean;
    onReady: (camera: CameraController | null) => void;
  } = $props();

  let container: HTMLDivElement | undefined = $state();
  let mapHandle: WorldMapHandle | null = $state(null);
  let cursor: GridCursorInfo | null = $state(null);

  const labels = $derived<ControlLabels>({
    zoomIn: t("map.control.zoomIn"),
    zoomOut: t("map.control.zoomOut"),
    resetNorth: t("map.control.resetNorth"),
  });

  function formatContinentLabel(mapId: number): string {
    const key = mapNameKey(mapId);
    return key ? t(key) : t("map.unnamed", { id: mapId });
  }

  // Creates the map once per world import. Labels are read untracked so that a language change does not rebuild the
  // map (and lose the view); the second effect relabels instead.
  $effect(() => {
    if (!container) {
      return;
    }
    try {
      const handle = createWorldMap(
        container,
        world,
        maps,
        untrack(() => labels),
        (info) => {
          cursor = info;
        },
      );
      mapHandle = handle;
      handle.setGridVisible(untrack(() => gridVisible));
      untrack(() => onReady(handle));
      return () => {
        mapHandle = null;
        cursor = null;
        untrack(() => onReady(null));
        handle.remove();
      };
    } catch (error) {
      log.error("could not create world map", { err: error });
    }
  });

  $effect(() => {
    mapHandle?.setGridVisible(gridVisible);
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
>
  {#if gridVisible && cursor !== null}
    <div class="grid-cursor-badge" aria-live="off">
      <span>X: {cursor.worldX.toFixed(1)} · Y: {cursor.worldY.toFixed(1)}</span>
      {#if cursor.mapId !== null && cursor.adtX !== null && cursor.adtY !== null}
        <span class="continent">
          ({formatContinentLabel(cursor.mapId)} ADT {cursor.adtX}, {cursor.adtY})
        </span>
      {/if}
    </div>
  {/if}
</div>

<style>
  .world-map {
    position: absolute;
    inset: 0;
    background: var(--map-bg);
  }

  .grid-cursor-badge {
    position: absolute;
    left: 12px;
    bottom: 12px;
    z-index: 3;
    pointer-events: none;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 5px 10px;
    border-radius: var(--radius);
    background: var(--surface-glass);
    border: 1px solid var(--border);
    backdrop-filter: blur(8px);
    color: var(--text);
    font-family: ui-monospace, monospace;
    font-size: 0.78rem;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
  }

  .grid-cursor-badge .continent {
    color: var(--text-muted);
  }
</style>
