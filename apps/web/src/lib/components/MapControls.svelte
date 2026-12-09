<script lang="ts">
  import Plus from "@lucide/svelte/icons/plus";
  import Minus from "@lucide/svelte/icons/minus";
  import Compass from "@lucide/svelte/icons/compass";
  import * as Tooltip from "$lib/components/ui/tooltip/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { t } from "$lib/i18n/i18n.svelte";

  let {
    bearingDeg,
    onZoomIn,
    onZoomOut,
    onResetNorth,
  }: {
    /** Camera bearing in degrees. The compass needle turns with it. */
    bearingDeg: number;
    /** Zoom one level in. */
    onZoomIn: () => void;
    /** Zoom one level out. */
    onZoomOut: () => void;
    /** Turn the camera back to north. */
    onResetNorth: () => void;
  } = $props();
</script>

<div class="absolute right-3 bottom-3 z-10 flex flex-col items-center gap-2">
  <Tooltip.Root>
    <Tooltip.Trigger>
      {#snippet child({ props })}
        <Button
          {...props}
          variant="outline"
          size="icon-sm"
          aria-label={t("map.control.resetNorth")}
          onclick={onResetNorth}
        >
          <!-- The needle turns with the bearing (transform only). -->
          <Compass style={`transform: rotate(${-bearingDeg}deg)`} aria-hidden="true" />
        </Button>
      {/snippet}
    </Tooltip.Trigger>
    <Tooltip.Content side="left">{t("map.control.resetNorth")}</Tooltip.Content>
  </Tooltip.Root>
  <div class="flex flex-col overflow-hidden rounded-lg border border-border bg-surface-glass shadow-pill">
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="ghost"
            size="icon-sm"
            class="rounded-none"
            aria-label={t("map.control.zoomIn")}
            onclick={onZoomIn}
          >
            <Plus aria-hidden="true" />
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="left">{t("map.control.zoomIn")}</Tooltip.Content>
    </Tooltip.Root>
    <Tooltip.Root>
      <Tooltip.Trigger>
        {#snippet child({ props })}
          <Button
            {...props}
            variant="ghost"
            size="icon-sm"
            class="rounded-none"
            aria-label={t("map.control.zoomOut")}
            onclick={onZoomOut}
          >
            <Minus aria-hidden="true" />
          </Button>
        {/snippet}
      </Tooltip.Trigger>
      <Tooltip.Content side="left">{t("map.control.zoomOut")}</Tooltip.Content>
    </Tooltip.Root>
  </div>
</div>
