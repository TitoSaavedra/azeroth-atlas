import type { MapDto } from "@wowmap/api-client";

/** The picker key of a view: `"world"` for the whole grid, or the map id of a continent. */
export type ViewKey = "world" | number;

/**
 * Axis-aligned rectangle in engine world coordinates: yards, origin at the north-west corner, y pointing south
 * (the XYZ tile scheme of `/tiles/world`, spec C1). `x1` and `y1` are the exclusive east and south edges.
 */
export interface RectYards {
  /** West edge in yards. */
  readonly x0: number;
  /** North edge in yards. */
  readonly y0: number;
  /** East edge in yards. */
  readonly x1: number;
  /** South edge in yards. */
  readonly y1: number;
}

/** A continent as the picker sees it: its map id and its footprint on the world grid. */
export interface ContinentRegion {
  /** Map id from `GET /api/maps`. */
  readonly id: number;
  /** Footprint on the world grid, in yards. */
  readonly rect: RectYards;
}

/** Camera goal for a rectangle: the centre in yards and the zoom in tile-zoom units (512 px tiles, spec T1). */
export interface CameraGoal {
  /** Centre in yards, `[x, y]` with y pointing south. */
  readonly centre: [number, number];
  /** Tile zoom. `0` shows the whole grid in one 512 px tile. */
  readonly zoom: number;
}

/** Tile-zoom range of the camera: `0` is the whole grid, `10` is z8 plus the two overzoom levels (spec T1, C4). */
export const ZOOM_RANGE = { min: 0, max: 10 } as const;

/** Side of one ADT tile in yards (`1600 / 3`). */
export const ADT_SIZE_YARDS = 1600 / 3;

/** Side of an imagery tile in pixels (spec T1). */
const TILE_PX = 512;

/** Padding around the whole world in the fit, in CSS pixels. */
export const WORLD_FIT_PADDING_PX = 32;

/** Padding around one continent in the fit, in CSS pixels. */
export const CONTINENT_FIT_PADDING_PX = 12;

/**
 * Mainland window of each continent, in ADT cells of its own map. Islands far from the mainland (for example GM
 * Island on Kalimdor) are clipped so they do not skew the framing. Map ids without an entry are not clipped.
 */
const MAINLAND_ADT_BOUNDS: Readonly<
  Record<number, { readonly minX: number; readonly maxX: number; readonly minY: number; readonly maxY: number }>
> = {
  1: { minX: 22, maxX: 48, minY: 7, maxY: 55 },
};

/**
 * Footprint of the whole world grid.
 *
 * @param sizeAdt - Side of the world in ADT cells (128 today).
 * @returns The rectangle `[0, sizeAdt * ADT_SIZE_YARDS]` on both axes.
 */
export function worldRectYards(sizeAdt: number): RectYards {
  const extent = sizeAdt * ADT_SIZE_YARDS;
  return { x0: 0, y0: 0, x1: extent, y1: extent };
}

/**
 * Footprint of a continent on the world grid, clipped to its mainland window when it has one.
 *
 * @param map - A map from `GET /api/maps`.
 * @returns The rectangle in yards, or `null` when the map has no placement on the grid yet (`worldX`, `worldY` or
 *   its ADT bounds are missing, so the map was imported before the world layout existed).
 */
export function continentRectYards(map: MapDto): RectYards | null {
  if (map.worldX === null || map.worldY === null) {
    return null;
  }
  if (map.adtMinX === null || map.adtMaxX === null || map.adtMinY === null || map.adtMaxY === null) {
    return null;
  }
  let minX = map.adtMinX;
  let maxX = map.adtMaxX;
  let minY = map.adtMinY;
  let maxY = map.adtMaxY;
  const clip = MAINLAND_ADT_BOUNDS[map.id];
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
    x0: (map.worldX + minX) * ADT_SIZE_YARDS,
    y0: (map.worldY + minY) * ADT_SIZE_YARDS,
    x1: (map.worldX + maxX + 1) * ADT_SIZE_YARDS,
    y1: (map.worldY + maxY + 1) * ADT_SIZE_YARDS,
  };
}

