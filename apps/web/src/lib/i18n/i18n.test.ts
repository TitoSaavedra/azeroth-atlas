import { afterEach, describe, expect, it } from "vitest";
import en from "./en.json";
import es from "./es.json";
import { i18n } from "./i18n.svelte";
import routeEn from "./route.en.json";
import routeEs from "./route.es.json";
import { tr } from "../route/route-i18n.svelte";

/** Forbidden Argentinian voseo forms (U2). */
const VOSEO_PATTERN =
  /\b(vos|podés|tenés|sos|querés|sabés|hacés|venís|decís|elegís|abrís|cerrás|buscás|revisás|copiá|revisá|abrí|cerrá|buscá|elegí|probá|usá|acá)\b/i;

/**
 * Scan a Spanish catalog object for forbidden voseo forms.
 *
 * @param catalog - Key-to-template map.
 * @returns List of human-readable violation strings (empty when clean).
 */
function findVoseo(catalog: Record<string, string>): string[] {
  const matches: string[] = [];
  for (const [key, value] of Object.entries(catalog)) {
    const hit = VOSEO_PATTERN.exec(value);
    if (hit !== null) {
      matches.push(`${key}: "${hit[0]}" in "${value}"`);
    }
  }
  return matches;
}

describe("i18n catalogs (U1, U2)", () => {
  afterEach(() => {
    i18n.locale = "es";
  });

  it("keeps identical key sets between en.json and es.json", () => {
    const enKeys = Object.keys(en).sort();
    const esKeys = Object.keys(es).sort();
    expect(esKeys).toEqual(enKeys);
  });

  it("uses neutral Spanish with zero voseo forms in es.json", () => {
    expect(findVoseo(es)).toEqual([]);
  });

  it("keeps identical key sets between route.en.json and route.es.json", () => {
    const enKeys = Object.keys(routeEn).sort();
    const esKeys = Object.keys(routeEs).sort();
    expect(esKeys).toEqual(enKeys);
  });

  it("uses neutral Spanish with zero voseo forms in route.es.json", () => {
    expect(findVoseo(routeEs)).toEqual([]);
  });

  it("includes the four route shell keys in both shell catalogs", () => {
    const shellRouteKeys = [
      "inspect.addToRoute",
      "search.addToRoute",
      "route.error.outsideMap",
      "route.stops.limit",
    ] as const;
    for (const key of shellRouteKeys) {
      expect(en[key].length).toBeGreaterThan(0);
      expect(es[key].length).toBeGreaterThan(0);
    }
  });

  it("keeps shell route.stops.limit text equal to the route catalog in both languages", () => {
    expect(en["route.stops.limit"]).toBe(routeEn["route.stops.limit"]);
    expect(es["route.stops.limit"]).toBe(routeEs["route.stops.limit"]);
  });

  it("translates route catalog keys with placeholder substitution in the active locale", () => {
    i18n.locale = "en";
    expect(tr("route.stops.letter", { letter: "B" })).toBe("Stop B");
    expect(tr("route.stops.letter")).toBe("Stop {letter}");

    i18n.locale = "es";
    expect(tr("route.stops.letter", { letter: "B" })).toBe("Parada B");
  });
});
