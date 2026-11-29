import type { MapDto } from "../api/types";

/**
 * Pure geometry for the Terrain view. No Leaflet import here, so the math can be
 * reasoned about (and tested) on its own.
 *
 * Units: one ADT is 8 map units at zoom 0, and the 64 x 64 ADT grid is one 512 px
 * tile at zoom 0. With L.CRS.Simple, latlng = [-y, x] in map units.
 */
export const UNITS_PER_ADT = 8;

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

export type LatLngPair = [number, number];
export type LatLngBoundsTuple = [LatLngPair, LatLngPair];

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

/** Bounds in CRS.Simple latlng: [south-west, north-east]. Latitude is the negated ADT row. */
export function terrainBounds(map: RenderableMap): LatLngBoundsTuple {
  return [
    [-(map.adtMaxY + 1) * UNITS_PER_ADT, map.adtMinX * UNITS_PER_ADT],
    [-map.adtMinY * UNITS_PER_ADT, (map.adtMaxX + 1) * UNITS_PER_ADT],
  ];
}

/**
 * Tile URL template. Leaflet fills {z}, {x} and {y} (row index, y grows downward).
 * The `v` query is the import time: a re-import changes every URL, so browsers and
 * Caddy never serve tiles from a previous import (tiles are cached as immutable).
 */
export function terrainTileUrlTemplate(map: RenderableMap): string {
  return `/tiles/terrain/${map.id}/{z}/{x}/{y}.webp?v=${map.importedAtMs}`;
}
