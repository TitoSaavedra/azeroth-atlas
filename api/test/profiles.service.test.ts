import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import type { ProfileRow, ProfilesRepository } from "../src/db/profiles.repository.js";
import type { RouteDataRepository } from "../src/db/route-data.repository.js";
import type { NormalizedProfile } from "../src/services/profile-validation.js";
import {
  createProfilesService,
  ProfileIsDefaultError,
  ProfileNotFoundError,
  ProfileValidationError,
} from "../src/services/profiles.service.js";

const IMPORT = {
  generation: "0123456789abcdef",
  build: "example-build",
  curatedVersion: 1,
  curatedRevision: 1,
  importedAt: "2030-01-02T03:04:05.000Z",
};

const BODY = { name: "Example Hero", faction: "horde", level: 60, movementMode: "walk" };

/**
 * Build a stored row.
 *
 * @param overrides - Fields to replace.
 * @returns The row.
 */
function row(overrides: Partial<ProfileRow> = {}): ProfileRow {
  return {
    id: 1,
    name: "Example Hero",
    faction: "horde",
    level: 60,
    movementMode: "walk",
    speedBonusPct: 0,
    lockedTaxiNodeIds: [],
    hearthstone: { enabled: false, npcId: null },
    enemyHubWarnings: true,
    isDefault: false,
    createdAt: "2030-01-02T03:04:05.000Z",
    updatedAt: "2030-01-02T03:04:05.000Z",
    ...overrides,
  };
}

/**
 * Build a profiles repository fake with spies.
 *
 * @param overrides - Methods to replace.
 * @returns The fake.
 */
function fakeProfiles(overrides: Partial<ProfilesRepository> = {}) {
  const repository = {
    list: vi.fn(() => Promise.resolve([row({ id: 1 }), row({ id: 2 })])),
    get: vi.fn((id: number) => Promise.resolve(id === 1 ? row() : null)),
    getDefault: vi.fn(() => Promise.resolve<ProfileRow | null>(null)),
    insert: vi.fn((input: NormalizedProfile) => Promise.resolve(row({ ...input, id: 9 }))),
    replace: vi.fn((id: number, input: NormalizedProfile) => Promise.resolve<ProfileRow | null>(row({ ...input, id }))),
    delete: vi.fn(() => Promise.resolve<"deleted" | "not_found" | "is_default">("deleted")),
    ...overrides,
  };
  return repository;
}

/**
 * Build a route-data repository fake with one known node (2), one innkeeper (5) and an import.
 *
 * @param overrides - Methods to replace.
 * @returns The fake.
 */
function fakeRouteData(overrides: Partial<RouteDataRepository> = {}): RouteDataRepository {
  return {
    latestImport: () => Promise.resolve(IMPORT),
    existingTaxiNodeIds: (ids) => Promise.resolve(new Set(ids.filter((id) => id === 2))),
    innkeeper: (npcId) =>
      Promise.resolve(
        npcId === 5 ? { npcId: 5, name: "Example Keeper", faction: "horde" as const, mapId: 9001, x: 10, y: 20 } : null,
      ),
    catalogTaxiNodes: () => Promise.resolve([]),
    catalogInnkeepers: () => Promise.resolve([]),
    ...overrides,
  };
}

/**
 * Build the service over fakes and a capturing logger.
 *
 * @param profiles - Profiles repository fake.
 * @param routeData - Route-data repository fake.
 * @returns The service and the captured log records.
 */
function build(profiles = fakeProfiles(), routeData = fakeRouteData()) {
  const records: Record<string, unknown>[] = [];
  const logger = pino(
    { level: "info" },
    {
      write(chunk: string): void {
        records.push(JSON.parse(chunk) as Record<string, unknown>);
      },
    },
  );
  return { service: createProfilesService({ profiles, routeData, logger }), records, profiles };
}

