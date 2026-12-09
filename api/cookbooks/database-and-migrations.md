# Database, Migrations, and Snapshot Storage

Patterns for PostgreSQL/PostGIS pooling, SQL migrations, parameterized repository queries, and `ANNOTATIONS_DIR` snapshot files in `api/`.

## Connection pool (`api/src/db/pool.ts`)

- `createPool(databaseUrl)` creates a single shared `pg.Pool` with `max: 10`, `idleTimeoutMillis: 30_000`, and `connectionTimeoutMillis: 5_000`.
- Queries are auto-traced when `api/src/telemetry/tracing.ts` is preloaded via `node --import`.
- Pass the pool into repositories and `runMigrations()` from `api/src/main.ts`; drain it with `pool.end()` on `SIGTERM`/`SIGINT`.

## Custom SQL migration runner (`api/src/db/migrate.ts`)

- Migrations live in `db/migrations/` at the repo root (`MIGRATIONS_DIR` resolves three levels up from `api/src/db/migrate.ts`).
- `runMigrations(pool, logger, dir = MIGRATIONS_DIR)`:
  1. Checks out one client with `pool.connect()` and acquires `pg_advisory_lock(718203441)` (`MIGRATION_LOCK_KEY`) so concurrent API replicas serialize migrations.
  2. Ensures `schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())` exists.
  3. Reads all `*.sql` files in `dir` sorted lexically and skips filenames already in `schema_migrations`.
  4. Executes each pending file inside its own `BEGIN` / `COMMIT` transaction together with `INSERT INTO schema_migrations (version) VALUES ($1)`. On error, issues `ROLLBACK`, logs `"migration failed"`, and rethrows.
  5. Always calls `pg_advisory_unlock` and `client.release()` in `finally`.
- `api/src/main.ts` wraps `runMigrations()` in `migrateWithRetry()` (10 attempts, 2000 ms backoff) to wait for PostGIS startup.
- Existing migrations: `db/migrations/000_extensions.sql`, `db/migrations/001_maps.sql`, `db/migrations/002_world_offsets.sql`, `db/migrations/003_annotations.sql`.
- Rules (full policy in `.claude/references/data-changes.md`):
  - Name new migrations with zero-padded numeric prefixes (next: `004_<name>.sql`) and idempotent DDL (`IF NOT EXISTS`).
  - Never edit a merged migration file; add a new migration to correct schema or constraints.
  - Never run migrations or ad-hoc SQL against non-local databases.

## Parameterized queries and transactions

- Always bind values via `$1`, `$2`, ... in `pool.query(sql, params)`; never interpolate caller values into SQL.
- Cast `bigserial` IDs to text on read (`id::text AS id`, `annotation_id::text AS annotation_id`) and cast bound ID parameters (`$1::bigint`, `ANY($1::bigint[])`) to avoid JS integer precision loss.
- PostGIS geometry (`annotations.geom`, SRID 4326): write with `ST_SetSRID(ST_GeomFromGeoJSON($n), 4326)` and read with `ST_AsGeoJSON(geom)::jsonb AS geom_lng_lat`.
- JSONB columns (`geometry_world`, `context`): pass `JSON.stringify(value)` with `$n::jsonb`. Filter nested map arrays with `(a.context->'underneath'->'maps') @> jsonb_build_array(jsonb_build_object('id', $n::int))`.
- Batch reply hydration (`loadRepliesByAnnotationIds` in `api/src/db/annotations.repository.ts`): load replies for all listed annotation IDs in one `ANY($1::bigint[])` query ordered by `created_at ASC, id ASC` instead of N+1 queries.
- Multi-statement writes (`createReply` in `api/src/db/annotations.repository.ts`): check out a client via `pool.connect()`, wrap in `BEGIN`/`COMMIT`, `ROLLBACK` on error (log rollback failures), and always `client.release()` in `finally`.

## `ANNOTATIONS_DIR` snapshot storage (`api/src/services/annotations.service.ts`)

- Snapshots are stored on disk under `config.annotationsDir` (from `ANNOTATIONS_DIR`, default `<cwd>/data/annotations`), named `<id>.png`, with `snapshot_filename` recorded on the `annotations` row.
- Validate uploaded bytes before any DB write: non-empty, `byteLength <= MAX_SNAPSHOT_BYTES` (10 MiB), and first 8 bytes equal `PNG_MAGIC_BYTES`.
- Write atomically (`writeSnapshotAtomic`): ensure directory with `mkdir(annotationsDir, { recursive: true })`, write to `.<id>.<uuid>.png.part`, then `rename` to `<id>.png`; unlink the `.part` file on error.
- Keep DB and disk consistent on create: insert the row with `snapshot_filename = null`, write the PNG atomically, then call `updateSnapshotFilename()`. If writing or updating fails, best-effort delete the PNG and delete the DB row before rethrowing.
- Prevent path traversal on read and delete: always normalize stored filenames with `path.basename(filename)` before `path.join(annotationsDir, ...)`.
- Treat missing files (`ENOENT`) gracefully: `readSnapshot` logs a warning and returns `null`; `deleteAnnotation` logs a warning and succeeds. Propagate non-`ENOENT` filesystem errors.
