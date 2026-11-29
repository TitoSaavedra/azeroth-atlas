import es from "./es.json";
import en from "./en.json";
import { log } from "../log";

export type Locale = "es" | "en";
export type MessageKey = keyof typeof es;
type Catalog = Record<MessageKey, string>;

/** `en` must define exactly the same keys as `es` (checked by the type). */
const catalogs: Record<Locale, Catalog> = { es, en };

const STORAGE_KEY = "wowmap.locale";

function isLocale(value: unknown): value is Locale {
  return value === "es" || value === "en";
}

function readStoredLocale(): Locale | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isLocale(stored) ? stored : null;
  } catch (error) {
    // Private windows or blocked storage: fall back to the browser language.
    log.warn("could not read stored locale", { err: error });
    return null;
  }
}

function detectBrowserLocale(): Locale {
  return navigator.language.toLowerCase().startsWith("es") ? "es" : "en";
}

/** Reactive locale state. Read `i18n.locale` in templates to re-render on change. */
export const i18n = $state<{ locale: Locale }>({
  locale: readStoredLocale() ?? detectBrowserLocale(),
});

export function setLocale(locale: Locale): void {
  i18n.locale = locale;
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch (error) {
    log.warn("could not persist locale", { err: error });
  }
}

/** Translates a key, replacing `{name}` placeholders with the given params. */
export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  const template = catalogs[i18n.locale][key];
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}

/** Returns the translation key for a map's name, or null when there is none yet. */
export function mapNameKey(mapId: number): MessageKey | null {
  const key = `maps.${mapId}`;
  return key in es ? (key as MessageKey) : null;
}
