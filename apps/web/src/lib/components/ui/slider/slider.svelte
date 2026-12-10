<script lang="ts">
  import { Slider as SliderPrimitive } from "bits-ui";
  import { cn, type WithoutChildrenOrChild } from "$lib/utils.js";

  type SingleSliderProps = Extract<SliderPrimitive.RootProps, { type: "single" }>;

  let {
    ref = $bindable(null),
    value = $bindable(0),
    class: className,
    ...restProps
  }: WithoutChildrenOrChild<Omit<SingleSliderProps, "type" | "value">> & { value?: number } = $props();
</script>

<SliderPrimitive.Root
  bind:ref
  bind:value
  type="single"
  data-slot="slider"
  class={cn("relative flex w-full touch-none items-center select-none", className)}
  {...restProps}
>
  <span data-slot="slider-track" class="relative h-1.5 w-full grow overflow-hidden rounded-full bg-muted">
    <SliderPrimitive.Range data-slot="slider-range" class="absolute h-full bg-primary" />
  </span>
  <SliderPrimitive.Thumb
    index={0}
    data-slot="slider-thumb"
    class="block size-4 rounded-full border border-primary bg-background shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
  />
</SliderPrimitive.Root>
