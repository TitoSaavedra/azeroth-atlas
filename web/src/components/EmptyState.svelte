<script lang="ts">
  import { t } from "../i18n/i18n.svelte";

  const command = "mise run import";
</script>

<section class="empty">
  <h1>{t("empty.title")}</h1>
  <p>{t("empty.body", { command })}</p>
</section>

<style>
  .empty {
    margin: auto;
    max-width: 480px;
    padding: 24px;
    text-align: center;
    line-height: 1.5;
  }

  h1 {
    font-size: 1.25rem;
    margin: 0 0 8px;
  }

  p {
    margin: 0;
    color: var(--text-muted);
  }
</style>
