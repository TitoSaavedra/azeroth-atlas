import type { MapsRepository } from "../db/maps.repository.js";

/**
 * The shared world plane every map is placed on. The importer's layout table (`wowmap_import/world.py`) uses the
 * same grid; keep the two in step when the grid changes.
 */
export const WORLD = {
  sizeAdt: 128,
  minZoom: 0,
  maxZoom: 7,
  tileSize: 512,
} as const;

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
  worldX: number | null;
  worldY: number | null;
  importedAt: string;
}

/** The world pyramid. `importedAt` is the newest import of any map (the cache-busting version of its tiles). */
export interface WorldDto {
  sizeAdt: number;
  minZoom: number;
  maxZoom: number;
  tileSize: number;
  importedAt: string | null;
}

export interface MapsResponse {
  world: WorldDto;
  maps: MapDto[];
}

export interface MapsService {
  listMaps(): Promise<MapsResponse>;
}

export function createMapsService(repository: MapsRepository): MapsService {
  return {
    async listMaps() {
      const rows = await repository.listMaps();
      const maps = rows.map((row) => ({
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
        worldX: row.world_x,
        worldY: row.world_y,
        importedAt: row.imported_at.toISOString(),
      }));
      return { world: { ...WORLD, importedAt: latestImport(maps) }, maps };
    },
  };
}

/** ISO time of the newest import, or null when nothing was imported. ISO strings sort chronologically. */
function latestImport(maps: MapDto[]): string | null {
  let latest: string | null = null;
  for (const map of maps) {
    if (latest === null || map.importedAt > latest) {
      latest = map.importedAt;
    }
  }
  return latest;
}
