/** Map as returned by `GET /api/maps` (camelCase). Nullable fields come from the DB row. */
export interface MapDto {
  id: number;
  internalName: string;
  build: string;
  minZoom: number | null;
  maxZoom: number | null;
  tileSize: number | null;
  adtMinX: number | null;
  adtMaxX: number | null;
  adtMinY: number | null;
  adtMaxY: number | null;
  /** Offset of the map on the world grid, in ADTs (null until the map is imported with the world layout). */
  worldX: number | null;
  worldY: number | null;
  importedAt: string;
}

/** The world pyramid: its size in ADTs, its zooms and the newest import time (null when nothing is imported). */
export interface WorldDto {
  sizeAdt: number;
  minZoom: number;
  maxZoom: number;
  tileSize: number;
  importedAt: string | null;
}

/** Body of `GET /api/maps`. */
export interface MapsResponse {
  world: WorldDto;
  maps: MapDto[];
}
