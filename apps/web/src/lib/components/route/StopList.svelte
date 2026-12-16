<script lang="ts">
  import ArrowDown from "@lucide/svelte/icons/arrow-down";
  import ArrowUp from "@lucide/svelte/icons/arrow-up";
  import ArrowUpDown from "@lucide/svelte/icons/arrow-up-down";
  import Crosshair from "@lucide/svelte/icons/crosshair";
  import Trash2 from "@lucide/svelte/icons/trash-2";
  import X from "@lucide/svelte/icons/x";
  import { Badge } from "$lib/components/ui/badge/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import type { RouteMessageKey } from "$lib/route/route-i18n.svelte";
  import { MAX_ROUTE_STOPS } from "$lib/route/route-persistence";
  import type { StopRowView } from "$lib/route/route-view";

  let {
    rows,
    pickMode,
    tr,
    onTogglePickMode,
    onRemove,
    onMove,
    onReverse,
    onClear,
    onChooseFloor,
  }: {
    /** Ordered stop row view models from `buildStopRows`. */
    rows: readonly StopRowView[];
    /** Whether map click pick mode is currently active. */
    pickMode: boolean;
    /** Route catalogue translation function. */
    tr: (key: RouteMessageKey, params?: Readonly<Record<string, string | number>>) => string;
    /** Toggle map pick mode on or off. */
    onTogglePickMode: (on: boolean) => void;
    /** Remove a stop by local id. */
    onRemove: (id: string) => void;
    /** Reorder a stop to a new zero-based index. */
    onMove: (id: string, to: number) => void;
    /** Reverse the stop order. */
    onReverse: () => void;
    /** Remove all stops. */
    onClear: () => void;
    /** Choose a floor height for a level-guessed stop, or `null` for automatic top floor. */
    onChooseFloor: (id: string, z: number | null) => void;
  } = $props();

  const atLimit = $derived(rows.length >= MAX_ROUTE_STOPS);

  /**
   * Format snapped coordinates as a compact tooltip string.
   *
   * @param row - Stop row view model.
   * @returns Coordinate tooltip, or `undefined` when no snapped position is available.
   */
  function snappedTitle(row: StopRowView): string | undefined {
    if (row.snapped === null) {
      return undefined;
    }
    return `${Math.round(row.snapped.x)}, ${Math.round(row.snapped.y)}, ${Math.round(row.snapped.z)}`;
  }

  /**
   * Handle a `<select>` floor menu change and forward the parsed height to `onChooseFloor`.
   *
   * @param id - Stop local id.
   * @param event - Native change event from the `<select>` element.
   */
  function handleFloorChange(id: string, event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    if (select.value === "auto") {
      onChooseFloor(id, null);
      return;
    }
    const parsed = Number(select.value);
    if (Number.isFinite(parsed)) {
      onChooseFloor(id, parsed);
    }
  }
</script>

<section class="flex flex-col gap-2">
  <div class="flex flex-wrap items-center gap-1.5">
    <Button
      variant={pickMode && !atLimit ? "default" : "secondary"}
      size="sm"
      disabled={atLimit}
      title={atLimit ? tr("route.stops.limit") : undefined}
      onclick={() => onTogglePickMode(!pickMode)}
    >
      <Crosshair class="size-3.5" aria-hidden="true" />
      <span>{atLimit ? tr("route.stops.limit") : tr("route.stops.addOnMap")}</span>
    </Button>

    <Button
      variant="ghost"
      size="sm"
      disabled={rows.length < 2}
      aria-label={tr("route.stops.reverse")}
      onclick={onReverse}
    >
      <ArrowUpDown class="size-3.5" aria-hidden="true" />
      <span>{tr("route.stops.reverse")}</span>
    </Button>

    <Button
      variant="ghost"
      size="sm"
      disabled={rows.length === 0}
      aria-label={tr("route.stops.clear")}
      onclick={onClear}
    >
      <Trash2 class="size-3.5" aria-hidden="true" />
      <span>{tr("route.stops.clear")}</span>
    </Button>
  </div>

  {#if pickMode && !atLimit}
    <p class="rounded-md bg-accent/60 px-2 py-1 text-xs text-accent-foreground" role="status">
      {tr("route.stops.pickActive")}
    </p>
  {/if}

  {#if rows.length > 0}
    <ol class="flex flex-col gap-1.5">
      {#each rows as row (row.id)}
        <li
          data-route-stop={row.index}
          data-route-stop-error={row.hasError ? "true" : undefined}
          class="flex flex-col gap-1.5 rounded-md border px-2 py-1.5 text-xs {row.hasError
            ? 'border-destructive bg-destructive/10'
            : 'border-border bg-background/60'}"
        >
          <div class="flex items-center gap-1.5">
            <span
              class="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground"
            >
              {row.letter}
            </span>
            <span class="min-w-0 flex-1 truncate font-medium text-foreground" title={snappedTitle(row)}>
              {row.label ?? tr("route.stops.mapPoint")}
            </span>

            <div class="flex shrink-0 items-center gap-0.5">
              <Button
                variant="ghost"
                size="icon-sm"
                class="size-6"
                disabled={!row.canMoveUp}
                aria-label={tr("route.stops.moveUp")}
                onclick={() => onMove(row.id, row.index - 1)}
              >
                <ArrowUp class="size-3" aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                class="size-6"
                disabled={!row.canMoveDown}
                aria-label={tr("route.stops.moveDown")}
                onclick={() => onMove(row.id, row.index + 1)}
              >
                <ArrowDown class="size-3" aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                class="size-6"
                aria-label={tr("route.stops.remove")}
                onclick={() => onRemove(row.id)}
              >
                <X class="size-3" aria-hidden="true" />
              </Button>
            </div>
          </div>

          {#if row.movedBadge !== null || row.levelGuessed || row.floorChoices.length > 0}
            <div class="flex flex-wrap items-center gap-1.5 pl-6">
              {#if row.movedBadge !== null}
                <Badge variant="outline" class="px-1.5 py-0 text-[10px]">
                  {tr(row.movedBadge.key, row.movedBadge.params)}
                </Badge>
              {/if}
              {#if row.levelGuessed}
                <Badge variant="secondary" class="px-1.5 py-0 text-[10px]">
                  {tr("route.stops.levelGuessed")}
                </Badge>
              {/if}
              {#if row.floorChoices.length > 0}
                <label class="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <span>{tr("route.stops.floor")}</span>
                  <select
                    aria-label={tr("route.stops.floor")}
                    class="h-6 rounded border border-input bg-background px-1.5 text-[11px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    value={row.selectedZ === null ? String(row.floorChoices[0]?.z ?? "auto") : String(row.selectedZ)}
                    onchange={(event) => handleFloorChange(row.id, event)}
                  >
                    {#each row.floorChoices as choice, idx (`${choice.kind}-${idx}`)}
                      <option value={choice.z === null ? "auto" : String(choice.z)}>
                        {tr(choice.message.key, choice.message.params)}
                      </option>
                    {/each}
                  </select>
                </label>
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
</section>
