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
import type { AnnotationDto } from "../api/annotations";
import { log } from "../log";
import type { AnnotationCamera } from "./annotation-context";
import type { AnnotationToolType } from "./annotation-geometry";
import { createAnnotationOverlay, type AnnotationDraftPreview } from "./annotation-overlay";
import type { GridCursorInfo } from "./grid-math";
import { createGridOverlay } from "./grid-overlay";
import { createWaterLayer } from "./water-layer";
import {
  cameraTargetForRect,
  cellEdgeToLat,
  cellEdgeToLng,
  continentsBounds,
  continentsCellRect,
  easeInOutCubic,
  FIT_PADDING_PX,
  fitZoomForRect,
  flyDurationMs,
  panLimitBounds,
  panLimitBoundsForViewport,
  worldBounds,
  worldTileUrlTemplate,
  type CameraController,
  type CellRect,
  type LngLat,
  type LngLatBounds,
  type PlacedMap,
  type ViewportSize,
  type WorldDescriptor,
} from "./world-geometry";

setWorkerUrl(mapWorkerUrl);

/** Overzoom allowed beyond the top tile zoom (tiles are upscaled, not fetched). */
const OVERZOOM_LEVELS = 2;

/** Used only when the `--map-bg` token is missing (matches the deep-ocean abyss fallback). */
const FALLBACK_BACKGROUND = "#1a4559";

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
 * Optional callbacks for review annotation drawing and selection events emitted from the map overlay.
 */
export interface WorldMapOptions {
  readonly onAnnotationDraftComplete?: (toolType: AnnotationToolType, lngLatPoints: LngLat[]) => void;
  readonly onAnnotationSelect?: (id: string) => void;
  readonly onAnnotationDrawCancel?: () => void;
}

/**
 * The MapLibre map as the rest of the app sees it: a camera to fly with, grid/annotation overlay controls,
 * snapshot capture, and its lifecycle.
 */
export interface WorldMapHandle extends CameraController {
  /**
   * Show or hide the `0..sizeAdt` coordinate grid overlay.
   *
   * @param visible - True to show the grid and emit cursor updates; false to hide it.
   */
  setGridVisible(visible: boolean): void;

  /**
   * Replace the saved annotations rendered on the map overlay.
   *
   * @param items - Annotation DTOs to display.
   */
  setAnnotations(items: AnnotationDto[]): void;

  /**
   * Show or hide saved annotations on the overlay.
   *
   * @param visible - True to show annotations; false to hide them.
   */
  setAnnotationsVisible(visible: boolean): void;

  /**
   * Set or clear the in-progress/unsaved draft shape previewed on the overlay.
   *
   * @param draft - Draft tool type and `[lng, lat]` coordinates, or `null` to clear.
   */
  setAnnotationDraft(draft: AnnotationDraftPreview | null): void;

  /**
   * Activate or deactivate interactive annotation drawing on the map.
   *
   * @param tool - Drawing tool type, or `null` to return to normal pan/inspect mode.
   */
  setDrawingTool(tool: AnnotationToolType | null): void;

  /**
   * Highlight the selected annotation by ID on the map overlay.
   *
   * @param id - Annotation ID, or `null` to clear selection.
   */
  setSelectedAnnotationId(id: string | null): void;

  /**
   * Read the current 2D camera state formatted for annotation context capture.
   *
   * @returns Current camera center, zoom, bearing, pitch, and `"2d"` mode.
   */
  getCameraState(): AnnotationCamera;

  /**
   * Composite the WebGL map canvas, visible grid overlay, and annotation overlay into a PNG `Blob`.
   *
   * @returns PNG `Blob` (`image/png`), or `null` if capture fails.
   */
  captureSnapshot(): Promise<Blob | null>;

