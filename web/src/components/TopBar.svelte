<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import LanguageSwitcher from "./LanguageSwitcher.svelte";
  import ViewPicker from "./ViewPicker.svelte";
  import type { ViewOption } from "./view-option";

  let {
    views,
    selected,
    gridVisible,
    onSelect,
    onToggleGrid,
  }: {
    views: readonly ViewOption[];
    selected: string;
    gridVisible: boolean;
    onSelect: (key: string) => void;
    onToggleGrid: () => void;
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
      class="grid-toggle"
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

  .grid-toggle {
    font: inherit;
    font-size: 0.85rem;
    color: var(--text-muted);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 6px 12px;
    cursor: pointer;
  }

  .grid-toggle:hover {
    color: var(--text);
  }

  .grid-toggle.active {
    color: var(--text);
    background: var(--accent-soft);
    border-color: var(--accent);
  }

  .grid-toggle:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
