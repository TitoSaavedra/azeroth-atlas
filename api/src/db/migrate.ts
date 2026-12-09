import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import type { Logger } from "pino";

/**
 * Migrations live in `db/migrations` at the repo root (copied into the image at
 * `/app/db/migrations`). From `api/dist/db/` that is three levels up.
 */
export const MIGRATIONS_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../db/migrations");

/** Arbitrary but fixed key so two API replicas never migrate at the same time. */
const MIGRATION_LOCK_KEY = 718_203_441;

const SCHEMA_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`;

/**
 * Applies every `*.sql` file in `dir` in lexical order. Each file runs in its own
 * transaction and is recorded in `schema_migrations`; already applied files are skipped.
 *
 * @param pool - PostgreSQL connection pool.
 * @param logger - Logger for migration progress and errors.
 * @param dir - Directory containing the SQL migration files.
 */
export async function runMigrations(pool: pg.Pool, logger: Logger, dir: string = MIGRATIONS_DIR): Promise<void> {
  const started = performance.now();
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    await client.query(SCHEMA_TABLE_SQL);

    const applied = new Set(
      (await client.query<{ version: string }>("SELECT version FROM schema_migrations")).rows.map((r) => r.version),
    );

    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    let appliedNow = 0;

    for (const file of files) {
      if (applied.has(file)) {
        logger.debug({ migration: file }, "migration already applied");
        continue;
      }

      const fileStarted = performance.now();
      const sql = await readFile(join(dir, file), "utf8");
      try {
        await client.query("BEGIN");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch((rollbackError: unknown) => {
          logger.error({ err: rollbackError, migration: file }, "rollback failed");
        });
        logger.error({ err: error, migration: file }, "migration failed");
        throw error;
      }

      appliedNow += 1;
      logger.info(
        { migration: file, duration_ms: Math.round(performance.now() - fileStarted) },
        "migration applied",
      );
    }

    logger.info(
      { files: files.length, applied_now: appliedNow, duration_ms: Math.round(performance.now() - started) },
      "migrations up to date",
    );
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]).catch((error: unknown) => {
      logger.warn({ err: error }, "could not release migration lock");
    });
    client.release();
  }
}
