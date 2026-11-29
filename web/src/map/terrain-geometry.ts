import type { MapDto } from "../api/types";

/**
 * Pure geometry for the Terrain view. No MapLibre import here, so the math can be
 * reasoned about (and tested) on its own.
 *
 * The 64 x 64 ADT grid is exactly the Web Mercator world at zoom 0: one ADT is
 * 1/64 of the world in both directions, and a tile at zoom 6 is one ADT. So the
 * tile scheme is the standard XYZ scheme and the grid maps onto lng/lat as is.
 */
export const ADT_GRID = 64;

/** A map with everything the Terrain view needs. */
export interface RenderableMap extends MapDto {
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly tileSize: number;
  readonly adtMinX: number;
  readonly adtMaxX: number;
  readonly adtMinY: number;
  readonly adtMaxY: number;
  /** Import time in epoch ms: the cache-busting version of the tile URLs. */
  readonly importedAtMs: number;
}

/** [longitude, latitude] in degrees. */
export type LngLat = [number, number];
/** [south-west, north-east]. */
export type LngLatBounds = [LngLat, LngLat];

/** Returns the map as renderable, or null when the import left gaps in its row. */
export function toRenderableMap(map: MapDto): RenderableMap | null {
  const { minZoom, maxZoom, tileSize, adtMinX, adtMaxX, adtMinY, adtMaxY } = map;
  const importedAtMs = Date.parse(map.importedAt);
  if (
    minZoom === null ||
    maxZoom === null ||
    tileSize === null ||
    adtMinX === null ||
    adtMaxX === null ||
    adtMinY === null ||
    adtMaxY === null ||
    Number.isNaN(importedAtMs)
  ) {
    return null;
  }
  return { ...map, minZoom, maxZoom, tileSize, adtMinX, adtMaxX, adtMinY, adtMaxY, importedAtMs };
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/** Longitude of a grid column edge. Edges outside the world are clamped to its border. */
export function adtColumnToLng(adtX: number): number {
  return clampUnit(adtX / ADT_GRID) * 360 - 180;
}

/**
 * Latitude of a grid row edge (row 0 is the north edge). Web Mercator: the world is
 * covered by y in [0, 1] from north to south. Edges outside the world are clamped,
 * which keeps the result within the Mercator limit of about 85.05 degrees.
 */
export function adtRowToLat(adtY: number): number {
  const y = clampUnit(adtY / ADT_GRID);
  return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/**
 * Bounds of the terrain in lng/lat, from the west and south edge of the first ADT to
 * the east and north edge of the last one. `paddingAdt` grows the box on every side
 * (in ADT units), for the pan limit.
 */
export function terrainBounds(map: RenderableMap, paddingAdt = 0): LngLatBounds {
  return [
    [adtColumnToLng(map.adtMinX - paddingAdt), adtRowToLat(map.adtMaxY + 1 + paddingAdt)],
    [adtColumnToLng(map.adtMaxX + 1 + paddingAdt), adtRowToLat(map.adtMinY - paddingAdt)],
  ];
}

/**
 * Tile URL template. The map fills {z}, {x} and {y} (y grows downward, standard XYZ).
 * The `v` query is the import time: a re-import changes every URL, so browsers and
 * Caddy never serve tiles from a previous import (tiles are cached as immutable).
 */
export function terrainTileUrlTemplate(map: RenderableMap): string {
  return `/tiles/terrain/${map.id}/{z}/{x}/{y}.webp?v=${map.importedAtMs}`;
}
