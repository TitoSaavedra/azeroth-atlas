import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient } from "@wowmap/api-client";

const INPUT = { name: "Example Hero", faction: "horde", level: 60, movementMode: "walk" } as const;
const PROFILE = {
  id: 3,
  ...INPUT,
  speedBonusPct: 0,
  lockedTaxiNodeIds: [],
  hearthstone: { enabled: false, npcId: null },
  enemyHubWarnings: true,
  isDefault: false,
  createdAt: "2030-01-02T03:04:05.000Z",
  updatedAt: "2030-01-02T03:04:05.000Z",
};

/**
 * Build a client over a fake fetch that answers one status and body.
 *
 * @param status - HTTP status to answer.
 * @param body - JSON body, or null for an empty body.
 * @returns The client and the fetch spy.
 */
function clientAnswering(status: number, body: unknown) {
  const fakeFetch = vi.fn<typeof fetch>(() =>
    Promise.resolve(
      body === null
        ? new Response(null, { status })
        : new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
    ),
  );
  return { client: createApiClient({ fetch: fakeFetch }), fakeFetch };
}

describe("profile client methods", () => {
  it("lists and gets profiles from the parsed 200 body", async () => {
    const list = clientAnswering(200, [PROFILE]);
    const get = clientAnswering(200, PROFILE);

    await expect(list.client.listProfiles()).resolves.toEqual([PROFILE]);
    await expect(get.client.getProfile(3)).resolves.toEqual(PROFILE);
  });

  it("accepts only 201 on create", async () => {
    await expect(clientAnswering(201, PROFILE).client.createProfile(INPUT)).resolves.toEqual(PROFILE);
    await expect(clientAnswering(200, PROFILE).client.createProfile(INPUT)).rejects.toBeInstanceOf(ApiError);
  });

  it("updates with PUT on the profile path", async () => {
    const { client, fakeFetch } = clientAnswering(200, PROFILE);

    await expect(client.updateProfile(3, INPUT)).resolves.toEqual(PROFILE);

    const [url, init] = fakeFetch.mock.calls[0] ?? [];
    expect(url).toBe("/api/profiles/3");
    expect(init?.method).toBe("PUT");
  });

  it("accepts only 204 on delete", async () => {
    await expect(clientAnswering(204, null).client.deleteProfile(3)).resolves.toBeUndefined();
    await expect(clientAnswering(200, {}).client.deleteProfile(3)).rejects.toBeInstanceOf(ApiError);
  });
});
