import type pg from "pg";
import type { Logger } from "pino";

/** Supported annotation drawing tool types. */
export type AnnotationToolType = "pin" | "rect" | "polygon" | "arrow";

/** Supported annotation category kinds. */
export type AnnotationKind = "bug" | "visual" | "idea" | "question";

/** Supported annotation workflow statuses. */
export type AnnotationStatus = "open" | "resolved";

/** Query filter values accepted for annotation status. */
export type AnnotationStatusFilter = AnnotationStatus | "all";

/** GeoJSON Point geometry in `[x, y]` coordinate order. */
export interface GeoJsonPoint {
  type: "Point";
  coordinates: [number, number];
}

/** GeoJSON LineString geometry in `[x, y]` coordinate order. */
export interface GeoJsonLineString {
  type: "LineString";
  coordinates: [number, number][];
}

/** GeoJSON Polygon geometry in `[x, y]` coordinate order. */
export interface GeoJsonPolygon {
  type: "Polygon";
  coordinates: [number, number][][];
}

/** Union of supported GeoJSON geometry shapes for annotations. */
export type AnnotationGeoJsonGeometry = GeoJsonPoint | GeoJsonLineString | GeoJsonPolygon;

/** Axis-aligned bounding box tuple `[minX, minY, maxX, maxY]`. */
export type BboxTuple = [number, number, number, number];

/** Paired bounding boxes in lng/lat and world-grid coordinates. */
export interface AnnotationBboxData {
  lngLat: BboxTuple;
  world: BboxTuple;
}

/** JSONB payload persisted in `annotations.geometry_world`. */
export interface AnnotationGeometryWorldData {
  world: AnnotationGeoJsonGeometry;
  bbox: AnnotationBboxData;
}

/** Underneath map coverage entry stored inside `annotations.context`. */
export interface AnnotationUnderneathMapData {
  id: number;
  internalName: string;
  adts: string[];
}

/** Underneath chunk coverage entry stored inside `annotations.context`. */
export interface AnnotationUnderneathChunkData {
  mapId: number;
  adt: string;
  cx: number;
  cy: number;
}

/** Underneath spatial context stored inside `annotations.context`. */
export interface AnnotationUnderneathData {
  maps: AnnotationUnderneathMapData[];
  chunks: AnnotationUnderneathChunkData[];
  z8Tiles: string[];
}

/** Camera state snapshot stored inside `annotations.context`. */
export interface AnnotationCameraData {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  mode: "2d" | "3d";
}

/** Active viewer layer and locale flags stored inside `annotations.context`. */
export interface AnnotationLayersData {
  waterAnimation: boolean;
  gridOverlay: boolean;
  buildings?: boolean;
  language: "es" | "en";
}

/** Per-map build metadata stored inside `annotations.context.build.maps`. */
export interface AnnotationBuildMapData {
  id: number;
  internalName: string;
  build: string;
  importedAtMs: number;
}

/** Build and dataset metadata stored inside `annotations.context`. */
export interface AnnotationBuildData {
  gitCommit: string;
  gitBranch: string;
  worldImportedAtMs: number | null;
  maps: AnnotationBuildMapData[];
}

/** Client environment metadata stored inside `annotations.context`. */
export interface AnnotationClientData {
  userAgent: string;
  viewport: {
    width: number;
    height: number;
  };
  devicePixelRatio: number;
}

/** JSONB payload persisted in `annotations.context`. */
export interface AnnotationContextData {
  underneath: AnnotationUnderneathData;
  camera: AnnotationCameraData;
  layers: AnnotationLayersData;
  build: AnnotationBuildData;
  client: AnnotationClientData;
}

/** Row shape returned from the `annotations` table (snake_case). */
export interface AnnotationRow {
  id: string;
  tool_type: AnnotationToolType;
  kind: AnnotationKind | null;
  status: AnnotationStatus;
  body: string;
  geom_lng_lat: AnnotationGeoJsonGeometry;
  geometry_world: AnnotationGeometryWorldData;
  context: AnnotationContextData;
  snapshot_filename: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Row shape returned from the `annotation_replies` table (snake_case). */
export interface AnnotationReplyRow {
  id: string;
  annotation_id: string;
  author: string;
  body: string;
  created_at: Date;
}

/** Annotation row hydrated with its ordered replies. */
export interface AnnotationRecord extends AnnotationRow {
  replies: AnnotationReplyRow[];
}

/** Filter parameters for listing annotations. */
export interface ListAnnotationsFilter {
  status: AnnotationStatusFilter;
  kind?: AnnotationKind;
  mapId?: number;
}

/** Input required to insert a new annotation row. */
export interface CreateAnnotationRecordInput {
  toolType: AnnotationToolType;
  kind: AnnotationKind | null;
  status: AnnotationStatus;
  body: string;
  geomLngLat: AnnotationGeoJsonGeometry;
  geometryWorld: AnnotationGeometryWorldData;
  context: AnnotationContextData;
  snapshotFilename: string | null;
}

/** Partial fields accepted when updating an existing annotation row. */
export interface UpdateAnnotationRecordInput {
  body?: string;
  kind?: AnnotationKind | null;
  status?: AnnotationStatus;
  geomLngLat?: AnnotationGeoJsonGeometry;
  geometryWorld?: AnnotationGeometryWorldData;
}

/** Result returned when deleting an annotation row. */
export interface DeleteAnnotationResult {
  id: string;
  snapshotFilename: string | null;
}

/** Persistence boundary for `annotations` and `annotation_replies`. */
export interface AnnotationsRepository {
  /**
   * List annotations matching the filter, ordered newest-first, with replies ordered oldest-first.
   *
   * @param filter - Status, optional kind, and optional mapId filter.
   * @returns Matching annotation records with replies.
   */
  listAnnotations(filter: ListAnnotationsFilter): Promise<AnnotationRecord[]>;

