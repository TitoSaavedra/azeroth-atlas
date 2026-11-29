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
  importedAt: string;
}
