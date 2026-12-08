import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";

/** Supported transport route categories. */
export type TransportKind = "flight" | "boat" | "zeppelin";

/** Single transport route connecting two coordinates. */
export interface TransportRoute {
  readonly id: string;
  readonly kind: TransportKind;
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly coordinates: readonly (readonly [number, number])[];
}

/** Runtime statistics for {@link TransportLayerController}. */
export interface TransportLayerStats {
  readonly totalRoutes: number;
  readonly visibleRoutes: number;
  readonly hoveredRouteId: string | null;
}

/** Controller for dashed transport routes with hover arrows. */
export interface TransportLayerController {
  /**
   * Replace the full set of transport routes.
   *
   * @param routes - Transport routes to render.
   */
  setRoutes(routes: readonly TransportRoute[]): void;
  /**
   * Filter visible transport kinds.
   *
   * @param kinds - Active transport kinds.
   */
  setEnabledKinds(kinds: ReadonlySet<TransportKind>): void;
  /**
   * Highlight a specific route on hover (or `null` to clear).
   *
   * @param routeId - Route ID or `null`.
   */
  setHoveredRouteId(routeId: string | null): void;
  /**
   * Return current route counts and hover state.
   *
   * @returns Transport layer stats snapshot.
   */
  getStats(): TransportLayerStats;
  /** Remove MapLibre layers/source and listeners. */
  dispose(): void;
}

/** Options for {@link createTransportLayer}. */
export interface CreateTransportLayerOptions {
  readonly map: MapLibreMap;
  readonly initialKinds?: ReadonlySet<TransportKind>;
}

const SOURCE_ID = "wowmap-transport-routes";
const LINE_LAYER_ID = "wowmap-transport-lines";
const ARROW_LAYER_ID = "wowmap-transport-arrows";

/**
 * Create a MapLibre layer rendering dashed flight, boat, and zeppelin routes with
 * directional arrows that highlight on hover.
 *
 * @param options - Layer initialization options.
 * @returns Controller to manage routes, filters, hover, and disposal.
 */
export function createTransportLayer(options: CreateTransportLayerOptions): TransportLayerController {
  const { map } = options;
  let routes: readonly TransportRoute[] = [];
  let enabledKinds: ReadonlySet<TransportKind> = new Set(
    options.initialKinds ?? ["flight", "boat", "zeppelin"],
  );
  let hoveredRouteId: string | null = null;
  let visibleCount = 0;
  let disposed = false;

  if (!map.getSource(SOURCE_ID)) {
    map.addSource(SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }

  if (!map.getLayer(LINE_LAYER_ID)) {
    map.addLayer({
      id: LINE_LAYER_ID,
      type: "line",
      source: SOURCE_ID,
      paint: {
        "line-color": [
          "match",
          ["get", "kind"],
          "flight",
          "#f5c542",
          "boat",
          "#38bdf8",
          "zeppelin",
          "#fb923c",
          "#e2e8f0",
        ],
        "line-width": ["case", ["==", ["get", "hovered"], true], 3.5, 2],
        "line-opacity": ["case", ["==", ["get", "hovered"], true], 1.0, 0.72],
        "line-dasharray": [2, 2],
      },
    });
  }

  if (!map.getLayer(ARROW_LAYER_ID)) {
    map.addLayer({
      id: ARROW_LAYER_ID,
      type: "symbol",
      source: SOURCE_ID,
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 90,
        "text-field": "➤",
        "text-size": ["case", ["==", ["get", "hovered"], true], 15, 11],
        "text-keep-upright": false,
      },
      paint: {
        "text-color": [
          "match",
          ["get", "kind"],
          "flight",
          "#fff3b0",
          "boat",
          "#bae6fd",
          "zeppelin",
          "#fed7aa",
          "#ffffff",
        ],
        "text-opacity": ["case", ["==", ["get", "hovered"], true], 1.0, 0.85],
      },
    });
  }

  function refresh(): void {
    if (disposed) {
      return;
    }
    const source = map.getSource(SOURCE_ID) as GeoJSONSource | undefined;
    if (!source) {
      return;
    }

    const features = routes
      .filter((r) => enabledKinds.has(r.kind))
      .map((r) => ({
        type: "Feature" as const,
        geometry: {
          type: "LineString" as const,
          coordinates: r.coordinates,
        },
        properties: {
          id: r.id,
          kind: r.kind,
          fromLabel: r.fromLabel,
          toLabel: r.toLabel,
          hovered: r.id === hoveredRouteId,
        },
      }));

    visibleCount = features.length;
    source.setData({
      type: "FeatureCollection",
      features,
    } as unknown as Parameters<GeoJSONSource["setData"]>[0]);
  }

  if (typeof map.on === "function") {
    map.on("mouseenter", LINE_LAYER_ID, (e) => {
      map.getCanvas().style.cursor = "pointer";
      const id = e.features?.[0]?.properties?.id;
      if (typeof id === "string" && id !== hoveredRouteId) {
        hoveredRouteId = id;
        refresh();
      }
    });
    map.on("mouseleave", LINE_LAYER_ID, () => {
      map.getCanvas().style.cursor = "";
      if (hoveredRouteId !== null) {
        hoveredRouteId = null;
        refresh();
      }
    });
  }

  return {
    setRoutes(next: readonly TransportRoute[]): void {
      routes = next;
      refresh();
    },

    setEnabledKinds(kinds: ReadonlySet<TransportKind>): void {
      enabledKinds = new Set(kinds);
      refresh();
    },

    setHoveredRouteId(routeId: string | null): void {
      hoveredRouteId = routeId;
      refresh();
    },

    getStats(): TransportLayerStats {
      return {
        totalRoutes: routes.length,
        visibleRoutes: visibleCount,
        hoveredRouteId,
      };
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      for (const layerId of [ARROW_LAYER_ID, LINE_LAYER_ID]) {
        if (map.getLayer(layerId)) {
          map.removeLayer(layerId);
        }
      }
      if (map.getSource(SOURCE_ID)) {
        map.removeSource(SOURCE_ID);
      }
    },
  };
}
