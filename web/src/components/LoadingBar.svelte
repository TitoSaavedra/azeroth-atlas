<script lang="ts">
  import type { Readable } from "svelte/store";
  import { t } from "../i18n/i18n.svelte";
  import type { LoadTrackerState } from "../state/load-tracker.svelte";

  interface Props {
    tracker: Readable<LoadTrackerState>;
  }

  let { tracker }: Props = $props();

  const percent = $derived(Math.round(Math.min(1, Math.max(0, $tracker.progress)) * 100));
  const label = $derived(
    $tracker.activeLabelKey !== null ? t($tracker.activeLabelKey as Parameters<typeof t>[0]) : "",
  );
</script>

<div
  class="loading-bar-root"
  class:visible={$tracker.visible}
  role="progressbar"
  aria-label={label || t("loading.map")}
  aria-valuemin={0}
  aria-valuemax={100}
  aria-valuenow={percent}
  aria-hidden={!$tracker.visible}
>
  <div class="loading-bar-track">
    <div class="loading-bar-fill" style:width={`${percent}%`}></div>
  </div>
  {#if $tracker.visible && label}
    <div class="loading-bar-pill">{label}</div>
  {/if}
</div>

<style>
  .loading-bar-root {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    z-index: 50;
    pointer-events: none;
    opacity: 0;
    transition: opacity 220ms ease;
  }

  .loading-bar-root.visible {
    opacity: 1;
  }

  .loading-bar-track {
    width: 100%;
    height: 3px;
    background: rgba(15, 23, 42, 0.25);
    overflow: hidden;
  }

  .loading-bar-fill {
    height: 100%;
    background: linear-gradient(90deg, #38bdf8 0%, #60a5fa 60%, #f59e0b 100%);
    transition: width 160ms ease-out;
    will-change: width;
  }

  .loading-bar-pill {
    position: absolute;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    padding: 3px 10px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.78);
    color: #e2e8f0;
    font-size: 11px;
    font-weight: 500;
    letter-spacing: 0.01em;
    backdrop-filter: blur(6px);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
    white-space: nowrap;
  }

  @media (prefers-reduced-motion: reduce) {
    .loading-bar-root,
    .loading-bar-fill {
      transition: none;
    }
  }
</style>
