<script lang="ts">
  import { t } from "$lib/i18n/i18n.svelte";

  let { visible }: { visible: boolean } = $props();
</script>

<!-- Bottom loading pill, shown after the splash while map data is still arriving. -->
{#if visible}
  <div
    class="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 animate-fade-in"
    role="status"
    aria-live="polite"
  >
    <div
      class="flex items-center gap-2 rounded-full border border-gold/60 bg-surface-glass px-3.5 py-1.5 text-sm shadow-pill"
    >
      <span class="size-2 rounded-full bg-gold animate-pulse-dot" aria-hidden="true"></span>
      <span>{t("loading.map")}</span>
    </div>
  </div>
{/if}
