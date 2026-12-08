import { describe, expect, it, vi } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import { createZonesLayer, isZoneSuitableForLevel, type ZoneInfo } from "../src/map/zones-layer";

function createMockMap() {
  const sources = new Map<string, { setData: ReturnType<typeof vi.fn> }>();
  const layers = new Set<string>();
  const map = {
    getSource: vi.fn((id: string) => sources.get(id)),
    addSource: vi.fn((id: string) => {
      sources.set(id, { setData: vi.fn() });
    }),
    removeSource: vi.fn((id: string) => {
      sources.delete(id);
    }),
    getLayer: vi.fn((id: string) => (layers.has(id) ? { id } : undefined)),
    addLayer: vi.fn((layer: { id: string }) => {
      layers.add(layer.id);
    }),
    removeLayer: vi.fn((id: string) => {
      layers.delete(id);
    }),
  } as unknown as MapLibreMap;
  return { map, sources };
}

describe("createZonesLayer", () => {
  const zones: ZoneInfo[] = [
    { id: 12, mapId: 0, name: "Elwynn Forest", minLevel: 1, maxLevel: 10, faction: "alliance", lng: 10, lat: 20 },
    { id: 40, mapId: 0, name: "Westfall", minLevel: 10, maxLevel: 20, faction: "alliance", lng: 8, lat: 18 },
    { id: 33, mapId: 0, name: "Stranglethorn Vale", minLevel: 30, maxLevel: 45, faction: "contested", lng: 9, lat: 12 },
  ];

  it("highlights zones matching player level and cleans up on dispose", () => {
    expect(isZoneSuitableForLevel(zones[0]!, 5)).toBe(true);
    expect(isZoneSuitableForLevel(zones[2]!, 5)).toBe(false);

    const { map, sources } = createMockMap();
    const ctrl = createZonesLayer(map);
    ctrl.setZones(zones);
    expect(ctrl.getStats()).toEqual({ totalZones: 3, highlightedZones: 0 });

    ctrl.setPlayerLevel(10);
    expect(ctrl.getStats()).toEqual({ totalZones: 3, highlightedZones: 2 });

    ctrl.setVisible(false);
    expect(ctrl.getStats().highlightedZones).toBe(0);

    ctrl.dispose();
    expect(sources.size).toBe(0);
  });
});
