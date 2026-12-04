<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import { computeFps, FPS_SAMPLE_WINDOW_MS, fpsTone } from "./fps";

  let fps: number | null = $state(null);
  const tone = $derived(fps === null ? null : fpsTone(fps));

  $effect(() => {
    let rafId: number | null = null;
    let frames = 0;
    let windowStartMs: number | null = null;

    function tick(nowMs: number): void {
      if (document.hidden) {
        rafId = null;
        return;
      }
      if (windowStartMs === null) {
        windowStartMs = nowMs;
        frames = 0;
      } else {
        frames += 1;
      }

      const elapsedMs = nowMs - windowStartMs;
      if (elapsedMs >= FPS_SAMPLE_WINDOW_MS) {
        const measured = computeFps(frames, elapsedMs);
        if (measured !== null) {
          fps = measured;
        }
        frames = 0;
        windowStartMs = nowMs;
      }

      rafId = requestAnimationFrame(tick);
    }

    function start(): void {
      if (document.hidden || rafId !== null) {
        return;
      }
      frames = 0;
      windowStartMs = null;
      rafId = requestAnimationFrame(tick);
    }

    function stop(): void {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      frames = 0;
      windowStartMs = null;
    }

    function handleVisibilityChange(): void {
      if (document.hidden) {
        stop();
      } else {
        start();
      }
    }

    document.addEventListener("visibilitychange", handleVisibilityChange);
    if (!document.hidden) {
      start();
    }

    return () => {
      stop();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  });
</script>

<div
  class="fps-badge"
  class:good={tone === "good"}
  class:warn={tone === "warn"}
  class:low={tone === "low"}
  role="status"
  aria-live="off"
  aria-label={t("map.fps.aria")}
>
  <span class="value">{fps ?? "--"}</span>
  <span class="unit">FPS</span>
</div>

<style>
  .fps-badge {
    position: absolute;
    right: 12px;
    bottom: 12px;
    z-index: 3;
    pointer-events: none;
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
    padding: 5px 10px;
    border-radius: var(--radius);
    background: var(--surface-glass);
    border: 1px solid var(--border);
    backdrop-filter: blur(8px);
    color: var(--text);
    font-family: ui-monospace, monospace;
    font-size: 0.78rem;
    font-variant-numeric: tabular-nums;
    line-height: 1.3;
  }

  .fps-badge.good .value {
    color: #8ce99a;
  }

  .fps-badge.warn .value {
    color: #f5b942;
  }

  .fps-badge.low .value {
    color: var(--danger);
  }

  .unit {
    color: var(--text-muted);
  }
</style>
