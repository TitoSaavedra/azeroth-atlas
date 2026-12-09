import es from "./es.json";
import en from "./en.json";
import { log } from "../log";

/** Languages the UI ships with. */
export type Locale = "es" | "en";

/** Every message key. The Spanish catalogue defines the keys; `en` must match them (checked at compile time). */
export type MessageKey = keyof typeof es;

/** A full catalogue: one template per key. */
type Catalog = Record<MessageKey, string>;

/** Compile-time parity: `en` has no key that `es` lacks, and no key is missing. A mismatch fails `tsc`. */
type CatalogParity = [Exclude<keyof typeof en, MessageKey>, Exclude<MessageKey, keyof typeof en>] extends [
  never,
  never,
]
  ? true
  : false;
const catalogParity: CatalogParity = true;

const catalogs: Record<Locale, Catalog> = { es, en };

/** localStorage key that remembers the language the person chose. */
const STORAGE_KEY = "wowmap.locale";

/**
 * Check whether a value is a supported locale.
 *
 * @param value - Any value read from storage or the browser.
 * @returns `true` when the value is `"es"` or `"en"`.
 */
function isLocale(value: unknown): value is Locale {
  return value === "es" || value === "en";
}

/**
 * Read the language remembered in localStorage.
 *
 * @returns The stored locale, or `null` when nothing valid is stored or storage is blocked.
 */
function readStoredLocale(): Locale | null {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    return isLocale(stored) ? stored : null;
  } catch (error) {
    // Private windows or blocked storage: fall back to the browser language.
    log.warn("could not read the stored locale", { err: error });
    return null;
  }
}

/**
 * Pick the language from the browser settings. Spanish variants map to `es`; everything else to `en`.
 *
 * @returns The detected locale.
 */
function detectBrowserLocale(): Locale {
  return navigator.language.toLowerCase().startsWith("es") ? "es" : "en";
}

/** Reactive locale. Components that read `i18n.locale` re-render when it changes. */
export const i18n = $state<{ locale: Locale }>({
  locale: readStoredLocale() ?? detectBrowserLocale(),
});

/**
 * Change the language and remember it.
 *
 * @param locale - The language to switch to.
 */
export function setLocale(locale: Locale): void {
  i18n.locale = locale;
  try {
    localStorage.setItem(STORAGE_KEY, locale);
  } catch (error) {
    log.warn("could not persist the locale", { err: error, locale });
  }
}

/**
 * Translate a message key into the current language. `{name}` placeholders are replaced by `params`; a
 * placeholder without a value is left as written so that a missing parameter is visible.
 *
 * @param key - A key of the catalogue.
 * @param params - Values for the `{name}` placeholders.
 * @returns The translated text.
 */
export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  const template = catalogs[i18n.locale][key];
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match));
}

/**
 * Find the translation key of a map's name.
 *
 * @param mapId - The map id from `GET /api/maps`.
 * @returns The key `maps.<id>`, or `null` when no name is catalogued for that map yet.
 */
export function mapNameKey(mapId: number): MessageKey | null {
  const key = `maps.${mapId}`;
  return key in es ? (key as MessageKey) : null;
}
