import type { MapsRepository } from "../db/maps.repository.js";

/**
 * The world plane every map is placed on, as the API describes it to the web app.
 */
export const WORLD = {
  sizeAdt: 128,
  minZoom: 0,
  maxZoom: 8,
  tileSize: 512,
} as const;

/**
 * Public shape of a map, camelCase, as the web app consumes it.
 */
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
  /** Display altitude baseline in yards subtracted from DEM and overlays, or `null` when not drawable. */
  displayBaselineZYards: number | null;
  importedAt: string;
}

/**
 * The world pyramid. `importedAt` is the newest import of any map, the cache-busting version of its tiles.
 */
export interface WorldDto {
  sizeAdt: number;
  minZoom: number;
  maxZoom: number;
  tileSize: number;
  importedAt: string | null;
}

/**
 * Body of `GET /api/maps`.
 */
export interface MapsResponse {
  world: WorldDto;
  maps: MapDto[];
}

/**
 * Reads the maps and the world description.
 */
export interface MapsService {
  /**
   * List the imported maps and describe the world.
   *
   * @returns The world block and the maps, ordered by id.
   */
  listMaps(): Promise<MapsResponse>;
}

/**
 * Create the maps service: the rows of `maps` as the DTO the web app reads, plus the world block.
 *
 * @param repository - Source of the `maps` rows.
 * @returns The service.
 */
export function createMapsService(repository: MapsRepository): MapsService {
  return {
    /**
     * List the imported maps and describe the world.
     *
     * @returns The world block and the maps, ordered by id.
     * @throws Error when the repository fails (for example, the `maps` table is missing).
     */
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
        displayBaselineZYards: row.display_baseline_z,
        importedAt: row.imported_at.toISOString(),
      }));
      return { world: { ...WORLD, importedAt: latestImport(maps) }, maps };
    },
  };
}

/**
 * Find the ISO time of the newest import.
 *
 * @param maps - The maps of the response.
 * @returns The newest `importedAt`, or null when there are no maps.
 */
function latestImport(maps: MapDto[]): string | null {
  let latest: string | null = null;
  for (const map of maps) {
    if (latest === null || map.importedAt > latest) {
      latest = map.importedAt;
    }
  }
  return latest;
}
