<script lang="ts">
  import X from "@lucide/svelte/icons/x";
  import type { LayerName } from "@wowmap/api-client";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { t, type MessageKey } from "$lib/i18n/i18n.svelte";
  import type { InspectedTarget } from "$lib/state/map-state.svelte";
  import { worldYardsToAdtCell } from "$lib/world-view";

  let {
    target,
    onClose,
    onAddToRoute,
    routeStopsFull = false,
  }: {
    /** Currently inspected pin, building, or terrain location. */
    target: InspectedTarget;
    /** Called when the user closes the inspection card. */
    onClose: () => void;
    /** Called when the user clicks "Add to route" on a pin. */
    onAddToRoute?: (target: Extract<InspectedTarget, { readonly kind: "pin" }>) => void;
    /** Whether adding more route stops is disabled because the 8-stop limit has been reached. */
    routeStopsFull?: boolean;
  } = $props();

  const adtCell = $derived(worldYardsToAdtCell(target.worldX, target.worldY));

  /**
   * Map a layer name to its translated label key.
   *
   * @param layer - Layer identifier.
   * @returns Translation key for the layer.
   */
  function layerLabelKey(layer: LayerName): MessageKey {
    return `layer.${layer}`;
  }
</script>

<aside
  class="pointer-events-auto absolute top-3 left-3 z-10 w-80 max-w-[calc(100vw-1.5rem)] rounded-lg border border-border bg-card/95 p-3 shadow-lg backdrop-blur-sm"
  aria-label={target.kind === "pin"
    ? target.label
    : target.kind === "building"
      ? t("inspect.title.building")
      : t("inspect.title.terrain")}
>
  <div class="flex items-start justify-between gap-2">
    <div class="min-w-0">
      <h2 class="truncate text-sm font-semibold text-foreground">
        {#if target.kind === "pin"}
          {target.label}
        {:else if target.kind === "building"}
          {t("inspect.title.building")}
        {:else}
          {t("inspect.title.terrain")}
        {/if}
      </h2>
      {#if target.kind === "pin" && target.sublabel}
        <p class="truncate text-xs text-muted-foreground">{target.sublabel}</p>
      {/if}
    </div>
    <Button variant="ghost" size="icon-sm" aria-label={t("inspect.close")} onclick={onClose}>
      <X class="size-4" aria-hidden="true" />
    </Button>
  </div>

  <dl class="mt-2.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
    {#if target.kind === "pin"}
      <dt class="text-muted-foreground">{t("inspect.layer")}</dt>
      <dd class="truncate">
        <Badge variant="secondary" class="text-[11px]">{t(layerLabelKey(target.layer))}</Badge>
      </dd>
      {#if target.serviceKind}
        <dt class="text-muted-foreground">{t("inspect.service")}</dt>
        <dd class="truncate text-foreground">{target.serviceKind}</dd>
      {/if}
      {#if target.faction}
        <dt class="text-muted-foreground">{t("inspect.faction")}</dt>
        <dd class="truncate text-foreground">{target.faction}</dd>
      {/if}
    {:else if target.kind === "building"}
      <dt class="text-muted-foreground">{t("inspect.featureId")}</dt>
      <dd class="font-mono text-foreground">{target.featureId}</dd>
    {/if}

    <dt class="text-muted-foreground">{t("inspect.coords")}</dt>
    <dd class="font-mono text-foreground">
      {Math.round(target.worldX)}, {Math.round(target.worldY)} yd
    </dd>

    <dt class="text-muted-foreground">{t("inspect.adt")}</dt>
    <dd class="font-mono text-foreground">{adtCell.wx}, {adtCell.wy}</dd>
  </dl>

  {#if target.kind === "pin" && onAddToRoute}
    <div class="mt-3 flex justify-end">
      <Button
        variant="secondary"
        size="sm"
        disabled={routeStopsFull}
        title={routeStopsFull ? t("route.stops.limit") : undefined}
        onclick={() => onAddToRoute(target)}
      >
        {routeStopsFull ? t("route.stops.limit") : t("inspect.addToRoute")}
      </Button>
    </div>
  {/if}
</aside>
