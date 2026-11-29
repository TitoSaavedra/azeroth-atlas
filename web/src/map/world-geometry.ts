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
 * What the top bar needs from the map: a way to fly the camera to bounds. The MapLibre wrapper implements it.
 */
export interface CameraController {
  flyTo(bounds: LngLatBounds): void;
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
 * Padding around a fitted continent, in CSS pixels.
 */
export const FIT_PADDING_PX = 32;

const MERCATOR_LAT_LIMIT = 85.0511287798066;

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
 * The bounds of one continent: its ADT footprint, moved to its place on the world.
 *
 * @param map - The placed map.
 * @param sizeAdt - Side of the world in cells.
 * @returns The bounds as [south-west, north-east].
 */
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
  const boxes = maps.map((map) => continentBounds(map, sizeAdt));
  return [
    [Math.min(...boxes.map((box) => box[0][0])), Math.min(...boxes.map((box) => box[0][1]))],
    [Math.max(...boxes.map((box) => box[1][0])), Math.max(...boxes.map((box) => box[1][1]))],
  ];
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
