<script lang="ts">
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { toCounterAttributes } from "$lib/engine-bridge";
  import { t } from "$lib/i18n/i18n.svelte";
  import { cn } from "$lib/utils.js";

  let { fps, counters = {} }: { fps: number | null; counters?: Readonly<Record<string, number>> } = $props();

  /**
   * Colour class of the FPS value: green at 55 and above, amber at 30 and above, red below.
   *
   * @param value - Frames per second, or `null` before the first sample.
   * @returns The text colour class.
   */
  function toneClass(value: number | null): string {
    if (value === null) {
      return "text-muted-foreground";
    }
    if (value >= 55) {
      return "text-good";
    }
    if (value >= 30) {
      return "text-warn";
    }
    return "text-destructive";
  }
</script>

<!-- Read from the engine statistics every second. No frame callback of the UI is used (spec A4). -->
<div
  class="pointer-events-none absolute bottom-3 left-3 z-10"
  role="status"
  aria-live="off"
  aria-label={t("map.fps.aria")}
  {...toCounterAttributes(counters)}
>
  <Badge variant="outline" class="tabular bg-surface-glass px-2.5 py-1 font-mono text-sm backdrop-blur-sm">
    <span class={cn("font-semibold", toneClass(fps))}>{fps === null ? "--" : Math.round(fps)}</span>
    <span class="text-muted-foreground">{t("fps.unit")}</span>
  </Badge>
</div>
