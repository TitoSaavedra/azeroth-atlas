import { describe, expect, it, vi } from "vitest";
import {
  ApiError,
  NetworkError,
  createApiClient,
  createSearchCache,
  isAbortError,
  type SearchResponse,
} from "@wowmap/api-client";

/** W3C traceparent format regex (`00-<32 hex>-<16 hex>-<2 hex>`). */
const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/;

/**
 * Build a minimal JSON `Response` for fake fetch stubs.
 *
 * @param body - Serializable payload.
 * @param status - HTTP status code.
 * @returns Web `Response`.
 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("API search + session cache (U5)", () => {
  it("sends a single request per normalized query with traceparent header", async () => {
    const payload: SearchResponse = {
      query: "Ventormenta",
      lang: "es",
      results: [
        {
          id: 101,
          layer: "flights",
          kind: "flight_master",
          icon: "flight_alliance",
          mapId: 0,
          npcId: 352,
          label: "Dungar Longdrink",
          sublabel: "Maestro de grifos",
          category: "flight",
          serviceKind: "flight_master",
          faction: "Alliance",
          rank: 1,
          lng: 70.5,
          lat: -12.3,
          score: 0.98,
        },
      ],
    };

    const seenHeaders: Headers[] = [];
    const seenUrls: string[] = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      seenHeaders.push(new Headers(init?.headers));
      return Promise.resolve(jsonResponse(payload));
    });

    const client = createApiClient({ baseUrl: "", fetch: fakeFetch });
    const cache = createSearchCache(client);

    const first = await cache.search("Ventormenta", "es", 20);
    const second = await cache.search("  ventormenta  ", "es", 20);
    const third = await cache.search("Ventorménta", "es", 20);

    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(seenUrls[0]).toBe("/api/search?q=Ventormenta&lang=es&limit=20");
    expect(seenHeaders[0]?.get("traceparent")).toMatch(TRACEPARENT_RE);
    expect(first).toEqual(payload);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(cache.size()).toBe(1);

    // Different language triggers a separate request.
    await cache.search("Ventormenta", "en", 20);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    expect(cache.size()).toBe(2);

    cache.clear();
    expect(cache.size()).toBe(0);
  });

  it("propagates ApiError, NetworkError, and AbortError cleanly without caching failures", async () => {
    const apiFailFetch = vi.fn(() =>
      Promise.resolve(jsonResponse({ error: "invalid_lang", message: "Unsupported language" }, 400)),
    );
    const apiClient = createApiClient({ baseUrl: "", fetch: apiFailFetch });
    const apiCache = createSearchCache(apiClient);

    await expect(apiCache.search("Stormwind", "en")).rejects.toThrow(ApiError);
    expect(apiCache.size()).toBe(0);

    const networkFailFetch = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
    const netClient = createApiClient({ baseUrl: "", fetch: networkFailFetch });
    const netCache = createSearchCache(netClient);

    await expect(netCache.search("Stormwind", "en")).rejects.toThrow(NetworkError);
    expect(netCache.size()).toBe(0);

    const controller = new AbortController();
    controller.abort();
    try {
      await netCache.search("Stormwind", "en", 20, { signal: controller.signal });
      expect.unreachable("expected AbortError");
    } catch (error) {
      expect(isAbortError(error)).toBe(true);
    }
  });
});
