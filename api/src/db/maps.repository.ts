import type pg from "pg";

/** Row shape exactly as stored in the `maps` table (snake_case). */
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
  imported_at: Date;
}

/** The only module that knows the `maps` table. */
export interface MapsRepository {
  listMaps(): Promise<MapRow[]>;
}

export function createMapsRepository(pool: pg.Pool): MapsRepository {
  return {
    async listMaps() {
      const result = await pool.query<MapRow>(
        `SELECT id, internal_name, build, min_zoom, max_zoom, tile_size,
                adt_min_x, adt_max_x, adt_min_y, adt_max_y, world_x, world_y, imported_at
           FROM maps
          ORDER BY id`,
      );
      return result.rows;
    },
  };
}