  /**
   * Tear down overlays, water animation, and the MapLibre map instance.
   */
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
 * Convert a world-cell rectangle to the `[west, south, east, north]` order MapLibre `fitBounds` expects.
 *
 * @param rect - Target rectangle in world cell coordinates.
 * @param sizeAdt - Side of the world in cells.
 * @returns [west, south, east, north] in degrees.
 */
function rectToSourceBounds(rect: CellRect, sizeAdt: number): [number, number, number, number] {
  return [
    cellEdgeToLng(rect.west, sizeAdt),
    cellEdgeToLat(rect.south, sizeAdt),
    cellEdgeToLng(rect.east, sizeAdt),
    cellEdgeToLat(rect.north, sizeAdt),
  ];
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
 * Dynamic camera zoom floor and pan bounds computed from the current map container size.
 */
interface CameraLimits {
  readonly minZoom: number;
  readonly maxBounds: LngLatBounds;
}

/**
 * Compute the camera's minimum zoom and pan limits from the current container dimensions.
 *
 * When `container` has positive width and height, `minZoom` fits the continents into the viewport with
 * {@link FIT_PADDING_PX} and `maxBounds` hugs the continents via {@link panLimitBoundsForViewport}. Otherwise it falls
 * back to `world.minZoom` and {@link panLimitBounds}.
 *
 * @param container - The DOM element holding the map.
 * @param world - The world descriptor.
 * @param maps - The placed maps to keep framed.
 * @param maxZoom - Upper zoom bound (including overzoom) used to clamp `minZoom`.
 * @returns The computed `minZoom` and `maxBounds`.
 */
function computeCameraLimits(
  container: HTMLElement,
  world: WorldDescriptor,
  maps: readonly PlacedMap[],
  maxZoom: number,
): CameraLimits {
  const viewport: ViewportSize = {
    width: container.clientWidth,
    height: container.clientHeight,
  };
  if (viewport.width <= 0 || viewport.height <= 0) {
    return {
      minZoom: world.minZoom,
      maxBounds: panLimitBounds(world.sizeAdt),
    };
  }
  const rect = continentsCellRect(maps, world.sizeAdt);
  const fitZoom = fitZoomForRect(rect, viewport, world.sizeAdt, world.tileSize, FIT_PADDING_PX);
  const minZoom = Math.min(maxZoom, Math.max(world.minZoom, fitZoom));
  const maxBounds = panLimitBoundsForViewport(maps, viewport, minZoom, world.sizeAdt, world.tileSize);
  return { minZoom, maxBounds };
}

/**
 * Create a MapLibre map on `container`, fitted on load to the continents in `maps`, so the owner sees land at once.
 *
 * The minimum zoom and pan limits scale dynamically with the container dimensions via {@link computeCameraLimits} (and
 * update on `"resize"`), keeping the camera framed around the continents with a small sea margin. When the container
 * has no measured size yet, it falls back to `world.minZoom` and {@link panLimitBounds}. The map is 2D only (no pitch).
 * The animated water is added under the tiles once the style has loaded. The caller owns the handle and must call
 * `remove()` on it.
 *
 * @param container - The element to draw in.
 * @param world - The world descriptor.
 * @param maps - The placed maps; the bounds of their continents set the first view (see {@link continentsBounds}).
 * @param labels - The translated navigation labels.
 * @param onCursor - Optional callback notified with cursor world/ADT coordinates while the grid is visible.
 * @param options - Optional annotation drawing/selection callbacks.
 * @returns The handle to fly the camera, toggle overlays, capture snapshots, and remove the map.
 */
export function createWorldMap(
  container: HTMLElement,
  world: WorldDescriptor,
  maps: readonly PlacedMap[],
  labels: ControlLabels,
  onCursor?: (info: GridCursorInfo | null) => void,
  options?: WorldMapOptions,
): WorldMapHandle {
  const started = performance.now();
  const maxZoom = world.maxZoom + OVERZOOM_LEVELS;
  const limits = computeCameraLimits(container, world, maps, maxZoom);
  let currentMinZoom = limits.minZoom;
  let mapRemoved = false;
  const instance = new MapLibreMap({
    container,
    style: worldStyle(world),
    bounds: continentsBounds(maps, world.sizeAdt),
    fitBoundsOptions: { padding: FIT_PADDING_PX },
    maxBounds: limits.maxBounds,
    minZoom: limits.minZoom,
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

  instance.on("resize", () => {
    const next = computeCameraLimits(container, world, maps, maxZoom);
    currentMinZoom = next.minZoom;
    instance.setMinZoom(next.minZoom);
    instance.setMaxBounds(toSourceBounds(next.maxBounds));
    if (instance.getZoom() < next.minZoom) {
      instance.setZoom(next.minZoom);
    }
    log.debug("world map camera limits updated", {
      width: container.clientWidth,
      height: container.clientHeight,
      minZoom: next.minZoom,
      maxBounds: next.maxBounds,
    });
  });

  // The animated sea sits under the tiles: transparent water in the tiles shows it.
  const coastMaskUrl = worldTileUrlTemplate(world).replace("{z}/{x}/{y}", "0/0/0");
  const liquidMaskUrl = `/tiles/world/liquids.png?v=${world.importedAtMs}`;
  const water = createWaterLayer({
    sizeAdt: world.sizeAdt,
    reducedMotion: prefersReducedMotion(),
    coastMaskUrl,
    liquidMaskUrl,
  });
  instance.once("load", () => {
    instance.addLayer(water.layer, "world");
    water.start(instance);
  });

  const gridOverlay = createGridOverlay(container, instance, world.sizeAdt, maps, onCursor ?? (() => {}));
  const annotationOverlay = createAnnotationOverlay(
    {
      container,
      project(lngLat) {
        const projected = instance.project(lngLat);
        return { x: projected.x, y: projected.y };
      },
      unproject(point) {
        const lngLat = instance.unproject([point[0], point[1]]);
        return [lngLat.lng, lngLat.lat];
      },
    },
    {
      onDraftComplete(toolType, lngLatPoints) {
        options?.onAnnotationDraftComplete?.(toolType, lngLatPoints);
      },
      onSelect(id) {
        options?.onAnnotationSelect?.(id);
      },
      onCancel() {
        options?.onAnnotationDrawCancel?.();
      },
      onDragStateChange(dragging) {
        if (mapRemoved) {
          return;
        }
        if (dragging) {
          instance.dragPan.disable();
        } else {
          instance.dragPan.enable();
        }
      },
    },
  );

  function redrawAnnotations(): void {
    annotationOverlay.render();
  }

  instance.on("move", redrawAnnotations);
  instance.on("resize", redrawAnnotations);
  instance.on("render", redrawAnnotations);
  instance.on("click", (event) => {
    annotationOverlay.handleMapClick(event.point.x, event.point.y);
  });
  instance.on("mousemove", (event) => {
    if (mapRemoved) {
      return;
    }
    const hit = annotationOverlay.hitTest(event.point.x, event.point.y);
    instance.getCanvas().style.cursor = hit ? "pointer" : "";
  });

  log.info("world map created", {
    durationMs: Math.round(performance.now() - started),
    minZoom: limits.minZoom,
  });

  return {
    /**
     * Fly the camera to centre and frame `rect`, eased over {@link FLY_DURATION_MS}, or jump when motion is reduced.
     *
     * @param rect - Target rectangle in world cell coordinates.
     * @param paddingPx - Inset padding on each side, in CSS pixels. Defaults to {@link FIT_PADDING_PX}.
     */
    flyTo(rect: CellRect, paddingPx = FIT_PADDING_PX): void {
      const viewport: ViewportSize = {
        width: container.clientWidth,
        height: container.clientHeight,
      };
      const duration = flyDurationMs(prefersReducedMotion());
      if (viewport.width > 0 && viewport.height > 0) {
        const target = cameraTargetForRect(
          rect,
          viewport,
          world.sizeAdt,
          world.tileSize,
          paddingPx,
          currentMinZoom,
          maxZoom,
        );
        log.debug("world map flyTo", {
          rect,
          center: target.center,
          zoom: target.zoom,
          paddingPx,
        });
        instance.flyTo({
          center: target.center,
          zoom: target.zoom,
          duration,
          easing: easeInOutCubic,
          essential: false,
        });
        return;
      }
      log.debug("world map flyTo fallback fitBounds", { rect, paddingPx });
      instance.fitBounds(rectToSourceBounds(rect, world.sizeAdt), {
        duration,
        padding: paddingPx,
        easing: easeInOutCubic,
        essential: false,
      });
    },
    /**
     * Show or hide the `0..sizeAdt` coordinate grid overlay.
     *
     * @param visible - True to display the grid and emit cursor updates; false to hide it.
     */
    setGridVisible(visible: boolean): void {
      gridOverlay.setVisible(visible);
    },
    /**
     * Replace the saved annotations rendered on the map overlay.
     *
     * @param items - Annotation DTOs to display.
     */
    setAnnotations(items: AnnotationDto[]): void {
      annotationOverlay.setAnnotations(items);
    },
    /**
     * Show or hide saved annotations on the overlay.
     *
     * @param visible - True to display annotations; false to hide them.
     */
    setAnnotationsVisible(visible: boolean): void {
      annotationOverlay.setVisible(visible);
      if (!visible) {
        instance.getCanvas().style.cursor = "";
      }
    },
    /**
     * Set or clear the unsaved draft annotation preview shape.
     *
     * @param draft - Draft tool type and `[lng, lat]` coordinates, or `null` to clear.
     */
    setAnnotationDraft(draft: AnnotationDraftPreview | null): void {
      annotationOverlay.setDraftPreview(draft);
    },
    /**
     * Activate or clear interactive annotation drawing mode.
     *
     * @param tool - Active tool type, or `null` to return to pan/inspect mode.
     */
    setDrawingTool(tool: AnnotationToolType | null): void {
      annotationOverlay.setActiveTool(tool);
      if (tool !== null) {
        instance.getCanvas().style.cursor = "";
      }
    },
    /**
     * Highlight the selected annotation by ID on the map overlay.
     *
     * @param id - Selected annotation ID, or `null`.
     */
    setSelectedAnnotationId(id: string | null): void {
      annotationOverlay.setSelectedId(id);
    },
    /**
     * Read the current 2D camera state formatted for annotation context capture.
     *
     * @returns Current camera center, zoom, bearing, pitch, and `"2d"` mode.
     */
    getCameraState(): AnnotationCamera {
      const center = instance.getCenter();
      return {
        center: [center.lng, center.lat],
        zoom: instance.getZoom(),
        bearing: instance.getBearing(),
        pitch: instance.getPitch(),
        mode: "2d",
      };
    },
    /**
     * Composite the WebGL map canvas, visible grid overlay, and annotation overlay into a PNG `Blob`.
     *
     * @returns PNG `Blob` (`image/png`), or `null` if capture fails.
     */
    captureSnapshot(): Promise<Blob | null> {
      if (mapRemoved) {
        log.error("snapshot capture aborted: map already removed");
        return Promise.resolve(null);
      }
      return new Promise((resolve) => {
        let settled = false;
        const finish = (blob: Blob | null): void => {
          if (settled) {
            return;
          }
          settled = true;
          window.clearTimeout(timeoutId);
          resolve(blob);
        };
        const onRender = (): void => {
          if (mapRemoved) {
            log.error("snapshot capture aborted during render: map removed");
            finish(null);
            return;
          }
          try {
            annotationOverlay.render();
            const mapCanvas = instance.getCanvas();
            if (mapCanvas.width <= 0 || mapCanvas.height <= 0) {
              log.error("snapshot capture failed: map canvas has zero dimensions", {
                width: mapCanvas.width,
                height: mapCanvas.height,
              });
              finish(null);
              return;
            }
            const out = document.createElement("canvas");
            out.width = mapCanvas.width;
            out.height = mapCanvas.height;
            const outCtx = out.getContext("2d");
            if (!outCtx) {
              log.error("snapshot capture failed: 2d context unavailable");
              finish(null);
              return;
            }
            outCtx.drawImage(mapCanvas, 0, 0, out.width, out.height);
            if (gridOverlay.isVisible()) {
              const gridCanvas = gridOverlay.getCanvas();
              if (gridCanvas.width > 0 && gridCanvas.height > 0) {
                outCtx.drawImage(gridCanvas, 0, 0, out.width, out.height);
              }
            }
            if (annotationOverlay.isVisible() || annotationOverlay.hasDraftPreview()) {
              const annCanvas = annotationOverlay.getCanvas();
              if (annCanvas.width > 0 && annCanvas.height > 0) {
                outCtx.drawImage(annCanvas, 0, 0, out.width, out.height);
              }
            }
            out.toBlob((blob) => {
              if (!blob) {
                log.error("snapshot capture failed: canvas toBlob returned null");
                finish(null);
                return;
              }
              finish(blob);
            }, "image/png");
          } catch (error) {
            log.error("snapshot capture failed", { err: error });
            finish(null);
          }
        };
        const timeoutId = window.setTimeout(() => {
          instance.off("render", onRender);
          log.error("snapshot capture timed out waiting for map render");
          finish(null);
        }, 2500);
        instance.once("render", onRender);
        instance.triggerRepaint();
      });
    },
    /**
     * Stop the water animation, remove the coordinate grid and annotation overlays, and remove the MapLibre map.
     */
    remove(): void {
      if (mapRemoved) {
        return;
      }
      mapRemoved = true;
      instance.off("move", redrawAnnotations);
      instance.off("resize", redrawAnnotations);
      instance.off("render", redrawAnnotations);
      annotationOverlay.remove();
      gridOverlay.remove();
      water.stop();
      instance.remove();
    },
  };
}
