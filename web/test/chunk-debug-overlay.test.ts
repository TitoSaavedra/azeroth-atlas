import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import {
  CHUNK_DEBUG_LAYER_IDS,
  CHUNK_DEBUG_SOURCE_ID,
  CHUNK_DEBUG_UPDATE_MS,
  createChunkDebugOverlay,
} from "../src/map/chunk-debug-overlay";
import type { BuildingsDebugSnapshot, FoliageDebugSnapshot } from "../src/map/chunk-debug";

/**
 * A fake MapLibre map that records sources and layers, so the overlay's lifecycle can be checked without WebGL.
 *
 * @returns The fake map and the set of layer ids it currently holds.
 */
function createFakeMap() {
  const sources = new Map<string, { setData: ReturnType<typeof vi.fn> }>();
  const layers = new Map<string, Record<string, unknown>>();
  const map = {
    getSource: vi.fn((id: string) => sources.get(id)),
    addSource: vi.fn((id: string) => {
      sources.set(id, { setData: vi.fn() });
    }),
    removeSource: vi.fn((id: string) => {
      sources.delete(id);
    }),
    getLayer: vi.fn((id: string) => layers.get(id)),
    addLayer: vi.fn((layer: { id: string }) => {
      layers.set(layer.id, layer as unknown as Record<string, unknown>);
    }),
    removeLayer: vi.fn((id: string) => {
      layers.delete(id);
    }),
  };
  return { map, sources, layers };
}

const BUILDINGS: BuildingsDebugSnapshot = {
  chunks: [
    {
      kind: "buildings",
      id: "chunk_1_2.wmb",
      bounds: { west: 4, east: 8, north: 4, south: 8 },
      state: "visible",
    },
  ],
  requestsInFlight: 1,
};

const FOLIAGE: FoliageDebugSnapshot = {
  tiles: [{ kind: "foliage", id: "3_4", bounds: { west: 3, east: 4, north: 4, south: 5 }, state: "queued" }],
  pages: [{ index: 0, state: "evicted" }],
  vramBytes: 1024,
  vramBudgetBytes: 2048,
  requestsInFlight: 0,
};

describe("chunk debug overlay lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("adds nothing until it is enabled", () => {
    const { map } = createFakeMap();
    const overlay = createChunkDebugOverlay({
      map: map as unknown as MapLibreMap,
      sizeAdt: 128,
      sources: { buildings: { getDebugChunks: () => BUILDINGS }, foliage: { getDebugChunks: () => FOLIAGE } },
      onCounts: vi.fn(),
    });

    vi.advanceTimersByTime(CHUNK_DEBUG_UPDATE_MS * 4);

    expect(map.addSource).not.toHaveBeenCalled();
    expect(map.addLayer).not.toHaveBeenCalled();
    expect(overlay.isEnabled()).toBe(false);
  });

  it("adds one source and the outline layers, then refreshes it on each tick with the counters", () => {
    const { map, sources, layers } = createFakeMap();
    const onCounts = vi.fn();
    const buildings = vi.fn(() => BUILDINGS);
    const foliage = vi.fn(() => FOLIAGE);
    const overlay = createChunkDebugOverlay({
      map: map as unknown as MapLibreMap,
      sizeAdt: 128,
      sources: { buildings: { getDebugChunks: buildings }, foliage: { getDebugChunks: foliage } },
      onCounts,
    });

    overlay.setEnabled(true);

    expect(map.addSource).toHaveBeenCalledWith(CHUNK_DEBUG_SOURCE_ID, expect.objectContaining({ type: "geojson" }));
    expect([...layers.keys()]).toEqual([...CHUNK_DEBUG_LAYER_IDS]);
    expect(buildings).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(CHUNK_DEBUG_UPDATE_MS * 3);
    expect(buildings).toHaveBeenCalledTimes(4);
    expect(foliage).toHaveBeenCalledTimes(4);

    const source = sources.get(CHUNK_DEBUG_SOURCE_ID);
    expect(source?.setData).toHaveBeenCalledTimes(4);
    const lastCollection = source?.setData.mock.calls.at(-1)?.[0] as { features: Array<{ properties: unknown }> };
    expect(lastCollection.features).toHaveLength(2);
    expect(lastCollection.features[0]?.properties).toMatchObject({ kind: "buildings", state: "visible" });

    const lastCounts = onCounts.mock.calls.at(-1)?.[0] as { buildings: { visible: number }; foliagePages: { evicted: number } };
    expect(lastCounts.buildings.visible).toBe(1);
    expect(lastCounts.foliagePages.evicted).toBe(1);
  });

  it("stops the timer and removes its layers and source when disabled", () => {
    const { map, sources, layers } = createFakeMap();
    const onCounts = vi.fn();
    const buildings = vi.fn(() => BUILDINGS);
    const overlay = createChunkDebugOverlay({
      map: map as unknown as MapLibreMap,
      sizeAdt: 128,
      sources: { buildings: { getDebugChunks: buildings }, foliage: { getDebugChunks: () => FOLIAGE } },
      onCounts,
    });
    overlay.setEnabled(true);
    vi.advanceTimersByTime(CHUNK_DEBUG_UPDATE_MS);

    overlay.setEnabled(false);
    const callsAtDisable = buildings.mock.calls.length;
    vi.advanceTimersByTime(CHUNK_DEBUG_UPDATE_MS * 10);

    expect(buildings).toHaveBeenCalledTimes(callsAtDisable);
    expect(layers.size).toBe(0);
    expect(sources.has(CHUNK_DEBUG_SOURCE_ID)).toBe(false);
    expect(onCounts).toHaveBeenLastCalledWith(null);
    expect(overlay.isEnabled()).toBe(false);
  });

  it("ignores repeated calls with the same value", () => {
    const { map } = createFakeMap();
    const overlay = createChunkDebugOverlay({
      map: map as unknown as MapLibreMap,
      sizeAdt: 128,
      sources: { buildings: { getDebugChunks: () => BUILDINGS }, foliage: { getDebugChunks: () => FOLIAGE } },
      onCounts: vi.fn(),
    });

    overlay.setEnabled(true);
    overlay.setEnabled(true);
    overlay.setEnabled(false);
    overlay.setEnabled(false);

    expect(map.addSource).toHaveBeenCalledTimes(1);
    expect(map.removeSource).toHaveBeenCalledTimes(1);
  });

  it("removes the overlay on teardown and survives a second remove", () => {
    const { map, layers } = createFakeMap();
    const overlay = createChunkDebugOverlay({
      map: map as unknown as MapLibreMap,
      sizeAdt: 128,
      sources: { buildings: { getDebugChunks: () => BUILDINGS }, foliage: { getDebugChunks: () => FOLIAGE } },
      onCounts: vi.fn(),
    });
    overlay.setEnabled(true);

    overlay.remove();
    overlay.remove();

    expect(layers.size).toBe(0);
    expect(overlay.isEnabled()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
