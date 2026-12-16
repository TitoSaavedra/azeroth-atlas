import routeEn from "../i18n/route.en.json";
import routeEs from "../i18n/route.es.json";
import { i18n, type Locale } from "../i18n/i18n.svelte";

/** Every route panel message key. The Spanish catalogue defines the keys; `en` must match them at compile time. */
export type RouteMessageKey = keyof typeof routeEs;

/** Full route catalogue: one template per key. */
type RouteCatalog = Record<RouteMessageKey, string>;

/** Compile-time parity: `route.en.json` and `route.es.json` must have identical key sets. */
type RouteCatalogParity = [
  Exclude<keyof typeof routeEn, RouteMessageKey>,
  Exclude<RouteMessageKey, keyof typeof routeEn>,
] extends [never, never]
  ? true
  : false;

const routeCatalogs: RouteCatalogParity extends true ? Record<Locale, RouteCatalog> : never = {
  es: routeEs,
  en: routeEn,
};

/**
 * Translate a route catalogue message key into the active UI locale.
 *
 * Replaces `{name}` placeholders using `params`; placeholders without a matching parameter are left intact so missing
 * substitutions stay visible.
 *
 * @param key - Key from `route.es.json` / `route.en.json`.
 * @param params - Optional placeholder values.
 * @returns The translated route message.
 */
export function tr(key: RouteMessageKey, params: Readonly<Record<string, string | number>> = {}): string {
  const template = routeCatalogs[i18n.locale][key];
  const formatted = template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : match,
  );
  return formatted;
}
