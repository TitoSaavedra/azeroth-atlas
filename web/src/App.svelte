<script lang="ts">
  import { onMount } from "svelte";
  import { fetchMaps } from "./api/client";
  import type { MapDto } from "./api/types";
  import { toRenderableMap, type RenderableMap } from "./map/terrain-geometry";
  import { i18n, t } from "./i18n/i18n.svelte";
  import { log } from "./log";
  import TopBar from "./components/TopBar.svelte";
  import MapStage from "./components/MapStage.svelte";
  import StatusMessage from "./components/StatusMessage.svelte";
  import EmptyState from "./components/EmptyState.svelte";

  type LoadState =
    | { kind: "loading" }
    | { kind: "error" }
    | { kind: "ready"; maps: MapDto[] };

  let state = $state<LoadState>({ kind: "loading" });

  // The first map that has complete data is the one shown (single-map skeleton).
  const view = $derived.by((): { kind: "map"; map: RenderableMap } | { kind: "incomplete"; id: number } | null => {
    if (state.kind !== "ready" || state.maps.length === 0) {
      return null;
    }
    for (const map of state.maps) {
      const renderable = toRenderableMap(map);
      if (renderable) {
        return { kind: "map", map: renderable };
      }
    }
    const first = state.maps[0];
    return first ? { kind: "incomplete", id: first.id } : null;
  });

  onMount(() => {
    const controller = new AbortController();
    fetchMaps(controller.signal)
      .then((response) => {
        state = { kind: "ready", maps: response.maps };
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        log.error("could not load maps", { err: error });
        state = { kind: "error" };
      });
    return () => controller.abort();
  });

  $effect(() => {
    document.documentElement.lang = i18n.locale;
    document.title = t("app.title");
  });
</script>

<div class="shell">
  <TopBar />

  <main class="content">
    {#if state.kind === "loading"}
      <StatusMessage>{t("status.loading")}</StatusMessage>
    {:else if state.kind === "error"}
      <StatusMessage tone="error">{t("status.error")}</StatusMessage>
    {:else if state.maps.length === 0}
      <EmptyState />
    {:else if view?.kind === "map"}
      <MapStage map={view.map} />
    {:else if view?.kind === "incomplete"}
      <StatusMessage tone="error">{t("map.incomplete", { id: view.id })}</StatusMessage>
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
