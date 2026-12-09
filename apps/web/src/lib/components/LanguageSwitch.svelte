<script lang="ts">
  import Languages from "@lucide/svelte/icons/languages";
  import * as DropdownMenu from "$lib/components/ui/dropdown-menu/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import { i18n, setLocale, t, type Locale, type MessageKey } from "$lib/i18n/i18n.svelte";

  const options: { locale: Locale; labelKey: MessageKey }[] = [
    { locale: "es", labelKey: "language.es" },
    { locale: "en", labelKey: "language.en" },
  ];
</script>

<DropdownMenu.Root>
  <DropdownMenu.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="ghost" size="sm" aria-label={t("language.label")} title={t("language.label")}>
        <Languages aria-hidden="true" />
        <span lang={i18n.locale}>{t(i18n.locale === "es" ? "language.es" : "language.en")}</span>
      </Button>
    {/snippet}
  </DropdownMenu.Trigger>
  <DropdownMenu.Content>
    {#each options as option (option.locale)}
      <DropdownMenu.Item
        lang={option.locale}
        aria-current={i18n.locale === option.locale ? "true" : undefined}
        onSelect={() => setLocale(option.locale)}
      >
        {t(option.labelKey)}
      </DropdownMenu.Item>
    {/each}
  </DropdownMenu.Content>
</DropdownMenu.Root>
