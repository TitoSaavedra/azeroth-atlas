import type { MapDto, WorldDto } from "../api/types";

/**
 * Pure geometry for the world view. No MapLibre import here, so the math can be reasoned about and tested on its own.
 *
 * The world is a square of `sizeAdt` x `sizeAdt` cells, one cell per ADT (128 x 128 today). Web Mercator covers the
 * same square with x in [0, size] (west to east) and y in [0, size] (north to south), so the world cell grid maps onto
 * lng/lat as it is, and the tile scheme is the standard XYZ scheme. A map's ADT (x, y) sits on the world cell
 * (x + worldX, y + worldY), which the API serves with each map.
 */

/**
 * The world pyramid as the view needs it.
 *
 * @remarks `importedAtMs` is the cache-busting version of the tile URLs.
 */
export interface WorldDescriptor {
  readonly sizeAdt: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly tileSize: number;
  readonly importedAtMs: number;
}

/**
 * A map with the placement and ADT bounds the view needs. All fields are present; see {@link toPlacedMap}.
 */
export interface PlacedMap {
  readonly id: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly adtMinX: number;
  readonly adtMaxX: number;
  readonly adtMinY: number;
  readonly adtMaxY: number;
}

/**
 * [longitude, latitude] in degrees.
 */
export type LngLat = [number, number];
/**
 * [south-west, north-east] corners, as MapLibre bounds without the wrap.
 */
export type LngLatBounds = [LngLat, LngLat];

/**
 * Which view is shown: `"world"` for the whole pyramid, or the id of one continent.
 */
export type ViewId = "world" | number;

/**
 * Target camera centre and zoom computed for fitting and centring a world-cell rectangle in a viewport.
 */
export interface CameraTarget {
  readonly center: LngLat;
  readonly zoom: number;
}

/**
 * What the top bar needs from the map: a way to fly the camera to a world-cell rectangle. The MapLibre wrapper implements it.
 */
export interface CameraController {
  flyTo(rect: CellRect, paddingPx?: number): void;
}

/**
 * Size of the map viewport in CSS pixels.
 */
export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

/**
 * Axis-aligned rectangle in world cell coordinates (`east` and `south` are exclusive edges).
 */
export interface CellRect {
  readonly west: number;
  readonly east: number;
  readonly north: number;
  readonly south: number;
}

/**
 * Duration of a camera flight, in ms, when motion is allowed.
 */
export const FLY_DURATION_MS = 1200;
/**
 * How far the pan limit stays inside the antimeridian on each side, in degrees. MapLibre pins the camera centre to 180
 * degrees when the pan limit is about 360 degrees wide or wider, which left the owner looking at open sea on load.
 */
export const PAN_LIMIT_INSET_DEG = 10;
/**
 * Sea margin kept around the continents when limiting map panning, in ADT cells.
 */
export const PAN_MARGIN_ADT = 4;
/**
 * Padding around a fitted view (and default for the world view), in CSS pixels.
 */
export const FIT_PADDING_PX = 32;
/**
 * Tighter padding around a single continent when flying to it, in CSS pixels, so it fills most of the viewport.
 */
export const CONTINENT_FIT_PADDING_PX = 12;
/**
 * World-cell `[x, y]` centre of The Maelstrom in the Mare Magnum channel between Kalimdor (`x = 26..52` mainland)
 * and the Eastern Kingdoms (`x = 79..101`), centred vertically at `63.0`.
 */
export const MAELSTROM_CENTER_ADT: readonly [number, number] = [65.5, 63.0];
/**
 * Radius of influence of The Maelstrom in ADT cells, sized to stay wholly inside the Mare Magnum channel (`53..78`)
 * without touching either continent.
 */
export const MAELSTROM_RADIUS_ADT = 8.5;
/**
 * Exact width and height of one WoW ADT tile in yards (`1600 / 3 ≈ 533.3333`).
 */
export const ADT_SIZE_YARDS = 1600 / 3;
/**
 * Full side length of the `128 × 128` ADT world square in yards (`128 * (1600 / 3) ≈ 68266.67`), used as
 * `extentAtZoom0` for the flat planar `"wow:world"` CRS so `1` vertical yard equals `1` horizontal yard.
 */
export const WORLD_EXTENT_YARDS = 128 * ADT_SIZE_YARDS;

const MERCATOR_LAT_LIMIT = 85.0511287798066;

