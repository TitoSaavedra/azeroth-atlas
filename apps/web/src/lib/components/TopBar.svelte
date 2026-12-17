<script lang="ts">
  import Route from "@lucide/svelte/icons/route";
  import Search from "@lucide/svelte/icons/search";
  import Settings from "@lucide/svelte/icons/settings";
  import { Button } from "$lib/components/ui/button/index.js";
  import { Toggle } from "$lib/components/ui/toggle/index.js";
  import * as Tooltip from "$lib/components/ui/tooltip/index.js";
  import { t } from "$lib/i18n/i18n.svelte";
  import type { ViewKey } from "$lib/world-view";
  import ContinentPicker from "./ContinentPicker.svelte";
  import LanguageSwitch from "./LanguageSwitch.svelte";

  let {
    views,
    selected,
    loading,
    tilted = $bindable(false),
    onSelect,
    onOpenRoute,
    onOpenSearch,
    onOpenOptions,
  }: {
    /** Picker keys in display order. */
    views: readonly ViewKey[];
    /** The selected view. */
    selected: ViewKey;
    /** `true` while the maps load. */
    loading: boolean;
    /** `true` for the 2.5D view (pitch 52 degrees), `false` for 2D. */
    tilted?: boolean;
    /** Called when the person picks a view. */
    onSelect: (key: ViewKey) => void;
    /** Called when the person opens the route planner panel. */
    onOpenRoute: () => void;
    /** Called when the person opens the search dialog. */
    onOpenSearch: () => void;
    /** Called when the person opens the options panel. */
    onOpenOptions: () => void;
  } = $props();
</script>

<header class="flex min-h-12 flex-wrap items-center gap-3 border-b border-border bg-card px-3 py-1.5">
  <div class="flex min-w-0 items-center">
    <span class="truncate text-sm font-semibold tracking-wide text-gold">{t("app.title")}</span>
  </div>

  <div class="flex min-w-0 flex-1 justify-center">
    <ContinentPicker {views} {selected} {loading} {onSelect} />
  </div>

  <div class="flex items-center gap-1">
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="sm" aria-label={t("route.open.aria")} onclick={onOpenRoute}>
            <Route aria-hidden="true" />
            <span>{t("route.open")}</span>
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content>{t("route.open.aria")}</Tooltip.Content>
    </Tooltip.Root>

    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="sm" aria-label={t("search.aria")} onclick={onOpenSearch}>
            <Search aria-hidden="true" />
            <span>{t("search.toggle")}</span>
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content>{t("search.aria")}</Tooltip.Content>
    </Tooltip.Root>

    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Toggle {...props} bind:pressed={tilted} size="sm" variant="outline" aria-label={t("viewMode.aria")}>
            {t("viewMode.toggle")}
          </Toggle>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content>{t("viewMode.aria")}</Tooltip.Content>
    </Tooltip.Root>

    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button {...props} variant="ghost" size="sm" aria-label={t("options.aria")} onclick={onOpenOptions}>
            <Settings aria-hidden="true" />
            <span>{t("options.toggle")}</span>
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content>{t("options.aria")}</Tooltip.Content>
    </Tooltip.Root>

    <LanguageSwitch />
  </div>
</header>
