<script lang="ts">
  import type { MessageKey } from "../i18n/i18n.svelte";
  import { t } from "../i18n/i18n.svelte";
  import {
    CHUNK_DEBUG_COLORS,
    CHUNK_DEBUG_PAGE_STATES,
    CHUNK_DEBUG_STATES,
    type ChunkDebugCounts,
    type ChunkDebugPageState,
    type ChunkDebugState,
  } from "../map/chunk-debug";

  let {
    counts,
    raised = false,
  }: {
    /** Counters from the map, refreshed while the loading-chunks overlay is on. */
    counts: ChunkDebugCounts;
    /** True to sit above the grid cursor readout, which shares the bottom-left corner. */
    raised?: boolean;
  } = $props();

  /** i18n key of each chunk and page state label. */
  const STATE_KEYS: Record<ChunkDebugPageState, MessageKey> = {
    queued: "chunkDebug.state.queued",
    fetching: "chunkDebug.state.fetching",
    uploading: "chunkDebug.state.uploading",
    ready: "chunkDebug.state.ready",
    visible: "chunkDebug.state.visible",
    error: "chunkDebug.state.error",
    evicted: "chunkDebug.state.evicted",
    idle: "chunkDebug.state.idle",
  };

  /**
   * The states of a count record that are not zero, in display order.
   *
   * @param record - Counts keyed by state.
   * @param order - States in display order.
   * @returns The non-zero states with their counts.
   */
  function nonZero<S extends ChunkDebugPageState>(
    record: Record<S, number>,
    order: readonly S[],
  ): Array<{ state: S; count: number }> {
    return order.filter((state) => record[state] > 0).map((state) => ({ state, count: record[state] }));
  }

  const buildingRows = $derived(nonZero<ChunkDebugState>(counts.buildings, CHUNK_DEBUG_STATES));
  const tileRows = $derived(nonZero<ChunkDebugState>(counts.foliageTiles, CHUNK_DEBUG_STATES));
  const pageRows = $derived(nonZero<ChunkDebugPageState>(counts.foliagePages, CHUNK_DEBUG_PAGE_STATES));
  const vramMb = $derived(Math.round(counts.vramBytes / (1024 * 1024)));
  const budgetMb = $derived(Math.round(counts.vramBudgetBytes / (1024 * 1024)));
</script>

<div
  class="chunk-debug-panel"
  class:raised
  role="status"
  aria-live="off"
  aria-label={t("chunkDebug.panel.aria")}
>
  <div class="title">{t("chunkDebug.title")}</div>

  <div class="line">
    <span class="label">{t("chunkDebug.buildings")}</span>
    <span class="states">
      {#each buildingRows as row (row.state)}
        <span class="chip"><i style:background={CHUNK_DEBUG_COLORS[row.state]}></i>{t(STATE_KEYS[row.state])} {row.count}</span>
      {:else}
        <span class="none">0</span>
      {/each}
    </span>
  </div>

  <div class="line">
    <span class="label">{t("chunkDebug.foliageTiles")}</span>
    <span class="states">
      {#each tileRows as row (row.state)}
        <span class="chip"><i style:background={CHUNK_DEBUG_COLORS[row.state]}></i>{t(STATE_KEYS[row.state])} {row.count}</span>
      {:else}
        <span class="none">0</span>
      {/each}
    </span>
  </div>

  <div class="line">
    <span class="label">{t("chunkDebug.foliagePages")}</span>
    <span class="states">
      {#each pageRows as row (row.state)}
        <span class="chip"><i style:background={row.state === "idle" ? "transparent" : CHUNK_DEBUG_COLORS[row.state]}></i>{t(STATE_KEYS[row.state])} {row.count}</span>
      {:else}
        <span class="none">0</span>
      {/each}
    </span>
  </div>

  <div class="line">
    <span class="label">{t("chunkDebug.vram")}</span>
    <span class="value">{vramMb} / {budgetMb} MB</span>
  </div>

  <div class="line">
    <span class="label">{t("chunkDebug.requests")}</span>
    <span class="value">{counts.requestsInFlight}</span>
  </div>
</div>

<style>
  .chunk-debug-panel {
    position: absolute;
    left: 12px;
    bottom: 12px;
    z-index: 3;
    pointer-events: none;
    display: flex;
    flex-direction: column;
    gap: 3px;
    max-width: min(440px, calc(100% - 24px));
    padding: 6px 10px;
    border-radius: var(--radius);
    background: var(--surface-glass);
    border: 1px solid var(--border);
    backdrop-filter: blur(8px);
    color: var(--text);
    font-family: ui-monospace, monospace;
    font-size: 0.72rem;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
  }

  .chunk-debug-panel.raised {
    bottom: 48px;
  }

  .title {
    color: #f6d580;
    font-size: 0.68rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }

  .line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    flex-wrap: wrap;
  }

  .label {
    min-width: 7.5em;
    color: var(--text-muted);
  }

  .states {
    display: inline-flex;
    flex-wrap: wrap;
    gap: 2px 10px;
  }

  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
  }

  .chip i {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 2px;
    border: 1px solid rgb(255 255 255 / 0.35);
  }

  .none,
  .value {
    color: var(--text);
  }
</style>
