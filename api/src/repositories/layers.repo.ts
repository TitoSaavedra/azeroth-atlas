import type { Pool } from "pg";

/** Supported map point layer names. */
export type LayerName = "services" | "flights" | "mobs" | "transport" | "gather" | "user";

/** Database row returned by the layers repository. */
export interface LayerPointRow {
  readonly id: number;
  readonly layer: LayerName;
  readonly kind: string;
  readonly icon: string;
  readonly label: string;
  readonly sublabel: string | null;
  readonly category: string | null;
  readonly service_kind: string | null;
  readonly faction: string | null;
  readonly rank: number | null;
  readonly lng: number;
  readonly lat: number;
}

/** Read-only repository for spatial map point layers. */
export interface LayersRepository {
  /**
   * Fetch all points belonging to a layer and map.
   *
   * @param layer - Target layer name.
   * @param mapId - Numeric WoW map ID.
   * @returns Matching spatial point rows.
   */
  listPoints(layer: LayerName, mapId: number): Promise<LayerPointRow[]>;
}

const LIST_POINTS_SQL = `
  SELECT
    mp.id::int AS id,
    mp.layer,
    mp.kind,
    mp.icon,
    mp.label,
    mp.sublabel,
    n.category,
    n.service_kind,
    n.faction,
    n.rank,
    ST_X(mp.geom)::float8 AS lng,
    ST_Y(mp.geom)::float8 AS lat
  FROM map_points mp
  LEFT JOIN npcs n ON n.id = mp.npc_id
  WHERE mp.layer = $1 AND mp.map_id = $2
  ORDER BY mp.id ASC
`;

/**
 * Create a Postgres-backed {@link LayersRepository}.
 *
 * @param pool - Active Postgres connection pool.
 * @returns Configured repository instance.
 */
export function createLayersRepo(pool: Pool): LayersRepository {
  return {
    async listPoints(layer: LayerName, mapId: number): Promise<LayerPointRow[]> {
      const result = await pool.query<LayerPointRow>(LIST_POINTS_SQL, [layer, mapId]);
      return result.rows;
    },
  };
}
