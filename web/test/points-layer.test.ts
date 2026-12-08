import { describe, expect, it, vi } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import { createPointsLayer } from "../src/map/points-layer";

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

  return { map, sources, layers };
}

describe("createPointsLayer", () => {
  it("fetches layers on demand without duplicate requests and filters by kind", async () => {
    const { map, sources } = createMockMap();
    const fetchFn = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("/api/layers/services?map=0")) {
        return new Response(
          JSON.stringify({
            type: "FeatureCollection",
            features: [
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [10, 20] },
                properties: {
                  id: 1,
                  layer: "services",
                  kind: "vendor",
                  icon: "vendor",
                  label: "Brother Danil",
                  sublabel: null,
                  category: "service",
                  serviceKind: "vendor",
                  faction: "alliance",
                  rank: 0,
                },
              },
              {
                type: "Feature",
                geometry: { type: "Point", coordinates: [11, 21] },
                properties: {
                  id: 2,
                  layer: "services",
                  kind: "repair",
                  icon: "repair",
                  label: "Smith",
                  sublabel: null,
                  category: "service",
                  serviceKind: "repair",
                  faction: "alliance",
                  rank: 0,
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ type: "FeatureCollection", features: [] }), { status: 200 });
    });

    const controller = createPointsLayer({ map, fetchFn: fetchFn as unknown as typeof fetch });
    await controller.loadMap(0);
    await controller.loadMap(0);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(controller.getStats()).toEqual({ loadedKeys: 2, totalFeatures: 2, visibleFeatures: 2 });

    controller.setEnabledKinds(new Set(["repair"]));
    expect(controller.getStats().visibleFeatures).toBe(1);

    const source = sources.get("wowmap-points");
    expect(source?.setData).toHaveBeenCalled();

    controller.dispose();
    expect(sources.size).toBe(0);
  });
});
