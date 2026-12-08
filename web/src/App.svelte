<script lang="ts">
  import { onMount } from "svelte";
  import { fetchMaps } from "./api/client";
  import { i18n, t } from "./i18n/i18n.svelte";
  import { log } from "./log";
  import type { AnnotationKind } from "./map/annotation-geometry";
  import type { WorldMapHandle } from "./map/world-map";
  import { viewKey } from "./map/world-view";
  import { AnnotationsState } from "./state/annotations.svelte";
  import { MapViewState } from "./state/map-view.svelte";
  import AnnotationDrawer from "./components/AnnotationDrawer.svelte";
  import AnnotationToolbar from "./components/AnnotationToolbar.svelte";
  import EmptyState from "./components/EmptyState.svelte";
  import StatusMessage from "./components/StatusMessage.svelte";
  import TopBar from "./components/TopBar.svelte";
  import WorldMap from "./components/WorldMap.svelte";

  const app = new MapViewState();
  const annotations = new AnnotationsState();
  let mapHandle: WorldMapHandle | null = $state(null);

  onMount(() => {
    const controller = new AbortController();
    fetchMaps(controller.signal)
      .then((response) => {
        app.load = { kind: "ready", response };
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        log.error("could not load maps", { err: error });
        app.load = { kind: "error" };
      });
    return () => controller.abort();
  });

  $effect(() => {
    document.documentElement.lang = i18n.locale;
    document.title = t("app.title");
  });

  // Grid-linked activation: entering grid mode loads annotations; leaving grid mode cancels active drawing and closes drawers.
  $effect(() => {
    if (app.gridVisible) {
      annotations.ensureLoaded();
    } else {
      annotations.resetInteraction();
    }
  });

  async function handleSaveDraft(body: string, kind: AnnotationKind | null): Promise<void> {
    if (app.view?.kind !== "world" || app.load.kind !== "ready" || !mapHandle) {
      return;
    }
    const snapshotBlob = await mapHandle.captureSnapshot();
    const camera = mapHandle.getCameraState();
    await annotations.saveDraft({
      body,
      kind,
      camera,
      maps: app.load.response.maps,
      worldImportedAtMs: app.view.world.importedAtMs,
      sizeAdt: app.view.world.sizeAdt,
      layers: {
        waterAnimation: app.waterAnimated,
        gridOverlay: app.gridVisible,
        buildings: app.buildingsVisible,
        language: i18n.locale,
      },
      snapshotBlob,
    });
  }
</script>

<div class="shell">
  <TopBar
    views={app.views}
    selected={viewKey(app.selection)}
    gridVisible={app.gridVisible}
    viewMode={app.viewMode}
    buildingsVisible={app.buildingsVisible}
    buildingTextures={app.buildingTextures}
    treesVisible={app.treesVisible}
    waterAnimated={app.waterAnimated}
    fpsVisible={app.fpsVisible}
    foliageSettings={app.foliageSettings}
    onSelect={(key) => app.choose(key)}
    onToggleGrid={() => app.toggleGrid()}
    onToggleViewMode={() => app.toggleViewMode()}
    onToggleBuildings={() => app.toggleBuildings()}
    onToggleBuildingTextures={() => app.toggleBuildingTextures()}
    onToggleTrees={() => app.toggleTrees()}
    onToggleWaterAnimated={() => app.toggleWaterAnimated()}
    onToggleFps={() => app.toggleFps()}
    chunkDebugVisible={app.chunkDebugVisible}
    onToggleChunkDebug={() => app.toggleChunkDebug()}
    onUpdateFoliageSettings={(partial) => app.updateFoliageSettings(partial)}
    onResetOptions={() => app.resetOptions()}
  />

  <main class="content">
    {#if app.load.kind === "loading"}
      <StatusMessage>{t("status.loading")}</StatusMessage>
    {:else if app.load.kind === "error"}
      <StatusMessage tone="error">{t("status.error")}</StatusMessage>
    {:else if app.view?.kind === "empty"}
      <EmptyState />
    {:else if app.view?.kind === "incomplete"}
      <StatusMessage tone="error">{t("map.incomplete", { id: app.view.id })}</StatusMessage>
    {:else if app.view?.kind === "world"}
      <WorldMap
        world={app.view.world}
        maps={app.view.maps}
        gridVisible={app.gridVisible}
        viewMode={app.viewMode}
        buildingsVisible={app.buildingsVisible}
        buildingTextures={app.buildingTextures}
        treesVisible={app.treesVisible}
        waterAnimated={app.waterAnimated}
        fpsVisible={app.fpsVisible}
        chunkDebugVisible={app.chunkDebugVisible}
        foliageSettings={app.foliageSettings}
        annotations={annotations.items}
        annotationsVisible={app.gridVisible && annotations.visible}
        annotationTool={app.gridVisible ? annotations.activeTool : null}
        annotationDraft={app.gridVisible ? annotations.draft : null}
        selectedAnnotationId={app.gridVisible ? annotations.selectedId : null}
        onReady={(camera) => app.setCamera(camera)}
        onMapReady={(handle) => (mapHandle = handle)}
        onViewModeChange={(mode) => app.setViewMode(mode)}
        onAnnotationDraftComplete={(toolType, lngLatPoints) => annotations.startDraft(toolType, lngLatPoints)}
        onAnnotationSelect={(id) => annotations.select(id)}
        onAnnotationDrawCancel={() => annotations.cancelDraft()}
      />

      {#if app.gridVisible}
        <AnnotationToolbar
          activeTool={annotations.activeTool}
          visible={annotations.visible}
          filter={annotations.filter}
          count={annotations.items.length}
          loading={annotations.loading}
          onSelectTool={(tool) => annotations.setActiveTool(tool)}
          onCancelTool={() => annotations.cancelDraft()}
          onToggleVisible={() => annotations.setVisible(!annotations.visible)}
          onChangeFilter={(filter) => void annotations.setFilter(filter)}
        />

        <AnnotationDrawer
          draft={annotations.draft}
          selected={annotations.selected}
          saving={annotations.saving}
          errorKey={annotations.error}
          onSaveDraft={(body, kind) => void handleSaveDraft(body, kind)}
          onCancelDraft={() => annotations.cancelDraft()}
          onCloseSelected={() => annotations.select(null)}
          onUpdateSelected={async (patch) => (await annotations.updateSelected(patch)) !== null}
          onToggleStatus={() => void annotations.toggleSelectedStatus()}
          onReply={async (body) => (await annotations.replyToSelected(body)) !== null}
          onDelete={() => void annotations.deleteSelected()}
        />
      {/if}
    {/if}
  </main>
</div>

<style>
  .shell {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .content {
    display: flex;
    flex: 1;
    min-height: 0;
    position: relative;
  }
</style>
