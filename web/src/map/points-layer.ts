import maplibregl, { type GeoJSONSource, type Map as MapLibreMap } from "maplibre-gl";

/** Supported point layer names served by `/api/layers/:layer`. */
export type PointLayerName = "services" | "flights" | "mobs" | "transport" | "gather" | "user";

/** Feature properties returned by `/api/layers/:layer`. */
export interface PointFeatureProperties {
  readonly id: number;
  readonly layer: PointLayerName;
  readonly kind: string;
  readonly icon: string;
  readonly label: string;
  readonly sublabel: string | null;
  readonly category: string | null;
  readonly serviceKind: string | null;
  readonly faction: string | null;
  readonly rank: number | null;
}

/** Single GeoJSON point feature for a map pin. */
export interface PointFeature {
  readonly type: "Feature";
  readonly geometry: {
    readonly type: "Point";
    readonly coordinates: readonly [number, number];
  };
  readonly properties: PointFeatureProperties;
}

/** GeoJSON FeatureCollection payload for a point layer. */
export interface PointFeatureCollection {
  readonly type: "FeatureCollection";
  readonly features: readonly PointFeature[];
}

/** Runtime statistics for {@link PointsLayerController}. */
export interface PointsLayerStats {
  readonly loadedKeys: number;
  readonly totalFeatures: number;
  readonly visibleFeatures: number;
}

/** Controller for the decoupled MapLibre points layer. */
export interface PointsLayerController {
  /**
   * Fetch (if not cached) and display points for a given WoW map ID.
   *
   * @param mapId - Numeric WoW map ID.
   */
  loadMap(mapId: number): Promise<void>;
  /**
   * Update the set of active layers and refresh the rendered source.
   *
   * @param layers - Active layer names.
   */
  setEnabledLayers(layers: ReadonlySet<PointLayerName>): void;
  /**
   * Update the set of visible point kinds (or `null` to show all kinds).
   *
   * @param kinds - Allowed point kinds, or `null` for unfiltered.
   */
  setEnabledKinds(kinds: ReadonlySet<string> | null): void;
  /**
   * Return current cache and feature counts.
   *
   * @returns Points layer stats snapshot.
   */
  getStats(): PointsLayerStats;
  /** Remove MapLibre layers/source and release cached data. */
  dispose(): void;
}

/** Options for {@link createPointsLayer}. */
export interface CreatePointsLayerOptions {
  readonly map: MapLibreMap;
  readonly fetchFn?: typeof fetch;
  readonly initialLayers?: ReadonlySet<PointLayerName>;
}

const SOURCE_ID = "wowmap-points";
const CLUSTER_LAYER_ID = "wowmap-points-clusters";
const CLUSTER_COUNT_LAYER_ID = "wowmap-points-cluster-count";
const UNCLUSTERED_LAYER_ID = "wowmap-points-unclustered";

/**
 * Create a decoupled MapLibre GeoJSON points layer with clustering, on-demand per-map
 * fetching, and layer/kind filtering.
 *
 * @param options - Layer initialization options.
 * @returns Controller to load maps, toggle filters, and dispose resources.
 */
