import type pg from "pg";
import { describe, expect, it } from "vitest";
import type { RouterClient, RouterHealthProbe } from "../src/clients/router.client.js";
import { createHealthService, type HealthReport } from "../src/services/health.service.js";
import type { RouteDataService, RouteImportInfo } from "../src/services/route-data.service.js";

const GEN_A = "0123456789abcdef";
const GEN_B = "fedcba9876543210";

/**
 * Creates a fake PostgreSQL pool.
 *
 * @param query - Query implementation returning a promise.
 * @returns Fake pool.
 */
function poolWithQuery(query: (text: string) => Promise<unknown>): pg.Pool {
  return { query } as unknown as pg.Pool;
}

/** A pool whose `SELECT 1` succeeds. */
const upPool = poolWithQuery(() => Promise.resolve({ rows: [{ "?column?": 1 }] }));

/**
 * Creates a fake router client.
 *
 * @param health - Probe implementation.
 * @returns Fake client; only `health` is usable.
 */
function routerWith(health: () => Promise<RouterHealthProbe>): RouterClient {
  return { health } as unknown as RouterClient;
}

/**
 * Creates a fake route-data service.
 *
 * @param latestImport - Lookup implementation.
 * @returns Fake service; only `latestImport` is usable.
 */
function routeDataWith(latestImport: () => Promise<RouteImportInfo | null>): RouteDataService {
  return { latestImport } as unknown as RouteDataService;
}

/**
 * Builds an import row with the given generation.
 *
 * @param generation - Generation hex string.
 * @returns Synthetic import info.
 */
function importOf(generation: string): RouteImportInfo {
  return { generation, build: "test", curatedVersion: 1, curatedRevision: 1, importedAt: "2026-01-01T00:00:00Z" };
}

/**
 * Runs `check()` with an up database, a router answering `probe` and an import of `dbGeneration`.
 *
 * @param probe - What the router reports.
 * @param dbGeneration - Generation of the latest import, or null for none.
 * @returns The report.
 */
function checkWith(probe: RouterHealthProbe, dbGeneration: string | null): Promise<HealthReport> {
  return createHealthService({
    pool: upPool,
    router: routerWith(() => Promise.resolve(probe)),
    routeData: routeDataWith(() => Promise.resolve(dbGeneration === null ? null : importOf(dbGeneration))),
  }).check();
}

describe("health service", () => {
  it("reports everything ok when router and database hold the same generation", async () => {
    const report = await checkWith({ router: "ok", routeDataGeneration: GEN_A }, GEN_A);

    expect(report).toEqual({
      status: "ok",
      db: "ok",
      router: "ok",
      routeData: { status: "ok", dbGeneration: GEN_A, routerGeneration: GEN_A },
    });
  });

  it("reports the route data stale and the service degraded when the generations differ", async () => {
    const report = await checkWith({ router: "ok", routeDataGeneration: GEN_B }, GEN_A);

    expect(report.status).toBe("degraded");
    expect(report.routeData).toEqual({ status: "stale", dbGeneration: GEN_A, routerGeneration: GEN_B });
  });

  it("reports the route data missing when Postgres has no import", async () => {
    const report = await checkWith({ router: "ok", routeDataGeneration: GEN_A }, null);

    expect(report.status).toBe("degraded");
    expect(report.routeData).toEqual({ status: "missing", dbGeneration: null, routerGeneration: GEN_A });
  });

  it("reports the route data missing when the router has none", async () => {
    const report = await checkWith({ router: "ok", routeDataGeneration: null }, GEN_A);

    expect(report.status).toBe("degraded");
    expect(report.routeData).toEqual({ status: "missing", dbGeneration: GEN_A, routerGeneration: null });
  });

  it("reports missing with both generations null", async () => {
    const report = await checkWith({ router: "ok", routeDataGeneration: null }, null);

    expect(report.routeData).toEqual({ status: "missing", dbGeneration: null, routerGeneration: null });
  });

  it("reports the router down and the service degraded when the router is down", async () => {
    const report = await checkWith({ router: "down", routeDataGeneration: null }, GEN_A);

    expect(report.status).toBe("degraded");
    expect(report.router).toBe("down");
    expect(report.routeData.status).toBe("missing");
  });

  it("reports the service degraded when the router is degraded even with matching generations", async () => {
    const report = await checkWith({ router: "degraded", routeDataGeneration: GEN_A }, GEN_A);

    expect(report.status).toBe("degraded");
    expect(report.router).toBe("degraded");
    expect(report.routeData.status).toBe("ok");
  });

  it("reports the database down with a null dbGeneration and skips the import lookup", async () => {
    const pool = poolWithQuery(() => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:5432")));
    const report = await createHealthService({
      pool,
      router: routerWith(() => Promise.resolve({ router: "ok", routeDataGeneration: GEN_A })),
      routeData: routeDataWith(() => Promise.resolve(importOf(GEN_A))),
    }).check();

    expect(report).toEqual({
      status: "degraded",
      db: "down",
      router: "ok",
      routeData: { status: "missing", dbGeneration: null, routerGeneration: GEN_A },
    });
  });

  it("reads down and missing when the optional dependencies are absent", async () => {
    await expect(createHealthService({ pool: upPool }).check()).resolves.toEqual({
      status: "degraded",
      db: "ok",
      router: "down",
      routeData: { status: "missing", dbGeneration: null, routerGeneration: null },
    });
  });

  it("does not throw when the router probe and the import lookup reject", async () => {
    const report = await createHealthService({
      pool: upPool,
      router: routerWith(() => Promise.reject(new Error("boom"))),
      routeData: routeDataWith(() => Promise.reject(new Error("boom"))),
    }).check();

    expect(report.router).toBe("down");
    expect(report.routeData).toEqual({ status: "missing", dbGeneration: null, routerGeneration: null });
    expect(report.status).toBe("degraded");
  });
});
