import { describe, expect, it } from "vitest";
import { ApiError, createApiClient, type HealthDto } from "../src/index.js";

const GEN = "0123456789abcdef";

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

describe("api client health", () => {
  it("parses every field of a 200 body", async () => {
    const body: HealthDto = {
      status: "ok",
      db: "ok",
      router: "ok",
      routeData: { status: "ok", dbGeneration: GEN, routerGeneration: GEN },
    };

    await expect(clientAnswering(() => json(200, body)).health()).resolves.toEqual(body);
  });

  it("returns a 503 body as a report instead of throwing", async () => {
    const body: HealthDto = {
      status: "degraded",
      db: "down",
      router: "down",
      routeData: { status: "missing", dbGeneration: null, routerGeneration: null },
    };

    await expect(clientAnswering(() => json(503, body)).health()).resolves.toEqual(body);
  });

  it("rejects with invalid_json when the body is not JSON", async () => {
    const client = clientAnswering(() => new Response("<html>", { status: 200 }));

    await expect(client.health()).rejects.toMatchObject({ name: "ApiError", code: "invalid_json" });
    await expect(client.health()).rejects.toBeInstanceOf(ApiError);
  });
});
