import pino from "pino";
import { describe, expect, it } from "vitest";
import type { ProfileRow, ProfilesRepository } from "../src/db/profiles.repository.js";
import type { RouteDataRepository } from "../src/db/route-data.repository.js";
import { createApp } from "../src/http/app.js";
import type { AnnotationsService } from "../src/services/annotations.service.js";
import type { HealthService } from "../src/services/health.service.js";
import type { MapsService } from "../src/services/maps.service.js";
import type { NormalizedProfile } from "../src/services/profile-validation.js";
import { createProfilesService } from "../src/services/profiles.service.js";

const BODY = { name: "Example Hero", faction: "horde", level: 60, movementMode: "walk" };

/**
 * Build a stored row.
 *
 * @param input - Normalized fields.
 * @param id - Row id.
 * @returns The row.
 */
function rowOf(input: NormalizedProfile, id: number): ProfileRow {
  return { ...input, id, createdAt: "2030-01-02T03:04:05.000Z", updatedAt: "2030-01-02T03:04:05.000Z" };
}

/**
 * An in-memory profiles repository: ids 1.. , the first inserted default rule is not modeled.
 *
 * @param defaultId - Id that deletes report as default.
 * @param failWith - Error every call throws, when set.
 * @returns The fake repository.
 */
function memoryRepository(defaultId = 1, failWith?: Error): ProfilesRepository {
  const rows = new Map<number, ProfileRow>();
  let next = 1;
  const guard = () => {
    if (failWith) {
      throw failWith;
    }
  };
  return {
    list: () => {
      guard();
      return Promise.resolve([...rows.values()]);
    },
    get: (id) => {
      guard();
      return Promise.resolve(rows.get(id) ?? null);
    },
    getDefault: () => Promise.resolve(null),
    insert: (input) => {
      guard();
      const stored = rowOf(input, next);
      rows.set(next, stored);
      next += 1;
      return Promise.resolve(stored);
    },
    replace: (id, input) => {
      guard();
      if (!rows.has(id)) {
        return Promise.resolve(null);
      }
      const stored = rowOf(input, id);
      rows.set(id, stored);
      return Promise.resolve(stored);
    },
    delete: (id) => {
      guard();
      if (!rows.has(id)) {
        return Promise.resolve("not_found" as const);
      }
      if (id === defaultId) {
        return Promise.resolve("is_default" as const);
      }
      rows.delete(id);
      return Promise.resolve("deleted" as const);
    },
  };
}

const routeData: RouteDataRepository = {
  latestImport: () => Promise.resolve(null),
  existingTaxiNodeIds: () => Promise.resolve(new Set<number>()),
  innkeeper: () => Promise.resolve(null),
  catalogTaxiNodes: () => Promise.resolve([]),
  catalogInnkeepers: () => Promise.resolve([]),
};

/**
 * Build the app over the profiles service and a fake repository.
 *
 * @param repository - Profiles repository fake.
 * @param records - Sink for log records.
 * @returns The Hono app.
 */
function buildApp(repository: ProfilesRepository = memoryRepository(), records: Record<string, unknown>[] = []) {
  const logger = pino(
    { level: "info" },
    {
      write(chunk: string): void {
        records.push(JSON.parse(chunk) as Record<string, unknown>);
      },
    },
  );
  const health: HealthService = {
    check: () =>
      Promise.resolve({
        status: "ok",
        db: "ok",
        router: "ok",
        routeData: { status: "ok", dbGeneration: null, routerGeneration: null },
      }),
  };
  const maps = { listMaps: () => Promise.resolve({ world: {}, maps: [] }) } as unknown as MapsService;
  return createApp({
    logger,
    health,
    maps,
    annotations: {} as AnnotationsService,
    profiles: createProfilesService({ profiles: repository, routeData, logger }),
  });
}

/**
 * Send a JSON request.
 *
 * @param app - The app.
 * @param method - HTTP method.
 * @param path - Request path.
 * @param body - Raw body text, or undefined for none.
 * @returns The response.
 */
function send(app: ReturnType<typeof buildApp>, method: string, path: string, body?: string) {
  return app.request(path, {
    method,
    ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }),
  });
}

