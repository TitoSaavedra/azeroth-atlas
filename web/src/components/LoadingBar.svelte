<script lang="ts">
  import type { Readable } from "svelte/store";
  import { t } from "../i18n/i18n.svelte";
  import type { LoadTrackerState } from "../state/load-tracker.svelte";

  interface Props {
    tracker: Readable<LoadTrackerState>;
  }

  let { tracker }: Props = $props();

  let seenActive = $state(false);
  let initialDismissed = $state(false);

  $effect(() => {
    if ($tracker.visible) {
      seenActive = true;
    } else if (seenActive || $tracker.progress >= 1) {
      initialDismissed = true;
    }
  });

  const percent = $derived(Math.round(Math.min(1, Math.max(0, $tracker.progress)) * 100));
  const label = $derived(
    $tracker.activeLabelKey !== null ? t($tracker.activeLabelKey as Parameters<typeof t>[0]) : t("loading.map"),
  );
  const showSplash = $derived(!initialDismissed);
</script>

<div
  class="loading-bar-root"
  class:visible={$tracker.visible}
  role="progressbar"
  aria-label={label}
  aria-valuemin={0}
  aria-valuemax={100}
  aria-valuenow={percent}
  aria-hidden={!$tracker.visible && !showSplash}
>
  <div class="wow-splash" class:hidden={!showSplash}>
    <div class="wow-splash-inner">
      <h1 class="wow-title">AZEROTH ATLAS</h1>
      <div class="wow-progress-frame">
        <div class="wow-progress-fill" style:width={`${percent}%`}></div>
      </div>
      <div class="wow-progress-meta">
        <span>{label}</span>
        <span>{percent}%</span>
      </div>
    </div>
  </div>

  <div class="loading-bar-track">
    <div class="loading-bar-fill" style:width={`${percent}%`}></div>
  </div>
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

  .wow-splash {
    position: fixed;
    inset: 0;
    z-index: 60;
    display: grid;
    place-items: center;
    background: radial-gradient(circle at 50% 42%, #162238 0%, #090d16 70%, #05070c 100%);
    opacity: 1;
    transition: opacity 380ms ease;
    pointer-events: auto;
  }

  .wow-splash.hidden {
    opacity: 0;
    pointer-events: none;
  }

  .wow-splash-inner {
    width: min(460px, 86vw);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
  }

  .wow-title {
    margin: 0;
    font-family: "Cinzel", "Palatino Linotype", "Book Antiqua", Georgia, serif;
    font-size: clamp(2rem, 5vw, 3.25rem);
    font-weight: 800;
    letter-spacing: 0.14em;
    text-align: center;
    background: linear-gradient(180deg, #fff3b0 0%, #f5c542 48%, #b67a16 100%);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 3px 6px rgba(0, 0, 0, 0.9));
  }

  .wow-progress-frame {
    width: 100%;
    height: 12px;
    padding: 2px;
    border-radius: 999px;
    background: #0b0f19;
    border: 1px solid #8a6421;
    box-shadow: 0 0 14px rgba(245, 197, 66, 0.2), inset 0 1px 3px rgba(0, 0, 0, 0.9);
    overflow: hidden;
  }

  .wow-progress-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #a66c12 0%, #f5c542 55%, #fff1a8 100%);
    transition: width 160ms ease-out;
  }

  .wow-progress-meta {
    width: 100%;
    display: flex;
    justify-content: space-between;
    font-size: 0.85rem;
    letter-spacing: 0.04em;
    color: #d6c59a;
  }

  .loading-bar-track {
    width: 100%;
    height: 3px;
    background: rgba(15, 23, 42, 0.25);
    overflow: hidden;
  }

  .loading-bar-fill {
    height: 100%;
    background: linear-gradient(90deg, #f59e0b, #fbbf24);
    transition: width 160ms ease-out;
  }
</style>
