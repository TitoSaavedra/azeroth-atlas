import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createHealthService } from "../src/services/health.service.js";

/**
 * Creates a fake PostgreSQL pool backed by a spy `query` function.
 *
 * @param query - Query implementation returning a promise.
 * @returns Fake pool and its query spy.
 */
function poolWithQuery(query: (text: string) => Promise<unknown>): {
  pool: pg.Pool;
  querySpy: ReturnType<typeof vi.fn>;
} {
  const querySpy = vi.fn(query);
  return { pool: { query: querySpy } as unknown as pg.Pool, querySpy };
}

describe("health service", () => {
  it("reports ok when the database answers SELECT 1", async () => {
    const { pool, querySpy } = poolWithQuery(() => Promise.resolve({ rows: [{ "?column?": 1 }] }));

    await expect(createHealthService(pool).check()).resolves.toEqual({ status: "ok", db: "ok" });
    expect(querySpy).toHaveBeenCalledWith("SELECT 1");
  });

  it("reports a degraded state with the database down instead of throwing", async () => {
    const { pool } = poolWithQuery(() => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")));

    await expect(createHealthService(pool).check()).resolves.toEqual({ status: "degraded", db: "down" });
  });
});
