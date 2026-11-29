import {
  Map as MapLibreMap,
  NavigationControl,
  type RasterSourceSpecification,
  type StyleSpecification,
} from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { log } from "../log";
import {
  easeInOutCubic,
  FIT_PADDING_PX,
  flyDurationMs,
  MAX_BOUNDS_MARGIN_ADT,
  worldBounds,
  worldTileUrlTemplate,
  type CameraController,
  type LngLatBounds,
  type WorldDescriptor,
} from "./world-geometry";

/** Overzoom allowed beyond the top tile zoom (tiles are upscaled, not fetched). */
const OVERZOOM_LEVELS = 2;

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

/** The MapLibre map as the rest of the app sees it: a camera to fly with, and its lifecycle. */
export interface WorldMapHandle extends CameraController {
  remove(): void;
}

/** MapLibre bounds are [west, south, east, north]; the geometry module returns [sw, ne]. */
function toSourceBounds([[west, south], [east, north]]: LngLatBounds): [number, number, number, number] {
  return [west, south, east, north];
}

function readBackgroundColor(): string {
  const token = getComputedStyle(document.documentElement).getPropertyValue("--map-bg").trim();
  return token || FALLBACK_BACKGROUND;
}

/** True when the user asked the system for less motion. MapLibre would also honor it, but the duration is explicit. */
function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Style with no external resources: one raster source for the whole world pyramid, over a solid background.
 * No glyphs, no sprites, no network calls except the tiles of this server.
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
 * Creates a MapLibre map on `container` showing the whole world pyramid, fitted to the world on load. Zoom out goes
 * down to zoom 0 and panning is limited to the world square plus a margin, so no continent is clamped out of view.
 * 2D only (no pitch). The caller owns the handle and must call `remove()` on it.
 */
export function createWorldMap(
  container: HTMLElement,
  world: WorldDescriptor,
  labels: ControlLabels,
): WorldMapHandle {
  const started = performance.now();
  const maxZoom = world.maxZoom + OVERZOOM_LEVELS;
  const instance = new MapLibreMap({
    container,
    style: worldStyle(world),
    bounds: worldBounds(world.sizeAdt),
    maxBounds: worldBounds(world.sizeAdt, MAX_BOUNDS_MARGIN_ADT),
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

  log.info("world map created", { durationMs: Math.round(performance.now() - started) });

  return {
    flyTo(bounds: LngLatBounds): void {
      instance.fitBounds(toSourceBounds(bounds), {
        duration: flyDurationMs(prefersReducedMotion()),
        padding: FIT_PADDING_PX,
        easing: easeInOutCubic,
        essential: false,
      });
    },
    remove(): void {
      instance.remove();
    },
  };
}
