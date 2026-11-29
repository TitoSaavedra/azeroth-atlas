<script lang="ts">
  import type { RenderableMap } from "../map/terrain-geometry";
  import { mapNameKey, t } from "../i18n/i18n.svelte";
  import TerrainMap from "./TerrainMap.svelte";

  let { map }: { map: RenderableMap } = $props();

  const nameKey = $derived(mapNameKey(map.id));
  const name = $derived(nameKey ? t(nameKey) : t("map.unnamed", { id: map.id }));
</script>

<section class="stage">
  <TerrainMap {map} />
  <p class="label" aria-live="polite">
    <span class="label-name">{name}</span>
    <span class="label-view">{t("map.terrain.view")}</span>
  </p>
</section>

<style>
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
  }

  .label {
    position: absolute;
    top: 12px;
    left: 12px;
    z-index: 500;
    margin: 0;
    display: flex;
    gap: 8px;
    align-items: baseline;
    padding: 6px 10px;
    border-radius: var(--radius);
    background: var(--surface-glass);
    border: 1px solid var(--border);
    pointer-events: none;
  }

  .label-name {
    font-weight: 600;
  }

  .label-view {
    font-size: 0.8rem;
    color: var(--text-muted);
  }
</style>
