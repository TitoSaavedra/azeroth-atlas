import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAP_STYLE,
  isMapStyle,
  readStoredMapStyle,
  storeMapStyle,
} from "../src/state/map-style";

/** In-memory `localStorage` double so the persistence helpers run outside a browser. */
function stubStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
  });
  return store;
}

describe("map style", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts only the clean and realistic styles", () => {
    expect(isMapStyle("clean")).toBe(true);
    expect(isMapStyle("realistic")).toBe(true);
    expect(isMapStyle("full")).toBe(false);
    expect(isMapStyle(null)).toBe(false);
  });

  it("defaults to the clean style when storage is unavailable", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    });
    expect(readStoredMapStyle()).toBe(DEFAULT_MAP_STYLE);
    expect(DEFAULT_MAP_STYLE).toBe("clean");
    expect(() => storeMapStyle("realistic")).not.toThrow();
  });

  it("ignores an unknown stored value", () => {
    stubStorage({ "wowmap.style": "sepia" });
    expect(readStoredMapStyle()).toBe("clean");
  });

  it("round-trips the chosen style", () => {
    const store = stubStorage();
    storeMapStyle("realistic");
    expect(store.get("wowmap.style")).toBe("realistic");
    expect(readStoredMapStyle()).toBe("realistic");
  });
});
