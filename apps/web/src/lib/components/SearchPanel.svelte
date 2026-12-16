<script lang="ts">
  import Search from "@lucide/svelte/icons/search";
  import { isAbortError, type LayerName, type SearchResultDto } from "@wowmap/api-client";
  import { searchWorld } from "$lib/api";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Dialog from "$lib/components/ui/dialog/index.js";
  import { i18n, t, type MessageKey } from "$lib/i18n/i18n.svelte";
  import { log } from "$lib/log";
  import type { SearchPanelProps } from "./search-panel-props";

  /** Debounce delay in milliseconds before dispatching a search query. */
  const SEARCH_DEBOUNCE_MS = 180;

  let {
    open,
    onOpenChange,
    onSelectResult,
    onAddToRoute,
    routeStopsFull = false,
    initialResults = [],
  }: SearchPanelProps = $props();

  let query = $state("");
  let fetchedResults = $state.raw<readonly SearchResultDto[] | null>(null);
  const results = $derived(fetchedResults ?? initialResults);
  let loading = $state(false);
  let errorText = $state<string | null>(null);
  let activeIndex = $state(0);
  let inputEl = $state<HTMLInputElement | undefined>(undefined);

  /**
   * Map a layer name to its translated label key.
   *
   * @param layer - Layer identifier from the API.
   * @returns Translation key for the layer.
   */
  function layerLabelKey(layer: LayerName): MessageKey {
    return `layer.${layer}`;
  }

  /**
   * Select a result, close the dialog, and notify the parent to fly and inspect it.
   *
   * @param item - Selected search result.
   */
  function choose(item: SearchResultDto): void {
    onOpenChange(false);
    onSelectResult(item);
  }

  /**
   * Handle keyboard navigation inside the search input (`ArrowDown`, `ArrowUp`, `Enter`).
   *
   * @param event - Keyboard event from the input element.
   */
  function onInputKeyDown(event: KeyboardEvent): void {
    if (results.length === 0) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      activeIndex = (activeIndex + 1) % results.length;
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      activeIndex = (activeIndex - 1 + results.length) % results.length;
    } else if (event.key === "Enter") {
      const selected = results[activeIndex];
      if (selected) {
        event.preventDefault();
        choose(selected);
      }
    }
  }

  // Focus the search input whenever the dialog opens.
  $effect(() => {
    if (!open) {
      return;
    }
    queueMicrotask(() => {
      inputEl?.focus();
      inputEl?.select();
    });
  });

  // Debounced, abortable search backed by the session-scoped normalized cache.
  $effect(() => {
    const rawQuery = query.trim();
    const lang = i18n.locale;
    if (!open) {
      return;
    }
    if (rawQuery.length === 0) {
      fetchedResults = [];
      loading = false;
      errorText = null;
      activeIndex = 0;
      return;
    }

    const controller = new AbortController();
    loading = true;
    errorText = null;
    const timer = window.setTimeout(() => {
      searchWorld(rawQuery, lang, 20, controller.signal)
        .then((response) => {
          if (controller.signal.aborted) {
            return;
          }
          fetchedResults = response.results;
          activeIndex = 0;
          loading = false;
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted || isAbortError(error)) {
            return;
          }
          log.warn("search request failed", { err: error });
          fetchedResults = [];
          loading = false;
          errorText = t("search.error");
        });
    }, SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  });
</script>

{#snippet searchBody()}
  <div class="relative flex items-center">
    <Search class="pointer-events-none absolute left-3 size-4 text-muted-foreground" aria-hidden="true" />
    <input
      id="search-world-input"
      name="search"
      bind:this={inputEl}
      bind:value={query}
      type="search"
      class="h-10 w-full rounded-md border border-input bg-background pr-3 pl-9 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring"
      placeholder={t("search.placeholder")}
      aria-label={t("search.placeholder")}
      onkeydown={onInputKeyDown}
    />
  </div>

  <div class="max-h-80 min-h-24 overflow-y-auto rounded-md border border-border/70 bg-background/60 p-1">
    {#if query.trim().length === 0 && results.length === 0}
      <p class="px-3 py-6 text-center text-sm text-muted-foreground">{t("search.hint")}</p>
    {:else if loading}
      <p class="px-3 py-6 text-center text-sm text-muted-foreground" role="status">{t("search.loading")}</p>
    {:else if errorText !== null}
      <p class="px-3 py-6 text-center text-sm text-destructive" role="alert">{errorText}</p>
    {:else if results.length === 0}
      <p class="px-3 py-6 text-center text-sm text-muted-foreground">
        {t("search.noResults", { query: query.trim() })}
      </p>
    {:else}
      <ul class="flex flex-col gap-0.5" role="listbox" aria-label={t("search.title")}>
        {#each results as item, index (`${item.layer}:${item.id}`)}
          <li role="option" aria-selected={index === activeIndex} class="flex items-center gap-1">
            <button
              type="button"
              class="flex min-w-0 flex-1 items-center justify-between gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none {index ===
              activeIndex
                ? 'bg-accent text-accent-foreground'
                : ''}"
              onclick={() => choose(item)}
              onmouseenter={() => (activeIndex = index)}
            >
              <span class="flex min-w-0 flex-col">
                <span class="truncate font-medium">{item.label}</span>
                {#if item.sublabel}
                  <span class="truncate text-xs text-muted-foreground">{item.sublabel}</span>
                {/if}
              </span>
              <span class="flex shrink-0 items-center gap-1.5">
                {#if item.faction}
                  <Badge variant="outline" class="text-[11px]">{item.faction}</Badge>
                {/if}
                <Badge variant="secondary" class="text-[11px]">{t(layerLabelKey(item.layer))}</Badge>
              </span>
            </button>
            {#if onAddToRoute}
              <Button
                variant="ghost"
                size="sm"
                class="shrink-0"
                disabled={routeStopsFull}
                title={routeStopsFull ? t("route.stops.limit") : undefined}
                onclick={() => onAddToRoute(item)}
              >
                {routeStopsFull ? t("route.stops.limit") : t("search.addToRoute")}
              </Button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/snippet}

{#if typeof document === "undefined"}
  {#if open}
    <div role="dialog" aria-label={t("search.title")}>
      {@render searchBody()}
    </div>
  {/if}
{:else}
  <Dialog.Root {open} {onOpenChange}>
    <Dialog.Content class="max-w-lg gap-3 p-4" aria-describedby="search-description">
      <Dialog.Header>
        <Dialog.Title>{t("search.title")}</Dialog.Title>
        <Dialog.Description id="search-description">{t("search.description")}</Dialog.Description>
      </Dialog.Header>

      {@render searchBody()}
    </Dialog.Content>
  </Dialog.Root>
{/if}
