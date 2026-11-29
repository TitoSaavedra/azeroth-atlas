import type { MapDto, WorldDto } from "../api/types";

/**
 * Pure geometry for the world view. No MapLibre import here, so the math can be reasoned about and tested on its own.
 *
 * The world is a square of `sizeAdt` x `sizeAdt` cells, one cell per ADT (128 x 128 today). Web Mercator covers the
 * same square with x in [0, size] (west to east) and y in [0, size] (north to south), so the world cell grid maps onto
 * lng/lat as it is, and the tile scheme is the standard XYZ scheme. A map's ADT (x, y) sits on the world cell
 * (x + worldX, y + worldY), which the API serves with each map.
 */

/** The world pyramid as the view needs it. `importedAtMs` is the cache-busting version of its tile URLs. */
export interface WorldDescriptor {
  readonly sizeAdt: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly tileSize: number;
  readonly importedAtMs: number;
}

/** A map with the placement and ADT bounds the view needs (all present). */
export interface PlacedMap {
  readonly id: number;
  readonly worldX: number;
  readonly worldY: number;
  readonly adtMinX: number;
  readonly adtMaxX: number;
  readonly adtMinY: number;
  readonly adtMaxY: number;
}

/** [longitude, latitude] in degrees. */
export type LngLat = [number, number];
/** [south-west, north-east]. */
export type LngLatBounds = [LngLat, LngLat];

/** "world" shows the whole pyramid; a number is the id of one continent. */
export type ViewId = "world" | number;

/** What the top bar needs from the map: fly the camera to bounds. Implemented by the MapLibre wrapper. */
export interface CameraController {
  flyTo(bounds: LngLatBounds): void;
}

/** Duration of a camera flight, in ms, when motion is allowed. */
export const FLY_DURATION_MS = 1200;
/** Margin beyond the world square, east and west, in ADTs: the pan and zoom-out limit. */
export const MAX_BOUNDS_MARGIN_ADT = 8;
/** Padding around a fitted continent, in CSS pixels. */
export const FIT_PADDING_PX = 32;

const MERCATOR_LAT_LIMIT = 85.0511287798066;

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Returns the world as renderable, or null when it has no import time yet (nothing was imported). */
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

/** Returns the map as placed on the world, or null when its import left gaps in the row (e.g. before the layout). */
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

/** Longitude of a vertical cell edge (0 = west edge of the world, `sizeAdt` = east edge). */
export function cellEdgeToLng(edge: number, sizeAdt: number): number {
  return (edge / sizeAdt) * 360 - 180;
}

/**
 * Latitude of a horizontal cell edge (0 = north edge, `sizeAdt` = south edge). Web Mercator. Edges outside the world
 * are clamped to its border, which keeps the result within the Mercator limit of about 85.05 degrees.
 */
export function cellEdgeToLat(edge: number, sizeAdt: number): number {
  const y = clampUnit(edge / sizeAdt);
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/** Longitude and latitude of the north-west corner of a world cell position (x and y in cells, may be fractional). */
export function cellToLngLat(cellX: number, cellY: number, sizeAdt: number): LngLat {
  return [cellEdgeToLng(Math.min(sizeAdt, Math.max(0, cellX)), sizeAdt), cellEdgeToLat(cellY, sizeAdt)];
}

/** Inverse of `cellToLngLat`: fractional world cell (x, y) of a point. Latitudes past the Mercator limit are clamped. */
export function lngLatToCell(lng: number, lat: number, sizeAdt: number): [number, number] {
  const clampedLat = Math.min(MERCATOR_LAT_LIMIT, Math.max(-MERCATOR_LAT_LIMIT, lat));
  const x = (lng + 180) / 360;
  const y = (1 - Math.asinh(Math.tan((clampedLat * Math.PI) / 180)) / Math.PI) / 2;
  return [x * sizeAdt, y * sizeAdt];
}

/**
 * The whole world square, plus `marginAdt` east and west of it (unclamped, so the pan and zoom-out limit can sit past
 * the antimeridian). North and south stop at the Mercator limit.
 */
export function worldBounds(sizeAdt: number, marginAdt = 0): LngLatBounds {
  const margin = (marginAdt / sizeAdt) * 360;
  return [
    [cellEdgeToLng(0, sizeAdt) - margin, cellEdgeToLat(sizeAdt, sizeAdt)],
    [cellEdgeToLng(sizeAdt, sizeAdt) + margin, cellEdgeToLat(0, sizeAdt)],
  ];
}

/** The bounds of one continent: its ADT footprint, moved to its place on the world. */
export function continentBounds(map: PlacedMap, sizeAdt: number): LngLatBounds {
  const west = map.worldX + map.adtMinX;
  const east = map.worldX + map.adtMaxX + 1;
  const north = map.worldY + map.adtMinY;
  const south = map.worldY + map.adtMaxY + 1;
  return [
    [cellEdgeToLng(west, sizeAdt), cellEdgeToLat(south, sizeAdt)],
    [cellEdgeToLng(east, sizeAdt), cellEdgeToLat(north, sizeAdt)],
  ];
}

/** Bounds a view flies to. An unknown continent id falls back to the whole world. */
export function boundsForView(view: ViewId, sizeAdt: number, maps: readonly PlacedMap[]): LngLatBounds {
  const continent = typeof view === "number" ? maps.find((map) => map.id === view) : undefined;
  return continent ? continentBounds(continent, sizeAdt) : worldBounds(sizeAdt);
}

/**
 * Tile URL template of the world pyramid. The map fills {z}, {x} and {y} (y grows downward, standard XYZ). The `v`
 * query is the newest import time: a re-import changes every URL, so tiles cached as immutable are never stale.
 */
export function worldTileUrlTemplate(world: WorldDescriptor): string {
  return `/tiles/world/{z}/{x}/{y}.webp?v=${world.importedAtMs}`;
}

/** Duration of a camera flight. Motion-sensitive users get an instant move. */
export function flyDurationMs(prefersReducedMotion: boolean): number {
  return prefersReducedMotion ? 0 : FLY_DURATION_MS;
}

/** Cubic ease in and out, for `t` in [0, 1]. */
export function easeInOutCubic(t: number): number {
  const clamped = clampUnit(t);
  return clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}
