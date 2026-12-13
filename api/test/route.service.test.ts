import { readdirSync, readFileSync } from "node:fs";
import pino from "pino";
import { describe, expect, it } from "vitest";
import {
  RouterTimeoutError,
  RouterUnavailableError,
  type RouterClient,
  type RouterReply,
  type RouterRouteRequest,
} from "../src/clients/router.client.js";
import {
  ProfileNotFoundError,
  ProfileValidationError,
  type ProfilesService,
} from "../src/services/profiles.service.js";
import type { RouterProfile } from "../src/services/router-profile.js";
import { createRouteService } from "../src/services/route.service.js";

const FIXTURE_DIR = new URL("./fixtures/route/", import.meta.url);
const REQUEST_ID = "6f1c2d3e-0000-4000-8000-000000000001";

type Json = Record<string, unknown>;

/**
 * Read one fixture as parsed JSON.
 *
 * @param name - File name in `fixtures/route/`.
 * @returns The parsed object.
 */
function fixture(name: string): Json {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), "utf8")) as Json;
}

const I1 = fixture("request-i1-full.json");
const PROFILE = I1["profile"] as RouterProfile;
const QUIET = pino({ level: "silent" });

/** Everything a fake saw and the service under test. */
interface Rig {
  plan: (body: unknown) => Promise<{ status: number; body: unknown }>;
  routerCalls: RouterRouteRequest[];
  profileCalls: { profileId: number | undefined; overrides: unknown }[];
}

/**
 * Build the service over fake boundaries.
 *
 * @param router - What the router does: a reply, or a function that throws.
 * @param profile - What the profiles service does: a profile or a function that throws.
 * @returns The rig.
 */
function rig(router: () => RouterReply, profile: () => RouterProfile = () => PROFILE): Rig {
  const routerCalls: RouterRouteRequest[] = [];
  const profileCalls: Rig["profileCalls"] = [];
  const profiles = {
    resolveRouterProfile: (profileId: number | undefined, overrides: unknown) => {
      profileCalls.push({ profileId, overrides });
      return Promise.resolve(profile());
    },
  } as unknown as ProfilesService;
  const client: RouterClient = {
    route: (body) => {
      routerCalls.push(body);
      return Promise.resolve(router());
    },
    health: () => Promise.resolve({ router: "ok", routeDataGeneration: null }),
  };
  const service = createRouteService({ profiles, router: client, logger: QUIET, newRequestId: () => REQUEST_ID });
  return { plan: (body) => service.plan(body), routerCalls, profileCalls };
}

const OK_REPLY = (): RouterReply => ({ status: 200, body: { version: 1 } });

/**
 * Remove the fields that vary from an error body.
 *
 * @param body - A parsed error body.
 * @returns The body without `requestId` and `details`.
 */
function stable(body: unknown): Json {
  const kept = Object.entries(body as Json).filter(([key]) => key !== "requestId" && key !== "details");
  return Object.fromEntries(kept);
}

describe("route service I1 request", () => {
  it("sends the I1 shape of request-i1-full for the minimal P1 fixture", async () => {
    const { plan, routerCalls } = rig(OK_REPLY);
    await plan(fixture("request-p1-minimal.json"));
    expect(routerCalls).toHaveLength(1);
    expect(routerCalls[0]).toEqual({ ...I1, stops: I1["stops"], requestId: REQUEST_ID });
  });

  it("never sends profileId or overrides to the router, and hands them to the profiles service", async () => {
    const { plan, routerCalls, profileCalls } = rig(OK_REPLY);
    await plan(fixture("request-p1-full.json"));
    expect(profileCalls).toEqual([{ profileId: 3, overrides: { level: 12 } }]);
    expect(Object.keys(routerCalls[0] ?? {}).sort()).toEqual(["options", "profile", "requestId", "stops", "version"]);
  });

  it("sends the validated, defaulted options", async () => {
    const { plan, routerCalls } = rig(OK_REPLY);
    await plan({ ...fixture("request-p1-minimal.json"), options: { variants: ["safer", "fastest"], densifyYd: 0 } });
    expect(routerCalls[0]?.options).toEqual({
      variants: ["fastest", "safer"],
      avoidSteep: false,
      useHearthstone: true,
      densifyYd: 0,
    });
  });
});

describe("route service pass-through", () => {
  const files = readdirSync(FIXTURE_DIR).filter((name) => !name.startsWith("request-"));
  const responses = files.filter((name) => !name.startsWith("error-"));
  const errors = files.filter((name) => name.startsWith("error-"));

  it.each(responses)("returns the 200 body of %s unchanged", async (name) => {
    const body = fixture(name);
    const { plan } = rig(() => ({ status: 200, body }));
    const outcome = await plan(fixture("request-p1-minimal.json"));
    expect(outcome).toEqual({ status: 200, body });
  });

  it.each(errors)("returns the router error %s with its status and body unchanged", async (name) => {
    const status = Number(/^error-(\d{3})-/.exec(name)?.[1]);
    const body = fixture(name);
    const { plan } = rig(() => ({ status, body }));
    const outcome = await plan(fixture("request-p1-minimal.json"));
    expect(outcome).toEqual({ status, body });
  });
});

