import type pg from "pg";
import pino from "pino";
import { describe, expect, it } from "vitest";
import type { RouterClient } from "../src/clients/router.client.js";
import { createApp } from "../src/http/app.js";
import type { AnnotationsService } from "../src/services/annotations.service.js";
import { createHealthService, type HealthReport, type HealthService } from "../src/services/health.service.js";
import type { MapsService } from "../src/services/maps.service.js";
import type { RouteDataService } from "../src/services/route-data.service.js";

const GEN = "0123456789abcdef";

const OK: HealthReport = {
  status: "ok",
  db: "ok",
  router: "ok",
  routeData: { status: "ok", dbGeneration: GEN, routerGeneration: GEN },
};

/**
 * Calls `GET /api/health` on an app whose health service returns `report`.
 *
 * @param report - The report the fake service returns.
 * @returns The response.
 */
function getHealth(report: HealthReport): Promise<Response> {
  const health: HealthService = { check: () => Promise.resolve(report) };
  const app = createApp({
    logger: pino({ level: "silent" }),
    health,
    maps: {} as MapsService,
    annotations: {} as AnnotationsService,
  });
  return Promise.resolve(app.request("/api/health"));
}

describe("GET /api/health", () => {
  it("answers 200 with the report unchanged when everything is ok", async () => {
    const response = await getHealth(OK);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(OK);
  });

  it("answers 200 with a degraded status when the router is down", async () => {
    const report: HealthReport = {
      ...OK,
      status: "degraded",
      router: "down",
      routeData: { status: "missing", dbGeneration: GEN, routerGeneration: null },
    };
    const response = await getHealth(report);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(report);
  });

  it("answers 200 with a degraded status when the route data is missing", async () => {
    const report: HealthReport = {
      ...OK,
      status: "degraded",
      routeData: { status: "missing", dbGeneration: null, routerGeneration: null },
    };
    const response = await getHealth(report);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(report);
  });

  it("emits only the request-log records, none of its own, with the real service behind it", async () => {
    const lines: string[] = [];
    const logger = pino(
      { level: "trace" },
      {
        write(line: string): void {
          lines.push(line);
        },
      },
    );
    const app = createApp({
      logger,
      health: createHealthService({
        pool: { query: () => Promise.resolve({ rows: [] }) } as unknown as pg.Pool,
        router: {
          health: () => Promise.resolve({ router: "ok", routeDataGeneration: GEN }),
        } as unknown as RouterClient,
        routeData: { latestImport: () => Promise.resolve({ generation: GEN }) } as unknown as RouteDataService,
      }),
      maps: {} as MapsService,
      annotations: {} as AnnotationsService,
    });

    const response = await app.request("/api/health");
    await expect(response.json()).resolves.toEqual(OK);

    const messages = lines.map((line) => (JSON.parse(line) as { msg: string }).msg);
    expect(messages).toEqual(["request started", "request finished"]);
  });

  it("answers 503 with the same body only when the database is down", async () => {
    const report: HealthReport = {
      status: "degraded",
      db: "down",
      router: "ok",
      routeData: { status: "missing", dbGeneration: null, routerGeneration: GEN },
    };
    const response = await getHealth(report);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual(report);
  });
});
