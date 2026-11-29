import type { MapsRepository } from "../db/maps.repository.js";

/** Public shape of a map, camelCase, as the web app consumes it. */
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

export interface MapsService {
  listMaps(): Promise<MapDto[]>;
}

export function createMapsService(repository: MapsRepository): MapsService {
  return {
    async listMaps() {
      const rows = await repository.listMaps();
      return rows.map((row) => ({
        id: row.id,
        internalName: row.internal_name,
        build: row.build,
        minZoom: row.min_zoom,
        maxZoom: row.max_zoom,
        tileSize: row.tile_size,
        adtMinX: row.adt_min_x,
        adtMaxX: row.adt_max_x,
        adtMinY: row.adt_min_y,
        adtMaxY: row.adt_max_y,
        importedAt: row.imported_at.toISOString(),
      }));
    },
  };
}