interface AdtBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/**
 * Per-map mainland ADT bounds used for framing and pan limits so remote islands (e.g. GM Island at `(0, 0)` on
 * Kalimdor) do not pull the visual centre out into open sea.
 */
const MAINLAND_ADT_BOUNDS: Readonly<Record<number, AdtBounds>> = {
  1: { minX: 22, maxX: 48, minY: 7, maxY: 55 },
};

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * Convert the API's world block into the renderable descriptor.
 *
 * @param world - The `world` block of `GET /api/maps`.
 * @returns The descriptor, or null when the world has no import time (nothing was imported).
 */
export function toWorldDescriptor(world: WorldDto): WorldDescriptor | null {
  const importedAtMs = world.importedAt === null ? Number.NaN : Date.parse(world.importedAt);
  if (Number.isNaN(importedAtMs)) {
    return null;
  }
  return {
    sizeAdt: world.sizeAdt,
    minZoom: world.minZoom,
    maxZoom: world.maxZoom,
    tileSize: world.tileSize,
    importedAtMs,
  };
}

/**
 * Convert an API map into a placed map, when it has its layout and bounds.
 *
 * @param map - A map of `GET /api/maps`.
 * @returns The placed map, or null when an offset or an ADT bound is null (the map was imported before the layout).
 */
export function toPlacedMap(map: MapDto): PlacedMap | null {
  const { id, worldX, worldY, adtMinX, adtMaxX, adtMinY, adtMaxY } = map;
  if (
    worldX === null ||
    worldY === null ||
    adtMinX === null ||
    adtMaxX === null ||
    adtMinY === null ||
    adtMaxY === null
  ) {
    return null;
  }
  return { id, worldX, worldY, adtMinX, adtMaxX, adtMinY, adtMaxY };
}

/**
 * Longitude of a vertical cell edge. 0 is the west edge of the world, `sizeAdt` the east edge.
 *
 * @param edge - Edge position in cells, from 0 to `sizeAdt`.
 * @param sizeAdt - Side of the world in cells.
 * @returns Longitude in degrees, from -180 to 180.
 */
export function cellEdgeToLng(edge: number, sizeAdt: number): number {
  return (edge / sizeAdt) * 360 - 180;
}

/**
 * Latitude of a horizontal cell edge (Web Mercator). 0 is the north edge, `sizeAdt` the south edge.
 *
 * Edges outside the world are clamped to its border, which keeps the result within the Mercator limit of about 85.05
 * degrees.
 *
 * @param edge - Edge position in cells, from 0 to `sizeAdt`.
 * @param sizeAdt - Side of the world in cells.
 * @returns Latitude in degrees.
 */
export function cellEdgeToLat(edge: number, sizeAdt: number): number {
  const y = clampUnit(edge / sizeAdt);
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/**
 * Longitude and latitude of the north-west corner of a world cell position.
 *
 * @param cellX - Column in cells, may be fractional. Clamped to the world.
 * @param cellY - Row in cells, may be fractional.
 * @param sizeAdt - Side of the world in cells.
 * @returns [longitude, latitude] in degrees.
 */
export function cellToLngLat(cellX: number, cellY: number, sizeAdt: number): LngLat {
  return [cellEdgeToLng(Math.min(sizeAdt, Math.max(0, cellX)), sizeAdt), cellEdgeToLat(cellY, sizeAdt)];
}

/**
 * Inverse of {@link cellToLngLat}: the fractional world cell of a point.
 *
 * @param lng - Longitude in degrees.
 * @param lat - Latitude in degrees. Values past the Mercator limit are clamped to it.
 * @param sizeAdt - Side of the world in cells.
 * @returns [column, row] in cells, possibly fractional.
 */
export function lngLatToCell(lng: number, lat: number, sizeAdt: number): [number, number] {
  const clampedLat = Math.min(MERCATOR_LAT_LIMIT, Math.max(-MERCATOR_LAT_LIMIT, lat));
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan((clampedLat * Math.PI) / 180)) / Math.PI) / 2;
  return [x * sizeAdt, y * sizeAdt];
}

