import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import type { Logger } from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_DIR, runMigrations } from "../src/db/migrate.js";

interface Statement {
  text: string;
  params?: unknown[] | undefined;
}

/**
 * A pool whose single client records every statement.
 *
 * @param appliedVersions - Migration filenames already present in `schema_migrations`.
 * @param failOn - Optional SQL statement text that the fake database rejects.
 * @returns Fake pool, client and recorded SQL statements.
 */
function fakePool(appliedVersions: string[], failOn?: string) {
  const statements: Statement[] = [];
  const client = {
    query: vi.fn((text: string, params?: unknown[]) => {
      statements.push({ text, params });
      if (text.startsWith("SELECT version FROM schema_migrations")) {
        return Promise.resolve({ rows: appliedVersions.map((version) => ({ version })) });
      }
      if (text === failOn) {
        return Promise.reject(new Error("syntax error at or near BROKEN"));
      }
      return Promise.resolve({ rows: [] });
    }),
    release: vi.fn(),
  };
  const pool = { connect: vi.fn(() => Promise.resolve(client)) } as unknown as pg.Pool;
  return { pool, client, statements };
}

/**
 * Creates a fake Pino logger whose methods are Vitest spies.
 *
 * @returns Fake logger instance.
 */
function fakeLogger(): Logger {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
}

/**
 * Tells whether a SQL statement belongs to migration runner bookkeeping (lock, tracking table, list of applied files).
 *
 * @param text - SQL statement text.
 * @returns `true` when the statement is bookkeeping SQL.
 */
const isBookkeeping = (text: string) => {
  const sql = text.trim();
  return (
    sql.startsWith("SELECT pg_advisory") ||
    sql.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations") ||
    sql.startsWith("SELECT version FROM schema_migrations")
  );
};

describe("migration runner", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "wowmap-migrations-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("applies the .sql files in lexical order and skips the ones already recorded", async () => {
    await writeFile(join(dir, "010_late.sql"), "CREATE TABLE late ();");
    await writeFile(join(dir, "002_second.sql"), "CREATE TABLE second ();");
    await writeFile(join(dir, "001_first.sql"), "CREATE TABLE first ();");
    await writeFile(join(dir, "000_done.sql"), "CREATE TABLE done ();");
    await writeFile(join(dir, "README.md"), "not a migration");
    const { pool, statements } = fakePool(["000_done.sql"]);

    await runMigrations(pool, fakeLogger(), dir);

    const recorded = statements
      .filter((statement) => statement.text.startsWith("INSERT INTO schema_migrations"))
      .map((statement) => statement.params);
    expect(recorded).toEqual([["001_first.sql"], ["002_second.sql"], ["010_late.sql"]]);
    const executed = statements.map((statement) => statement.text);
    expect(executed).not.toContain("CREATE TABLE done ();");
    expect(executed).not.toContain("not a migration");
  });

  it("runs each migration in its own transaction, recording it inside that transaction", async () => {
    await writeFile(join(dir, "001_first.sql"), "CREATE TABLE first ();");
    const { pool, statements } = fakePool([]);

    await runMigrations(pool, fakeLogger(), dir);

    const sequence = statements.map((statement) => statement.text).filter((text) => !isBookkeeping(text));
    expect(sequence).toEqual([
      "BEGIN",
      "CREATE TABLE first ();",
      "INSERT INTO schema_migrations (version) VALUES ($1)",
      "COMMIT",
    ]);
  });

  it("takes the advisory lock before any work and releases it before returning the connection", async () => {
    await writeFile(join(dir, "001_first.sql"), "CREATE TABLE first ();");
    const { pool, client, statements } = fakePool([]);

    await runMigrations(pool, fakeLogger(), dir);

    expect(statements[0]?.text).toBe("SELECT pg_advisory_lock($1)");
    expect(statements.at(-1)?.text).toBe("SELECT pg_advisory_unlock($1)");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("rolls back a failing migration, records nothing for it, and still releases the lock", async () => {
    await writeFile(join(dir, "001_first.sql"), "CREATE TABLE first ();");
    await writeFile(join(dir, "002_broken.sql"), "BROKEN SQL");
    const logger = fakeLogger();
    const { pool, client, statements } = fakePool([], "BROKEN SQL");

    await expect(runMigrations(pool, logger, dir)).rejects.toThrow("syntax error at or near BROKEN");

    const executed = statements.map((statement) => statement.text);
    expect(executed).toContain("ROLLBACK");
    expect(statements.some((statement) => statement.params?.[0] === "002_broken.sql")).toBe(false);
    expect(executed.at(-1)).toBe("SELECT pg_advisory_unlock($1)");
    expect(client.release).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ migration: "002_broken.sql" }),
      "migration failed",
    );
  });

  it("ships the real migrations at the repo root, where the API expects them", async () => {
    const files = await readdir(MIGRATIONS_DIR);

    expect(files).toEqual(expect.arrayContaining(["000_extensions.sql", "001_maps.sql"]));
  });
});
