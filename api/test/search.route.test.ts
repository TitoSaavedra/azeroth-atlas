import pino from "pino";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/http/app.js";
import type { SearchRepository, SearchResultRow } from "../src/repositories/search.repo.js";
import type { AnnotationsService } from "../src/services/annotations.service.js";
import type { HealthService } from "../src/services/health.service.js";
import type { MapsService } from "../src/services/maps.service.js";
import { createSearchService } from "../src/services/search.service.js";

/**
 * Create a minimal {@link createApp} instance with only the search service wired.
 *
 * @param repo - Fake search repository.
 * @param logger - Pino logger instance.
 * @returns Configured Hono app for HTTP tests.
 */
function buildTestApp(repo: SearchRepository, logger = pino({ level: "silent" })) {
  const unusedHealth: HealthService = {
    check: () =>
      Promise.resolve({
        status: "ok",
        db: "ok",
        router: "ok",
        routeData: { status: "ok", dbGeneration: null, routerGeneration: null },
      }),
  };
  const unusedMaps: MapsService = {
    listMaps: () =>
      Promise.resolve({
        world: { sizeAdt: 128, minZoom: 0, maxZoom: 8, tileSize: 512, importedAt: null },
        maps: [],
      }),
  };
  const unusedAnnotations = {} as AnnotationsService;

  return createApp({
    logger,
    health: unusedHealth,
    maps: unusedMaps,
    annotations: unusedAnnotations,
    search: createSearchService(repo, logger),
  });
}

describe("GET /api/search", () => {
  it("returns 200 with ranked results for valid es and en queries", async () => {
    const sampleRows: SearchResultRow[] = [
      {
        id: 42,
        layer: "flights",
        kind: "flight_master",
        icon: "flight",
        map_id: 0,
        npc_id: 352,
        label: "Dungar Longdrink",
        sublabel: "Gryphon Master",
        category: "flight_master",
        service_kind: null,
        faction: "alliance",
        rank: 0,
        lng: 14.2,
        lat: -18.7,
        score: 4.5,
      },
    ];
    const searchFn = vi.fn<SearchRepository["search"]>(() => Promise.resolve(sampleRows));
    const app = buildTestApp({ search: searchFn });

    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const res = await app.request("/api/search?q=Dungar&lang=en&limit=10", {
      headers: { traceparent },
    });

    expect(res.status).toBe(200);
    expect(searchFn).toHaveBeenCalledWith("Dungar", "en", 10);
    const body = (await res.json()) as { query: string; lang: string; results: Array<{ id: number; mapId: number }> };
    expect(body.query).toBe("Dungar");
    expect(body.lang).toBe("en");
    expect(body.results).toHaveLength(1);
    expect(body.results[0]?.id).toBe(42);
    expect(body.results[0]?.mapId).toBe(0);

    const esRes = await app.request("/api/search?q=Ca%C3%B1%C3%B3n&lang=es");
    expect(esRes.status).toBe(200);
    expect(searchFn).toHaveBeenCalledWith("Cañón", "es", 20);
  });

  it("returns 200 with empty results without querying DB when q is empty or missing", async () => {
    const searchFn = vi.fn<SearchRepository["search"]>(() => Promise.resolve([]));
    const app = buildTestApp({ search: searchFn });

    const resEmpty = await app.request("/api/search?q=&lang=es");
    expect(resEmpty.status).toBe(200);
    expect(await resEmpty.json()).toEqual({ query: "", lang: "es", results: [] });

    const resMissing = await app.request("/api/search");
    expect(resMissing.status).toBe(200);
    expect(await resMissing.json()).toEqual({ query: "", lang: "en", results: [] });

    expect(searchFn).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_lang for unsupported lang values", async () => {
    const searchFn = vi.fn<SearchRepository["search"]>(() => Promise.resolve([]));
    const app = buildTestApp({ search: searchFn });

    const res = await app.request("/api/search?q=goldshire&lang=de");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid_lang" });

    const resEmptyQuery = await app.request("/api/search?q=&lang=fr");
    expect(resEmptyQuery.status).toBe(400);
    expect(await resEmptyQuery.json()).toEqual({ error: "invalid_lang" });

    expect(searchFn).not.toHaveBeenCalled();
  });

  it("returns 400 invalid_limit for non-integer or out-of-range limits", async () => {
    const searchFn = vi.fn<SearchRepository["search"]>(() => Promise.resolve([]));
    const app = buildTestApp({ search: searchFn });

    for (const badLimit of ["0", "101", "-5", "abc", "1.5"]) {
      const res = await app.request(`/api/search?q=goldshire&limit=${badLimit}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_limit" });
    }

    const resMin = await app.request("/api/search?q=goldshire&limit=1");
    expect(resMin.status).toBe(200);
    const resMax = await app.request("/api/search?q=goldshire&limit=100");
    expect(resMax.status).toBe(200);
    expect(searchFn).toHaveBeenCalledTimes(2);
  });

  it("logs traceparent context during search requests", async () => {
    const records: Record<string, unknown>[] = [];
    const logger = pino(
      { level: "info" },
      {
        write(chunk: string): void {
          records.push(JSON.parse(chunk) as Record<string, unknown>);
        },
      },
    );
    const searchFn = vi.fn<SearchRepository["search"]>(() => Promise.resolve([]));
    const app = buildTestApp({ search: searchFn }, logger);

    const traceparent = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const res = await app.request("/api/search?q=elwynn&lang=en", {
      headers: { traceparent },
    });
    expect(res.status).toBe(200);

    const searchLogs = records.filter((rec) => rec.msg === "search started" || rec.msg === "search finished");
    expect(searchLogs).toHaveLength(2);
    expect(searchLogs[0]?.traceparent).toBe(traceparent);
    expect(searchLogs[1]?.traceparent).toBe(traceparent);
    expect(typeof searchLogs[1]?.duration_ms).toBe("number");
  });
});
