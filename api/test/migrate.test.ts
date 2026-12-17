import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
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

    expect(files).toEqual(
      expect.arrayContaining([
        "000_extensions.sql",
        "001_maps.sql",
        "006_route_data.sql",
        "007_character_profiles.sql",
        "008_display_baseline.sql",
        "009_default_starter_profile.sql",
      ]),
    );
  });

  it("ships the route data migration byte for byte as the signed schema", async () => {
    const sql = await readFile(join(MIGRATIONS_DIR, "006_route_data.sql"), "utf8");
    const normalized = sql.replaceAll("\r\n", "\n");

    const digest = createHash("sha256").update(normalized).digest("hex");

    expect(digest).toBe("2d76ca52d98287b0756713b562404792565eea3a806285a4c4364ff910493e78");
  });

  it("ships the character profiles migration byte for byte as the signed schema", async () => {
    const sql = await readFile(join(MIGRATIONS_DIR, "007_character_profiles.sql"), "utf8");
    const normalized = sql.replaceAll("\r\n", "\n");

    const digest = createHash("sha256").update(normalized).digest("hex");

    expect(digest).toBe("b96a7ca87731ba47d127ebee5ed7b2c5130adc655599ec393909fbcae7c8fb7f");
  });

  it("ships the display baseline migration as the single nullable column statement", async () => {
    const sql = await readFile(join(MIGRATIONS_DIR, "008_display_baseline.sql"), "utf8");
    const normalized = sql.replaceAll("\r\n", "\n").trim();

    expect(normalized).toBe("ALTER TABLE maps ADD COLUMN IF NOT EXISTS display_baseline_z double precision;");
  });

  it("applies 006, 007 then 008, in order, when every other file is recorded", async () => {
    const shipped = ["006_route_data.sql", "007_character_profiles.sql", "008_display_baseline.sql"];
    const others = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith(".sql") && !shipped.includes(file));
    const { pool, statements } = fakePool(others);

    await runMigrations(pool, fakeLogger());

    const recorded = statements
      .filter((statement) => statement.text.startsWith("INSERT INTO schema_migrations"))
      .map((statement) => statement.params?.[0]);
    expect(recorded).toEqual(["006_route_data.sql", "007_character_profiles.sql", "008_display_baseline.sql"]);
    expect(statements.some((statement) => statement.text.includes("CREATE TABLE IF NOT EXISTS route_imports"))).toBe(
      true,
    );
    expect(
      statements.some((statement) => statement.text.includes("CREATE TABLE IF NOT EXISTS character_profiles")),
    ).toBe(true);
    expect(
      statements.some((statement) =>
        statement.text.includes("ALTER TABLE maps ADD COLUMN IF NOT EXISTS display_baseline_z double precision;"),
      ),
    ).toBe(true);
  });
});
