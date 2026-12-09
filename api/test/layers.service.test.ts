import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import { Hono } from "hono";
import { createLayersService, InvalidLayerQueryError } from "../src/services/layers.service.js";
import { layersRoute } from "../src/http/routes/layers.route.js";
import type { LayersRepository } from "../src/repositories/layers.repo.js";

describe("layers service & route", () => {
  const logger = pino({ level: "silent" });

  it("returns GeoJSON FeatureCollection for valid layer and map", async () => {
    const repo: LayersRepository = {
      listPoints: vi.fn(() =>
        Promise.resolve([
          {
            id: 10,
            layer: "services" as const,
            kind: "vendor",
            icon: "vendor",
            label: "Brother Danil",
            sublabel: "General Goods",
            category: "service",
            service_kind: "vendor",
            faction: "alliance",
            rank: 0,
            lng: 12.5,
            lat: -4.25,
          },
        ]),
      ),
    };

    const service = createLayersService(repo, logger);
    const app = new Hono();
    app.route("/api/layers", layersRoute(service));

    const res = await app.request("/api/layers/services?map=0");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [12.5, -4.25] },
          properties: {
            id: 10,
            layer: "services" as const,
            kind: "vendor",
            icon: "vendor",
            label: "Brother Danil",
            sublabel: "General Goods",
            category: "service",
            serviceKind: "vendor",
            faction: "alliance",
            rank: 0,
          },
        },
      ],
    });
  });

  it("rejects invalid layer or map id with 400", async () => {
    const repo: LayersRepository = { listPoints: vi.fn(() => Promise.resolve([])) };
    const service = createLayersService(repo, logger);
    await expect(service.getLayerGeoJson("unknown", 0)).rejects.toThrow(InvalidLayerQueryError);

    const app = new Hono();
    app.route("/api/layers", layersRoute(service));

    const badLayer = await app.request("/api/layers/invalid?map=0");
    expect(badLayer.status).toBe(400);
    expect(await badLayer.json()).toEqual({ error: "invalid_layer" });

    const badMap = await app.request("/api/layers/services?map=abc");
    expect(badMap.status).toBe(400);
    expect(await badMap.json()).toEqual({ error: "invalid_map" });
  });
});
