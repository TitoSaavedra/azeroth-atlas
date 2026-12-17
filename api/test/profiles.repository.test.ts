import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createProfilesRepository } from "../src/db/profiles.repository.js";
import type { NormalizedProfile } from "../src/services/profile-validation.js";

const PROFILE: NormalizedProfile = {
  name: "Example Hero",
  faction: "alliance",
  level: 60,
  movementMode: "mount60",
  speedBonusPct: 5,
  lockedTaxiNodeIds: [3, 4],
  hearthstone: { enabled: true, npcId: 9 },
  enemyHubWarnings: true,
  isDefault: false,
};

/**
 * A raw row as `pg` returns it: string id, Date timestamps.
 *
 * @returns The raw row.
 */
function rawRow() {
  return {
    id: "42",
    name: "Example Hero",
    faction: "alliance",
    level: 60,
    movement_mode: "mount60",
    speed_bonus_pct: 5,
    locked_taxi_node_ids: [3, 4],
    hearthstone_enabled: true,
    hearthstone_npc_id: 9,
    enemy_hub_warnings: true,
    is_default: false,
    created_at: new Date("2030-01-02T03:04:05.000Z"),
    updated_at: new Date("2030-02-03T04:05:06.000Z"),
  };
}

/**
 * A fake pool and client recording statements; a handler may answer or reject each.
 *
 * @param answer - Returns rows for a statement, or throws to simulate a failure.
 * @returns The pool, client and recorded statements.
 */
function fakePool(answer: (text: string) => unknown[] = () => []) {
  const statements: { text: string; params?: unknown[] }[] = [];
  const run = (text: string, params?: unknown[]) => {
    statements.push({ text, params });
    try {
      return Promise.resolve({ rows: answer(text) });
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const client = { query: vi.fn(run), release: vi.fn() };
  const pool = { query: vi.fn(run), connect: vi.fn(() => Promise.resolve(client)) } as unknown as pg.Pool;
  return { pool, client, statements };
}

/**
 * First word group of each statement, for order checks.
 *
 * @param statements - Recorded statements.
 * @returns The statement verbs.
 */
const verbs = (statements: { text: string }[]) => statements.map((statement) => statement.text.trim().split(/\s+/)[0]);

describe("profiles repository", () => {
  it("converts the bigserial id to a number and the dates to ISO strings", async () => {
    const { pool } = fakePool(() => [rawRow()]);

    const rows = await createProfilesRepository(pool).list();
    const one = await createProfilesRepository(pool).get(42);
    const dflt = await createProfilesRepository(pool).getDefault();

    expect(rows[0]).toEqual({
      ...PROFILE,
      id: 42,
      createdAt: "2030-01-02T03:04:05.000Z",
      updatedAt: "2030-02-03T04:05:06.000Z",
    });
    expect(one?.id).toBe(42);
    expect(dflt?.id).toBe(42);
  });

  it("returns null when a read finds nothing", async () => {
    const { pool } = fakePool();

    expect(await createProfilesRepository(pool).get(1)).toBeNull();
    expect(await createProfilesRepository(pool).getDefault()).toBeNull();
  });

  it("inserts in one transaction, clearing other defaults first when isDefault", async () => {
    const { pool, client, statements } = fakePool((text) => (text.includes("RETURNING") ? [rawRow()] : []));

    const row = await createProfilesRepository(pool).insert({ ...PROFILE, isDefault: true });

    const order = verbs(statements);
    expect(order[0]).toBe("BEGIN");
    expect(order.at(-1)).toBe("COMMIT");
    expect(order.indexOf("UPDATE")).toBeGreaterThan(0);
    expect(order.indexOf("UPDATE")).toBeLessThan(order.indexOf("INSERT"));
    const insert = statements.find((statement) => statement.text.trim().startsWith("INSERT"));
    expect(insert?.params).toEqual(["Example Hero", "alliance", 60, "mount60", 5, [3, 4], true, 9, true, true]);
    expect(row.id).toBe(42);
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("does not clear defaults when the new profile is not the default", async () => {
    const { pool, statements } = fakePool((text) => (text.includes("RETURNING") ? [rawRow()] : []));

    await createProfilesRepository(pool).insert(PROFILE);

    expect(verbs(statements)).not.toContain("UPDATE");
    expect(verbs(statements)).toContain("INSERT");
  });

  it("replaces in one transaction, clearing other defaults first and stamping updated_at", async () => {
    const { pool, statements } = fakePool((text) => (text.includes("RETURNING") ? [rawRow()] : []));

    const row = await createProfilesRepository(pool).replace(42, { ...PROFILE, isDefault: true });

    const order = verbs(statements);
    expect(order[0]).toBe("BEGIN");
    expect(order.at(-1)).toBe("COMMIT");
    expect(order.filter((verb) => verb === "UPDATE")).toHaveLength(2);
    const write = statements.at(-2);
    expect(write?.text).toMatch(/updated_at\s*=\s*(now\(\)|current_timestamp)/i);
    expect(write?.params?.[0]).toBe(42);
    expect(row?.id).toBe(42);
  });

  it("returns null from replace when the id does not exist, clears with the id, commits and releases", async () => {
    const { pool, client, statements } = fakePool();

    const row = await createProfilesRepository(pool).replace(7, { ...PROFILE, isDefault: true });

    expect(row).toBeNull();
    const clearing = statements.find((statement) => statement.text.trim().startsWith("UPDATE"));
    expect(clearing?.params).toEqual([7]);
    expect(clearing?.text).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM character_profiles WHERE id = \$1\s*\)/);
    expect(verbs(statements).at(-1)).toBe("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
    const write = statements.at(-2);
    expect(write?.text.trim().startsWith("UPDATE")).toBe(true);
    expect(write?.text).toMatch(/WHERE id = \$1/);
    expect(write?.text).not.toMatch(/INSERT/i);
  });

  it("lists profiles ordered by id", async () => {
    const { pool, statements } = fakePool(() => [rawRow()]);

    await createProfilesRepository(pool).list();

    expect(statements[0]?.text).toMatch(/ORDER BY id/i);
  });

  it("rolls back, releases the client and rethrows when a statement fails", async () => {
    const failure = new Error("duplicate key");
    const { pool, client, statements } = fakePool((text) => {
      if (text.startsWith("INSERT")) {
        throw failure;
      }
      return [];
    });

    await expect(createProfilesRepository(pool).insert({ ...PROFILE, isDefault: true })).rejects.toBe(failure);

    expect(verbs(statements)).toContain("ROLLBACK");
    expect(verbs(statements)).not.toContain("COMMIT");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("still releases and rethrows the original error when the rollback itself fails", async () => {
    const failure = new Error("boom");
    const { pool, client } = fakePool((text) => {
      if (text.startsWith("INSERT") || text === "ROLLBACK") {
        throw failure;
      }
      return [];
    });

    await expect(createProfilesRepository(pool).insert(PROFILE)).rejects.toBe(failure);

    expect(client.release).toHaveBeenCalledOnce();
  });

  it.each([
    [{ found: 1, removed: 1 }, "deleted"],
    [{ found: 0, removed: 0 }, "not_found"],
    [{ found: 1, removed: 0 }, "is_default"],
  ])("delete maps %j to %s with one statement", async (counts, expected) => {
    const { pool, statements } = fakePool(() => [counts]);

    const outcome = await createProfilesRepository(pool).delete(5);

    expect(outcome).toBe(expected);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.params).toEqual([5]);
  });
});
