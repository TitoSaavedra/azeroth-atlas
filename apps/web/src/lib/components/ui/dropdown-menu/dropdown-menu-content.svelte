<script lang="ts">
  import { DropdownMenu as DropdownMenuPrimitive } from "bits-ui";
  import { cn, type WithoutChildrenOrChild } from "$lib/utils.js";
  import type { Snippet } from "svelte";

  let {
    ref = $bindable(null),
    class: className,
    sideOffset = 6,
    align = "end",
    children,
    ...restProps
  }: WithoutChildrenOrChild<DropdownMenuPrimitive.ContentProps> & { children: Snippet } = $props();
</script>

<DropdownMenuPrimitive.Portal>
  <DropdownMenuPrimitive.Content
    bind:ref
    {sideOffset}
    {align}
    data-slot="dropdown-menu-content"
    class={cn(
      "z-50 min-w-40 overflow-hidden rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-panel animate-fade-in",
      className,
    )}
    {...restProps}
  >
    {@render children()}
  </DropdownMenuPrimitive.Content>
</DropdownMenuPrimitive.Portal>
