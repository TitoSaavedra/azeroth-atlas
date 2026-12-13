import { readFileSync } from "node:fs";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/http/app.js";
import type { AnnotationsService } from "../src/services/annotations.service.js";
import type { HealthService } from "../src/services/health.service.js";
import type { MapsService } from "../src/services/maps.service.js";
import { createRouteService, type RouteOutcome, type RouteService } from "../src/services/route.service.js";
import type { ProfilesService } from "../src/services/profiles.service.js";
import type { RouterClient } from "../src/clients/router.client.js";

const FIXTURE_DIR = new URL("./fixtures/route/", import.meta.url);
const QUIET = pino({ level: "silent" });
const MINIMAL = readFileSync(new URL("request-p1-minimal.json", FIXTURE_DIR), "utf8");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Json = Record<string, unknown>;

/**
 * Build the app with the given route service, or without one.
 *
 * @param route - The route service, or undefined to leave the route out.
 * @returns The app.
 */
function appWith(route: RouteService | undefined) {
  return createApp({
    logger: QUIET,
    health: {
      check: () =>
        Promise.resolve({
          status: "ok",
          db: "ok",
          router: "ok",
          routeData: { status: "ok", dbGeneration: null, routerGeneration: null },
        }),
    },
    maps: {} as MapsService,
    annotations: {} as AnnotationsService,
    ...(route === undefined ? {} : { route }),
  });
}

/**
 * Build a route service over fake boundaries that answers 200 with a fixed body.
 *
 * @returns The service and the bodies the router saw.
 */
function realService() {
  const seen: unknown[] = [];
  const profiles = {
    resolveRouterProfile: () =>
      Promise.resolve({
        faction: "horde",
        level: 10,
        movementMode: "walk",
        speedBonusPct: 0,
        lockedTaxiNodeIds: [],
        hearthstone: { enabled: false, npcId: null, bind: null },
        enemyHubWarnings: true,
      }),
  } as unknown as ProfilesService;
  const router: RouterClient = {
    route: (body) => {
      seen.push(body);
      return Promise.resolve({ status: 200, body: { version: 1, requestId: "r" } });
    },
    health: () => Promise.resolve({ router: "ok", routeDataGeneration: null }),
  };
  return { service: createRouteService({ profiles, router, logger: QUIET }), seen };
}

/**
 * POST a raw body to `/api/route`.
 *
 * @param app - The app.
 * @param body - Raw request body.
 * @param headers - Extra headers.
 * @returns The response.
 */
function post(app: ReturnType<typeof appWith>, body: string | Uint8Array, headers: Record<string, string> = {}) {
  return app.request("/api/route", {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("POST /api/route", () => {
  it("passes the service outcome through with its status and body", async () => {
    const outcome: RouteOutcome = { status: 422, body: { error: "unreachable", details: [] } };
    const app = appWith({ plan: () => Promise.resolve(outcome) });
    const response = await post(app, MINIMAL);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual(outcome.body);
  });

  it("hands the parsed JSON body to the service and answers 200 end to end", async () => {
    const { service, seen } = realService();
    const response = await post(appWith(service), MINIMAL);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 1, requestId: "r" });
    expect(seen).toHaveLength(1);
  });

  it("answers 413 payload_too_large with version, requestId and the fixed message above 64 KiB", async () => {
    const { service, seen } = realService();
    const big = JSON.stringify({ version: 1, pad: "a".repeat(64 * 1024) });
    const response = await post(appWith(service), big);
    expect(response.status).toBe(413);
    const body = (await response.json()) as Json;
    expect(body).toMatchObject({
      version: 1,
      error: "payload_too_large",
      message: "The request body is larger than 64 KiB.",
      details: [],
    });
    expect(body["requestId"]).toMatch(UUID);
    expect(seen).toHaveLength(0);
  });

  it("accepts a body of exactly 64 KiB", async () => {
    const { service } = realService();
    const base = JSON.parse(MINIMAL) as Json;
    const filler = JSON.stringify({ ...base, pad: "" });
    const pad = "a".repeat(64 * 1024 - filler.length);
    const exact = JSON.stringify({ ...base, pad });
    expect(exact.length).toBe(64 * 1024);
    const response = await post(appWith(service), exact);
    expect(response.status).toBe(200);
  });

  it("answers 413 when a chunked body without content-length grows past 64 KiB", async () => {
    const { service } = realService();
    const chunk = new TextEncoder().encode("a".repeat(16 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 6; i += 1) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const response = await appWith(service).request("/api/route", {
      method: "POST",
      body: stream,
      headers: { "content-type": "application/json" },
      duplex: "half",
    });
    expect(response.status).toBe(413);
  });

  it.each([["not json at all"], ['{"version": 1,'], [""], ["\u0000\u0001"]])(
    "answers E1 with a type detail at the root for the non-JSON body %j",
    async (raw) => {
      const { service, seen } = realService();
      const response = await post(appWith(service), raw);
      expect(response.status).toBe(400);
      const body = (await response.json()) as Json;
      expect(body).toMatchObject({
        version: 1,
        error: "invalid_request",
        details: [{ path: "", problem: "type" }],
      });
      expect(body["requestId"]).toMatch(UUID);
      expect(seen).toHaveLength(0);
    },
  );

  it("answers E1 for a JSON body that is not an object", async () => {
    const { service } = realService();
    const response = await post(appWith(service), "[1,2,3]");
    expect(response.status).toBe(400);
    expect(((await response.json()) as Json)["details"]).toEqual([{ path: "", problem: "type" }]);
  });

  it("answers 500 internal_error with version and a fresh requestId when the service throws", async () => {
    const app = appWith({ plan: () => Promise.reject(new Error("secret internal detail")) });
    const response = await post(app, MINIMAL);
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain("secret internal detail");
    const body = JSON.parse(text) as Json;
    expect(body).toMatchObject({ version: 1, error: "internal_error", message: "Internal error.", details: [] });
    expect(body["requestId"]).toMatch(UUID);
  });

  it("logs a thrown error once as err", async () => {
    const lines: Json[] = [];
    const logger = pino({ level: "error" }, { write: (line: string) => lines.push(JSON.parse(line) as Json) });
    const app = createApp({
      logger,
      health: {} as HealthService,
      maps: {} as MapsService,
      annotations: {} as AnnotationsService,
      route: { plan: () => Promise.reject(new Error("boom")) },
    });
    await post(app, MINIMAL);
    const errors = lines.filter((line) => (line["err"] as Json | undefined)?.["message"] === "boom");
    expect(errors).toHaveLength(1);
  });

  it("answers the existing 404 when no route service is configured", async () => {
    const response = await post(appWith(undefined), MINIMAL);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("does not serve GET /api/route", async () => {
    const response = await appWith(realService().service).request("/api/route");
    expect(response.status).toBe(404);
  });
});
