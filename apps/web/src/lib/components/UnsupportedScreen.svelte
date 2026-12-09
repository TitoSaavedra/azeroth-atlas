<script lang="ts">
  import { t } from "$lib/i18n/i18n.svelte";
</script>

<!-- Shown instead of the map when the browser has no WebGPU adapter. No map is created (spec U3). -->
<section class="m-auto flex max-w-md flex-col gap-3 p-6 text-center" role="alert">
  <h1 class="text-xl font-semibold">{t("unsupported.title")}</h1>
  <p class="text-muted-foreground">{t("unsupported.body")}</p>
</section>
