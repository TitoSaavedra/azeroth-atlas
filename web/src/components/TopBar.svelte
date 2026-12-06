<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import type { MapStyle } from "../state/map-style";
  import type { ViewMode } from "../state/map-view.svelte";
  import LanguageSwitcher from "./LanguageSwitcher.svelte";
  import { devUrlEntries } from "../map/dev-urls";
  import ViewPicker from "./ViewPicker.svelte";
  import type { ViewOption } from "./view-option";

  let {
    views,
    selected,
    gridVisible,
    viewMode,
    mapStyle,
    buildingsVisible,
    treesVisible,
    fpsVisible,
    onSelect,
    onToggleGrid,
    onToggleViewMode,
    onSetMapStyle,
    onToggleBuildings,
    onToggleTrees,
    onToggleFps,
  }: {
    views: readonly ViewOption[];
    selected: string;
    gridVisible: boolean;
    viewMode: ViewMode;
    mapStyle: MapStyle;
    buildingsVisible: boolean;
    treesVisible: boolean;
    fpsVisible: boolean;
    onSelect: (key: string) => void;
    onToggleGrid: () => void;
    onToggleViewMode: () => void;
    onSetMapStyle: (style: MapStyle) => void;
    onToggleBuildings: () => void;
    onToggleTrees: () => void;
    onToggleFps: () => void;
  } = $props();

  const devMode = import.meta.env.DEV;
  const devEntries = devMode
    ? devUrlEntries(typeof window === "undefined" ? "127.0.0.1" : window.location.hostname)
    : [];

  let optionsOpen = $state(false);
  let optionsWrap: HTMLDivElement | undefined = $state();
  let optionsTrigger: HTMLButtonElement | undefined = $state();

  $effect(() => {
    if (!optionsOpen) {
      return;
    }

    function handlePointerDown(event: PointerEvent): void {
      if (optionsWrap && event.target instanceof Node && !optionsWrap.contains(event.target)) {
        optionsOpen = false;
      }
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        optionsOpen = false;
        optionsTrigger?.focus();
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  });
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
    <button
      type="button"
      class="action-toggle"
      class:active={gridVisible}
      aria-pressed={gridVisible}
      aria-label={t("grid.aria")}
      title={t("grid.aria")}
      onclick={onToggleGrid}
    >
      {t("grid.toggle")}
    </button>

    <div class="options-wrap" bind:this={optionsWrap}>
      <button
        bind:this={optionsTrigger}
        type="button"
        class="action-toggle options-trigger"
        class:active={optionsOpen}
        aria-expanded={optionsOpen}
        aria-haspopup="menu"
        aria-label={t("options.aria")}
        title={t("options.aria")}
        onclick={() => (optionsOpen = !optionsOpen)}
      >
        <span class="gear" aria-hidden="true">⚙</span>
        <span>{t("options.toggle")}</span>
      </button>

      {#if optionsOpen}
        <div class="options-popover" role="menu" aria-label={t("options.title")}>
          <div class="options-header">{t("options.title")}</div>
          <div class="style-row">
            <span class="option-label">{t("style.label")}</span>
            <div class="segmented" role="group" aria-label={t("style.aria")}>
              <button
                type="button"
                class="segment"
                class:active={mapStyle === "clean"}
                aria-pressed={mapStyle === "clean"}
                onclick={() => onSetMapStyle("clean")}
              >
                {t("style.clean")}
              </button>
              <button
                type="button"
                class="segment"
                class:active={mapStyle === "realistic"}
                aria-pressed={mapStyle === "realistic"}
                onclick={() => onSetMapStyle("realistic")}
              >
                {t("style.realistic")}
              </button>
            </div>
          </div>
          <button
            type="button"
            class="option-row"
            role="menuitemcheckbox"
            aria-checked={buildingsVisible}
            aria-label={t("buildings.aria")}
            onclick={onToggleBuildings}
          >
            <span class="option-label">{t("buildings.toggle")}</span>
            <span class="switch" class:on={buildingsVisible} aria-hidden="true">
              <span class="thumb"></span>
            </span>
          </button>
          <button
            type="button"
            class="option-row"
            class:muted={!buildingsVisible || mapStyle === "clean"}
            role="menuitemcheckbox"
            aria-checked={treesVisible && mapStyle === "realistic"}
            aria-label={t("trees.aria")}
            title={mapStyle === "clean" ? t("style.treesHint") : undefined}
            disabled={!buildingsVisible || mapStyle === "clean"}
            onclick={onToggleTrees}
          >
            <span class="option-label">{t("trees.toggle")}</span>
            <span
              class="switch"
              class:on={treesVisible && buildingsVisible && mapStyle === "realistic"}
              aria-hidden="true"
            >
              <span class="thumb"></span>
            </span>
          </button>
          <button
            type="button"
            class="option-row"
            role="menuitemcheckbox"
            aria-checked={gridVisible}
            aria-label={t("grid.aria")}
            onclick={onToggleGrid}
          >
            <span class="option-label">{t("grid.toggle")}</span>
            <span class="switch" class:on={gridVisible} aria-hidden="true">
              <span class="thumb"></span>
            </span>
          </button>
          <button
            type="button"
            class="option-row"
            role="menuitemcheckbox"
            aria-checked={fpsVisible}
            aria-label={t("fps.aria")}
            onclick={onToggleFps}
          >
            <span class="option-label">{t("fps.toggle")}</span>
            <span class="switch" class:on={fpsVisible} aria-hidden="true">
              <span class="thumb"></span>
            </span>
          </button>
          {#if devMode}
            <div class="options-header dev-header">{t("dev.title")}</div>
            <div class="dev-links">
              {#each devEntries as entry (entry.id)}
                <a class="option-row dev-link" href={entry.url} target="_blank" rel="noreferrer">
                  <span class="option-label">{t(entry.labelKey)}</span>
                  <span class="dev-port">{entry.port}</span>
                </a>
              {/each}
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <LanguageSwitcher />
  </div>
</header>

<style>
  .topbar {
    position: relative;
    z-index: 20;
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
    display: inline-flex;
    align-items: center;
    gap: 5px;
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

  .options-wrap {
    --gold: #d4a843;
    --gold-soft: rgb(212 168 67 / 0.2);
    --gold-border: rgb(212 168 67 / 0.55);

    position: relative;
  }

  .options-trigger.active {
    color: #fff6dc;
    background: var(--gold-soft);
    border-color: var(--gold);
  }

  .gear {
    font-size: 0.9rem;
    line-height: 1;
    color: var(--gold);
  }

  .options-popover {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    z-index: 30;
    min-width: 210px;
    padding: 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    border-radius: var(--radius);
    background: rgb(14 20 28 / 0.96);
    border: 1px solid var(--gold-border);
    backdrop-filter: blur(10px);
    box-shadow:
      0 10px 28px rgb(0 0 0 / 0.55),
      inset 0 1px 0 rgb(255 227 155 / 0.08);
  }

  .options-header {
    padding: 4px 8px 6px;
    margin-bottom: 2px;
    border-bottom: 1px solid rgb(212 168 67 / 0.25);
    color: #f6d580;
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .style-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 6px 8px;
    font-size: 0.84rem;
    color: var(--text);
  }

  .segmented {
    display: inline-flex;
    flex-shrink: 0;
    padding: 2px;
    gap: 2px;
    border-radius: calc(var(--radius) - 2px);
    background: rgb(255 255 255 / 0.06);
    border: 1px solid var(--border);
  }

  .segment {
    font: inherit;
    font-size: 0.76rem;
    color: var(--text-muted);
    background: transparent;
    border: 1px solid transparent;
    border-radius: calc(var(--radius) - 4px);
    padding: 3px 8px;
    cursor: pointer;
  }

  .segment:hover {
    color: var(--text);
  }

  .segment.active {
    color: #fff6dc;
    background: var(--gold-soft);
    border-color: var(--gold);
  }

  .segment:focus-visible {
    outline: 2px solid var(--gold);
    outline-offset: 1px;
  }

  .dev-header {
    margin-top: 6px;
  }

  .dev-links {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .dev-link {
    text-decoration: none;
  }

  .dev-link:hover {
    border-color: var(--border);
    background: var(--accent-soft);
  }

  .dev-port {
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    font-size: 0.78rem;
  }

  .option-row {
    font: inherit;
    font-size: 0.84rem;
    color: var(--text);
    background: transparent;
    border: 1px solid transparent;
    border-radius: calc(var(--radius) - 2px);
    padding: 6px 8px;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    cursor: pointer;
    text-align: left;
  }

  .option-row:hover:not(:disabled) {
    background: rgb(212 168 67 / 0.12);
    border-color: rgb(212 168 67 / 0.3);
  }

  .option-row:focus-visible {
    outline: 2px solid var(--gold);
    outline-offset: 1px;
  }

  .option-row.muted,
  .option-row:disabled {
    color: var(--text-muted);
    opacity: 0.5;
    cursor: not-allowed;
  }

  .option-label {
    white-space: nowrap;
  }

  .switch {
    position: relative;
    flex-shrink: 0;
    width: 30px;
    height: 17px;
    border-radius: 999px;
    background: rgb(255 255 255 / 0.14);
    border: 1px solid var(--border);
    transition:
      background-color 140ms ease,
      border-color 140ms ease;
  }

  .switch.on {
    background: rgb(212 168 67 / 0.36);
    border-color: var(--gold);
  }

  .thumb {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: var(--text-muted);
    transition:
      transform 140ms ease,
      background-color 140ms ease;
  }

  .switch.on .thumb {
    transform: translateX(13px);
    background: #ffe9b3;
  }
</style>