/**
 * Forward planar CRS converter: map `[lng, lat]` degrees (in the stored `world-geometry.ts` Mercator-grid scheme)
 * onto planar world yards `[xYards, yYards]` over `[0, WORLD_EXTENT_YARDS]`, with `+y` pointing north
 * (`origin: [0, WORLD_EXTENT_YARDS]`).
 *
 * @param lng - Longitude in degrees.
 * @param lat - Latitude in degrees. Values past the Mercator limit are clamped to it.
 * @param sizeAdt - Side of the world in ADT cells.
 * @returns `[xYards, yYards]` in planar world yards.
 * @throws RangeError when `sizeAdt` is not positive and finite.
 */
export function lngLatToWorldYards(lng: number, lat: number, sizeAdt: number): [number, number] {
  if (!Number.isFinite(sizeAdt) || sizeAdt <= 0) {
    throw new RangeError("sizeAdt must be a positive finite number");
  }
  const [cellX, cellY] = lngLatToCell(lng, lat, sizeAdt);
  const yardsPerCell = WORLD_EXTENT_YARDS / sizeAdt;
  return [cellX * yardsPerCell, (sizeAdt - cellY) * yardsPerCell];
}

/**
 * Inverse planar CRS converter: map planar world yards `[xYards, yYards]` (with `+y` pointing north and `[0, 0]` at
 * the south-west corner) back to `[lng, lat]` degrees. Coordinates outside `[0, WORLD_EXTENT_YARDS]` are clamped to
 * the world border so MapLibre's out-of-world inverse check degrades cleanly at the edges.
 *
 * @param xYards - Easting in planar world yards.
 * @param yYards - Northing in planar world yards.
 * @param sizeAdt - Side of the world in ADT cells.
 * @returns `[longitude, latitude]` in degrees.
 * @throws RangeError when `sizeAdt` is not positive and finite.
 */
export function worldYardsToLngLat(xYards: number, yYards: number, sizeAdt: number): LngLat {
  if (!Number.isFinite(sizeAdt) || sizeAdt <= 0) {
    throw new RangeError("sizeAdt must be a positive finite number");
  }
  const yardsPerCell = WORLD_EXTENT_YARDS / sizeAdt;
  const cellX = xYards / yardsPerCell;
  const cellY = sizeAdt - yYards / yardsPerCell;
  return cellToLngLat(cellX, cellY, sizeAdt);
}

/**
 * The whole world square, plus a margin east and west of it.
 *
 * The margin is not clamped, so the pan and zoom-out limit can sit past the antimeridian. North and south stop at the
 * Mercator limit.
 *
 * @param sizeAdt - Side of the world in cells.
 * @param marginAdt - Margin east and west, in cells. Defaults to 0.
 * @returns The bounds as [south-west, north-east].
 */
export function worldBounds(sizeAdt: number, marginAdt = 0): LngLatBounds {
  const margin = (marginAdt / sizeAdt) * 360;
  return [
    [cellEdgeToLng(0, sizeAdt) - margin, cellEdgeToLat(sizeAdt, sizeAdt)],
    [cellEdgeToLng(sizeAdt, sizeAdt) + margin, cellEdgeToLat(0, sizeAdt)],
  ];
}

/**
 * The pan limit of the map: the world square, inset {@link PAN_LIMIT_INSET_DEG} from the antimeridian on each side, so
 * MapLibre never pins the view to 180 degrees. North and south stop at the Mercator limit.
 *
 * @param sizeAdt - Side of the world in cells.
 * @returns The bounds as [south-west, north-east].
 */
export function panLimitBounds(sizeAdt: number): LngLatBounds {
  const [[, south], [, north]] = worldBounds(sizeAdt);
  return [
    [-180 + PAN_LIMIT_INSET_DEG, south],
    [180 - PAN_LIMIT_INSET_DEG, north],
  ];
}

/**
 * Compute the mainland rectangle of a placed map in world cells (`east` and `south` are exclusive edges).
 *
 * If the map has an entry in {@link MAINLAND_ADT_BOUNDS}, its ADT bounds are intersected with that mainland window so
 * outlier islands (like GM Island on Kalimdor) do not skew camera framing; when the intersection is empty, the
 * original `PlacedMap` bounds are preserved.
 *
 * @param map - The placed map.
 * @returns The continent rectangle in world cell coordinates.
 */