  /**
   * Fetch a single annotation by ID with its ordered replies.
   *
   * @param id - Numeric annotation ID string.
   * @returns The annotation record, or `null` when missing.
   */
  getAnnotationById(id: string): Promise<AnnotationRecord | null>;

  /**
   * Insert a new annotation row into PostGIS/PostgreSQL.
   *
   * @param input - Validated annotation fields and GeoJSON geometry.
   * @returns The newly created annotation record with an empty replies list.
   */
  createAnnotation(input: CreateAnnotationRecordInput): Promise<AnnotationRecord>;

  /**
   * Update `snapshot_filename` on an existing annotation.
   *
   * @param id - Numeric annotation ID string.
   * @param snapshotFilename - Filename under the snapshots directory, or `null`.
   * @returns The updated annotation record, or `null` when missing.
   */
  updateSnapshotFilename(id: string, snapshotFilename: string | null): Promise<AnnotationRecord | null>;

  /**
   * Update mutable fields on an existing annotation and bump `updated_at`.
   *
   * @param id - Numeric annotation ID string.
   * @param patch - Subset of fields to update.
   * @returns The updated annotation record with replies, or `null` when missing.
   */
  updateAnnotation(id: string, patch: UpdateAnnotationRecordInput): Promise<AnnotationRecord | null>;

  /**
   * Update only the status of an annotation and bump `updated_at`.
   *
   * @param id - Numeric annotation ID string.
   * @param status - Target workflow status.
   * @returns The updated annotation record with replies, or `null` when missing.
   */
  updateAnnotationStatus(id: string, status: AnnotationStatus): Promise<AnnotationRecord | null>;

  /**
   * Append a reply to an annotation and touch the parent `updated_at` timestamp atomically.
   *
   * @param annotationId - Numeric parent annotation ID string.
   * @param author - Non-empty reply author name.
   * @param body - Non-empty reply body text.
   * @returns The inserted reply row, or `null` if the parent annotation does not exist.
   */
  createReply(annotationId: string, author: string, body: string): Promise<AnnotationReplyRow | null>;

