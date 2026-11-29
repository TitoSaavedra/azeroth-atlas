import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { createHealthService } from "../src/services/health.service.js";

function poolWithQuery(query: (text: string) => Promise<unknown>): pg.Pool {
  return { query: vi.fn(query) } as unknown as pg.Pool;
}

describe("health service", () => {
  it("reports ok when the database answers SELECT 1", async () => {
    const pool = poolWithQuery(async () => ({ rows: [{ "?column?": 1 }] }));

    await expect(createHealthService(pool).check()).resolves.toEqual({ status: "ok", db: "ok" });
    expect(pool.query).toHaveBeenCalledWith("SELECT 1");
  });

  it("reports a degraded state with the database down instead of throwing", async () => {
    const pool = poolWithQuery(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
    });

    await expect(createHealthService(pool).check()).resolves.toEqual({ status: "degraded", db: "down" });
  });
});
