import { describe, expect, it, vi } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import { createTransportLayer } from "../src/map/transport-layer";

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

describe("createTransportLayer", () => {
  it("filters transport kinds, tracks hovered route, and cleans up on dispose", () => {
    const { map, sources } = createMockMap();
    const ctrl = createTransportLayer({ map });

    ctrl.setRoutes([
      {
        id: "f1",
        kind: "flight",
        fromLabel: "Stormwind",
        toLabel: "Ironforge",
        coordinates: [
          [10, 20],
          [12, 25],
        ],
      },
      {
        id: "z1",
        kind: "zeppelin",
        fromLabel: "Orgrimmar",
        toLabel: "Undercity",
        coordinates: [
          [-10, 10],
          [15, 30],
        ],
      },
    ]);

    expect(ctrl.getStats()).toEqual({ totalRoutes: 2, visibleRoutes: 2, hoveredRouteId: null });

    ctrl.setEnabledKinds(new Set(["zeppelin"]));
    expect(ctrl.getStats().visibleRoutes).toBe(1);

    ctrl.setHoveredRouteId("z1");
    expect(ctrl.getStats().hoveredRouteId).toBe("z1");

    ctrl.dispose();
    expect(sources.size).toBe(0);
  });
});
