<script lang="ts">
  import { onMount } from "svelte";
  import type { Readable } from "svelte/store";
  import { t } from "../i18n/i18n.svelte";
  import type { LoadTrackerState } from "../state/load-tracker.svelte";

  interface Props {
    tracker: Readable<LoadTrackerState>;
  }

  let { tracker }: Props = $props();

  let seenActive = $state(false);
  let initialDismissed = $state(false);

  onMount(() => {
    const fastTimer = window.setTimeout(() => {
      if (!seenActive) {
        initialDismissed = true;
      }
    }, 700);
    const maxTimer = window.setTimeout(() => {
      initialDismissed = true;
    }, 2500);
    return () => {
      window.clearTimeout(fastTimer);
      window.clearTimeout(maxTimer);
    };
  });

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
  const showBottomPill = $derived(initialDismissed && $tracker.visible);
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
        <div
          class="wow-progress-fill"
          class:indeterminate={percent === 0}
          style:width={percent === 0 ? "35%" : `${percent}%`}
        ></div>
      </div>
      <div class="wow-progress-meta">
        <span>{label}</span>
        {#if percent > 0}
          <span>{percent}%</span>
        {/if}
      </div>
    </div>
  </div>

  {#if showBottomPill}
    <div class="loading-bottom-pill" role="status" aria-live="polite">
      <span class="loading-dot"></span>
      <span>{label}</span>
      <span class="loading-pct">{percent}%</span>
    </div>
  {/if}
</div>

<style>
  .loading-bar-root {
    position: fixed;
    inset: 0;
    z-index: 50;
    pointer-events: none;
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
    letter-spacing: 0.24em;
    word-spacing: 0.28em;
    line-height: 1.2;
    text-align: center;
    color: #f5c542;
    text-shadow:
      0 2px 0 #5c3b09,
      0 4px 14px rgba(0, 0, 0, 0.92),
      0 0 24px rgba(245, 197, 66, 0.25);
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

  .wow-progress-fill.indeterminate {
    animation: wow-slide 1.1s ease-in-out infinite alternate;
  }

  @keyframes wow-slide {
    from {
      transform: translateX(0%);
    }
    to {
      transform: translateX(185%);
    }
  }

  .wow-progress-meta {
    width: 100%;
    display: flex;
    justify-content: space-between;
    font-size: 0.85rem;
    letter-spacing: 0.04em;
    color: #d6c59a;
  }

  .loading-bottom-pill {
    position: fixed;
    left: 50%;
    bottom: 16px;
    transform: translateX(-50%);
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px;
    border-radius: 999px;
    background: rgba(9, 13, 22, 0.88);
    border: 1px solid rgba(138, 100, 33, 0.7);
    color: #e8dcc0;
    font-size: 0.8rem;
    letter-spacing: 0.02em;
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
  }

  .loading-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #f5c542;
    animation: pulse-dot 1s ease-in-out infinite;
  }

  .loading-pct {
    color: #f5c542;
    font-variant-numeric: tabular-nums;
  }

  @keyframes pulse-dot {
    0%,
    100% {
      opacity: 0.4;
    }
    50% {
      opacity: 1;
    }
  }
</style>
