import { describe, expect, it } from "vitest";
import en from "./en.json";
import es from "./es.json";

/** Forbidden Argentinian voseo forms (U2). */
const VOSEO_PATTERN =
  /\b(vos|podés|tenés|sos|querés|sabés|hacés|venís|decís|elegís|abrís|cerrás|buscás|revisás|copiá|revisá|abrí|cerrá|buscá|elegí|probá|usá|acá)\b/i;

describe("i18n catalogs (U1, U2)", () => {
  it("keeps identical key sets between en.json and es.json", () => {
    const enKeys = Object.keys(en).sort();
    const esKeys = Object.keys(es).sort();
    expect(esKeys).toEqual(enKeys);
  });

  it("uses neutral Spanish with zero voseo forms in es.json", () => {
    const matches: string[] = [];
    for (const [key, value] of Object.entries(es)) {
      const hit = VOSEO_PATTERN.exec(value);
      if (hit !== null) {
        matches.push(`${key}: "${hit[0]}" in "${value}"`);
      }
    }
    expect(matches).toEqual([]);
  });
});