/**
 * Await a rejection and return it.
 *
 * @param promise - Promise expected to reject.
 * @returns The rejection reason.
 */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("profiles service CRUD", () => {
  it("lists and gets profiles as DTOs with numeric ids", async () => {
    const { service } = build();

    const list = await service.list();
    const one = await service.get(1);

    expect(list.map((profile) => profile.id)).toEqual([1, 2]);
    expect(one).toEqual(row());
  });

  it("throws ProfileNotFoundError with no details for a missing id", async () => {
    const { service } = build();

    const error = await rejection(service.get(99));

    expect(error).toBeInstanceOf(ProfileNotFoundError);
    expect((error as ProfileNotFoundError).details).toEqual([]);
  });

  it("applies the defaults on create", async () => {
    const { service, profiles } = build();

    await service.create(BODY);

    expect(profiles.insert).toHaveBeenCalledWith({
      ...BODY,
      speedBonusPct: 0,
      lockedTaxiNodeIds: [],
      hearthstone: { enabled: false, npcId: null },
      enemyHubWarnings: true,
      isDefault: false,
    });
  });

  it("applies the defaults on a full-replace update", async () => {
    const { service, profiles } = build();

    await service.update(1, BODY);

    expect(profiles.replace).toHaveBeenCalledWith(1, expect.objectContaining({ speedBonusPct: 0, isDefault: false }));
  });

  it.each(["walk", "mount60", "mount100"])("hands speedBonusPct 40 to the repository in mode %s", async (mode) => {
    const { service, profiles } = build();

    await service.create({ ...BODY, movementMode: mode, speedBonusPct: 40 });
    await service.update(1, { ...BODY, movementMode: mode, speedBonusPct: 40 });

    expect(profiles.insert).toHaveBeenCalledWith(expect.objectContaining({ movementMode: mode, speedBonusPct: 40 }));
    expect(profiles.replace).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ movementMode: mode, speedBonusPct: 40 }),
    );
  });

  it("sends isDefault true to the repository as one insert and one replace call", async () => {
    const { service, profiles } = build();

    await service.create({ ...BODY, isDefault: true });
    await service.update(1, { ...BODY, isDefault: true });

    expect(profiles.insert).toHaveBeenCalledTimes(1);
    expect(profiles.replace).toHaveBeenCalledTimes(1);
    expect(profiles.insert).toHaveBeenCalledWith(expect.objectContaining({ isDefault: true }));
    expect(profiles.replace).toHaveBeenCalledWith(1, expect.objectContaining({ isDefault: true }));
  });

  it("throws ProfileValidationError with every problem and writes nothing", async () => {
    const { service, profiles } = build();

    const error = await rejection(
      service.create({ name: "", faction: "x", level: 0, movementMode: 1, speedBonusPct: 101 }),
    );

    expect(error).toBeInstanceOf(ProfileValidationError);
    expect((error as ProfileValidationError).details).toEqual([
      { path: "name", problem: "length" },
      { path: "faction", problem: "enum" },
      { path: "level", problem: "range" },
      { path: "movementMode", problem: "type" },
      { path: "speedBonusPct", problem: "range" },
    ]);
    expect(profiles.insert).not.toHaveBeenCalled();
  });

  it("raises unknown_taxi_node and not_an_innkeeper when the import exists", async () => {
    const { service, profiles } = build();

    const error = await rejection(
      service.create({ ...BODY, lockedTaxiNodeIds: [2, 3, 4], hearthstone: { enabled: true, npcId: 6 } }),
    );

    expect((error as ProfileValidationError).details).toEqual([
      { path: "lockedTaxiNodeIds.1", problem: "unknown_taxi_node" },
      { path: "lockedTaxiNodeIds.2", problem: "unknown_taxi_node" },
      { path: "hearthstone.npcId", problem: "not_an_innkeeper" },
    ]);
    expect(profiles.insert).not.toHaveBeenCalled();
  });

  it("accepts known references", async () => {
    const { service } = build();

    const created = await service.create({ ...BODY, lockedTaxiNodeIds: [2], hearthstone: { enabled: true, npcId: 5 } });

    expect(created.lockedTaxiNodeIds).toEqual([2]);
  });

  it("skips both referential checks when there is no import", async () => {
    const existingTaxiNodeIds = vi.fn(() => Promise.resolve(new Set<number>()));
    const innkeeper = vi.fn(() => Promise.resolve(null));
    const routeData = fakeRouteData({ latestImport: () => Promise.resolve(null), existingTaxiNodeIds, innkeeper });
    const { service, profiles } = build(fakeProfiles(), routeData);

    await service.create({ ...BODY, lockedTaxiNodeIds: [77], hearthstone: { enabled: true, npcId: 88 } });

    expect(profiles.insert).toHaveBeenCalledWith(expect.objectContaining({ lockedTaxiNodeIds: [77] }));
    expect(existingTaxiNodeIds).not.toHaveBeenCalled();
    expect(innkeeper).not.toHaveBeenCalled();
  });

  it("throws ProfileNotFoundError when update finds no row", async () => {
    const { service } = build(fakeProfiles({ replace: () => Promise.resolve(null) }));

    expect(await rejection(service.update(5, BODY))).toBeInstanceOf(ProfileNotFoundError);
  });

  it("maps the three delete outcomes", async () => {
    const outcome = (value: "deleted" | "not_found" | "is_default") =>
      build(fakeProfiles({ delete: () => Promise.resolve(value) })).service.remove(3);

    await expect(outcome("deleted")).resolves.toBeUndefined();
    expect(await rejection(outcome("not_found"))).toBeInstanceOf(ProfileNotFoundError);
    expect(await rejection(outcome("is_default"))).toBeInstanceOf(ProfileIsDefaultError);
  });

  it("logs profile.saved with ids only, never field values", async () => {
    const { service, records } = build();

    await service.create({ ...BODY, name: "Secret Name Zed" });
    await service.update(1, BODY);
    await service.remove(1);

    const saved = records.filter((record) => record.msg === "profile.saved");
    expect(saved.map((record) => record.operation)).toEqual(["create", "update", "delete"]);
    expect(saved[0]?.profile_id).toBe(9);
    expect(JSON.stringify(records)).not.toContain("Secret Name Zed");
    const loggerOwnKeys = new Set(["level", "time", "pid", "hostname", "msg"]);
    for (const record of saved) {
      const extraKeys = Object.keys(record)
        .filter((key) => !loggerOwnKeys.has(key))
        .sort();
      expect(extraKeys).toEqual(["operation", "profile_id"]);
    }
    expect(saved.map((record) => record.profile_id)).toEqual([9, 1, 1]);
  });
});