  /**
   * Delete an annotation row (cascading replies) and return its previous snapshot filename.
   *
   * @param id - Numeric annotation ID string.
   * @returns Deleted identifier and snapshot filename, or `null` when missing.
   */
  deleteAnnotation(id: string): Promise<DeleteAnnotationResult | null>;
}

const ANNOTATION_SELECT_COLUMNS = `
  id::text AS id,
  tool_type,
  kind,
  status,
  body,
  ST_AsGeoJSON(geom)::jsonb AS geom_lng_lat,
  geometry_world,
  context,
  snapshot_filename,
  created_at,
  updated_at
`;

/**
 * Load replies for a set of annotation IDs ordered oldest-first.
 *
 * @param pool - Shared PostgreSQL connection pool.
 * @param annotationIds - Annotation IDs to hydrate.
 * @returns Map from annotation ID to ordered reply rows.
 * @throws Error when the database query fails.
 */
async function loadRepliesByAnnotationIds(
  pool: pg.Pool,
  annotationIds: string[],
): Promise<Map<string, AnnotationReplyRow[]>> {
  const byAnnotationId = new Map<string, AnnotationReplyRow[]>();
  if (annotationIds.length === 0) {
    return byAnnotationId;
  }

  const result = await pool.query<AnnotationReplyRow>(
    `SELECT id::text AS id,
            annotation_id::text AS annotation_id,
            author,
            body,
            created_at
       FROM annotation_replies
      WHERE annotation_id = ANY($1::bigint[])
      ORDER BY created_at ASC, id ASC`,
    [annotationIds],
  );

  for (const reply of result.rows) {
    const existing = byAnnotationId.get(reply.annotation_id);
    if (existing) {
      existing.push(reply);
    } else {
      byAnnotationId.set(reply.annotation_id, [reply]);
    }
  }
  return byAnnotationId;
}

/**
 * Create the PostgreSQL/PostGIS repository for annotations and replies.
 *
 * @param pool - Shared PostgreSQL connection pool.
 * @param logger - Optional logger used to record transaction rollback failures.
 * @returns An `AnnotationsRepository` backed by PostgreSQL.
 */
export function createAnnotationsRepository(pool: pg.Pool, logger?: Logger): AnnotationsRepository {
  return {
    /**
     * List annotations matching the filter, ordered newest-first, with replies ordered oldest-first.
     *
     * @param filter - Status, optional kind, and optional mapId filter.
     * @returns Matching annotation records with replies.
     * @throws Error when the database query fails.
     */
    async listAnnotations(filter) {
      const conditions: string[] = [];
      const params: unknown[] = [];

      if (filter.status !== "all") {
        params.push(filter.status);
        conditions.push(`a.status = $${params.length}`);
      }
      if (filter.kind !== undefined) {
        params.push(filter.kind);
        conditions.push(`a.kind = $${params.length}`);
      }
      if (filter.mapId !== undefined) {
        params.push(filter.mapId);
        conditions.push(
          `(a.context->'underneath'->'maps') @> jsonb_build_array(jsonb_build_object('id', $${params.length}::int))`,
        );
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const result = await pool.query<AnnotationRow>(
        `SELECT a.id::text AS id,
                a.tool_type,
                a.kind,
                a.status,
                a.body,
                ST_AsGeoJSON(a.geom)::jsonb AS geom_lng_lat,
                a.geometry_world,
                a.context,
                a.snapshot_filename,
                a.created_at,
                a.updated_at
           FROM annotations a
           ${whereClause}
          ORDER BY a.created_at DESC, a.id DESC`,
        params,
      );

      if (result.rows.length === 0) {
        return [];
      }

      const repliesByAnnotationId = await loadRepliesByAnnotationIds(
        pool,
        result.rows.map((row) => row.id),
      );

      return result.rows.map((row) => ({
        ...row,
        replies: repliesByAnnotationId.get(row.id) ?? [],
      }));
    },

    /**
     * Fetch a single annotation by ID with its ordered replies.
     *
     * @param id - Numeric annotation ID string.
     * @returns The annotation record, or `null` when missing.
     * @throws Error when the database query fails.
     */
    async getAnnotationById(id) {
      const result = await pool.query<AnnotationRow>(
        `SELECT ${ANNOTATION_SELECT_COLUMNS}
           FROM annotations
          WHERE id = $1::bigint`,
        [id],
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      const repliesByAnnotationId = await loadRepliesByAnnotationIds(pool, [row.id]);
      return {
        ...row,
        replies: repliesByAnnotationId.get(row.id) ?? [],
      };
    },

    /**
     * Insert a new annotation row into PostGIS/PostgreSQL.
     *
     * @param input - Validated annotation fields and GeoJSON geometry.
     * @returns The newly created annotation record with an empty replies list.
     * @throws Error when the database insert fails.
     */
    async createAnnotation(input) {
      const result = await pool.query<AnnotationRow>(
        `INSERT INTO annotations (
           tool_type,
           kind,
           status,
           body,
           geom,
           geometry_world,
           context,
           snapshot_filename
         )
         VALUES (
           $1,
           $2,
           $3,
           $4,
           ST_SetSRID(ST_GeomFromGeoJSON($5), 4326),
           $6::jsonb,
           $7::jsonb,
           $8
         )
         RETURNING ${ANNOTATION_SELECT_COLUMNS}`,
        [
          input.toolType,
          input.kind,
          input.status,
          input.body,
          JSON.stringify(input.geomLngLat),
          JSON.stringify(input.geometryWorld),
          JSON.stringify(input.context),
          input.snapshotFilename,
        ],
      );
      const row = result.rows[0];
      if (!row) {
        throw new Error("INSERT INTO annotations returned no rows");
      }
      return { ...row, replies: [] };
    },

    /**
     * Update `snapshot_filename` on an existing annotation.
     *
     * @param id - Numeric annotation ID string.
     * @param snapshotFilename - Filename under the snapshots directory, or `null`.
     * @returns The updated annotation record, or `null` when missing.
     * @throws Error when the database update fails.
     */
    async updateSnapshotFilename(id, snapshotFilename) {
      const result = await pool.query<AnnotationRow>(
        `UPDATE annotations
            SET snapshot_filename = $2
          WHERE id = $1::bigint
         RETURNING ${ANNOTATION_SELECT_COLUMNS}`,
        [id, snapshotFilename],
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      const repliesByAnnotationId = await loadRepliesByAnnotationIds(pool, [row.id]);
      return {
        ...row,
        replies: repliesByAnnotationId.get(row.id) ?? [],
      };
    },

    /**
     * Update mutable fields on an existing annotation and bump `updated_at`.
     *
     * @param id - Numeric annotation ID string.
     * @param patch - Subset of fields to update.
     * @returns The updated annotation record with replies, or `null` when missing.
     * @throws Error when the database update fails.
     */
    async updateAnnotation(id, patch) {
      const sets: string[] = [];
      const params: unknown[] = [id];

      if (patch.body !== undefined) {
        params.push(patch.body);
        sets.push(`body = $${params.length}`);
      }
      if (patch.kind !== undefined) {
        params.push(patch.kind);
        sets.push(`kind = $${params.length}`);
      }
      if (patch.status !== undefined) {
        params.push(patch.status);
        sets.push(`status = $${params.length}`);
      }
      if (patch.geomLngLat !== undefined) {
        params.push(JSON.stringify(patch.geomLngLat));
        sets.push(`geom = ST_SetSRID(ST_GeomFromGeoJSON($${params.length}), 4326)`);
      }
      if (patch.geometryWorld !== undefined) {
        params.push(JSON.stringify(patch.geometryWorld));
        sets.push(`geometry_world = $${params.length}::jsonb`);
      }
      sets.push("updated_at = now()");

      const result = await pool.query<AnnotationRow>(
        `UPDATE annotations
            SET ${sets.join(", ")}
          WHERE id = $1::bigint
         RETURNING ${ANNOTATION_SELECT_COLUMNS}`,
        params,
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      const repliesByAnnotationId = await loadRepliesByAnnotationIds(pool, [row.id]);
      return {
        ...row,
        replies: repliesByAnnotationId.get(row.id) ?? [],
      };
    },

    /**
     * Update only the status of an annotation and bump `updated_at`.
     *
     * @param id - Numeric annotation ID string.
     * @param status - Target workflow status.
     * @returns The updated annotation record with replies, or `null` when missing.
     * @throws Error when the database update fails.
     */
    async updateAnnotationStatus(id, status) {
      const result = await pool.query<AnnotationRow>(
        `UPDATE annotations
            SET status = $2,
                updated_at = now()
          WHERE id = $1::bigint
         RETURNING ${ANNOTATION_SELECT_COLUMNS}`,
        [id, status],
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      const repliesByAnnotationId = await loadRepliesByAnnotationIds(pool, [row.id]);
      return {
        ...row,
        replies: repliesByAnnotationId.get(row.id) ?? [],
      };
    },

    /**
     * Append a reply to an annotation and touch the parent `updated_at` timestamp atomically.
     *
     * @param annotationId - Numeric parent annotation ID string.
     * @param author - Non-empty reply author name.
     * @param body - Non-empty reply body text.
     * @returns The inserted reply row, or `null` if the parent annotation does not exist.
     * @throws Error when the transaction fails.
     */
    async createReply(annotationId, author, body) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const touched = await client.query<{ id: string }>(
          `UPDATE annotations
              SET updated_at = now()
            WHERE id = $1::bigint
           RETURNING id::text AS id`,
          [annotationId],
        );
        if (touched.rows.length === 0) {
          await client.query("ROLLBACK");
          return null;
        }

        const inserted = await client.query<AnnotationReplyRow>(
          `INSERT INTO annotation_replies (annotation_id, author, body)
           VALUES ($1::bigint, $2, $3)
           RETURNING id::text AS id,
                     annotation_id::text AS annotation_id,
                     author,
                     body,
                     created_at`,
          [annotationId, author, body],
        );
        await client.query("COMMIT");

        const row = inserted.rows[0];
        if (!row) {
          throw new Error("INSERT INTO annotation_replies returned no rows");
        }
        return row;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError: unknown) {
          logger?.error({ err: rollbackError, annotationId }, "createReply rollback failed");
          if (!logger) {
            process.stderr.write(
              JSON.stringify({ level: "error", msg: "createReply rollback failed", annotationId, err: String(rollbackError) }) + "\n",
            );
          }
        }
        throw error;
      } finally {
        client.release();
      }
    },

    /**
     * Delete an annotation row (cascading replies) and return its previous snapshot filename.
     *
     * @param id - Numeric annotation ID string.
     * @returns Deleted identifier and snapshot filename, or `null` when missing.
     * @throws Error when the database delete fails.
     */
    async deleteAnnotation(id) {
      const result = await pool.query<{ id: string; snapshot_filename: string | null }>(
        `DELETE FROM annotations
          WHERE id = $1::bigint
         RETURNING id::text AS id, snapshot_filename`,
        [id],
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      return {
        id: row.id,
        snapshotFilename: row.snapshot_filename,
      };
    },
  };
}
