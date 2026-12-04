<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import type { ViewMode } from "../state/map-view.svelte";
  import LanguageSwitcher from "./LanguageSwitcher.svelte";
  import ViewPicker from "./ViewPicker.svelte";
  import type { ViewOption } from "./view-option";

  let {
    views,
    selected,
    gridVisible,
    viewMode,
    buildingsVisible,
    onSelect,
    onToggleGrid,
    onToggleViewMode,
    onToggleBuildings,
  }: {
    views: readonly ViewOption[];
    selected: string;
    gridVisible: boolean;
    viewMode: ViewMode;
    buildingsVisible: boolean;
    onSelect: (key: string) => void;
    onToggleGrid: () => void;
    onToggleViewMode: () => void;
    onToggleBuildings: () => void;
  } = $props();
</script>

<header class="topbar">
  <div class="brand">
    <span class="title">{t("app.title")}</span>
  </div>
  {#if views.length > 0}
    <ViewPicker label={t("view.picker")} options={views} {selected} {onSelect} />
  {/if}
  <div class="actions">
    <button
      type="button"
      class="action-toggle"
      class:active={viewMode === "3d"}
      aria-pressed={viewMode === "3d"}
      aria-label={t("viewMode.aria")}
      title={t("viewMode.aria")}
      onclick={onToggleViewMode}
    >
      {t("viewMode.toggle")}
    </button>
    {#if viewMode === "3d"}
      <button
        type="button"
        class="action-toggle"
        class:active={buildingsVisible}
        aria-pressed={buildingsVisible}
        aria-label={t("buildings.aria")}
        title={t("buildings.aria")}
        onclick={onToggleBuildings}
      >
        {t("buildings.toggle")}
      </button>
    {/if}
    <button
      type="button"
      class="action-toggle"
      class:active={gridVisible}
      aria-pressed={gridVisible}
      aria-label={t("grid.aria")}
      onclick={onToggleGrid}
    >
      {t("grid.toggle")}
    </button>
    <LanguageSwitcher />
  </div>
</header>

<style>
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-height: 52px;
    padding: 6px 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }

  .title {
    font-weight: 600;
    letter-spacing: 0.01em;
  }

  .actions {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .action-toggle {
    font: inherit;
    font-size: 0.85rem;
    color: var(--text-muted);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 6px 12px;
    cursor: pointer;
  }

  .action-toggle:hover {
    color: var(--text);
  }

  .action-toggle.active {
    color: var(--text);
    background: var(--accent-soft);
    border-color: var(--accent);
  }

  .action-toggle:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