export function continentCellRect(map: PlacedMap): CellRect {
  const clip = MAINLAND_ADT_BOUNDS[map.id];
  let minX = map.adtMinX;
  let maxX = map.adtMaxX;
  let minY = map.adtMinY;
  let maxY = map.adtMaxY;

  if (clip) {
    const clippedMinX = Math.max(minX, clip.minX);
    const clippedMaxX = Math.min(maxX, clip.maxX);
    const clippedMinY = Math.max(minY, clip.minY);
    const clippedMaxY = Math.min(maxY, clip.maxY);
    if (clippedMinX <= clippedMaxX && clippedMinY <= clippedMaxY) {
      minX = clippedMinX;
      maxX = clippedMaxX;
      minY = clippedMinY;
      maxY = clippedMaxY;
    }
  }

  return {
    west: map.worldX + minX,
    east: map.worldX + maxX + 1,
    north: map.worldY + minY,
    south: map.worldY + maxY + 1,
  };
}

/**
 * Compute the smallest world-cell rectangle containing the mainland of every placed map.
 *
 * @param maps - The placed maps that can be shown.
 * @param sizeAdt - Side of the world in cells.
 * @returns The combined cell rectangle, or the full world square `{ west: 0, east: sizeAdt, north: 0, south: sizeAdt }` when `maps` is empty.
 */
export function continentsCellRect(maps: readonly PlacedMap[], sizeAdt: number): CellRect {
  if (maps.length === 0) {
    return { west: 0, east: sizeAdt, north: 0, south: sizeAdt };
  }
  const rects = maps.map(continentCellRect);
  return {
    west: Math.min(...rects.map((rect) => rect.west)),
    east: Math.max(...rects.map((rect) => rect.east)),
    north: Math.min(...rects.map((rect) => rect.north)),
    south: Math.max(...rects.map((rect) => rect.south)),
  };
}

/**
 * Compute the exact Web Mercator zoom level that fits a world-cell rectangle inside a viewport with symmetric padding.
 *
 * Returns `0` when the viewport or rectangle has non-positive dimensions (or `sizeAdt`/`tileSize` are non-positive).
 *
 * @param rect - Target rectangle in world cell coordinates.
 * @param viewport - Container dimensions in CSS pixels.
 * @param sizeAdt - Side of the world in cells.
 * @param tileSize - Base tile size in pixels at zoom 0.
 * @param paddingPx - Symmetric inset padding on each side, in CSS pixels. Defaults to {@link FIT_PADDING_PX}.
 * @returns The Web Mercator zoom level at which `rect` fits inside the padded viewport.
 */
export function fitZoomForRect(
  rect: CellRect,
  viewport: ViewportSize,
  sizeAdt: number,
  tileSize: number,
  paddingPx = FIT_PADDING_PX,
): number {
  if (
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    rect.east <= rect.west ||
    rect.south <= rect.north ||
    sizeAdt <= 0 ||
    tileSize <= 0
  ) {
    return 0;
  }
  const pxPerAdtAtZ0 = tileSize / sizeAdt;
  const availW = Math.max(1, viewport.width - 2 * paddingPx);
  const availH = Math.max(1, viewport.height - 2 * paddingPx);
  const scaleX = availW / ((rect.east - rect.west) * pxPerAdtAtZ0);
  const scaleY = availH / ((rect.south - rect.north) * pxPerAdtAtZ0);
  return Math.log2(Math.min(scaleX, scaleY));
}

/**
 * Compute the camera centre and zoom needed to both fit `rect` inside `viewport` and keep its centre aligned on screen
 * without colliding with the horizontal `PAN_LIMIT_INSET_DEG` pan limit.
 *
 * @param rect - Target rectangle in world cell coordinates.
 * @param viewport - Container dimensions in CSS pixels.
 * @param sizeAdt - Side of the world in cells.
 * @param tileSize - Base tile size in pixels at zoom 0.
 * @param paddingPx - Symmetric inset padding on each side, in CSS pixels.
 * @param minZoom - Lower zoom bound used to clamp the result.
 * @param maxZoom - Upper zoom bound used to clamp the result.
 * @returns The target `[longitude, latitude]` centre and clamped zoom level.
 */
