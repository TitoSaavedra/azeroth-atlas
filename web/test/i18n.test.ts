import { describe, expect, it } from "vitest";
import en from "../src/i18n/en.json";
import es from "../src/i18n/es.json";

const catalogs: Record<string, Record<string, string>> = { es, en };

/** The `{name}` placeholders of a message, sorted. `t()` replaces them by name, so both languages must agree. */
function placeholders(message: string): string[] {
  return [...message.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? "").sort();
}

describe("i18n catalogs", () => {
  it("es and en define exactly the same keys", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(es).sort());
  });

  it("every key has a non-empty translation in both languages", () => {
    for (const [locale, catalog] of Object.entries(catalogs)) {
      for (const [key, message] of Object.entries(catalog)) {
        expect(message.trim(), `${locale}:${key}`).not.toBe("");
      }
    }
  });

  it("each key uses the same placeholders in both languages", () => {
    for (const key of Object.keys(es)) {
      expect(placeholders(en[key as keyof typeof en]), key).toEqual(placeholders(es[key as keyof typeof es]));
    }
  });
});
