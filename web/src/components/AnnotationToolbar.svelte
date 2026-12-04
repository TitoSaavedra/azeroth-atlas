<script lang="ts">
  import type { AnnotationStatusFilter } from "../api/annotations";
  import { t, type MessageKey } from "../i18n/i18n.svelte";
  import type { AnnotationToolType } from "../map/annotation-geometry";

  let {
    activeTool,
    visible,
    filter,
    count,
    loading = false,
    onSelectTool,
    onCancelTool,
    onToggleVisible,
    onChangeFilter,
  }: {
    activeTool: AnnotationToolType | null;
    visible: boolean;
    filter: AnnotationStatusFilter;
    count: number;
    loading?: boolean;
    onSelectTool: (tool: AnnotationToolType) => void;
    onCancelTool: () => void;
    onToggleVisible: () => void;
    onChangeFilter: (filter: AnnotationStatusFilter) => void;
  } = $props();

  const tools: ReadonlyArray<{ id: AnnotationToolType; labelKey: MessageKey }> = [
    { id: "pin", labelKey: "annotations.tool.pin" },
    { id: "rect", labelKey: "annotations.tool.rect" },
    { id: "polygon", labelKey: "annotations.tool.polygon" },
    { id: "arrow", labelKey: "annotations.tool.arrow" },
  ];

  const filters: ReadonlyArray<{ id: AnnotationStatusFilter; labelKey: MessageKey }> = [
    { id: "open", labelKey: "annotations.filter.open" },
    { id: "resolved", labelKey: "annotations.filter.resolved" },
    { id: "all", labelKey: "annotations.filter.all" },
  ];

  const hintKey = $derived.by((): MessageKey | null => {
    if (!activeTool) {
      return null;
    }
    return `annotations.hint.${activeTool}`;
  });
</script>

<div class="toolbar-wrap" role="region" aria-label={t("annotations.toolbar.aria")}>
  <div class="toolbar">
    <div class="group tools" role="group" aria-label={t("annotations.toolbar.aria")}>
      {#each tools as tool (tool.id)}
        <button
          type="button"
          class="tool-btn"
          class:active={activeTool === tool.id}
          aria-pressed={activeTool === tool.id}
          onclick={() => (activeTool === tool.id ? onCancelTool() : onSelectTool(tool.id))}
        >
          {#if tool.id === "pin"}
            <span class="glyph" aria-hidden="true">◉</span>
          {:else if tool.id === "rect"}
            <span class="glyph" aria-hidden="true">▭</span>
          {:else if tool.id === "polygon"}
            <span class="glyph" aria-hidden="true">⬠</span>
          {:else}
            <span class="glyph" aria-hidden="true">↗</span>
          {/if}
          <span>{t(tool.labelKey)}</span>
        </button>
      {/each}

      {#if activeTool !== null}
        <button type="button" class="cancel-btn" onclick={onCancelTool}>
          {t("annotations.tool.cancel")}
        </button>
      {/if}
    </div>

    <span class="divider" aria-hidden="true"></span>

    <button
      type="button"
      class="vis-btn"
      class:active={visible}
      aria-pressed={visible}
      aria-label={t("annotations.visibility.aria")}
      onclick={onToggleVisible}
    >
      {visible ? t("annotations.visibility.hide") : t("annotations.visibility.show")}
    </button>

    <div class="group filters" role="group" aria-label={t("annotations.filter.aria")}>
      {#each filters as item (item.id)}
        <button
          type="button"
          class="filter-btn"
          class:active={filter === item.id}
          aria-pressed={filter === item.id}
          onclick={() => onChangeFilter(item.id)}
        >
          <span>{t(item.labelKey)}</span>
          {#if filter === item.id}
            <span class="badge">{loading ? "…" : count}</span>
          {/if}
        </button>
      {/each}
    </div>
  </div>

  {#if hintKey !== null}
    <div class="hint" role="status">{t(hintKey)}</div>
  {/if}
</div>

<style>
  .toolbar-wrap {
    --gold: #d4a843;
    --gold-soft: rgb(212 168 67 / 0.2);
    --gold-border: rgb(212 168 67 / 0.55);

    position: absolute;
    top: 12px;
    left: 12px;
    z-index: 10;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    max-width: calc(100% - 72px);
    pointer-events: none;
  }

  .toolbar {
    pointer-events: auto;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border-radius: var(--radius);
    background: var(--surface-glass);
    border: 1px solid var(--gold-border);
    backdrop-filter: blur(10px);
    box-shadow: 0 8px 24px rgb(0 0 0 / 0.45);
  }

  .group {
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }

  .divider {
    width: 1px;
    height: 20px;
    background: var(--border);
  }

  button {
    font: inherit;
    font-size: 0.8rem;
    line-height: 1.2;
    color: var(--text-muted);
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: calc(var(--radius) - 2px);
    padding: 5px 9px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }

  button:hover {
    color: var(--text);
    border-color: var(--gold-border);
  }

  button:focus-visible {
    outline: 2px solid var(--gold);
    outline-offset: 2px;
  }

  .tool-btn.active {
    color: #fff6dc;
    background: var(--gold-soft);
    border-color: var(--gold);
  }

  .cancel-btn {
    color: var(--danger);
    border-color: rgb(255 138 128 / 0.45);
  }

  .vis-btn.active {
    color: var(--text);
    background: var(--accent-soft);
    border-color: var(--accent);
  }

  .filter-btn.active {
    color: #fff6dc;
    background: var(--gold-soft);
    border-color: var(--gold);
  }

  .glyph {
    color: var(--gold);
    font-size: 0.85rem;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 16px;
    padding: 0 5px;
    border-radius: 999px;
    background: rgb(212 168 67 / 0.28);
    color: #fff6dc;
    font-size: 0.72rem;
    font-variant-numeric: tabular-nums;
  }

  .hint {
    pointer-events: none;
    padding: 4px 10px;
    border-radius: var(--radius);
    background: var(--surface-glass);
    border: 1px solid var(--gold-border);
    color: #ffe9b3;
    font-size: 0.78rem;
    backdrop-filter: blur(8px);
  }
</style>