export function cameraTargetForRect(
  rect: CellRect,
  viewport: ViewportSize,
  sizeAdt: number,
  tileSize: number,
  paddingPx: number,
  minZoom: number,
  maxZoom: number,
): CameraTarget {
  const centerX = (rect.west + rect.east) / 2;
  const centerY = (rect.north + rect.south) / 2;
  const fitZoom = fitZoomForRect(rect, viewport, sizeAdt, tileSize, paddingPx);

  const insetCells = (PAN_LIMIT_INSET_DEG / 360) * sizeAdt;
  const maxHalfW = Math.max(1, Math.min(centerX - insetCells, sizeAdt - insetCells - centerX));
  let centerZoom = Number.NEGATIVE_INFINITY;
  if (viewport.width > 0 && sizeAdt > 0 && tileSize > 0) {
    const pxPerAdtAtZ0 = tileSize / sizeAdt;
    centerZoom = Math.log2(viewport.width / (2 * maxHalfW * pxPerAdtAtZ0));
  }

  const rawZoom = Math.max(fitZoom, centerZoom);
  const zoom = Math.min(maxZoom, Math.max(minZoom, rawZoom));
  return {
    center: cellToLngLat(centerX, centerY, sizeAdt),
    zoom,
  };
}

/**
 * Compute pan bounds hugging the continents for a given viewport and minimum zoom.
 *
 * Expands the combined mainland rectangle by `marginAdt` vertically and ensures the vertical span is at least as large
 * as the viewport height at `minZoom`, clamped to `[0, sizeAdt]` cells so no empty sea shows above or below. When
 * multiple continents are present (`maps.length > 1`), horizontal bounds span the full
 * `[-180 + PAN_LIMIT_INSET_DEG, 180 - PAN_LIMIT_INSET_DEG]` range so flying to either the westernmost or easternmost
 * continent never pins the camera against `maxBounds`; for a single continent or empty map, horizontal bounds stay
 * centred on it and clamped within those same inset longitudes.
 *
 * @param maps - The placed maps that can be shown.
 * @param viewport - Container dimensions in CSS pixels.
 * @param minZoom - Minimum allowed zoom level.
 * @param sizeAdt - Side of the world in cells.
 * @param tileSize - Base tile size in pixels at zoom 0.
 * @param marginAdt - Sea margin around the continents in ADT cells. Defaults to {@link PAN_MARGIN_ADT}.
 * @returns The pan limit bounds as [south-west, north-east].
 */
export function panLimitBoundsForViewport(
  maps: readonly PlacedMap[],
  viewport: ViewportSize,
  minZoom: number,
  sizeAdt: number,
  tileSize: number,
  marginAdt = PAN_MARGIN_ADT,
): LngLatBounds {
  const rect = continentsCellRect(maps, sizeAdt);
  const pxPerAdt = (tileSize / sizeAdt) * Math.pow(2, minZoom);
  const viewAdtW = viewport.width > 0 && pxPerAdt > 0 ? viewport.width / pxPerAdt : 0;
  const viewAdtH = viewport.height > 0 && pxPerAdt > 0 ? viewport.height / pxPerAdt : 0;

  const spanY = Math.max(0, rect.south - rect.north + 2 * marginAdt, viewAdtH);
  const centerY = (rect.north + rect.south) / 2;
  const north = Math.max(0, centerY - spanY / 2);
  const south = Math.min(sizeAdt, centerY + spanY / 2);

  const minLng = -180 + PAN_LIMIT_INSET_DEG;
  const maxLng = 180 - PAN_LIMIT_INSET_DEG;
  if (maps.length > 1) {
    return [
      [minLng, cellEdgeToLat(south, sizeAdt)],
      [maxLng, cellEdgeToLat(north, sizeAdt)],
    ];
  }

  const spanX = Math.max(0, rect.east - rect.west + 2 * marginAdt, viewAdtW);
  const centerX = (rect.west + rect.east) / 2;
  const centerLng = cellEdgeToLng(centerX, sizeAdt);
  const maxSpanLng = maxLng - minLng;
  const spanLng = (spanX / sizeAdt) * 360;
  const clampedSpanLng = Math.min(spanLng, maxSpanLng);

  let westLng = centerLng - clampedSpanLng / 2;
  let eastLng = centerLng + clampedSpanLng / 2;
  if (westLng < minLng) {
    westLng = minLng;
    eastLng = minLng + clampedSpanLng;
  } else if (eastLng > maxLng) {
    eastLng = maxLng;
    westLng = maxLng - clampedSpanLng;
  }

  return [
    [westLng, cellEdgeToLat(south, sizeAdt)],
    [eastLng, cellEdgeToLat(north, sizeAdt)],
  ];
}

/**
 * The bounds of one continent: its mainland ADT footprint, moved to its place on the world.
 *
 * @param map - The placed map.
 * @param sizeAdt - Side of the world in cells.
 * @returns The bounds as [south-west, north-east].
 */