describe("profiles routes", () => {
  it("creates with 201, a Location header and the full body, then reads, lists, replaces and deletes", async () => {
    const app = buildApp(memoryRepository(99));

    const created = await send(app, "POST", "/api/profiles", JSON.stringify(BODY));
    expect(created.status).toBe(201);
    expect(created.headers.get("location")).toBe("/api/profiles/1");
    const profile = (await created.json()) as Record<string, unknown>;
    expect(profile).toMatchObject({ id: 1, name: "Example Hero", speedBonusPct: 0, isDefault: false });
    expect(typeof profile.id).toBe("number");

    const got = await send(app, "GET", "/api/profiles/1");
    expect(got.status).toBe(200);
    expect(await got.json()).toEqual(profile);

    const list = await send(app, "GET", "/api/profiles");
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([profile]);

    const replaced = await send(app, "PUT", "/api/profiles/1", JSON.stringify({ ...BODY, level: 61 }));
    expect(replaced.status).toBe(200);
    expect(await replaced.json()).toEqual({ ...profile, level: 61 });

    const deleted = await send(app, "DELETE", "/api/profiles/1");
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
  });

  it("answers E6 with every problem at once", async () => {
    const app = buildApp();
    const bad = { name: "", faction: "elf", level: 0, movementMode: 4, speedBonusPct: 101 };

    const res = await send(app, "POST", "/api/profiles", JSON.stringify(bad));

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; message: string; details: unknown[] };
    expect(body.error).toBe("invalid_profile");
    expect(body.message).toBe("The profile is invalid.");
    expect(body.details).toHaveLength(5);
  });

  it.each(["not json {", "[]", "5", "null"])("answers E6 with an empty path for body %s", async (text) => {
    const app = buildApp();

    const post = await send(app, "POST", "/api/profiles", text);
    const put = await send(app, "PUT", "/api/profiles/1", text);

    for (const res of [post, put]) {
      expect(res.status).toBe(400);
      expect(((await res.json()) as { details: unknown }).details).toEqual([{ path: "", problem: "type" }]);
    }
  });

  it.each(["0", "-1", "1.5", "abc", "9007199254740992", "01"])(
    "answers E3 for id %s before reading the body",
    async (id) => {
      const app = buildApp();

      const responses = [
        await send(app, "GET", `/api/profiles/${id}`),
        await send(app, "PUT", `/api/profiles/${id}`, "not json"),
        await send(app, "DELETE", `/api/profiles/${id}`),
      ];

      for (const res of responses) {
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: "invalid_id",
          message: "The id is not a positive integer.",
          details: [{ path: "id", problem: "type" }],
        });
      }
    },
  );

  it("answers E4 for a missing id on GET, PUT and DELETE", async () => {
    const app = buildApp();

    const responses = [
      await send(app, "GET", "/api/profiles/5"),
      await send(app, "PUT", "/api/profiles/5", JSON.stringify(BODY)),
      await send(app, "DELETE", "/api/profiles/5"),
    ];

    for (const res of responses) {
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: "profile_not_found",
        message: "The profile does not exist.",
        details: [],
      });
    }
  });

  it("answers E5 when deleting the default profile", async () => {
    const app = buildApp(memoryRepository(1));
    await send(app, "POST", "/api/profiles", JSON.stringify(BODY));

    const res = await send(app, "DELETE", "/api/profiles/1");

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "profile_is_default",
      message: "The default profile cannot be deleted.",
      details: [],
    });
  });

  it.each([
    ["GET", "/api/profiles", undefined],
    ["GET", "/api/profiles/1", undefined],
    ["POST", "/api/profiles", JSON.stringify(BODY)],
    ["PUT", "/api/profiles/1", JSON.stringify(BODY)],
    ["DELETE", "/api/profiles/1", undefined],
  ])("answers E17 and logs the error once under err on %s %s", async (method, path, body) => {
    const records: Record<string, unknown>[] = [];
    const app = buildApp(memoryRepository(1, new Error("db down")), records);

    const res = await send(app, method, path, body);

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "internal_error", message: "Internal error.", details: [] });
    expect(records.filter((record) => record.level === 50)).toHaveLength(1);
    expect(records.find((record) => record.level === 50)?.err).toBeDefined();
  });

  it.each([undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data"])(
    "refuses a write with content type %s as E6 and stores nothing",
    async (contentType) => {
      const app = buildApp();
      const headers: Record<string, string> = contentType === undefined ? {} : { "content-type": contentType };

      const post = await app.request("/api/profiles", { method: "POST", body: JSON.stringify(BODY), headers });
      const put = await app.request("/api/profiles/1", { method: "PUT", body: JSON.stringify(BODY), headers });

      for (const res of [post, put]) {
        expect(res.status).toBe(400);
        expect(((await res.json()) as { details: unknown }).details).toEqual([{ path: "", problem: "type" }]);
      }
      const list = await send(app, "GET", "/api/profiles");
      expect(await list.json()).toEqual([]);
    },
  );

  it("accepts application/json with a charset parameter", async () => {
    const app = buildApp();

    const res = await app.request("/api/profiles", {
      method: "POST",
      body: JSON.stringify(BODY),
      headers: { "content-type": "Application/JSON; charset=utf-8" },
    });

    expect(res.status).toBe(201);
  });

  it("does not mount the routes when no profiles service is given", async () => {
    const logger = pino({ level: "silent" });
    const app = createApp({
      logger,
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
    });

    expect((await app.request("/api/profiles")).status).toBe(404);
  });
});
