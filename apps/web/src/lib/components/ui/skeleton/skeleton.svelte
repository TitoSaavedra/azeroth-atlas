<script lang="ts">
  import { cn, type WithElementRef } from "$lib/utils.js";
  import type { HTMLAttributes } from "svelte/elements";

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: WithElementRef<HTMLAttributes<HTMLDivElement>> = $props();
</script>

<!-- The shimmer moves a pseudo-element with transform only (spec U20). Reduced motion stops it through app.css. -->
<div
  bind:this={ref}
  data-slot="skeleton"
  aria-hidden="true"
  class={cn("relative overflow-hidden rounded-md bg-muted", className)}
  {...restProps}
>
  <span class="absolute inset-0 animate-shimmer bg-gradient-to-r from-transparent via-foreground/10 to-transparent"
  ></span>
</div>
