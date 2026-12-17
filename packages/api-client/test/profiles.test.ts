import { describe, expect, it } from "vitest";
import { ApiError, createApiClient, type ProfileDto, type ProfileInput, type RouteCatalogDto } from "../src/index.js";

/** One call the fake fetch saw. */
interface Seen {
  url: string;
  init: RequestInit;
}

/**
 * Build a client over a fake fetch.
 *
 * @param respond - Produces the response.
 * @returns The client and the calls the fake saw.
 */
function clientOver(respond: () => Response) {
  const seen: Seen[] = [];
  const fake = ((input: string | URL, init?: RequestInit) => {
    seen.push({ url: String(input), init: init ?? {} });
    return Promise.resolve(respond());
  }) as typeof fetch;
  return { client: createApiClient({ baseUrl: "http://api.example.test", fetch: fake }), seen };
}

/**
 * Read the string body of a recorded call.
 *
 * @param call - The recorded call.
 * @returns The body, or an empty string when it is not a string.
 */
function bodyText(call: Seen | undefined): string {
  const body = call?.init.body;
  return typeof body === "string" ? body : "";
}

/**
 * Build a JSON response.
 *
 * @param status - HTTP status.
 * @param body - Value to serialize.
 * @returns The response.
 */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const INPUT: ProfileInput = { name: "Example Hero", faction: "horde", level: 12, movementMode: "walk" };
const PROFILE: ProfileDto = {
  id: 3,
  name: "Example Hero",
  faction: "horde",
  level: 12,
  movementMode: "walk",
  speedBonusPct: 0,
  lockedTaxiNodeIds: [],
  hearthstone: { enabled: false, npcId: null },
  enemyHubWarnings: true,
  isDefault: false,
  createdAt: "2030-01-02T03:04:05.000Z",
  updatedAt: "2030-01-02T03:04:05.000Z",
};

describe("profile methods", () => {
  it("listProfiles gets /api/profiles", async () => {
    const { client, seen } = clientOver(() => json(200, [PROFILE]));
    expect(await client.listProfiles()).toEqual([PROFILE]);
    expect(seen[0]?.url).toBe("http://api.example.test/api/profiles");
    expect(seen[0]?.init.method).toBe("GET");
  });

  it("getProfile gets /api/profiles/:id", async () => {
    const { client, seen } = clientOver(() => json(200, PROFILE));
    expect(await client.getProfile(3)).toEqual(PROFILE);
    expect(seen[0]?.url).toBe("http://api.example.test/api/profiles/3");
    expect(seen[0]?.init.method).toBe("GET");
  });

  it("createProfile posts the input and accepts 201", async () => {
    const { client, seen } = clientOver(() => json(201, PROFILE));
    expect(await client.createProfile(INPUT)).toEqual(PROFILE);
    expect(seen[0]?.url).toBe("http://api.example.test/api/profiles");
    expect(seen[0]?.init.method).toBe("POST");
    expect(JSON.parse(bodyText(seen[0]))).toEqual(INPUT);
  });

  it("updateProfile puts the input to /api/profiles/:id", async () => {
    const { client, seen } = clientOver(() => json(200, PROFILE));
    expect(await client.updateProfile(3, INPUT)).toEqual(PROFILE);
    expect(seen[0]?.url).toBe("http://api.example.test/api/profiles/3");
    expect(seen[0]?.init.method).toBe("PUT");
    expect(JSON.parse(bodyText(seen[0]))).toEqual(INPUT);
  });

  it("deleteProfile sends DELETE and resolves with undefined on 204", async () => {
    const { client, seen } = clientOver(() => new Response(null, { status: 204 }));
    await expect(client.deleteProfile(3)).resolves.toBeUndefined();
    expect(seen[0]?.url).toBe("http://api.example.test/api/profiles/3");
    expect(seen[0]?.init.method).toBe("DELETE");
  });

  it("getRouteCatalog gets /api/route-data/catalog with the faction query", async () => {
    const catalog = { generation: "g1", flightNodes: [], innkeepers: [] } as unknown as RouteCatalogDto;
    const { client, seen } = clientOver(() => json(200, catalog));
    expect(await client.getRouteCatalog("alliance")).toEqual(catalog);
    expect(seen[0]?.url).toBe("http://api.example.test/api/route-data/catalog?faction=alliance");
    expect(seen[0]?.init.method).toBe("GET");
  });

  it("rejects a 400 invalid_profile with an ApiError carrying its details", async () => {
    const details = [{ path: "level", problem: "range" }];
    const { client } = clientOver(() =>
      json(400, { error: "invalid_profile", message: "The profile is invalid.", details }),
    );
    const failure = await client.createProfile(INPUT).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    const error = failure as ApiError;
    expect(error.status).toBe(400);
    expect(error.code).toBe("invalid_profile");
    expect(error.details).toEqual(details);
  });

  it("rejects a delete answered with a status other than 204", async () => {
    const { client } = clientOver(() => json(409, { error: "profile_is_default", message: "no", details: [] }));
    const failure = await client.deleteProfile(1).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe("profile_is_default");
  });
});
