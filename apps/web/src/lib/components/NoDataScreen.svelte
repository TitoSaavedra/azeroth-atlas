<script lang="ts">
  import { t } from "$lib/i18n/i18n.svelte";

  /** The command that imports the client, shown to the person (spec U4). */
  const command = "mise run import";
</script>

<!-- Shown when no map has been imported yet (spec U4). -->
<section class="m-auto flex max-w-md flex-col gap-3 p-6 text-center">
  <h1 class="text-xl font-semibold">{t("empty.title")}</h1>
  <p class="text-muted-foreground">{t("empty.body", { command })}</p>
</section>
