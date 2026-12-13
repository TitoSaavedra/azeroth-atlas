import { readFileSync } from "node:fs";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/env.js";
import { createRouteFromConfig } from "../src/route.wiring.js";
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
});
