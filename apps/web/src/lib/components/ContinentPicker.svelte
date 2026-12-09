<script lang="ts">
  import { Button } from "$lib/components/ui/button/index.js";
  import { Skeleton } from "$lib/components/ui/skeleton/index.js";
  import { mapNameKey, t } from "$lib/i18n/i18n.svelte";
  import { cn } from "$lib/utils.js";
  import type { ViewKey } from "$lib/world-view";

  let {
    views,
    selected,
    loading,
    onSelect,
  }: {
    /** Keys in display order: continents from west to east with `"world"` in the middle. */
    views: readonly ViewKey[];
    /** The selected view. */
    selected: ViewKey;
    /** `true` while the maps load. A skeleton is shown instead of the picker. */
    loading: boolean;
    /** Called with the key the person picked. */
    onSelect: (key: ViewKey) => void;
  } = $props();

  /**
   * Translated label of a view.
   *
   * @param key - `"world"` or a map id.
   * @returns The name to show.
   */
  function labelOf(key: ViewKey): string {
    if (key === "world") {
      return t("view.world");
    }
    const nameKey = mapNameKey(key);
    return nameKey ? t(nameKey) : t("map.unnamed", { id: key });
  }
</script>

{#if loading}
  <Skeleton class="h-8 w-72 rounded-md" />
{:else}
  <div
    role="group"
    aria-label={t("view.picker")}
    class="flex flex-wrap items-center justify-center gap-0.5 rounded-lg border border-border bg-secondary p-0.5"
  >
    {#each views as key (key)}
      <Button
        variant="ghost"
        size="sm"
        aria-pressed={selected === key}
        data-state={selected === key ? "on" : "off"}
        class={cn("text-muted-foreground", selected === key && "bg-accent text-foreground")}
        onclick={() => onSelect(key)}
      >
        {labelOf(key)}
      </Button>
    {/each}
  </div>
{/if}
