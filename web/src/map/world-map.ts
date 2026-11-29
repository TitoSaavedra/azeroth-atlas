import {
  Map as MapLibreMap,
  NavigationControl,
  setWorkerUrl,
  type RasterSourceSpecification,
  type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
// MapLibre runs its own worker. Vite bundles it into one self-contained file and gives its URL, so the page never asks
// the server for a worker file that the build does not ship.
import mapWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { log } from "../log";
import { createWaterLayer } from "./water-layer";
import {
  easeInOutCubic,
  FIT_PADDING_PX,
  flyDurationMs,
  continentsBounds,
  panLimitBounds,
  worldBounds,
  worldTileUrlTemplate,
  type CameraController,
  type LngLatBounds,
  type PlacedMap,
  type WorldDescriptor,
} from "./world-geometry";

setWorkerUrl(mapWorkerUrl);

/** Overzoom allowed beyond the top tile zoom (tiles are upscaled, not fetched). */
const OVERZOOM_LEVELS = 2;

/** Used only when the `--map-bg` token is missing. */
const FALLBACK_BACKGROUND = "#0a0e13";

/** Cross-fade of a tile when it arrives, in ms. */
const RASTER_FADE_MS = 150;

/**
 * Translated labels of the navigation buttons. MapLibre's English defaults are replaced with these.
 */
export interface ControlLabels {
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly resetNorth: string;
}

/**
 * The MapLibre map as the rest of the app sees it: a camera to fly with, and its lifecycle.
 */
export interface WorldMapHandle extends CameraController {
  remove(): void;
}

/**
 * Convert geometry bounds to the order MapLibre takes.
 *
 * @param bounds - [south-west, north-east] bounds.
 * @returns [west, south, east, north].
 */
function toSourceBounds([[west, south], [east, north]]: LngLatBounds): [number, number, number, number] {
  return [west, south, east, north];
}

/**
 * Read the background colour of the map from the `--map-bg` token.
 *
 * @returns The colour, or {@link FALLBACK_BACKGROUND} when the token is missing.
 */
function readBackgroundColor(): string {
  const token = getComputedStyle(document.documentElement).getPropertyValue("--map-bg").trim();
  return token || FALLBACK_BACKGROUND;
}

/**
 * Tell whether the user asked the system for less motion.
 *
 * MapLibre would honour it too, but the duration is passed explicitly, so the rule is visible here.
 *
 * @returns True when `prefers-reduced-motion: reduce` matches.
 */
function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Build the style with no external resources: one raster source for the whole world pyramid over a solid background.
 *
 * @param world - The world descriptor.
 * @returns A version 8 style with no glyphs, sprites or outside requests except the tiles of this server.
 */
function worldStyle(world: WorldDescriptor): StyleSpecification {
  const source: RasterSourceSpecification = {
    type: "raster",
    tiles: [worldTileUrlTemplate(world)],
    tileSize: world.tileSize,
    scheme: "xyz",
    minzoom: world.minZoom,
    maxzoom: world.maxZoom,
    bounds: toSourceBounds(worldBounds(world.sizeAdt)),
  };
  return {
    version: 8,
    sources: { world: source },
    layers: [
      { id: "background", type: "background", paint: { "background-color": readBackgroundColor() } },
      {
        id: "world",
        type: "raster",
        source: "world",
        paint: { "raster-resampling": "linear", "raster-fade-duration": RASTER_FADE_MS },
      },
    ],
  };
}

/**
 * Set the title and accessible name of the navigation buttons.
 *
 * MapLibre reads its locale table only once, when the control is added, so language changes call this.
 *
 * @param container - The element that holds the map.
 * @param labels - The translated labels.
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
 * Create a MapLibre map on `container`, fitted on load to the continents in `maps`, so the owner sees land at once.
 *
 * Zoom out goes down to the world's minimum zoom and panning is limited to the world square, inset from the antimeridian
 * (see {@link panLimitBounds}), so no continent is clamped out of view. The map is 2D only (no pitch). The animated water is added under the tiles once the style has
 * loaded. The caller owns the handle and must call `remove()` on it.
 *
 * @param container - The element to draw in.
 * @param world - The world descriptor.
 * @param maps - The placed maps; the bounds of their continents set the first view (see {@link continentsBounds}).
 * @param labels - The translated navigation labels.
 * @returns The handle to fly the camera and to remove the map.
 */
export function createWorldMap(
  container: HTMLElement,
  world: WorldDescriptor,
  maps: readonly PlacedMap[],
  labels: ControlLabels,
): WorldMapHandle {
  const started = performance.now();
  const maxZoom = world.maxZoom + OVERZOOM_LEVELS;
  const instance = new MapLibreMap({
    container,
    style: worldStyle(world),
    bounds: continentsBounds(maps, world.sizeAdt),
    fitBoundsOptions: { padding: FIT_PADDING_PX },
    maxBounds: panLimitBounds(world.sizeAdt),
    minZoom: world.minZoom,
    maxZoom,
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
    log.warn("world map error", { err: event.error });
  });

  // The animated sea sits under the tiles: transparent water in the tiles shows it.
  const water = createWaterLayer({ sizeAdt: world.sizeAdt, reducedMotion: prefersReducedMotion() });
  instance.once("load", () => {
    instance.addLayer(water.layer, "world");
    water.start(instance);
  });

  log.info("world map created", { durationMs: Math.round(performance.now() - started) });

  return {
    /**
     * Fly the camera to bounds, eased over {@link FLY_DURATION_MS}, or jump when motion is reduced.
     *
     * @param bounds - The bounds to fit, as [south-west, north-east].
     */
    flyTo(bounds: LngLatBounds): void {
      instance.fitBounds(toSourceBounds(bounds), {
        duration: flyDurationMs(prefersReducedMotion()),
        padding: FIT_PADDING_PX,
        easing: easeInOutCubic,
        essential: false,
      });
    },
    /**
     * Stop the water animation and remove the MapLibre map from the page.
     */
    remove(): void {
      water.stop();
      instance.remove();
    },
  };
}
