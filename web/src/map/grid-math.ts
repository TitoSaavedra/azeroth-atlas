import { lngLatToCell, type PlacedMap } from "./world-geometry";

/**
 * World and continent-local ADT coordinates under the cursor.
 */
export interface GridCursorInfo {
  /** Fractional X position in world cells (`0..sizeAdt`). */
  readonly worldX: number;
  /** Fractional Y position in world cells (`0..sizeAdt`). */
  readonly worldY: number;
  /** Placed map id containing the cell, or `null` when over open sea outside any continent footprint. */
  readonly mapId: number | null;
  /** Continent-local ADT column (`floor(worldX) - map.worldX`), or `null` when `mapId` is `null`. */
  readonly adtX: number | null;
  /** Continent-local ADT row (`floor(worldY) - map.worldY`), or `null` when `mapId` is `null`. */
  readonly adtY: number | null;
}

/**
 * Choose the adaptive grid spacing in ADT cells for the current MapLibre zoom level.
 *
 * @param zoom - Current MapLibre zoom level.
 * @returns Grid step in ADT cells: `1` at zoom >= 5, `4` at zoom >= 3.2, otherwise `8`.
 */
export function gridStepForZoom(zoom: number): number {
  if (zoom >= 5) {
    return 1;
  }
  if (zoom >= 3.2) {
    return 4;
  }
  return 8;
}

/**
 * Resolve a map pointer position (`lng`, `lat`) into world cell coordinates and, when inside a placed map's full ADT
 * footprint, its continent-local ADT indices.
 *
 * @param lng - Pointer longitude in degrees.
 * @param lat - Pointer latitude in degrees.
 * @param sizeAdt - Side of the world square in ADT cells.
 * @param maps - Placed maps to test for continent containment.
 * @returns Cursor coordinates and optional map/ADT indices, or `null` when outside `[0, sizeAdt]` or when `sizeAdt <= 0`.
 */
export function resolveCursorCell(
  lng: number,
  lat: number,
  sizeAdt: number,
  maps: readonly PlacedMap[],
): GridCursorInfo | null {
  if (sizeAdt <= 0) {
    return null;
  }
  const [cellX, cellY] = lngLatToCell(lng, lat, sizeAdt);
  if (!Number.isFinite(cellX) || !Number.isFinite(cellY)) {
    return null;
  }
  if (cellX < 0 || cellX > sizeAdt || cellY < 0 || cellY > sizeAdt) {
    return null;
  }

  const floorX = Math.floor(cellX);
  const floorY = Math.floor(cellY);

  for (const map of maps) {
    const adtX = floorX - map.worldX;
    const adtY = floorY - map.worldY;
    if (adtX >= map.adtMinX && adtX <= map.adtMaxX && adtY >= map.adtMinY && adtY <= map.adtMaxY) {
      return {
        worldX: cellX,
        worldY: cellY,
        mapId: map.id,
        adtX,
        adtY,
      };
    }
  }

  return {
    worldX: cellX,
    worldY: cellY,
    mapId: null,
    adtX: null,
    adtY: null,
  };
}
