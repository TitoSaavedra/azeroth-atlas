import type { GeoJSONSource, Map as MapLibreMap } from "maplibre-gl";

/** Faction territory classification for a WoW zone. */
export type ZoneFaction = "alliance" | "horde" | "contested";

/** Metadata for a single zone label and level bracket. */
export interface ZoneInfo {
  readonly id: number;
  readonly mapId: number;
  readonly name: string;
  readonly minLevel: number;
  readonly maxLevel: number;
  readonly faction: ZoneFaction;
  readonly lng: number;
  readonly lat: number;
}

/** Controller for zone labels, faction tinting, and "Where to level" filtering. */
export interface ZonesLayerController {
  /**
   * Replace the list of zones rendered on the map.
   *
   * @param zones - Zone metadata entries.
   */
  setZones(zones: readonly ZoneInfo[]): void;
  /**
   * Highlight zones matching a character level (or `null` to clear).
   *
   * @param level - Player level (`1..60`), or `null` to disable level filter.
   */
  setPlayerLevel(level: number | null): void;
  /**
   * Toggle visibility of zone labels.
   *
   * @param visible - True to show zone labels; false to hide.
   */
  setVisible(visible: boolean): void;
  /**
   * Return total and highlighted zone counts.
   *
   * @returns Zone counts snapshot.
   */
  getStats(): { readonly totalZones: number; readonly highlightedZones: number };
  /** Remove MapLibre layer and source. */
  dispose(): void;
}

/**
 * Determine whether a zone's level bracket is suitable for the given character level.
 *
 * @param zone - Zone metadata.
 * @param level - Character level.
 * @returns True if `level` falls within `[minLevel, maxLevel]`.
 */
export function isZoneSuitableForLevel(zone: ZoneInfo, level: number): boolean {
  return level >= zone.minLevel && level <= zone.maxLevel;
}

const SOURCE_ID = "wowmap-zones";
const LABEL_LAYER_ID = "wowmap-zone-labels";

/**
 * Create a MapLibre layer rendering zone names, level brackets, faction colors,
 * and "Where to level" highlighting.
 *
 * @param map - Target MapLibre map instance.
 * @returns Controller to update zones, player level filter, visibility, and disposal.
 */
export function createZonesLayer(map: MapLibreMap): ZonesLayerController {
  let zones: readonly ZoneInfo[] = [];
  let playerLevel: number | null = null;
  let visible = true;
  let highlightedCount = 0;
  let disposed = false;

  if (!map.getSource(SOURCE_ID)) {
    map.addSource(SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
  }

  if (!map.getLayer(LABEL_LAYER_ID)) {
    map.addLayer({
      id: LABEL_LAYER_ID,
      type: "symbol",
      source: SOURCE_ID,
      layout: {
        "text-field": ["get", "title"],
        "text-size": ["case", ["==", ["get", "highlighted"], true], 14, 12],
        "text-allow-overlap": false,
      },
      paint: {
        "text-color": [
          "match",
          ["get", "faction"],
          "alliance",
          "#60a5fa",
          "horde",
          "#f87171",
          "#fbbf24",
        ],
        "text-halo-color": "#090d16",
        "text-halo-width": 1.5,
        "text-opacity": ["case", ["==", ["get", "dimmed"], true], 0.3, 1.0],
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

    if (!visible) {
      highlightedCount = 0;
      source.setData({ type: "FeatureCollection", features: [] } as unknown as Parameters<
        GeoJSONSource["setData"]
      >[0]);
      return;
    }

    let nextHighlighted = 0;
    const features = zones.map((z) => {
      const suitable = playerLevel !== null && isZoneSuitableForLevel(z, playerLevel);
      if (suitable) {
        nextHighlighted += 1;
      }
      return {
        type: "Feature" as const,
        geometry: { type: "Point" as const, coordinates: [z.lng, z.lat] },
        properties: {
          id: z.id,
          title: `${z.name} (${z.minLevel}–${z.maxLevel})`,
          faction: z.faction,
          highlighted: suitable,
          dimmed: playerLevel !== null && !suitable,
        },
      };
    });

    highlightedCount = nextHighlighted;
    source.setData({
      type: "FeatureCollection",
      features,
    } as unknown as Parameters<GeoJSONSource["setData"]>[0]);
  }

  return {
    setZones(next: readonly ZoneInfo[]): void {
      zones = next;
      refresh();
    },

    setPlayerLevel(level: number | null): void {
      playerLevel = level;
      refresh();
    },

    setVisible(nextVisible: boolean): void {
      visible = nextVisible;
      refresh();
    },

    getStats(): { readonly totalZones: number; readonly highlightedZones: number } {
      return { totalZones: zones.length, highlightedZones: highlightedCount };
    },

    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      if (map.getLayer(LABEL_LAYER_ID)) {
        map.removeLayer(LABEL_LAYER_ID);
      }
      if (map.getSource(SOURCE_ID)) {
        map.removeSource(SOURCE_ID);
      }
    },
  };
}
