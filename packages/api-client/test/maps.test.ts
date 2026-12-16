import { describe, expect, it } from "vitest";
import { ApiError, createApiClient, type MapsResponse } from "../src/index.js";

/**
 * Build a client over a fake fetch answering with one response.
 *
 * @param response - Produces the response.
 * @returns The client.
 */
function clientAnswering(response: () => Response) {
  const fake = (() => Promise.resolve(response())) as typeof fetch;
  return createApiClient({ baseUrl: "http://api.example.test", fetch: fake });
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

describe("api client maps", () => {
  it("returns every field of GET /api/maps including numeric and zero displayBaselineZYards", async () => {
    const body: MapsResponse = {
      world: {
        sizeAdt: 128,
        minZoom: 0,
        maxZoom: 8,
        tileSize: 512,
        importedAt: "2026-11-29T16:05:09.123Z",
      },
      maps: [
        {
          id: 0,
          internalName: "azeroth",
          build: "1.60.1.71139",
          minZoom: 0,
          maxZoom: 7,
          tileSize: 512,
          adtMinX: 23,
          adtMaxX: 45,
          adtMinY: 20,
          adtMaxY: 61,
          worldX: 56,
          worldY: 23,
          displayBaselineZYards: 0,
          importedAt: "2026-11-29T16:05:09.123Z",
        },
        {
          id: 2991,
          internalName: "zephras",
          build: "1.60.1.71139",
          minZoom: 0,
          maxZoom: 8,
          tileSize: 512,
          adtMinX: 25,
          adtMaxX: 33,
          adtMinY: 22,
          adtMaxY: 29,
          worldX: 36,
          worldY: 17,
          displayBaselineZYards: 200,
          importedAt: "2026-11-29T16:05:09.123Z",
        },
      ],
    };

    await expect(clientAnswering(() => json(200, body)).listMaps()).resolves.toEqual(body);
  });

  it("keeps a null displayBaselineZYards as null and never coerces it to 0", async () => {
    const body: MapsResponse = {
      world: {
        sizeAdt: 128,
        minZoom: 0,
        maxZoom: 8,
        tileSize: 512,
        importedAt: "2026-11-29T16:05:09.123Z",
      },
      maps: [
        {
          id: 0,
          internalName: "azeroth",
          build: "1.60.1.71139",
          minZoom: 0,
          maxZoom: 7,
          tileSize: 512,
          adtMinX: 23,
          adtMaxX: 45,
          adtMinY: 20,
          adtMaxY: 61,
          worldX: 56,
          worldY: 23,
          displayBaselineZYards: null,
          importedAt: "2026-11-29T16:05:09.123Z",
        },
      ],
    };

    await expect(clientAnswering(() => json(200, body)).listMaps()).resolves.toEqual(body);
  });

  it("rejects with invalid_json when the response body is not JSON", async () => {
    const client = clientAnswering(() => new Response("<html>", { status: 200 }));

    await expect(client.listMaps()).rejects.toMatchObject({ name: "ApiError", code: "invalid_json" });
    await expect(client.listMaps()).rejects.toBeInstanceOf(ApiError);
  });
});
