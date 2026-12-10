import type { Pool } from "pg";
import type { LayerName } from "./layers.repo.js";

/** Supported search text-configuration languages. */
export type SearchLang = "es" | "en";

/** Database row returned by the search repository. */
export interface SearchResultRow {
  readonly id: number;
  readonly layer: LayerName;
  readonly kind: string;
  readonly icon: string;
  readonly map_id: number;
  readonly npc_id: number | null;
  readonly label: string;
  readonly sublabel: string | null;
  readonly category: string | null;
  readonly service_kind: string | null;
  readonly faction: string | null;
  readonly rank: number | null;
  readonly lng: number;
  readonly lat: number;
  readonly score: number;
}

/** Read-only repository for full-text and fuzzy search across map points and NPCs. */
export interface SearchRepository {
  /**
   * Search map points and linked NPCs using localised full-text search and trigram similarity.
   *
   * @param query - Trimmed non-empty search query.
   * @param lang - Text search configuration language (`es` or `en`).
   * @param limit - Maximum number of rows to return (`1..100`).
   * @returns Ranked matching rows ordered by descending score.
   */
  search(query: string, lang: SearchLang, limit: number): Promise<SearchResultRow[]>;
}

/**
 * Build the static Postgres search SQL for a fixed text search configuration and generated tsvector column.
 *
 * @param regconfig - PostgreSQL text search configuration name (`spanish` or `english`).
 * @param tsvColumn - Generated tsvector column name (`search_tsv_es` or `search_tsv_en`).
 * @returns Parameterised SQL query expecting `[$1 = query, $2 = limit]`.
 */
function buildSearchSql(regconfig: "spanish" | "english", tsvColumn: "search_tsv_es" | "search_tsv_en"): string {
  return `
    WITH params AS (
      SELECT
        lower(public.immutable_unaccent($1)) AS norm_q,
        replace(
          replace(
            replace(lower(public.immutable_unaccent($1)), '\\', '\\\\'),
            '%',
            '\\%'
          ),
          '_',
          '\\_'
        ) AS like_q,
        coalesce(
          nullif(websearch_to_tsquery('${regconfig}', public.immutable_unaccent($1)), ''::tsquery),
          plainto_tsquery('${regconfig}', public.immutable_unaccent($1))
        ) AS tsq
    )
    SELECT
      mp.id::int AS id,
      mp.layer,
      mp.kind,
      mp.icon,
      mp.map_id,
      mp.npc_id,
      mp.label,
      mp.sublabel,
      n.category,
      n.service_kind,
      n.faction,
      n.rank,
      ST_X(mp.geom)::float8 AS lng,
      ST_Y(mp.geom)::float8 AS lat,
      (
        GREATEST(
          CASE WHEN params.tsq <> ''::tsquery THEN ts_rank_cd(mp.${tsvColumn}, params.tsq) ELSE 0 END,
          CASE WHEN n.id IS NOT NULL AND params.tsq <> ''::tsquery THEN ts_rank_cd(n.${tsvColumn}, params.tsq) ELSE 0 END
        ) * 2.0
        + GREATEST(
          similarity(mp.search_text_norm, params.norm_q),
          coalesce(similarity(n.search_text_norm, params.norm_q), 0)
        )
        + CASE
          WHEN lower(public.immutable_unaccent(mp.label)) = params.norm_q THEN 3.0
          WHEN n.id IS NOT NULL AND lower(public.immutable_unaccent(n.name)) = params.norm_q THEN 2.8
          WHEN mp.search_text_norm LIKE params.like_q || '%' ESCAPE '\\' THEN 1.5
          WHEN n.id IS NOT NULL AND n.search_text_norm LIKE params.like_q || '%' ESCAPE '\\' THEN 1.2
          ELSE 0.0
        END
      )::float8 AS score
    FROM map_points mp
    LEFT JOIN npcs n ON n.id = mp.npc_id
    CROSS JOIN params
    WHERE
      (params.tsq <> ''::tsquery AND (mp.${tsvColumn} @@ params.tsq OR (n.id IS NOT NULL AND n.${tsvColumn} @@ params.tsq)))
      OR mp.search_text_norm % params.norm_q
      OR (n.id IS NOT NULL AND n.search_text_norm % params.norm_q)
      OR mp.search_text_norm LIKE '%' || params.like_q || '%' ESCAPE '\\'
      OR (n.id IS NOT NULL AND n.search_text_norm LIKE '%' || params.like_q || '%' ESCAPE '\\')
    ORDER BY score DESC, mp.id ASC
    LIMIT $2
  `;
}

/** Static SQL statement for Spanish full-text + trigram search. */
export const SEARCH_SQL_ES = buildSearchSql("spanish", "search_tsv_es");

/** Static SQL statement for English full-text + trigram search. */
export const SEARCH_SQL_EN = buildSearchSql("english", "search_tsv_en");

/**
 * Create a Postgres-backed {@link SearchRepository}.
 *
 * @param pool - Active Postgres connection pool.
 * @returns Configured repository instance.
 */
export function createSearchRepo(pool: Pool): SearchRepository {
  return {
    async search(query: string, lang: SearchLang, limit: number): Promise<SearchResultRow[]> {
      const sql = lang === "es" ? SEARCH_SQL_ES : SEARCH_SQL_EN;
      const result = await pool.query<SearchResultRow>(sql, [query, limit]);
      return result.rows;
    },
  };
}
