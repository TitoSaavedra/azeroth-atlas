<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import { devUrlEntries } from "../map/dev-urls";
  import type { FoliageRenderSettings } from "../map/foliage-layer";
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
    buildingTextures,
    treesVisible,
    waterAnimated,
    fpsVisible,
    chunkDebugVisible,
    foliageSettings,
    onSelect,
    onToggleGrid,
    onToggleViewMode,
    onToggleBuildings,
    onToggleBuildingTextures,
    onToggleTrees,
    onToggleWaterAnimated,
    onToggleFps,
    onToggleChunkDebug,
    onUpdateFoliageSettings,
    onResetOptions,
  }: {
    views: readonly ViewOption[];
    selected: string;
    gridVisible: boolean;
    viewMode: ViewMode;
    buildingsVisible: boolean;
    buildingTextures: boolean;
    treesVisible: boolean;
    waterAnimated: boolean;
    fpsVisible: boolean;
    chunkDebugVisible: boolean;
    foliageSettings: FoliageRenderSettings;
    onSelect: (key: string) => void;
    onToggleGrid: () => void;
    onToggleViewMode: () => void;
    onToggleBuildings: () => void;
    onToggleBuildingTextures: () => void;
    onToggleTrees: () => void;
    onToggleWaterAnimated: () => void;
    onToggleFps: () => void;
    onToggleChunkDebug: () => void;
    onUpdateFoliageSettings: (partial: Partial<FoliageRenderSettings>) => void;
    onResetOptions: () => void;
  } = $props();

  const devEntries = devUrlEntries(typeof window === "undefined" ? "127.0.0.1" : window.location.hostname);

  let optionsOpen = $state(false);
  let optionsWrap: HTMLDivElement | undefined = $state();
  let optionsTrigger: HTMLButtonElement | undefined = $state();

  function handleRangeInput(
    key: "minZoom" | "nearMeshEnterPx" | "farFadeEndPx" | "parallax" | "alphaClamp" | "pageVramBudgetMb",
    event: Event,
  ): void {
    const input = event.currentTarget;
    if (!(input instanceof HTMLInputElement)) {
      return;
    }
    const next = Number(input.value);
    if (!Number.isFinite(next)) {
      return;
    }
    onUpdateFoliageSettings({ [key]: next });
  }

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
          <div class="options-header">{t("options.section.layers")}</div>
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
            class:muted={!buildingsVisible}
            role="menuitemcheckbox"
            aria-checked={buildingTextures && buildingsVisible}
            aria-label={t("buildingTextures.aria")}
            title={!buildingsVisible ? t("buildingTextures.hint") : undefined}
            disabled={!buildingsVisible}
            onclick={onToggleBuildingTextures}
          >
            <span class="option-label">{t("buildingTextures.toggle")}</span>
            <span class="switch" class:on={buildingTextures && buildingsVisible} aria-hidden="true">
              <span class="thumb"></span>
            </span>
          </button>
          <button
            type="button"
            class="option-row"
            role="menuitemcheckbox"
            aria-checked={treesVisible}
            aria-label={t("trees.aria")}
            onclick={onToggleTrees}
          >
            <span class="option-label">{t("trees.toggle")}</span>
            <span class="switch" class:on={treesVisible} aria-hidden="true">
              <span class="thumb"></span>
            </span>
          </button>
          <button
            type="button"
            class="option-row"
            role="menuitemcheckbox"
            aria-checked={waterAnimated}
            aria-label={t("water.aria")}
            onclick={onToggleWaterAnimated}
          >
            <span class="option-label">{t("water.toggle")}</span>
            <span class="switch" class:on={waterAnimated} aria-hidden="true">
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

          <div class="options-header section-gap">{t("options.section.foliage")}</div>
          <button
            type="button"
            class="option-row"
            role="menuitemcheckbox"
            aria-checked={foliageSettings.nearMeshesEnabled}
            aria-label={t("foliage.nearMeshes.aria")}
            onclick={() => onUpdateFoliageSettings({ nearMeshesEnabled: !foliageSettings.nearMeshesEnabled })}
          >
            <span class="option-label">{t("foliage.nearMeshes.toggle")}</span>
            <span class="switch" class:on={foliageSettings.nearMeshesEnabled} aria-hidden="true">
              <span class="thumb"></span>
            </span>
          </button>
          <button
            type="button"
            class="option-row"
            role="menuitemcheckbox"
            aria-checked={foliageSettings.shadowsEnabled}
            aria-label={t("foliage.shadows.aria")}
            onclick={() => onUpdateFoliageSettings({ shadowsEnabled: !foliageSettings.shadowsEnabled })}
          >
            <span class="option-label">{t("foliage.shadows.toggle")}</span>
            <span class="switch" class:on={foliageSettings.shadowsEnabled} aria-hidden="true">
              <span class="thumb"></span>
            </span>
          </button>

          <div class="slider-group">
            <label class="slider-row">
              <span class="slider-head">
                <span class="option-label">{t("foliage.minZoom.label")}</span>
                <span class="slider-value">{foliageSettings.minZoom.toFixed(1)}</span>
              </span>
              <input
                type="range"
                class="slider-input"
                min={5.0}
                max={9.5}
                step={0.5}
                value={foliageSettings.minZoom}
                oninput={(e) => handleRangeInput("minZoom", e)}
              />
            </label>

            <label class="slider-row">
              <span class="slider-head">
                <span class="option-label">{t("foliage.nearMeshEnterPx.label")}</span>
                <span class="slider-value">{Math.round(foliageSettings.nearMeshEnterPx)}</span>
              </span>
              <input
                type="range"
                class="slider-input"
                min={48}
                max={260}
                step={8}
                value={foliageSettings.nearMeshEnterPx}
                oninput={(e) => handleRangeInput("nearMeshEnterPx", e)}
              />
            </label>

            <label class="slider-row">
              <span class="slider-head">
                <span class="option-label">{t("foliage.farFadeEndPx.label")}</span>
                <span class="slider-value">{Math.round(foliageSettings.farFadeEndPx)}</span>
              </span>
              <input
                type="range"
                class="slider-input"
                min={1}
                max={12}
                step={1}
                value={foliageSettings.farFadeEndPx}
                oninput={(e) => handleRangeInput("farFadeEndPx", e)}
              />
            </label>

            <label class="slider-row">
              <span class="slider-head">
                <span class="option-label">{t("foliage.parallax.label")}</span>
                <span class="slider-value">{foliageSettings.parallax.toFixed(1)}</span>
              </span>
              <input
                type="range"
                class="slider-input"
                min={0.0}
                max={1.5}
                step={0.1}
                value={foliageSettings.parallax}
                oninput={(e) => handleRangeInput("parallax", e)}
              />
            </label>

            <label class="slider-row">
              <span class="slider-head">
                <span class="option-label">{t("foliage.alphaClamp.label")}</span>
                <span class="slider-value">{foliageSettings.alphaClamp.toFixed(2)}</span>
              </span>
              <input
                type="range"
                class="slider-input"
                min={0.25}
                max={0.75}
                step={0.05}
                value={foliageSettings.alphaClamp}
                oninput={(e) => handleRangeInput("alphaClamp", e)}
              />
            </label>

            <label class="slider-row">
              <span class="slider-head">
                <span class="option-label">{t("foliage.pageVramBudgetMb.label")}</span>
                <span class="slider-value">{Math.round(foliageSettings.pageVramBudgetMb)}</span>
              </span>
              <input
                type="range"
                class="slider-input"
                min={128}
                max={4096}
                step={128}
                value={foliageSettings.pageVramBudgetMb}
                oninput={(e) => handleRangeInput("pageVramBudgetMb", e)}
              />
            </label>
          </div>

          <div class="options-footer">
            <button
              type="button"
              class="reset-btn"
              aria-label={t("options.reset.aria")}
              onclick={onResetOptions}
            >
              {t("options.reset")}
            </button>
          </div>

          <div class="options-header section-gap">{t("dev.title")}</div>
          <div class="dev-toggles">
            <button
              type="button"
              class="option-row"
              role="menuitemcheckbox"
              aria-checked={chunkDebugVisible}
              aria-label={t("chunkDebug.aria")}
              onclick={onToggleChunkDebug}
            >
              <span class="option-label">{t("chunkDebug.toggle")}</span>
              <span class="switch" class:on={chunkDebugVisible} aria-hidden="true">
                <span class="thumb"></span>
              </span>
            </button>
          </div>
          <div class="dev-links">
            {#each devEntries as entry (entry.id)}
              <a class="option-row dev-link" href={entry.url} target="_blank" rel="noreferrer">
                <span class="option-label">{t(entry.labelKey)}</span>
                <span class="dev-port">{entry.port}</span>
              </a>
            {/each}
          </div>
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
    min-width: 268px;
    max-height: min(76vh, 620px);
    overflow-y: auto;
    scroll-behavior: smooth;
    padding: 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    border-radius: var(--radius);
    background: rgb(14 20 28 / 0.97);
    border: 1px solid var(--gold-border);
    backdrop-filter: blur(10px);
    box-shadow:
      0 10px 28px rgb(0 0 0 / 0.55),
      inset 0 1px 0 rgb(255 227 155 / 0.08);
  }

  .options-header {
    padding: 4px 8px 5px;
    margin-bottom: 2px;
    border-bottom: 1px solid rgb(212 168 67 / 0.25);
    color: #f6d580;
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .section-gap {
    margin-top: 8px;
  }

  .slider-group {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 6px 8px 4px;
    margin-top: 2px;
    border-top: 1px solid rgb(255 255 255 / 0.08);
  }

  .slider-row {
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 0.8rem;
    color: var(--text);
  }

  .slider-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }

  .slider-value {
    color: #f6d580;
    font-family: ui-monospace, monospace;
    font-size: 0.76rem;
    font-variant-numeric: tabular-nums;
  }

  .slider-input {
    width: 100%;
    margin: 0;
    accent-color: var(--gold);
    cursor: pointer;
    height: 16px;
  }

  .options-footer {
    display: flex;
    justify-content: flex-end;
    padding: 6px 8px 2px;
    margin-top: 4px;
    border-top: 1px solid rgb(255 255 255 / 0.08);
  }

  .reset-btn {
    font: inherit;
    font-size: 0.78rem;
    color: var(--text-muted);
    background: rgb(255 255 255 / 0.06);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) - 2px);
    padding: 4px 10px;
    cursor: pointer;
    width: 100%;
    text-align: center;
  }

  .reset-btn:hover {
    color: #fff6dc;
    background: var(--gold-soft);
    border-color: var(--gold);
  }

  .reset-btn:focus-visible {
    outline: 2px solid var(--gold);
    outline-offset: 1px;
  }

  .dev-links {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .dev-toggles {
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
    padding: 5px 8px;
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
