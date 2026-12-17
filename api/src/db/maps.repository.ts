import type pg from "pg";

/**
 * Row shape exactly as stored in the `maps` table (snake_case).
 */
export interface MapRow {
  id: number;
  internal_name: string;
  build: string;
  min_zoom: number | null;
  max_zoom: number | null;
  tile_size: number | null;
  adt_min_x: number | null;
  adt_max_x: number | null;
  adt_min_y: number | null;
  adt_max_y: number | null;
  world_x: number | null;
  world_y: number | null;
  display_baseline_z: number | null;
  imported_at: Date;
}

/**
 * The only interface that knows the `maps` table.
 */
export interface MapsRepository {
  /**
   * Read every row of the `maps` table, ordered by id.
   *
   * @returns The rows.
   */
  listMaps(): Promise<MapRow[]>;
}

/**
 * Create the repository of the `maps` table.
 *
 * @param pool - The shared connection pool.
 * @returns The repository.
 */
export function createMapsRepository(pool: pg.Pool): MapsRepository {
  return {
    /**
     * Read every row of the `maps` table, ordered by id.
     *
     * @returns The rows.
     * @throws Error when the query fails.
     */
    async listMaps() {
      const result = await pool.query<MapRow>(
        `SELECT id, internal_name, build, min_zoom, max_zoom, tile_size,
                adt_min_x, adt_max_x, adt_min_y, adt_max_y, world_x, world_y,
                display_baseline_z, imported_at
           FROM maps
          ORDER BY id`,
      );
      return result.rows;
    },
  };
}
