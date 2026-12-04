<script lang="ts">
  import { onMount } from "svelte";
  import { fetchMaps } from "./api/client";
  import { i18n, t } from "./i18n/i18n.svelte";
  import { log } from "./log";
  import { viewKey } from "./map/world-view";
  import { MapViewState } from "./state/map-view.svelte";
  import TopBar from "./components/TopBar.svelte";
  import WorldMap from "./components/WorldMap.svelte";
  import StatusMessage from "./components/StatusMessage.svelte";
  import EmptyState from "./components/EmptyState.svelte";

  const app = new MapViewState();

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
</script>

<div class="shell">
  <TopBar
    views={app.views}
    selected={viewKey(app.selection)}
    gridVisible={app.gridVisible}
    onSelect={(key) => app.choose(key)}
    onToggleGrid={() => app.toggleGrid()}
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
        onReady={(camera) => app.setCamera(camera)}
      />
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
