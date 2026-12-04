<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import type { BuildingsLoadProgress } from "../map/buildings-layer";

  const COMPLETION_HOLD_MS = 600;
  const BYTES_PER_MIB = 1024 * 1024;

  let {
    progress = null,
  }: {
    progress?: BuildingsLoadProgress | null;
  } = $props();

  let visible = $state(false);

  const percent = $derived(
    progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : 0,
  );
  const megabytes = $derived(progress ? (progress.bytesLoaded / BYTES_PER_MIB).toFixed(1) : "0.0");

  $effect(() => {
    if (!progress || progress.total <= 0) {
      visible = false;
      return;
    }
    visible = true;
    if (!progress.done) {
      return;
    }
    const timer = window.setTimeout(() => {
      visible = false;
    }, COMPLETION_HOLD_MS);
    return () => window.clearTimeout(timer);
  });
</script>

{#if visible && progress !== null}
  <div
    class="buildings-loader"
    class:done={progress.done}
    role="status"
    aria-live="polite"
    aria-label={t("buildings.progress.aria")}
  >
    <div class="meta">
      <span class="label-group">
        <span class="crest" aria-hidden="true"></span>
        <span class="label">{progress.done ? t("buildings.loaded") : t("buildings.loading")}</span>
      </span>
      <span class="stats">
        {t("buildings.progress.stats", {
          loaded: progress.loaded,
          total: progress.total,
          pct: percent,
          mb: megabytes,
        })}
      </span>
    </div>
    <div
      class="track"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={progress.total}
      aria-valuenow={progress.loaded}
    >
      <div class="fill" style:width={`${percent}%`}></div>
    </div>
  </div>
{/if}

<style>
  .buildings-loader {
    position: absolute;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    z-index: 3;
    pointer-events: none;
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 260px;
    max-width: min(400px, calc(100vw - 180px));
    padding: 7px 14px 8px;
    border-radius: 10px;
    background: var(--surface-glass);
    border: 1px solid rgb(212 169 78 / 0.44);
    box-shadow:
      0 6px 22px rgb(0 0 0 / 0.48),
      inset 0 1px 0 rgb(255 227 155 / 0.08);
    backdrop-filter: blur(8px);
    color: var(--text);
    font-size: 0.76rem;
    line-height: 1.25;
  }

  .buildings-loader.done {
    border-color: rgb(232 194 102 / 0.65);
  }

  .meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    white-space: nowrap;
  }

  .label-group {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .crest {
    width: 7px;
    height: 7px;
    flex-shrink: 0;
    transform: rotate(45deg);
    background: #f2c45a;
    box-shadow: 0 0 8px rgb(242 196 90 / 0.75);
    animation: crest-pulse 1.5s ease-in-out infinite;
  }

  .buildings-loader.done .crest {
    background: #8ce99a;
    box-shadow: 0 0 8px rgb(140 233 154 / 0.7);
    animation: none;
  }

  .label {
    font-weight: 500;
    color: var(--text);
  }

  .stats {
    font-family: ui-monospace, monospace;
    font-variant-numeric: tabular-nums;
    color: #f6d580;
  }

  .buildings-loader.done .stats {
    color: #b2f2bb;
  }

  .track {
    position: relative;
    height: 4px;
    width: 100%;
    border-radius: 999px;
    background: rgb(255 255 255 / 0.09);
    overflow: hidden;
  }

  .fill {
    position: relative;
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #9d6d1f 0%, #e4b54c 52%, #ffeaad 100%);
    box-shadow: 0 0 8px rgb(242 196 90 / 0.55);
    transition: width 140ms ease-out;
    overflow: hidden;
  }

  .fill::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(
      90deg,
      transparent 0%,
      rgb(255 250 220 / 0.55) 50%,
      transparent 100%
    );
    transform: translateX(-100%);
    animation: gold-shimmer 1.6s ease-in-out infinite;
  }

  .buildings-loader.done .fill::after {
    animation: none;
    opacity: 0;
  }

  @keyframes gold-shimmer {
    0% {
      transform: translateX(-100%);
    }
    100% {
      transform: translateX(100%);
    }
  }

  @keyframes crest-pulse {
    0%,
    100% {
      opacity: 0.65;
      transform: rotate(45deg) scale(0.92);
    }
    50% {
      opacity: 1;
      transform: rotate(45deg) scale(1.1);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .crest,
    .fill::after {
      animation: none;
    }

    .fill {
      transition: none;
    }
  }
</style>