export function createPointsLayer(options: CreatePointsLayerOptions): PointsLayerController {
  const { map } = options;
  const fetchFn = options.fetchFn ?? fetch;
  const cache = new Map<string, readonly PointFeature[]>();
  const inflight = new Map<string, Promise<void>>();

  let enabledLayers: ReadonlySet<PointLayerName> = new Set(
    options.initialLayers ?? ["services", "flights"],
  );
  let enabledKinds: ReadonlySet<string> | null = null;
  let activeMapId: number | null = null;
  let visibleCount = 0;
  let disposed = false;

  if (!map.getSource(SOURCE_ID)) {
    map.addSource(SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
      cluster: true,
      clusterMaxZoom: 6,
      clusterRadius: 42,
    });
  }

  if (!map.getLayer(CLUSTER_LAYER_ID)) {
    map.addLayer({
      id: CLUSTER_LAYER_ID,
      type: "circle",
      source: SOURCE_ID,
      filter: ["has", "point_count"],
      paint: {
        "circle-color": "#c89b3c",
        "circle-radius": ["step", ["get", "point_count"], 14, 25, 18, 100, 24],
        "circle-stroke-width": 1.5,
        "circle-stroke-color": "#1a140b",
      },
    });
  }

  if (!map.getLayer(CLUSTER_COUNT_LAYER_ID)) {
    map.addLayer({
      id: CLUSTER_COUNT_LAYER_ID,
      type: "symbol",
      source: SOURCE_ID,
      filter: ["has", "point_count"],
      layout: {
        "text-field": ["get", "point_count_abbreviated"],
        "text-size": 11,
      },
      paint: {
        "text-color": "#1a140b",
      },
    });
  }

  if (!map.getLayer(UNCLUSTERED_LAYER_ID)) {
    map.addLayer({
      id: UNCLUSTERED_LAYER_ID,
      type: "circle",
      source: SOURCE_ID,
      filter: ["!", ["has", "point_count"]],
      paint: {
        "circle-radius": 5,
        "circle-color": "#f0c75e",
        "circle-stroke-width": 1.5,
        "circle-stroke-color": "#1a140b",
      },
    });
  }

  let hoverPopup: maplibregl.Popup | null = null;
  if (typeof map.on === "function") {
    map.on("mouseenter", UNCLUSTERED_LAYER_ID, (e) => {
      map.getCanvas().style.cursor = "pointer";
      const feature = e.features?.[0];
      if (!feature || feature.geometry.type !== "Point") {
        return;
      }
      const props = feature.properties as unknown as Partial<PointFeatureProperties> | undefined;
      const label = props?.label ?? "";
      const sublabel = props?.sublabel ?? "";
      hoverPopup?.remove();
      hoverPopup = new maplibregl.Popup({ closeButton: false, closeOnClick: false, offset: 10 })
        .setLngLat(feature.geometry.coordinates as [number, number])
        .setHTML(
          sublabel
            ? `<strong>${label}</strong><div style="opacity:0.8;font-size:11px">${sublabel}</div>`
            : `<strong>${label}</strong>`,
        )
        .addTo(map);
    });
    map.on("mouseleave", UNCLUSTERED_LAYER_ID, () => {
      map.getCanvas().style.cursor = "";
      hoverPopup?.remove();
      hoverPopup = null;
    });
  }

  function refreshSource(): void {
    if (disposed || activeMapId === null) {
      return;
    }
    const source = map.getSource(SOURCE_ID) as GeoJSONSource | undefined;
    if (!source) {
      return;
    }

    const features: PointFeature[] = [];
    for (const layer of enabledLayers) {
      const cached = cache.get(`${layer}:${activeMapId}`);
      if (!cached) {
        continue;
      }
      for (const feature of cached) {
        if (enabledKinds !== null && !enabledKinds.has(feature.properties.kind)) {
          continue;
        }
        features.push(feature);
      }
    }

    visibleCount = features.length;
    source.setData({
      type: "FeatureCollection",
      features,
    } as unknown as Parameters<GeoJSONSource["setData"]>[0]);
  }

  async function fetchLayer(layer: PointLayerName, mapId: number): Promise<void> {
    const key = `${layer}:${mapId}`;
    if (cache.has(key)) {
      return;
    }
    const existing = inflight.get(key);
    if (existing) {
      return existing;
    }

    const promise = (async () => {
      try {
        const res = await fetchFn(`/api/layers/${layer}?map=${mapId}`);
        if (!res.ok) {
          return;
        }
        const payload = (await res.json()) as PointFeatureCollection;
        if (!disposed) {
          cache.set(key, payload.features ?? []);
        }
      } finally {
        inflight.delete(key);
      }
    })();

    inflight.set(key, promise);
    return promise;
  }

  return {
    async loadMap(mapId: number): Promise<void> {
      if (disposed) {
        return;
      }
      activeMapId = mapId;
      await Promise.all([...enabledLayers].map((layer) => fetchLayer(layer, mapId)));
      refreshSource();
    },

    setEnabledLayers(layers: ReadonlySet<PointLayerName>): void {
      enabledLayers = new Set(layers);
      if (activeMapId !== null) {
        void this.loadMap(activeMapId);
      } else {
        refreshSource();
      }
    },

    setEnabledKinds(kinds: ReadonlySet<string> | null): void {
      enabledKinds = kinds === null ? null : new Set(kinds);
      refreshSource();
    },

    getStats(): PointsLayerStats {
      let totalFeatures = 0;
      for (const features of cache.values()) {
        totalFeatures += features.length;
      }
      return {
        loadedKeys: cache.size,
        totalFeatures,
        visibleFeatures: visibleCount,
      };
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      hoverPopup?.remove();
      hoverPopup = null;
      for (const layerId of [UNCLUSTERED_LAYER_ID, CLUSTER_COUNT_LAYER_ID, CLUSTER_LAYER_ID]) {
        if (map.getLayer(layerId)) {
          map.removeLayer(layerId);
        }
      }
      if (map.getSource(SOURCE_ID)) {
        map.removeSource(SOURCE_ID);
      }
      cache.clear();
      inflight.clear();
    },
  };
}
