<script lang="ts">
  import { t } from "../i18n/i18n.svelte";
  import LanguageSwitcher from "./LanguageSwitcher.svelte";
  import ViewPicker from "./ViewPicker.svelte";
  import type { ViewOption } from "./view-option";

  let {
    views,
    selected,
    onSelect,
  }: { views: readonly ViewOption[]; selected: string; onSelect: (key: string) => void } = $props();
</script>

<header class="topbar">
  <div class="brand">
    <span class="title">{t("app.title")}</span>
  </div>
  {#if views.length > 0}
    <ViewPicker label={t("view.picker")} options={views} {selected} {onSelect} />
  {/if}
  <LanguageSwitcher />
</header>

<style>
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-height: 52px;
    padding: 6px 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }

  .title {
    font-weight: 600;
    letter-spacing: 0.01em;
  }
</style>