export function continentBounds(map: PlacedMap, sizeAdt: number): LngLatBounds {
  const { west, east, north, south } = continentCellRect(map);
  return [
    [cellEdgeToLng(west, sizeAdt), cellEdgeToLat(south, sizeAdt)],
    [cellEdgeToLng(east, sizeAdt), cellEdgeToLat(north, sizeAdt)],
  ];
}

/**
 * The bounds of every continent together: the smallest box that holds all of them, so the sea around them is left out.
 *
 * With no continent, the whole world square.
 *
 * @param maps - The placed maps that can be shown.
 * @param sizeAdt - Side of the world in cells.
 * @returns The bounds as [south-west, north-east].
 */
export function continentsBounds(maps: readonly PlacedMap[], sizeAdt: number): LngLatBounds {
  if (maps.length === 0) {
    return worldBounds(sizeAdt);
  }
  const { west, east, north, south } = continentsCellRect(maps, sizeAdt);
  return [
    [cellEdgeToLng(west, sizeAdt), cellEdgeToLat(south, sizeAdt)],
    [cellEdgeToLng(east, sizeAdt), cellEdgeToLat(north, sizeAdt)],
  ];
}

/**
 * World-cell rectangle a view flies to. The world view is the continents together ({@link continentsCellRect}), and so is
 * an unknown continent id.
 *
 * @param view - `"world"` or a continent id.
 * @param sizeAdt - Side of the world in cells.
 * @param maps - The placed maps that can be shown.
 * @returns The target rectangle in world cell coordinates.
 */
export function rectForView(view: ViewId, sizeAdt: number, maps: readonly PlacedMap[]): CellRect {
  const continent = typeof view === "number" ? maps.find((map) => map.id === view) : undefined;
  return continent ? continentCellRect(continent) : continentsCellRect(maps, sizeAdt);
}

/**
 * Bounds a view flies to. The world view is the continents together ({@link continentsBounds}), and so is an unknown
 * continent id.
 *
 * @param view - `"world"` or a continent id.
 * @param sizeAdt - Side of the world in cells.
 * @param maps - The placed maps that can be shown.
 * @returns The bounds as [south-west, north-east].
 */
export function boundsForView(view: ViewId, sizeAdt: number, maps: readonly PlacedMap[]): LngLatBounds {
  const continent = typeof view === "number" ? maps.find((map) => map.id === view) : undefined;
  return continent ? continentBounds(continent, sizeAdt) : continentsBounds(maps, sizeAdt);
}

/**
 * Tile URL template of the world pyramid.
 *
 * The map fills `{z}`, `{x}` and `{y}` (y grows downward, standard XYZ). The `v` query is the newest import time: a
 * re-import changes every URL, so tiles cached as immutable are never stale.
 *
 * @param world - The world descriptor.
 * @returns The template, relative to the site root.
 */
export function worldTileUrlTemplate(world: WorldDescriptor): string {
  return `/tiles/world/{z}/{x}/{y}.webp?v=${world.importedAtMs}`;
}

/**
 * Tile URL template of the Mapbox Terrain-RGB DEM pyramid (`/tiles/dem/{z}/{x}/{y}.png`).
 *
 * @param world - World descriptor (or partial object with `importedAtMs`).
 * @returns The template, relative to the site root, with `?v=` cache-busting when `importedAtMs` is finite.
 */
export function demTileUrlTemplate(world: { readonly importedAtMs: number | null }): string {
  if (world.importedAtMs === null || !Number.isFinite(world.importedAtMs)) {
    return "/tiles/dem/{z}/{x}/{y}.png";
  }
  return `/tiles/dem/{z}/{x}/{y}.png?v=${world.importedAtMs}`;
}

/**
 * Duration of a camera flight. Motion-sensitive users get an instant move.
 *
 * @param prefersReducedMotion - True when the user asked for less motion.
 * @returns 0 with reduced motion, otherwise {@link FLY_DURATION_MS}.
 */
export function flyDurationMs(prefersReducedMotion: boolean): number {
  return prefersReducedMotion ? 0 : FLY_DURATION_MS;
}

/**
 * Cubic ease in and out.
 *
 * @param t - Progress from 0 to 1. Values outside are clamped.
 * @returns The eased progress, from 0 to 1.
 */
export function easeInOutCubic(t: number): number {
  const clamped = clampUnit(t);
  return clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}
