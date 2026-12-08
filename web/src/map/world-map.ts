import {
  addProjection,
  Map as MapLibreMap,
  NavigationControl,
  removeProjection,
  setWorkerUrl,
  type MapMovementEvent,
  type RasterDEMSourceSpecification,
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
import { createBuildingsLayer, type BuildingsLoadProgress } from "./buildings-layer";
import { createGpuUploadBudget } from "./gpu-upload-budget";
import type { ChunkDebugCounts } from "./chunk-debug";
import { createChunkDebugOverlay } from "./chunk-debug-overlay";
import {
  createFoliageLayer,
  type FoliageLayerStats,
  type FoliageLoadProgress,
  type FoliageRenderSettings,
} from "./foliage-layer";
import { createPointsLayer, type PointsLayerController } from "./points-layer";
import { createTransportLayer, type TransportLayerController } from "./transport-layer";
import { buildDefaultTransportRoutes } from "./transport-data";
import { createZonesLayer, type ZonesLayerController } from "./zones-layer";
import { buildDefaultZones } from "./zones-data";
import type { GridCursorInfo } from "./grid-math";
import { createGridOverlay } from "./grid-overlay";
import { createWasdControls } from "./wasd-controls";
import { createWaterLayer } from "./water-layer";
import {
  cameraTargetForRect,
  cellEdgeToLat,
  cellEdgeToLng,
  continentsBounds,
  continentsCellRect,
  demTileUrlTemplate,
  easeInOutCubic,
  FIT_PADDING_PX,
  fitZoomForRect,
  flyDurationMs,
  lngLatToWorldYards,
  panLimitBounds,
  panLimitBoundsForViewport,
  WORLD_EXTENT_YARDS,
  worldBounds,
  worldTileUrlTemplate,
  worldYardsToLngLat,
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

/** Cross-fade of a tile when it arrives, in ms (0 swaps parent/child raster tiles immediately without a gap). */
const RASTER_FADE_MS = 0;

/** Registered MapLibre custom planar CRS identifier. */
const WOW_PROJECTION_NAME = "wow:world";

/** Maximum allowed camera tilt in degrees. */
const MAX_PITCH_DEG = 60;

/** Default tilt angle when switching to 2.5D mode via the TopBar toggle. */
const DEFAULT_3D_PITCH_DEG = 52;

/** Vertical terrain exaggeration factor for balanced cartographic 2.5D relief. */
const TERRAIN_EXAGGERATION = 0.55;

/** Hillshade exaggeration for 2.5D terrain relief. */
const HILLSHADE_EXAGGERATION = 0.14;

/** Hillshade shadow tint for 2.5D terrain relief. */
const HILLSHADE_SHADOW = "rgba(10, 16, 26, 0.32)";

/** Duration of the 2D <-> 2.5D camera pitch ease in milliseconds. */
const VIEW_MODE_EASE_MS = 450;

/** Pitch threshold above which manual tilting enables 2.5D terrain mode. */
const PITCH_ACTIVE_THRESHOLD_DEG = 1;

/** Pitch threshold below which the camera is considered flat 2D. */
const PITCH_FLAT_THRESHOLD_DEG = 0.5;

let registeredProjectionSizeAdt: number | null = null;

/**
 * Register the flat planar `"wow:world"` CRS with MapLibre once for `sizeAdt`, replacing any previous registration
 * if `sizeAdt` changes.
 *
 * @param sizeAdt - Side of the world square in ADT cells.
 */
function ensureWowProjection(sizeAdt: number): void {
  if (registeredProjectionSizeAdt === sizeAdt) {
    return;
  }
  if (registeredProjectionSizeAdt !== null) {
    removeProjection(WOW_PROJECTION_NAME);
  }
  addProjection({
    name: WOW_PROJECTION_NAME,
    projection: {
      forward: (pos) => lngLatToWorldYards(pos[0] ?? 0, pos[1] ?? 0, sizeAdt),
      inverse: (pos) => worldYardsToLngLat(pos[0] ?? 0, pos[1] ?? 0, sizeAdt),
    },
    tileMatrixSet: {
      origin: [0, WORLD_EXTENT_YARDS],
      extentAtZoom0: WORLD_EXTENT_YARDS,
    },
  });
  registeredProjectionSizeAdt = sizeAdt;
}

/** Translated labels of the navigation buttons. MapLibre's English defaults are replaced with these. */
export interface ControlLabels {
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly resetNorth: string;
}

/** Runtime diagnostics snapshot exposed via `window.__wowmapStats()`. */
export interface WowMapStats {
  readonly foliage: FoliageLayerStats | null;
}

declare global {
  interface Window {
    __wowmap?: MapLibreMap;
    __wowmapStats?: () => WowMapStats;
  }
}

/**
 * Optional configuration and event callbacks passed to {@link createWorldMap}.
 */
export interface WorldMapOptions {
  readonly initialViewMode?: "2d" | "3d";
  readonly initialBuildingsVisible?: boolean;
  readonly initialBuildingTextures?: boolean;
  readonly initialTreesVisible?: boolean;
  readonly initialWaterAnimated?: boolean;
  readonly initialFoliageSettings?: Partial<FoliageRenderSettings>;
  readonly onViewModeChange?: (mode: "2d" | "3d") => void;
  readonly onAnnotationDraftComplete?: (toolType: AnnotationToolType, lngLatPoints: LngLat[]) => void;
  readonly onAnnotationSelect?: (id: string) => void;
  readonly onAnnotationDrawCancel?: () => void;
  readonly onBuildingsLoadProgress?: (progress: BuildingsLoadProgress) => void;
  /** Optional callback notified as foliage tiles/pages load. */
  readonly onFoliageLoadProgress?: (progress: FoliageLoadProgress) => void;
  /** Optional callback notified when MapLibre base/DEM tiles start or finish loading. */
  readonly onMapLoadingChange?: (loading: boolean) => void;
  /**
   * Optional callback notified with the loading-chunk counters while the debug overlay is on, and with `null` when it
   * goes off.
   */
  readonly onChunkDebugCounts?: (counts: ChunkDebugCounts | null) => void;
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
   * Show or hide the 3D buildings layer (rendered when 2.5D terrain mode is active).
   *
   * @param visible - True to display 3D buildings; false to hide them.
   */
  setBuildingsVisible(visible: boolean): void;

  /**
   * Show or hide 3D foliage/tree impostors and meshes.
   *
   * @param visible - True to display foliage; false to hide it.
   */
  setTreesVisible(visible: boolean): void;

  /**
   * Start or pause the water animation loop while keeping the water layer rendered statically.
   *
   * @param animated - True to animate water; false to freeze it.
   */
  setWaterAnimated(animated: boolean): void;

  /**
   * Enable or disable photo textures on 3D buildings (`false` renders flat shaded material colors).
   *
   * @param enabled - True to render building textures; false for flat shading.
   */
  setBuildingTextures(enabled: boolean): void;

  /**
   * Update live foliage and impostor rendering settings.
   *
   * @param settings - Partial foliage settings to merge and apply.
   */
  setFoliageSettings(settings: Partial<FoliageRenderSettings>): void;

  /**
   * Show or hide the "Show loading chunks" debug overlay: chunk outlines coloured by state and the counters. Nothing is
   * drawn or sampled while it is off. Before the style has loaded the choice is applied once it has.
   *
   * @param visible - True to draw the overlay; false to remove it.
   */
  setChunkDebugVisible(visible: boolean): void;

  /**
   * Smoothly animate camera pitch/bearing between top-down `"2d"` (`pitch: 0, bearing: 0`) and tilted `"3d"`
   * (`pitch: 52`) while keeping 2.5D terrain and 3D buildings active, respecting `prefers-reduced-motion`.
   *
   * @param mode - Target view mode (`"2d"` or `"3d"`).
   */
  setViewMode(mode: "2d" | "3d"): void;

  /**
   * Read the current camera state formatted for annotation context capture.
   *
   * @returns Current camera center, zoom, bearing, pitch, and `"2d"` or `"3d"` mode.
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
  setPlayerLevel(level: number | null): void;
  setZonesVisible(visible: boolean): void;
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
  const bounds = toSourceBounds(worldBounds(world.sizeAdt));
  const worldSource: RasterSourceSpecification = {
    type: "raster",
    tiles: [worldTileUrlTemplate(world)],
    tileSize: world.tileSize,
    scheme: "xyz",
    minzoom: world.minZoom,
    maxzoom: world.maxZoom,
    bounds,
  };
  const demTiles = [demTileUrlTemplate(world)];
  const demMaxZoom = Math.min(world.maxZoom, 7);
  const demTerrainSource: RasterDEMSourceSpecification = {
    type: "raster-dem",
    tiles: demTiles,
    encoding: "mapbox",
    tileSize: world.tileSize,
    minzoom: world.minZoom,
    maxzoom: demMaxZoom,
    bounds,
  };
  const demHillshadeSource: RasterDEMSourceSpecification = {
    type: "raster-dem",
    tiles: demTiles,
    encoding: "mapbox",
    tileSize: world.tileSize,
    minzoom: world.minZoom,
    maxzoom: demMaxZoom,
    bounds,
  };
  return {
    version: 8,
    projection: { type: WOW_PROJECTION_NAME },
    sources: {
      world: worldSource,
      "dem-terrain": demTerrainSource,
      "dem-hillshade": demHillshadeSource,
    },
    layers: [
      { id: "background", type: "background", paint: { "background-color": readBackgroundColor() } },
      {
        id: "world",
        type: "raster",
        source: "world",
        paint: { "raster-resampling": "linear", "raster-fade-duration": RASTER_FADE_MS },
      },
      {
        id: "hillshade",
        type: "hillshade",
        source: "dem-hillshade",
        paint: {
          "hillshade-exaggeration": HILLSHADE_EXAGGERATION,
          "hillshade-illumination-direction": 315,
          "hillshade-shadow-color": HILLSHADE_SHADOW,
          "hillshade-highlight-color": "rgba(255, 255, 255, 0)",
          "hillshade-accent-color": "rgba(0, 0, 0, 0)",
        },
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
  ensureWowProjection(world.sizeAdt);
  const maxZoom = world.maxZoom + OVERZOOM_LEVELS;
  const limits = computeCameraLimits(container, world, maps, maxZoom);
  let currentMinZoom = limits.minZoom;
  let mapRemoved = false;
  let mapLoaded = false;
  let currentViewMode: "2d" | "3d" = options?.initialViewMode ?? "2d";
  let buildingTextures = options?.initialBuildingTextures ?? true;
  let waterAnimated = options?.initialWaterAnimated ?? true;
  let transitioningTo2d = false;
  const instance = new MapLibreMap({
    container,
    style: worldStyle(world),
    bounds: continentsBounds(maps, world.sizeAdt),
    fitBoundsOptions: { padding: FIT_PADDING_PX },
    maxBounds: limits.maxBounds,
    minZoom: limits.minZoom,
    maxZoom,
    maxPitch: MAX_PITCH_DEG,
    pitchWithRotate: true,
    touchPitch: true,
    renderWorldCopies: false,
    attributionControl: false,
    fadeDuration: 0,
    maxTileCacheSize: 512,
    maxTileCacheZoomLevels: 8,
    cancelPendingTileRequestsWhileZooming: false,
  });

  instance.addControl(
    new NavigationControl({ showZoom: true, showCompass: true, visualizePitch: true }),
    "top-right",
  );
  applyControlLabels(container, labels);

  // One GPU upload allowance per frame, shared by the layers that upload textures and buffers. It is replenished after
  // every painted frame, on MapLibre's render event.
  const gpuUploadBudget = createGpuUploadBudget();
  instance.on("render", () => {
    gpuUploadBudget.beginFrame();
  });

  const buildings = createBuildingsLayer({
    world,
    gpuUploadBudget,
    exaggeration: TERRAIN_EXAGGERATION,
    active: true,
    visible: options?.initialBuildingsVisible ?? true,
    // Foliage now comes from the impostor layer; the WMB2 tree batches would duplicate it.
    treesVisible: false,
    flatShading: !buildingTextures,
    reducedMotion: prefersReducedMotion(),
    onLoadProgress: options?.onBuildingsLoadProgress,
  });

  const foliage = createFoliageLayer({
    world,
    initialActive: true,
    initialVisible: options?.initialTreesVisible ?? true,
    initialSettings: options?.initialFoliageSettings,
    exaggeration: TERRAIN_EXAGGERATION,
    reducedMotion: prefersReducedMotion(),
    onLoadProgress: options?.onFoliageLoadProgress,
    gpuUploadBudget,
  });

  // The debug overlay is drawn only after the style has loaded (see applyChunkDebug), and only while it is wanted.
  let chunkDebugWanted = false;
  const chunkDebug = createChunkDebugOverlay({
    map: instance,
    sizeAdt: world.sizeAdt,
    sources: { buildings, foliage },
    onCounts: (counts) => {
      options?.onChunkDebugCounts?.(counts);
    },
  });

  /**
   * Draw or remove the debug overlay to match the wanted state, once the style has loaded.
   */
  function applyChunkDebug(): void {
    if (mapRemoved || !mapLoaded) {
      return;
    }
    chunkDebug.setEnabled(chunkDebugWanted);
  }

  if (options?.onMapLoadingChange) {
    const notifyMapLoading = options.onMapLoadingChange;
    instance.on("dataloading", () => {
      notifyMapLoading(true);
    });
    instance.on("sourcedata", () => {
      if (instance.areTilesLoaded()) {
        notifyMapLoading(false);
      }
    });
    instance.on("idle", () => {
      notifyMapLoading(false);
    });
  }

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
    calm: false,
    coastMaskUrl,
    liquidMaskUrl,
  });
  let pointsLayer: PointsLayerController | null = null;
  let transportLayer: TransportLayerController | null = null;
  let zonesLayer: ZonesLayerController | null = null;

  instance.once("load", () => {
    mapLoaded = true;
    instance.addLayer(water.layer, "world");
    if (waterAnimated) {
      water.start(instance);
    }
    instance.addLayer(buildings.layer);
    buildings.setActive(true);
    instance.addLayer(foliage.layer);
    foliage.setActive(true);
    pointsLayer = createPointsLayer({ map: instance });
    for (const m of maps) {
      void pointsLayer.loadMap(m.id);
    }
    transportLayer = createTransportLayer({ map: instance });
    transportLayer.setRoutes(buildDefaultTransportRoutes(world.sizeAdt, maps));
    zonesLayer = createZonesLayer(instance);
    zonesLayer.setZones(buildDefaultZones(world.sizeAdt, maps));
    instance.setTerrain({ source: "dem-terrain", exaggeration: TERRAIN_EXAGGERATION });
    if (currentViewMode === "3d" && instance.getPitch() < PITCH_ACTIVE_THRESHOLD_DEG) {
      instance.easeTo({
        pitch: DEFAULT_3D_PITCH_DEG,
        duration: prefersReducedMotion() ? 0 : VIEW_MODE_EASE_MS,
        easing: easeInOutCubic,
      });
    }
    applyChunkDebug();
  });

  function handlePitch(event: MapMovementEvent): void {
    if (mapRemoved) {
      return;
    }
    const pitch = instance.getPitch();
    if (transitioningTo2d) {
      if (event.originalEvent !== undefined && pitch > PITCH_ACTIVE_THRESHOLD_DEG) {
        transitioningTo2d = false;
        currentViewMode = "3d";
        options?.onViewModeChange?.("3d");
      }
      return;
    }
    if (currentViewMode === "2d" && pitch > PITCH_ACTIVE_THRESHOLD_DEG) {
      currentViewMode = "3d";
      options?.onViewModeChange?.("3d");
    }
  }

  function handlePitchEnd(): void {
    if (mapRemoved || transitioningTo2d) {
      return;
    }
    if (currentViewMode === "3d" && instance.getPitch() < PITCH_ACTIVE_THRESHOLD_DEG) {
      currentViewMode = "2d";
      options?.onViewModeChange?.("2d");
    }
  }

  instance.on("pitch", handlePitch);
  instance.on("pitchend", handlePitchEnd);

  let isZooming = false;
  let isMoving = false;

  function syncWaterCameraMoving(): void {
    if (mapRemoved) {
      return;
    }
    water.setZooming(isZooming || isMoving);
  }

  function handleZoomStart(): void {
    isZooming = true;
    syncWaterCameraMoving();
  }

  function handleZoomEnd(): void {
    isZooming = false;
    syncWaterCameraMoving();
  }

  function handleMoveStart(): void {
    isMoving = true;
    syncWaterCameraMoving();
  }

  function handleMoveEnd(): void {
    isMoving = false;
    syncWaterCameraMoving();
  }

  instance.on("zoomstart", handleZoomStart);
  instance.on("zoomend", handleZoomEnd);
  instance.on("movestart", handleMoveStart);
  instance.on("moveend", handleMoveEnd);

  const wasd = createWasdControls(instance);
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

  // Dev-only handle so end-to-end checks can drive the camera and inspect layer state from the console.
  if (import.meta.env.DEV && typeof window !== "undefined") {
    window.__wowmap = instance;
  }
  if (typeof window !== "undefined") {
    window.__wowmapStats = (): WowMapStats => ({
      foliage: mapRemoved ? null : foliage.getStats(),
    });
  }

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
     * Show or hide the 3D buildings layer (rendered when 2.5D terrain mode is active).
     *
     * @param visible - True to display 3D buildings; false to hide them.
     */
    setBuildingsVisible(visible: boolean): void {
      buildings.setVisible(visible);
    },
    /**
     * Show or hide 3D foliage/tree impostors and meshes.
     *
     * @param visible - True to display foliage; false to hide it.
     */
    setTreesVisible(visible: boolean): void {
      foliage.setVisible(visible);
    },
    /**
     * Start or pause the 60 Hz water animation loop while keeping the water layer rendered statically.
     *
     * @param animated - True to animate water; false to freeze it.
     */
    setWaterAnimated(animated: boolean): void {
      if (mapRemoved || waterAnimated === animated) {
        return;
      }
      waterAnimated = animated;
      if (!mapLoaded) {
        return;
      }
      if (animated) {
        water.start(instance);
      } else {
        water.stop();
      }
    },
    /**
     * Enable or disable photo textures on 3D buildings (`false` renders flat shaded material colors).
     *
     * @param enabled - True to render building textures; false for flat shading.
     */
    setBuildingTextures(enabled: boolean): void {
      if (mapRemoved || buildingTextures === enabled) {
        return;
      }
      buildingTextures = enabled;
      buildings.setFlatShading(!enabled);
    },
    /**
     * Update live foliage and impostor rendering settings.
     *
     * @param settings - Partial foliage settings to merge and apply.
     */
    setFoliageSettings(settings: Partial<FoliageRenderSettings>): void {
      if (mapRemoved) {
        return;
      }
      foliage.setSettings(settings);
    },
    /**
     * Show or hide the "Show loading chunks" debug overlay.
     *
     * @param visible - True to draw the overlay; false to remove it.
     */
    setChunkDebugVisible(visible: boolean): void {
      chunkDebugWanted = visible;
      applyChunkDebug();
    },
    /**
     * Smoothly animate camera pitch/bearing between top-down `"2d"` (`pitch: 0, bearing: 0`) and tilted `"3d"`
     * (`pitch: 52`) while keeping 2.5D terrain and 3D buildings active, respecting `prefers-reduced-motion`.
     *
     * @param mode - Target view mode (`"2d"` or `"3d"`).
     */
    setViewMode(mode: "2d" | "3d"): void {
      if (mapRemoved) {
        return;
      }
      if (mode === "3d") {
        transitioningTo2d = false;
        if (currentViewMode === "3d") {
          return;
        }
        currentViewMode = "3d";
        if (instance.getPitch() < PITCH_ACTIVE_THRESHOLD_DEG) {
          instance.easeTo({
            pitch: DEFAULT_3D_PITCH_DEG,
            duration: prefersReducedMotion() ? 0 : VIEW_MODE_EASE_MS,
            easing: easeInOutCubic,
          });
        }
        return;
      }

      if (currentViewMode === "2d" && instance.getPitch() <= PITCH_FLAT_THRESHOLD_DEG) {
        return;
      }
      currentViewMode = "2d";
      const duration = prefersReducedMotion() ? 0 : VIEW_MODE_EASE_MS;
      if (
        duration === 0 ||
        (instance.getPitch() <= PITCH_FLAT_THRESHOLD_DEG && Math.abs(instance.getBearing()) <= PITCH_FLAT_THRESHOLD_DEG)
      ) {
        transitioningTo2d = false;
        if (instance.getPitch() !== 0 || instance.getBearing() !== 0) {
          instance.jumpTo({ pitch: 0, bearing: 0 });
        }
        return;
      }
      transitioningTo2d = true;
      instance.easeTo({ pitch: 0, bearing: 0, duration, easing: easeInOutCubic });
      instance.once("moveend", () => {
        if (!mapRemoved && transitioningTo2d && currentViewMode === "2d" && instance.getPitch() < PITCH_ACTIVE_THRESHOLD_DEG) {
          transitioningTo2d = false;
        }
      });
    },
    /**
     * Read the current camera state formatted for annotation context capture.
     *
     * @returns Current camera center, zoom, bearing, pitch, and `"3d"` mode (since 2.5D terrain is always active).
     */
    getCameraState(): AnnotationCamera {
      const center = instance.getCenter();
      return {
        center: [center.lng, center.lat],
        zoom: instance.getZoom(),
        bearing: instance.getBearing(),
        pitch: instance.getPitch(),
        mode: "3d",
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
    setPlayerLevel(level: number | null): void {
      zonesLayer?.setPlayerLevel(level);
    },
    setZonesVisible(visible: boolean): void {
      zonesLayer?.setVisible(visible);
    },
    /**
     * Stop the water animation, remove the coordinate grid and annotation overlays, and remove the MapLibre map.
     */
    remove(): void {
      if (mapRemoved) {
        return;
      }
      mapRemoved = true;
      if (typeof window !== "undefined") {
        delete window.__wowmapStats;
        if (import.meta.env.DEV && window.__wowmap === instance) {
          delete window.__wowmap;
        }
      }
      instance.off("move", redrawAnnotations);
      instance.off("resize", redrawAnnotations);
      instance.off("render", redrawAnnotations);
      instance.off("pitch", handlePitch);
      instance.off("pitchend", handlePitchEnd);
      instance.off("zoomstart", handleZoomStart);
      instance.off("zoomend", handleZoomEnd);
      instance.off("movestart", handleMoveStart);
      instance.off("moveend", handleMoveEnd);
      wasd.remove();
      annotationOverlay.remove();
      gridOverlay.remove();
      chunkDebug.remove();
      foliage.remove();
      buildings.remove();
      pointsLayer?.dispose();
      pointsLayer = null;
      transportLayer?.dispose();
      transportLayer = null;
      zonesLayer?.dispose();
      zonesLayer = null;
      water.stop();
      instance.remove();
    },
  };
}
