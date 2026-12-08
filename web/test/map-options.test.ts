import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_MAP_OPTIONS,
  MAP_OPTIONS_STORAGE_KEY,
  parseMapOptions,
  readStoredMapOptions,
  storeMapOptions,
} from "../src/state/map-options";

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

describe("map options persistence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses expected defaults when storage is empty or unavailable", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    });

    const opts = readStoredMapOptions();
    expect(opts).toEqual(DEFAULT_MAP_OPTIONS);
    expect(opts.buildingsVisible).toBe(true);
    expect(opts.buildingTextures).toBe(true);
    expect(opts.treesVisible).toBe(true);
    expect(opts.waterAnimated).toBe(true);
    expect(opts.fpsVisible).toBe(true);
    expect(opts.chunkDebugVisible).toBe(false);
    expect(opts.foliage.nearMeshesEnabled).toBe(true);
    expect(opts.foliage.shadowsEnabled).toBe(true);
    expect(opts.foliage.minZoom).toBe(7.0);
    expect(opts.foliage.nearMeshEnterPx).toBe(112.0);
    expect(opts.foliage.farFadeEndPx).toBe(2.0);
    expect(opts.foliage.parallax).toBe(1.0);
    expect(opts.foliage.alphaClamp).toBe(0.5);
    expect(() => storeMapOptions(opts)).not.toThrow();
  });

  it("clamps out-of-range foliage numbers and ignores corrupt JSON", () => {
    stubStorage({ [MAP_OPTIONS_STORAGE_KEY]: "{not-valid-json" });
    expect(readStoredMapOptions()).toEqual(DEFAULT_MAP_OPTIONS);

    const parsed = parseMapOptions({
      buildingsVisible: false,
      buildingTextures: "nope",
      treesVisible: true,
      waterAnimated: false,
      fpsVisible: true,
      chunkDebugVisible: "yes",
      foliage: {
        nearMeshesEnabled: false,
        shadowsEnabled: true,
        minZoom: 99,
        nearMeshEnterPx: 10,
        farFadeEndPx: -5,
        parallax: Number.NaN,
        alphaClamp: 2.5,
      },
    });

    expect(parsed.buildingsVisible).toBe(false);
    expect(parsed.buildingTextures).toBe(true);
    expect(parsed.treesVisible).toBe(true);
    expect(parsed.waterAnimated).toBe(false);
    expect(parsed.fpsVisible).toBe(true);
    expect(parsed.chunkDebugVisible).toBe(false);
    expect(parsed.foliage).toEqual({
      nearMeshesEnabled: false,
      shadowsEnabled: true,
      minZoom: 9.5,
      nearMeshEnterPx: 48,
      farFadeEndPx: 1,
      parallax: 1.0,
      alphaClamp: 0.75,
      pageVramBudgetMb: 512,
    });
  });

  it("persists the loading-chunks overlay toggle, off by default", () => {
    const store = stubStorage();
    expect(readStoredMapOptions().chunkDebugVisible).toBe(false);

    storeMapOptions({ ...DEFAULT_MAP_OPTIONS, chunkDebugVisible: true });
    expect(JSON.parse(store.get(MAP_OPTIONS_STORAGE_KEY) ?? "{}")).toMatchObject({ chunkDebugVisible: true });
    expect(readStoredMapOptions().chunkDebugVisible).toBe(true);

    store.set(MAP_OPTIONS_STORAGE_KEY, JSON.stringify({ chunkDebugVisible: "maybe" }));
    expect(readStoredMapOptions().chunkDebugVisible).toBe(false);
  });

  it("round-trips stored options", () => {
    const store = stubStorage();
    const custom = {
      ...DEFAULT_MAP_OPTIONS,
      waterAnimated: false,
      fpsVisible: true,
      chunkDebugVisible: true,
      foliage: {
        ...DEFAULT_MAP_OPTIONS.foliage,
        shadowsEnabled: true,
        minZoom: 6.0,
        parallax: 0.5,
      },
    };
    storeMapOptions(custom);
    expect(store.has(MAP_OPTIONS_STORAGE_KEY)).toBe(true);
    expect(readStoredMapOptions()).toEqual(custom);
  });
});
