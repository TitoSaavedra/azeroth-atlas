import { describe, expect, it } from "vitest";
import type { MapRow, MapsRepository } from "../src/db/maps.repository.js";
import { createMapsService } from "../src/services/maps.service.js";

const azeroth: MapRow = {
  id: 0,
  internal_name: "azeroth",
  build: "1.60.1.71139",
  min_zoom: 0,
  max_zoom: 6,
  tile_size: 512,
  adt_min_x: 28,
  adt_max_x: 60,
  adt_min_y: 22,
  adt_max_y: 51,
  imported_at: new Date("2026-11-29T16:05:09.123Z"),
};

function repositoryReturning(rows: MapRow[]): MapsRepository {
  return { listMaps: async () => rows };
}

describe("maps service", () => {
  it("maps a row to the camelCase DTO and sends the import time as ISO text", async () => {
    const service = createMapsService(repositoryReturning([azeroth]));

    await expect(service.listMaps()).resolves.toEqual([
      {
        id: 0,
        internalName: "azeroth",
        build: "1.60.1.71139",
        minZoom: 0,
        maxZoom: 6,
        tileSize: 512,
        adtMinX: 28,
        adtMaxX: 60,
        adtMinY: 22,
        adtMaxY: 51,
        importedAt: "2026-11-29T16:05:09.123Z",
      },
    ]);
  });

  it("keeps null zooms, tile size and bounds as null instead of inventing values", async () => {
    const partial: MapRow = {
      ...azeroth,
      min_zoom: null,
      max_zoom: null,
      tile_size: null,
      adt_min_x: null,
      adt_max_x: null,
      adt_min_y: null,
      adt_max_y: null,
    };

    const [dto] = await createMapsService(repositoryReturning([partial])).listMaps();

    expect(dto).toMatchObject({
      minZoom: null,
      maxZoom: null,
      tileSize: null,
      adtMinX: null,
      adtMaxY: null,
    });
  });

  it("returns an empty list when nothing has been imported", async () => {
    await expect(createMapsService(repositoryReturning([])).listMaps()).resolves.toEqual([]);
  });

  it("lets a repository failure reach the caller", async () => {
    const failing: MapsRepository = {
      listMaps: async () => {
        throw new Error('relation "maps" does not exist');
      },
    };

    await expect(createMapsService(failing).listMaps()).rejects.toThrow('relation "maps" does not exist');
  });
});