describe("resolveRouterProfile", () => {
  it("resolves by id with no bind when the hearthstone is off", async () => {
    const { service } = build();

    const router = await service.resolveRouterProfile(1, undefined);

    expect(router).toEqual({
      faction: "horde",
      level: 60,
      movementMode: "walk",
      speedBonusPct: 0,
      lockedTaxiNodeIds: [],
      hearthstone: { enabled: false, npcId: null, bind: null },
      enemyHubWarnings: true,
    });
  });

  it("falls back to the default profile when no id is given", async () => {
    const getDefault = vi.fn(() => Promise.resolve<ProfileRow | null>(row({ id: 3, level: 33 })));
    const { service } = build(fakeProfiles({ getDefault }));

    const router = await service.resolveRouterProfile(undefined, undefined);

    expect(router.level).toBe(33);
  });

  it("throws no_default_profile when no id is given and no default exists", async () => {
    const { service } = build();

    const error = await rejection(service.resolveRouterProfile(undefined, undefined));

    expect(error).toBeInstanceOf(ProfileNotFoundError);
    expect((error as ProfileNotFoundError).details).toEqual([{ path: "profileId", problem: "no_default_profile" }]);
  });

  it("throws a plain not found for an unknown id", async () => {
    const { service } = build();

    const error = await rejection(service.resolveRouterProfile(99, undefined));

    expect((error as ProfileNotFoundError).details).toEqual([]);
  });

  it("applies overrides on top of the stored profile", async () => {
    const { service } = build();

    const router = await service.resolveRouterProfile(1, { level: 70, movementMode: "mount100", isDefault: true });

    expect(router.level).toBe(70);
    expect(router.movementMode).toBe("mount100");
    expect(router.faction).toBe("horde");
  });

  it("takes the bind from the innkeeper row of an overridden hearthstone", async () => {
    const { service } = build();

    const router = await service.resolveRouterProfile(1, { hearthstone: { enabled: true, npcId: 5 } });

    expect(router.hearthstone).toEqual({ enabled: true, npcId: 5, bind: { mapId: 9001, x: 10, y: 20 } });
  });

  it("gives bind null for a missing innkeeper row and for a disabled hearthstone", async () => {
    const stored = row({ hearthstone: { enabled: true, npcId: 404 } });
    const { service } = build(fakeProfiles({ get: () => Promise.resolve(stored) }));

    const missing = await service.resolveRouterProfile(1, undefined);
    const off = await service.resolveRouterProfile(1, { hearthstone: { enabled: false, npcId: 5 } });

    expect(missing.hearthstone.bind).toBeNull();
    expect(off.hearthstone).toEqual({ enabled: false, npcId: 5, bind: null });
  });

  it("passes stale locked ids through without a referential check", async () => {
    const { service } = build();

    const router = await service.resolveRouterProfile(1, { lockedTaxiNodeIds: [12345] });

    expect(router.lockedTaxiNodeIds).toEqual([12345]);
  });

  it("prefixes override problems with overrides.", async () => {
    const { service } = build();

    const error = await rejection(service.resolveRouterProfile(1, { level: 0, lockedTaxiNodeIds: [1, 1] }));

    expect(error).toBeInstanceOf(ProfileValidationError);
    expect((error as ProfileValidationError).details).toEqual([
      { path: "overrides.level", problem: "range" },
      { path: "overrides.lockedTaxiNodeIds.1", problem: "range" },
    ]);
  });

  it.each([5, "x", null, [], true])("reports non-object overrides %j as one type detail", async (overrides) => {
    const { service } = build();

    const error = await rejection(service.resolveRouterProfile(1, overrides));

    expect((error as ProfileValidationError).details).toEqual([{ path: "overrides", problem: "type" }]);
  });
});
