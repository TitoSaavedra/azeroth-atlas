/**
 * MapLibre overlay of the "Show loading chunks" debug option: one GeoJSON source with the building chunks and foliage
 * tiles as polygons, drawn with a fill layer and outline layers, plus a counter panel fed through a callback.
 *
 * The overlay exists only while it is enabled. Enabling adds the source, the layers and a 250 ms timer; disabling (or
 * removing the map) removes all of them. While disabled, nothing here runs.
 *
 * @remarks The overlay needs the map style loaded: the caller enables it from the map's `load` handler. Labels are not
 * drawn because the map style has no glyphs (`world-map.ts` uses a raster-only style).
 */
import type {
  FilterSpecification,
  GeoJSONSource,
  LayerSpecification,
  Map as MapLibreMap,
} from "maplibre-gl";
import { log } from "../log";
import {
  summarizeChunkDebug,
  toChunkDebugFeatures,
  type BuildingsDebugSnapshot,
  type ChunkDebugCounts,
  type FoliageDebugSnapshot,
} from "./chunk-debug";

/** Id of the GeoJSON source holding the chunk polygons. */
export const CHUNK_DEBUG_SOURCE_ID = "wowmap-chunk-debug";

/** Ids of the layers drawn over the map, bottom to top. */
export const CHUNK_DEBUG_LAYER_IDS = [
  "wowmap-chunk-debug-fill",
  "wowmap-chunk-debug-foliage-outline",
  "wowmap-chunk-debug-buildings-outline",
  "wowmap-chunk-debug-evicted-outline",
] as const;

/** Interval in milliseconds between two snapshots while the overlay is enabled. */
export const CHUNK_DEBUG_UPDATE_MS = 250;

/** Outline width of building chunks, in CSS pixels. Wider than foliage so both read when they overlap. */
const BUILDINGS_OUTLINE_WIDTH = 3;

/** Outline width of foliage tiles, in CSS pixels. */
const FOLIAGE_OUTLINE_WIDTH = 1.5;

/** Outline width of evicted atlas pages, drawn dashed. */
const EVICTED_OUTLINE_WIDTH = 2;

/**
 * The layer data the overlay reads: the two layer handles' snapshot methods.
 */
export interface ChunkDebugSources {
  /** Buildings layer; read for its chunk snapshot. */
  readonly buildings: { getDebugChunks(): BuildingsDebugSnapshot };
  /** Foliage layer; read for its tile and page snapshot. */
  readonly foliage: { getDebugChunks(): FoliageDebugSnapshot };
}

/** Options for {@link createChunkDebugOverlay}. */
export interface ChunkDebugOverlayOptions {
  /** The MapLibre map to draw on. Its style must be loaded before {@link ChunkDebugOverlayHandle.setEnabled} is called. */
  readonly map: MapLibreMap;
  /** Side of the world in cells, for the cell-to-lng/lat conversion. */
  readonly sizeAdt: number;
  /** The layers to read. */
  readonly sources: ChunkDebugSources;
  /** Notified after every snapshot with the counters, and with `null` when the overlay is disabled. */
  readonly onCounts: (counts: ChunkDebugCounts | null) => void;
}

/** Handle returned by {@link createChunkDebugOverlay}. */
export interface ChunkDebugOverlayHandle {
  /**
   * Turn the overlay on or off. Idempotent. Turning it on adds the source, the layers and the timer and takes a first
   * snapshot at once; turning it off removes them and reports `null` counts.
   *
   * @param enabled - True to draw the overlay; false to remove it.
   */
  setEnabled(enabled: boolean): void;
  /**
   * Tell whether the overlay is currently drawn.
   *
   * @returns True while the source, the layers and the timer exist.
   */
  isEnabled(): boolean;
  /**
   * Remove the overlay if it is drawn. Safe to call more than once; the map itself is not removed.
   */
  remove(): void;
}

/**
 * Build the layer definitions of the overlay. Colours come from each feature's `color` property, so the style needs no
 * per-state expressions.
 *
 * @returns The four layer specifications in {@link CHUNK_DEBUG_LAYER_IDS} order, without their source.
 */
