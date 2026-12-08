<script lang="ts">
  import { untrack } from "svelte";
  import type { AnnotationDto } from "../api/annotations";
  import type { AnnotationToolType } from "../map/annotation-geometry";
  import type { AnnotationDraftPreview } from "../map/annotation-overlay";
  import type { GridCursorInfo } from "../map/grid-math";
  import type { BuildingsLoadProgress } from "../map/buildings-layer";
  import { DEFAULT_FOLIAGE_SETTINGS, type FoliageRenderSettings } from "../map/foliage-layer";
  import type { CameraController, LngLat, PlacedMap, WorldDescriptor } from "../map/world-geometry";
  import { applyControlLabels, createWorldMap, type ControlLabels, type WorldMapHandle } from "../map/world-map";
  import type { ViewMode } from "../state/map-view.svelte";
  import { log } from "../log";
  import { mapNameKey, t } from "../i18n/i18n.svelte";
  import { createLoadTracker } from "../state/load-tracker.svelte";
  import BuildingsLoader from "./BuildingsLoader.svelte";
  import FpsBadge from "./FpsBadge.svelte";
  import LoadingBar from "./LoadingBar.svelte";

  const loadTracker = createLoadTracker();
  loadTracker.register("map", "loading.map");
  loadTracker.register("buildings", "loading.buildings");
  loadTracker.register("foliage", "loading.foliage");

  // Presentational wrapper: it receives the world and draws it. It never fetches data. The camera and handle are handed
  // to the parent through `onReady` / `onMapReady` (null when the map goes away), so the app can fly it and capture
  // annotation snapshots without importing MapLibre.
  let {
    world,
    maps,
    gridVisible = false,
    viewMode = "2d",
    buildingsVisible = true,
    buildingTextures = true,
    treesVisible = true,
    waterAnimated = true,
    fpsVisible = false,
    foliageSettings = DEFAULT_FOLIAGE_SETTINGS,
    annotations = [],
    annotationsVisible = false,
    annotationTool = null,
    annotationDraft = null,
    selectedAnnotationId = null,
    onReady,
    onMapReady,
    onViewModeChange,
    onAnnotationDraftComplete,
    onAnnotationSelect,
    onAnnotationDrawCancel,
  }: {
    world: WorldDescriptor;
    maps: readonly PlacedMap[];
    gridVisible?: boolean;
    viewMode?: ViewMode;
    buildingsVisible?: boolean;
    buildingTextures?: boolean;
    treesVisible?: boolean;
    waterAnimated?: boolean;
    fpsVisible?: boolean;
    foliageSettings?: FoliageRenderSettings;
    annotations?: readonly AnnotationDto[];
    annotationsVisible?: boolean;
    annotationTool?: AnnotationToolType | null;
    annotationDraft?: AnnotationDraftPreview | null;
    selectedAnnotationId?: string | null;
    onReady: (camera: CameraController | null) => void;
    onMapReady?: (handle: WorldMapHandle | null) => void;
    onViewModeChange?: (mode: ViewMode) => void;
    onAnnotationDraftComplete?: (toolType: AnnotationToolType, lngLatPoints: LngLat[]) => void;
    onAnnotationSelect?: (id: string) => void;
    onAnnotationDrawCancel?: () => void;
  } = $props();

  let container: HTMLDivElement | undefined = $state();
  let mapHandle: WorldMapHandle | null = $state(null);
  let playerLevelInput: string = $state("");

  $effect(() => {
    const n = Number(playerLevelInput);
    const valid = playerLevelInput.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= 60;
    mapHandle?.setPlayerLevel(valid ? n : null);
  });
  let cursor: GridCursorInfo | null = $state(null);
  let buildingsProgress: BuildingsLoadProgress | null = $state(null);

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
        {
          initialViewMode: untrack(() => viewMode),
          initialBuildingsVisible: untrack(() => buildingsVisible),
          initialBuildingTextures: untrack(() => buildingTextures),
          initialTreesVisible: untrack(() => treesVisible),
          initialWaterAnimated: untrack(() => waterAnimated),
          initialFoliageSettings: untrack(() => foliageSettings),
          onViewModeChange: (mode) => {
            onViewModeChange?.(mode);
          },
          onAnnotationDraftComplete: (toolType, lngLatPoints) => {
            onAnnotationDraftComplete?.(toolType, lngLatPoints);
          },
          onAnnotationSelect: (id) => {
            onAnnotationSelect?.(id);
          },
          onAnnotationDrawCancel: () => {
            onAnnotationDrawCancel?.();
          },
          onBuildingsLoadProgress: (progress) => {
            buildingsProgress = progress;
            loadTracker.update("buildings", {
              pending: Math.max(0, progress.total - progress.loaded),
              done: progress.loaded,
            });
          },
          onFoliageLoadProgress: (progress) => {
            loadTracker.update("foliage", {
              pending: Math.max(0, progress.total - progress.loaded),
              done: progress.loaded,
            });
          },
          onMapLoadingChange: (loading) => {
            loadTracker.update("map", loading ? { pending: 1, done: 0 } : { pending: 0, done: 1 });
          },
        },
      );
      mapHandle = handle;
      handle.setGridVisible(untrack(() => gridVisible));
      handle.setBuildingsVisible(untrack(() => buildingsVisible));
      handle.setBuildingTextures(untrack(() => buildingTextures));
      handle.setTreesVisible(untrack(() => treesVisible));
      handle.setWaterAnimated(untrack(() => waterAnimated));
      handle.setFoliageSettings(untrack(() => foliageSettings));
      handle.setAnnotations([...untrack(() => annotations)]);
      handle.setAnnotationsVisible(untrack(() => annotationsVisible));
      handle.setDrawingTool(untrack(() => annotationTool));
      handle.setAnnotationDraft(untrack(() => annotationDraft));
      handle.setSelectedAnnotationId(untrack(() => selectedAnnotationId));
      untrack(() => {
        onReady(handle);
        onMapReady?.(handle);
      });
      return () => {
        mapHandle = null;
        cursor = null;
        buildingsProgress = null;
        untrack(() => {
          onReady(null);
          onMapReady?.(null);
        });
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
    mapHandle?.setViewMode(viewMode);
  });

  $effect(() => {
    mapHandle?.setBuildingsVisible(buildingsVisible);
  });

  $effect(() => {
    mapHandle?.setBuildingTextures(buildingTextures);
  });

  $effect(() => {
    mapHandle?.setTreesVisible(treesVisible);
  });

  $effect(() => {
    mapHandle?.setWaterAnimated(waterAnimated);
  });

  $effect(() => {
    mapHandle?.setFoliageSettings(foliageSettings);
  });

  $effect(() => {
    mapHandle?.setAnnotations([...annotations]);
  });

  $effect(() => {
    mapHandle?.setAnnotationsVisible(annotationsVisible);
  });

  $effect(() => {
    mapHandle?.setDrawingTool(annotationTool);
  });

  $effect(() => {
    mapHandle?.setAnnotationDraft(annotationDraft);
  });

  $effect(() => {
    mapHandle?.setSelectedAnnotationId(selectedAnnotationId);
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

  {#if fpsVisible}
    <FpsBadge />
  {/if}
  <label class="level-filter-pill">
    <span>Lv</span>
    <input
      type="number"
      min="1"
      max="60"
      placeholder="1–60"
      bind:value={playerLevelInput}
      aria-label="Where to level"
    />
  </label>
  <LoadingBar tracker={loadTracker.store} />
</div>

<style>
  .world-map {
    position: absolute;
    inset: 0;
    background: var(--map-bg);
  }

  .level-filter-pill {
    position: fixed;
    top: 12px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 20;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(9, 13, 22, 0.86);
    border: 1px solid rgba(138, 100, 33, 0.7);
    color: #f5c542;
    font-size: 0.78rem;
    font-weight: 600;
  }

  .level-filter-pill input {
    width: 52px;
    background: transparent;
    border: none;
    color: #f8fafc;
    font-size: 0.78rem;
    outline: none;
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
