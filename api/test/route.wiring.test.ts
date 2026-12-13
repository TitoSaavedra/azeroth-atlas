import { readFileSync } from "node:fs";
import type pg from "pg";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { createRouterClient } from "../src/clients/router.client.js";
import { loadConfig } from "../src/config/env.js";
import { createRouteFromConfig, createRouterFromConfig, createRouterServices } from "../src/route.wiring.js";
import { createHealthService } from "../src/services/health.service.js";
import type { RouteDataService } from "../src/services/route-data.service.js";
import type { ProfilesService } from "../src/services/profiles.service.js";
import type { RouterProfile } from "../src/services/router-profile.js";

const FIXTURE_DIR = new URL("./fixtures/route/", import.meta.url);

/**
 * Read one fixture as parsed JSON.
 *
 * @param name - File name in `fixtures/route/`.
 * @returns The parsed value.
 */
function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), "utf8"));
}

describe("route wiring", () => {
  it("sends a route call to the configured router URL at /v1/route", async () => {
    const urls: string[] = [];
    const fake = ((input: string | URL) => {
      urls.push(String(input));
      return Promise.resolve(new Response(JSON.stringify({ version: 1, variants: [] }), { status: 200 }));
    }) as typeof fetch;
    const i1 = fixture("request-i1-full.json") as { profile: RouterProfile };
    const profiles = {
      resolveRouterProfile: () => Promise.resolve(i1.profile),
    } as unknown as ProfilesService;
    const service = createRouteFromConfig({
      config: loadConfig({
        DATABASE_URL: "postgres://example.test/db",
        ROUTER_URL: "http://router.example.test:8123",
      }),
      profiles,
      logger: pino({ level: "silent" }),
      fetch: fake,
    });
    const outcome = await service.plan(fixture("request-p1-minimal.json"));
    expect(outcome.status).toBe(200);
    expect(urls).toEqual(["http://router.example.test:8123/v1/route"]);
  });

  it("probes the health endpoint of the router at config.routerUrl", async () => {
    const urls: string[] = [];
    const fake = ((input: string | URL) => {
      urls.push(String(input));
      const body = { status: "ok", routeData: { generation: "0123456789abcdef" } };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }) as typeof fetch;
    const config = loadConfig({
      DATABASE_URL: "postgres://example.test/db",
      ROUTER_URL: "http://router.example.test:8123",
    });
    const pool = { query: () => Promise.resolve({ rows: [] }) } as unknown as pg.Pool;
    const health = createHealthService({ pool, router: createRouterFromConfig(config, fake) });

    const report = await health.check();

    expect(report.router).toBe("ok");
    expect(urls).toEqual(["http://router.example.test:8123/health"]);
  });

  it("builds the health and route services of the app from the configured router URL", async () => {
    const urls: string[] = [];
    const fake = ((input: string | URL) => {
      urls.push(String(input));
      const isHealth = String(input).endsWith("/health");
      const body = isHealth
        ? { status: "ok", routeData: { generation: "0123456789abcdef" } }
        : { version: 1, variants: [] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }) as typeof fetch;
    const i1 = fixture("request-i1-full.json") as { profile: RouterProfile };
    const profiles = {
      resolveRouterProfile: () => Promise.resolve(i1.profile),
    } as unknown as ProfilesService;
    const routeData = {
      latestImport: () => Promise.resolve({ generation: "0123456789abcdef" }),
    } as unknown as RouteDataService;
    const pool = { query: () => Promise.resolve({ rows: [] }) } as unknown as pg.Pool;

    const { health, route } = createRouterServices({
      config: loadConfig({ DATABASE_URL: "postgres://example.test/db", ROUTER_URL: "http://router.example.test:8123" }),
      pool,
      routeData,
      profiles,
      logger: pino({ level: "silent" }),
      fetch: fake,
    });
    const report = await health.check();
    await route.plan(fixture("request-p1-minimal.json"));

    expect(report.router).toBe("ok");
    expect(report.status).toBe("ok");
    expect(urls).toEqual(["http://router.example.test:8123/health", "http://router.example.test:8123/v1/route"]);
  });

  it("serves the route call and the health probe from one router client at the configured URL", async () => {
    const urls: string[] = [];
    const fake = ((input: string | URL) => {
      urls.push(String(input));
      const isHealth = String(input).endsWith("/health");
      const body = isHealth
        ? { status: "ok", routeData: { generation: "0123456789abcdef" } }
        : { version: 1, variants: [] };
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    }) as typeof fetch;
    const router = createRouterClient({ baseUrl: "http://router.example.test:8123", fetch: fake });
    const i1 = fixture("request-i1-full.json") as { profile: RouterProfile };
    const profiles = {
      resolveRouterProfile: () => Promise.resolve(i1.profile),
    } as unknown as ProfilesService;
    const route = createRouteFromConfig({
      config: loadConfig({ DATABASE_URL: "postgres://example.test/db", ROUTER_URL: "http://unused.example.test" }),
      profiles,
      logger: pino({ level: "silent" }),
      router,
    });
    const pool = { query: () => Promise.resolve({ rows: [] }) } as unknown as pg.Pool;
    const health = createHealthService({ pool, router });

    await route.plan(fixture("request-p1-minimal.json"));
    const report = await health.check();

    expect(report.router).toBe("ok");
    expect(report.routeData.routerGeneration).toBe("0123456789abcdef");
    expect(urls).toEqual(["http://router.example.test:8123/v1/route", "http://router.example.test:8123/health"]);
  });
});
