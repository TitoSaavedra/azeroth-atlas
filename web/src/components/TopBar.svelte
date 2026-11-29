<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import LanguageSwitcher from "./LanguageSwitcher.svelte";
</script>

<header class="topbar">
  <div class="brand">
    <span class="title">{t("app.title")}</span>
  </div>
  <LanguageSwitcher />
</header>

<style>
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    height: 52px;
    padding: 0 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }

  .title {
    font-weight: 600;
    letter-spacing: 0.01em;
  }
</style>
