<script lang="ts">
  import { i18n, setLocale, t, type Locale } from "../i18n/i18n.svelte";

  const options: { locale: Locale; labelKey: "language.es" | "language.en" }[] = [
    { locale: "es", labelKey: "language.es" },
    { locale: "en", labelKey: "language.en" },
  ];
</script>

<div class="switcher" role="group" aria-label={t("language.label")}>
  {#each options as option (option.locale)}
    <button
      type="button"
      lang={option.locale}
      aria-pressed={i18n.locale === option.locale}
      class:active={i18n.locale === option.locale}
      onclick={() => setLocale(option.locale)}
    >
      {t(option.labelKey)}
    </button>
  {/each}
</div>

<style>
  .switcher {
    display: inline-flex;
    padding: 2px;
    gap: 2px;
    border-radius: var(--radius);
    background: var(--surface-2);
    border: 1px solid var(--border);
  }

  button {
    font: inherit;
    font-size: 0.85rem;
    color: var(--text-muted);
    background: transparent;
    border: 0;
    border-radius: calc(var(--radius) - 2px);
    padding: 4px 10px;
    cursor: pointer;
  }

  button:hover {
    color: var(--text);
  }

  button.active {
    color: var(--text);
    background: var(--accent-soft);
  }

  button:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
</style>