/**
 * Order the picker from west to east, with the world in the middle (spec U5). For example
 * `[Kalimdor, "world", Eastern Kingdoms]`.
 *
 * @param regions - The continents to order.
 * @returns The keys in display order. `"world"` is inserted at `floor(count / 2)`.
 */
export function orderedViewKeys(regions: readonly ContinentRegion[]): ViewKey[] {
  const keys: ViewKey[] = [...regions].sort((a, b) => a.rect.x0 - b.rect.x0).map((region) => region.id);
  keys.splice(Math.floor(keys.length / 2), 0, "world");
  return keys;
}

/**
 * Camera goal that fits a rectangle in a viewport.
 *
 * Tile zoom `z` gives `512 * 2^z` pixels across the whole grid, so the zoom that shows `rect` at `scale` pixels per
 * yard is `log2(scale * extent / 512)`.
 *
 * @param rect - The rectangle to show, in yards.
 * @param viewport - The map viewport size in CSS pixels.
 * @param viewport.width - Viewport width in CSS pixels.
 * @param viewport.height - Viewport height in CSS pixels.
 * @param paddingPx - Empty margin around the rectangle on every side, in CSS pixels.
 * @param extentYards - Side of the whole world grid in yards.
 * @returns The centre of `rect` and the largest zoom that keeps all of it in view (clamped to `[0, 10]`).
 */
export function cameraForRect(
  rect: RectYards,
  viewport: { readonly width: number; readonly height: number },
  paddingPx: number,
  extentYards: number,
): CameraGoal {
  const widthYards = Math.max(1, rect.x1 - rect.x0);
  const heightYards = Math.max(1, rect.y1 - rect.y0);
  const availableW = Math.max(1, viewport.width - 2 * paddingPx);
  const availableH = Math.max(1, viewport.height - 2 * paddingPx);
  const pixelsPerYard = Math.min(availableW / widthYards, availableH / heightYards);
  const zoom = Math.log2((pixelsPerYard * extentYards) / TILE_PX);
  return {
    centre: [(rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2],
    zoom: Math.min(ZOOM_RANGE.max, Math.max(ZOOM_RANGE.min, zoom)),
  };
}

/** Maximum Web Mercator latitude in degrees (`atan(sinh(pi)) * 180 / pi`). */
export const MAX_WEB_MERCATOR_LAT = 85.0511287798066;

/**
 * Convert PostGIS EPSG:4326 `(lng, lat)` degrees into engine world coordinates in yards (`[x, y]`, y pointing south)
 * using the standard Web Mercator projection over the `sizeAdt x sizeAdt` world grid.
 *
 * @param lng - Longitude in degrees (`-180..180`).
 * @param lat - Latitude in degrees (clamped to `[-85.0511287798066, 85.0511287798066]`).
 * @param sizeAdt - Side of the world grid in ADT cells (`128` by default).
 * @returns `[worldX, worldY]` in yards.
 */
export function lngLatToWorldYards(lng: number, lat: number, sizeAdt: number): [number, number] {
  const u = (lng + 180) / 360;
  const clampedLat = Math.max(-MAX_WEB_MERCATOR_LAT, Math.min(MAX_WEB_MERCATOR_LAT, lat));
  const rad = (clampedLat * Math.PI) / 180;
  const v = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  const extent = sizeAdt * ADT_SIZE_YARDS;
  const worldX = u * extent;
  const worldY = v * extent;
  return [worldX, worldY];
}

/**
 * Convert engine world coordinates in yards into integer ADT cell coordinates `(wx, wy)`.
 *
 * @param worldX - World X coordinate in yards.
 * @param worldY - World Y coordinate in yards.
 * @returns Integer world-grid ADT column `wx` and row `wy`.
 */
export function worldYardsToAdtCell(worldX: number, worldY: number): { readonly wx: number; readonly wy: number } {
  const wx = Math.floor(worldX / ADT_SIZE_YARDS);
  const wy = Math.floor(worldY / ADT_SIZE_YARDS);
  return { wx, wy };
}
