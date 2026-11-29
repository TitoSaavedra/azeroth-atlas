import {
  Map as MapLibreMap,
  NavigationControl,
  type RasterSourceSpecification,
  type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { log } from "../log";
import {
  terrainBounds,
  terrainTileUrlTemplate,
  type LngLatBounds,
  type RenderableMap,
} from "./terrain-geometry";

/** Overzoom allowed beyond the native tile zoom (tiles are upscaled, not fetched). */
const OVERZOOM_LEVELS = 2;

/** Pan limit: half an ADT beyond the edges of the terrain. */
const PAN_PADDING_ADT = 0.5;

/** Used only when the `--map-bg` token is missing. */
const FALLBACK_BACKGROUND = "#0a0e13";

/** Cross-fade of a tile when it arrives, in ms. */
const RASTER_FADE_MS = 150;

/** Translated labels of the navigation buttons (MapLibre's English defaults are replaced). */
export interface ControlLabels {
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly resetNorth: string;
}

/** MapLibre bounds are [west, south, east, north]; the geometry module returns [sw, ne]. */
function toSourceBounds([[west, south], [east, north]]: LngLatBounds): [number, number, number, number] {
  return [west, south, east, north];
}

function readBackgroundColor(): string {
  const token = getComputedStyle(document.documentElement).getPropertyValue("--map-bg").trim();
  return token || FALLBACK_BACKGROUND;
}

/**
 * Style with no external resources: one raster source, drawn over a solid background.
 * No glyphs, no sprites, no network calls except the tiles of this server.
 */
function terrainStyle(map: RenderableMap): StyleSpecification {
  const source: RasterSourceSpecification = {
    type: "raster",
    tiles: [terrainTileUrlTemplate(map)],
    tileSize: map.tileSize,
    scheme: "xyz",
    minzoom: map.minZoom,
    maxzoom: map.maxZoom,
    bounds: toSourceBounds(terrainBounds(map)),
  };
  return {
    version: 8,
    sources: { terrain: source },
    layers: [
      { id: "background", type: "background", paint: { "background-color": readBackgroundColor() } },
      {
        id: "terrain",
        type: "raster",
        source: "terrain",
        paint: { "raster-resampling": "linear", "raster-fade-duration": RASTER_FADE_MS },
      },
    ],
  };
}

/**
 * Sets the title and accessible name of the navigation buttons. MapLibre reads its
 * locale table only once, when the control is added, so language changes call this.
 */
export function applyControlLabels(container: HTMLElement, labels: ControlLabels): void {
  const targets: Array<[string, string]> = [
    [".maplibregl-ctrl-zoom-in", labels.zoomIn],
    [".maplibregl-ctrl-zoom-out", labels.zoomOut],
    [".maplibregl-ctrl-compass", labels.resetNorth],
  ];
  for (const [selector, label] of targets) {
    const button = container.querySelector<HTMLButtonElement>(`button${selector}`);
    if (!button) {
      log.warn("map control button not found", { selector });
      continue;
    }
    button.title = label;
    button.setAttribute("aria-label", label);
  }
}

/**
 * Creates a MapLibre map on `container` showing the terrain of `map`: fitted to the
 * ADT bounds on load, panning limited to half an ADT past the edges, 2D only (no
 * pitch). The caller owns the returned map and must call `remove()` on it.
 */
export function createTerrainMap(
  container: HTMLElement,
  map: RenderableMap,
  labels: ControlLabels,
): MapLibreMap {
  const started = performance.now();
  const instance = new MapLibreMap({
    container,
    style: terrainStyle(map),
    bounds: terrainBounds(map),
    maxBounds: terrainBounds(map, PAN_PADDING_ADT),
    minZoom: map.minZoom,
    maxZoom: map.maxZoom + OVERZOOM_LEVELS,
    maxPitch: 0,
    pitchWithRotate: false,
    touchPitch: false,
    renderWorldCopies: false,
    attributionControl: false,
  });

  instance.addControl(
    new NavigationControl({ showZoom: true, showCompass: true, visualizePitch: false }),
    "top-right",
  );
  applyControlLabels(container, labels);

  instance.on("error", (event) => {
    log.warn("terrain map error", { err: event.error, mapId: map.id });
  });

  log.info("terrain map created", { mapId: map.id, durationMs: Math.round(performance.now() - started) });
  return instance;
}
