import type pg from "pg";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import { createRouteDataFromPool } from "../src/route-data.wiring.js";
import type { AnnotationsService } from "../src/services/annotations.service.js";
import type { HealthService } from "../src/services/health.service.js";
import type { MapsService } from "../src/services/maps.service.js";

const IMPORT_ROW = {
  generation: "0123456789abcdef",
  build: "example-build",
  curated_version: 1,
  curated_revision: 1,
  imported_at: new Date("2030-01-02T03:04:05.000Z"),
};

/**
 * Fake pool answering by the table named in the SQL text.
 *
 * @param hasImport - Whether route_imports holds a row.
 * @returns The fake pool.
 */
function fakePool(hasImport: boolean): pg.Pool {
  return {
    query: (text: string) => {
      if (text.includes("FROM route_imports")) {
        return Promise.resolve({ rows: hasImport ? [IMPORT_ROW] : [] });
      }
      if (text.includes("FROM taxi_nodes")) {
        return Promise.resolve({
          rows: [
            { id: 2, name: "Example Node", map_id: 9001, x_yd: 1, y_yd: 2, z_yd: 3, faction_mask: 2, on_grid: true },
          ],
        });
      }
      return Promise.resolve({
        rows: [{ npc_id: 5, name: "Example Keeper", faction: "neutral", map_id: 9001, x_yd: 4, y_yd: 6 }],
      });
    },
  } as unknown as pg.Pool;
}

/**
 * Build an app whose route data is wired from a fake pool.
 *
 * @param pool - The fake pool.
 * @returns The Hono app.
 */
function buildApp(pool: pg.Pool) {
  const logger = pino({ level: "silent" });
  const health: HealthService = {
    check: () =>
      Promise.resolve({
        status: "ok",
        db: "ok",
        router: "ok",
        routeData: { status: "ok", dbGeneration: null, routerGeneration: null },
      }),
  };
  return createApp({
    logger,
    health,
    maps: {} as MapsService,
    annotations: {} as AnnotationsService,
    routeData: createRouteDataFromPool(pool, logger),
  });
}

describe("route data wiring", () => {
  it("serves the catalog for horde from the pool rows", async () => {
    const res = await buildApp(fakePool(true)).request("/api/route-data/catalog?faction=horde");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      generation: "0123456789abcdef",
      build: "example-build",
      importedAt: "2030-01-02T03:04:05.000Z",
      faction: "horde",
      taxiNodes: [{ id: 2, name: "Example Node", mapId: 9001, x: 1, y: 2, z: 3, factionMask: 2, onGrid: true }],
      innkeepers: [{ npcId: 5, name: "Example Keeper", faction: "neutral", mapId: 9001, x: 4, y: 6 }],
    });
  });

  it("answers 503 route_data_unavailable when the pool has no import row", async () => {
    const res = await buildApp(fakePool(false)).request("/api/route-data/catalog?faction=horde");

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "route_data_unavailable" });
  });
});