describe("route service API-built errors", () => {
  it("answers E2 for a version other than 1 without calling anything", async () => {
    const { plan, routerCalls } = rig(OK_REPLY);
    const outcome = await plan({ version: 2 });
    const expected = fixture("error-400-unsupported_version.json");
    expect(outcome.status).toBe(400);
    expect(outcome.body).toEqual({ ...expected, requestId: REQUEST_ID });
    expect(routerCalls).toHaveLength(0);
  });

  it("answers E1 with every validation problem and does not call the router", async () => {
    const { plan, routerCalls } = rig(OK_REPLY);
    const outcome = await plan({ version: 1, stops: [], options: { variants: ["x"] } });
    const expected = fixture("error-400-invalid_request.json");
    expect(outcome.status).toBe(400);
    expect(stable(outcome.body)).toEqual(stable(expected));
    expect((outcome.body as Json)["requestId"]).toBe(REQUEST_ID);
    expect((outcome.body as Json)["details"]).toEqual([
      { path: "stops", problem: "length" },
      { path: "options.variants.0", problem: "enum" },
    ]);
    expect(routerCalls).toHaveLength(0);
  });

  it("answers E1 type for a null body (a body that was not JSON)", async () => {
    const { plan } = rig(OK_REPLY);
    const outcome = await plan(null);
    expect(outcome.status).toBe(400);
    expect((outcome.body as Json)["details"]).toEqual([{ path: "", problem: "type" }]);
  });

  it("answers E4 with the profile error details", async () => {
    const { plan, routerCalls } = rig(OK_REPLY, () => {
      throw new ProfileNotFoundError([{ path: "profileId", problem: "no_default_profile" }]);
    });
    const outcome = await plan(fixture("request-p1-minimal.json"));
    expect(outcome.status).toBe(404);
    expect(outcome.body).toEqual({ ...fixture("error-404-profile_not_found.json"), requestId: REQUEST_ID });
    expect(routerCalls).toHaveLength(0);
  });

  it("answers E1 with the overrides problems of the profile validation error", async () => {
    const details = [{ path: "overrides.level", problem: "range" }];
    const { plan } = rig(OK_REPLY, () => {
      throw new ProfileValidationError(details);
    });
    const outcome = await plan(fixture("request-p1-full.json"));
    expect(outcome.status).toBe(400);
    expect(stable(outcome.body)).toEqual(stable(fixture("error-400-invalid_request.json")));
    expect((outcome.body as Json)["details"]).toEqual(details);
  });

  it("answers E14 when the router is unreachable", async () => {
    const { plan } = rig(() => {
      throw new RouterUnavailableError("unreachable");
    });
    const outcome = await plan(fixture("request-p1-minimal.json"));
    expect(outcome.status).toBe(503);
    expect(outcome.body).toEqual({ ...fixture("error-503-router_unavailable.json"), requestId: REQUEST_ID });
  });

  it("answers E14 when the router replies with a body that is not JSON", async () => {
    const { plan } = rig(() => {
      throw new RouterUnavailableError("bad_reply");
    });
    const outcome = await plan(fixture("request-p1-minimal.json"));
    expect(outcome.status).toBe(503);
  });

  it("answers E15 on a router timeout", async () => {
    const { plan } = rig(() => {
      throw new RouterTimeoutError();
    });
    const outcome = await plan(fixture("request-p1-minimal.json"));
    expect(outcome.status).toBe(504);
    expect(outcome.body).toEqual({ ...fixture("error-504-route_timeout.json"), requestId: REQUEST_ID });
  });

  it("rethrows an unexpected error so the route can answer E17", async () => {
    const { plan } = rig(OK_REPLY, () => {
      throw new Error("boom");
    });
    await expect(plan(fixture("request-p1-minimal.json"))).rejects.toThrow("boom");
  });

  it("uses a fresh request id per call by default", async () => {
    const profiles = { resolveRouterProfile: () => Promise.resolve(PROFILE) } as unknown as ProfilesService;
    const client: RouterClient = {
      route: () => Promise.resolve({ status: 200, body: {} }),
      health: () => Promise.resolve({ router: "ok", routeDataGeneration: null }),
    };
    const service = createRouteService({ profiles, router: client, logger: QUIET });
    const first = (await service.plan(null)).body as Json;
    const second = (await service.plan(null)).body as Json;
    expect(first["requestId"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(first["requestId"]).not.toBe(second["requestId"]);
  });
});

describe("route service log events", () => {
  /**
   * Build a service whose logger writes every line to an array.
   *
   * @param router - What the router client does on `route`.
   * @returns The service and the parsed log lines.
   */
  function loggedService(router: () => Promise<RouterReply>) {
    const lines: Json[] = [];
    const logger = pino({ level: "info" }, { write: (line: string) => lines.push(JSON.parse(line) as Json) });
    const profiles = { resolveRouterProfile: () => Promise.resolve(PROFILE) } as unknown as ProfilesService;
    const client: RouterClient = {
      route: router,
      health: () => Promise.resolve({ router: "ok", routeDataGeneration: null }),
    };
    const service = createRouteService({ profiles, router: client, logger, newRequestId: () => REQUEST_ID });
    return { service, lines };
  }

  it("logs one route.request info with status, stops and variants for a 200", async () => {
    const { service, lines } = loggedService(() => Promise.resolve({ status: 200, body: { variants: [{}, {}] } }));
    await service.plan(fixture("request-p1-minimal.json"));
    const events = lines.filter((line) => line["msg"] === "route.request");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: 30, status_code: 200, stops: 2, variants_returned: 2 });
  });

  it("logs router.call_failed as a warning with reason unreachable", async () => {
    const { service, lines } = loggedService(() => Promise.reject(new RouterUnavailableError("unreachable")));
    await service.plan(fixture("request-p1-minimal.json"));
    const failed = lines.filter((line) => line["msg"] === "router.call_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ level: 40, reason: "unreachable" });
  });

  it("logs router.call_failed with reason timeout", async () => {
    const { service, lines } = loggedService(() => Promise.reject(new RouterTimeoutError()));
    await service.plan(fixture("request-p1-minimal.json"));
    const failed = lines.filter((line) => line["msg"] === "router.call_failed");
    expect(failed[0]).toMatchObject({ level: 40, reason: "timeout" });
  });
});
