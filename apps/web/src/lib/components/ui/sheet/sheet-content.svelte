<script lang="ts">
  import { Dialog as DialogPrimitive } from "bits-ui";
  import { cn, type WithoutChildrenOrChild } from "$lib/utils.js";
  import type { Snippet } from "svelte";
  import X from "@lucide/svelte/icons/x";
  import { t } from "$lib/i18n/i18n.svelte";

  type SheetSide = "left" | "right";

  let {
    ref = $bindable(null),
    class: className,
    side = "right",
    children,
    ...restProps
  }: WithoutChildrenOrChild<DialogPrimitive.ContentProps> & {
    children: Snippet;
    side?: SheetSide;
  } = $props();
</script>

<DialogPrimitive.Portal>
  <DialogPrimitive.Overlay
    data-slot="sheet-overlay"
    class="fixed inset-0 z-50 bg-black/40 animate-fade-in"
  />
  <DialogPrimitive.Content
    bind:ref
    data-slot="sheet-content"
    data-side={side}
    class={cn(
      "fixed z-50 flex h-full w-80 max-w-[90vw] flex-col gap-4 overflow-y-auto border-border bg-card p-5 text-card-foreground shadow-panel outline-none animate-sheet-in",
      side === "right" ? "top-0 right-0 border-l" : "top-0 left-0 border-r",
      className,
    )}
    {...restProps}
  >
    {@render children()}
    <DialogPrimitive.Close
      data-slot="sheet-close"
      class="absolute top-3 right-3 inline-flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <X size={16} aria-hidden="true" />
      <span class="sr-only">{t("common.close")}</span>
    </DialogPrimitive.Close>
  </DialogPrimitive.Content>
</DialogPrimitive.Portal>