function overlayLayers(): LayerSpecification[] {
  const notEvicted: FilterSpecification = ["!=", ["get", "state"], "evicted"];
  return [
    {
      id: CHUNK_DEBUG_LAYER_IDS[0],
      type: "fill",
      source: CHUNK_DEBUG_SOURCE_ID,
      paint: {
        "fill-color": ["get", "color"],
        "fill-opacity": ["match", ["get", "kind"], "buildings", 0.2, 0.1],
      },
    },
    {
      id: CHUNK_DEBUG_LAYER_IDS[1],
      type: "line",
      source: CHUNK_DEBUG_SOURCE_ID,
      filter: ["all", ["==", ["get", "kind"], "foliage"], notEvicted],
      paint: {
        "line-color": ["get", "color"],
        "line-width": FOLIAGE_OUTLINE_WIDTH,
        "line-opacity": 0.9,
      },
    },
    {
      id: CHUNK_DEBUG_LAYER_IDS[2],
      type: "line",
      source: CHUNK_DEBUG_SOURCE_ID,
      filter: ["all", ["==", ["get", "kind"], "buildings"], notEvicted],
      paint: {
        "line-color": ["get", "color"],
        "line-width": BUILDINGS_OUTLINE_WIDTH,
        "line-opacity": 0.95,
      },
    },
    {
      id: CHUNK_DEBUG_LAYER_IDS[3],
      type: "line",
      source: CHUNK_DEBUG_SOURCE_ID,
      filter: ["==", ["get", "state"], "evicted"],
      paint: {
        "line-color": ["get", "color"],
        "line-width": EVICTED_OUTLINE_WIDTH,
        "line-dasharray": [2, 2],
      },
    },
  ];
}

/**
 * Create the loading-chunks overlay for a map. Nothing is added to the map until {@link ChunkDebugOverlayHandle.setEnabled}
 * is called with `true`.
 *
 * @param options - The map, the world size, the layers to read and the counter callback.
 * @returns A handle to switch the overlay on and off.
 */
export function createChunkDebugOverlay(options: ChunkDebugOverlayOptions): ChunkDebugOverlayHandle {
  const { map, sizeAdt, sources, onCounts } = options;
  let enabled = false;
  let timerId: ReturnType<typeof setInterval> | null = null;

  /**
   * Read both layers, push the features to the source and report the counters.
   */
  function update(): void {
    if (!enabled) {
      return;
    }
    const source = map.getSource<GeoJSONSource>(CHUNK_DEBUG_SOURCE_ID);
    if (source === undefined) {
      return;
    }
    const buildings = sources.buildings.getDebugChunks();
    const foliage = sources.foliage.getDebugChunks();
    const items = [...buildings.chunks, ...foliage.tiles];
    source.setData(toChunkDebugFeatures(items, sizeAdt));
    onCounts(summarizeChunkDebug(buildings, foliage));
  }

  /**
   * Add the source and the layers and start the update timer. Does nothing when already drawn.
   */
  function attach(): void {
    map.addSource(CHUNK_DEBUG_SOURCE_ID, {
      type: "geojson",
      data: { type: "FeatureCollection", features: [] },
    });
    for (const layer of overlayLayers()) {
      map.addLayer(layer);
    }
    enabled = true;
    timerId = setInterval(update, CHUNK_DEBUG_UPDATE_MS);
    update();
  }

  /**
   * Stop the timer and remove the layers and the source, then report that there are no counters.
   */
  function detach(): void {
    enabled = false;
    if (timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
    for (const id of [...CHUNK_DEBUG_LAYER_IDS].reverse()) {
      if (map.getLayer(id) !== undefined) {
        map.removeLayer(id);
      }
    }
    if (map.getSource(CHUNK_DEBUG_SOURCE_ID) !== undefined) {
      map.removeSource(CHUNK_DEBUG_SOURCE_ID);
    }
    onCounts(null);
  }

  return {
    /**
     * Turn the overlay on or off; see {@link ChunkDebugOverlayHandle.setEnabled}.
     *
     * @param next - True to draw the overlay; false to remove it.
     */
    setEnabled(next: boolean): void {
      if (next === enabled) {
        return;
      }
      if (next) {
        attach();
      } else {
        detach();
      }
      log.debug("chunk debug overlay toggled", { enabled: next, intervalMs: CHUNK_DEBUG_UPDATE_MS });
    },
    /**
     * Tell whether the overlay is drawn; see {@link ChunkDebugOverlayHandle.isEnabled}.
     *
     * @returns True while the overlay is drawn.
     */
    isEnabled(): boolean {
      return enabled;
    },
    /**
     * Remove the overlay if it is drawn; see {@link ChunkDebugOverlayHandle.remove}.
     */
    remove(): void {
      if (enabled) {
        detach();
      }
    },
  };
}
