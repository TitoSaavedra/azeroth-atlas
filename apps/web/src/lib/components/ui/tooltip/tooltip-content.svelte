<script lang="ts">
  import { Tooltip as TooltipPrimitive } from "bits-ui";
  import { cn, type WithoutChildrenOrChild } from "$lib/utils.js";
  import type { Snippet } from "svelte";

  let {
    ref = $bindable(null),
    class: className,
    sideOffset = 6,
    side = "top",
    children,
    ...restProps
  }: WithoutChildrenOrChild<TooltipPrimitive.ContentProps> & { children: Snippet } = $props();
</script>

<TooltipPrimitive.Portal>
  <TooltipPrimitive.Content
    bind:ref
    {sideOffset}
    {side}
    data-slot="tooltip-content"
    class={cn(
      "z-50 overflow-hidden rounded-md bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-panel animate-fade-in",
      className,
    )}
    {...restProps}
  >
    {@render children()}
  </TooltipPrimitive.Content>
</TooltipPrimitive.Portal>
