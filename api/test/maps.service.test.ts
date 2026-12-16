import { describe, expect, it } from "vitest";
import type { MapRow, MapsRepository } from "../src/db/maps.repository.js";
import { createMapsService, WORLD } from "../src/services/maps.service.js";

const azeroth: MapRow = {
  id: 0,
  internal_name: "azeroth",
  build: "1.60.1.71139",
  min_zoom: 0,
  max_zoom: 7,
  tile_size: 512,
  adt_min_x: 23,
  adt_max_x: 45,
  adt_min_y: 20,
  adt_max_y: 61,
  world_x: 56,
  world_y: 23,
  display_baseline_z: 0,
  imported_at: new Date("2026-11-29T16:05:09.123Z"),
};

const kalimdor: MapRow = {
  ...azeroth,
  id: 1,
  internal_name: "kalimdor",
  adt_min_x: 0,
  adt_max_x: 48,
  adt_min_y: 0,
  adt_max_y: 55,
  world_x: 26,
  world_y: 36,
  imported_at: new Date("2026-11-30T09:00:00.000Z"),
};

/**
 * Creates a fake maps repository returning the provided rows.
 *
 * @param rows - Map rows to resolve.
 * @returns Fake maps repository.
 */
function repositoryReturning(rows: MapRow[]): MapsRepository {
  return { listMaps: () => Promise.resolve(rows) };
}

describe("maps service", () => {
  it("maps a row to the camelCase DTO, with the world offsets and the import time as ISO text", async () => {
    const service = createMapsService(repositoryReturning([azeroth]));

    const { maps } = await service.listMaps();

    expect(maps).toEqual([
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
    ]);
  });

  it("maps a raised display_baseline_z to displayBaselineZYards and pins the whole response body", async () => {
    const island: MapRow = {
      id: 2991,
      internal_name: "zephras",
      build: "1.60.1.71139",
      min_zoom: 0,
      max_zoom: 8,
      tile_size: 512,
      adt_min_x: 25,
      adt_max_x: 33,
      adt_min_y: 22,
      adt_max_y: 29,
      world_x: 36,
      world_y: 17,
      display_baseline_z: 200,
      imported_at: new Date("2026-11-29T16:05:09.123Z"),
    };

    const body = await createMapsService(repositoryReturning([island])).listMaps();

    expect(body).toEqual({
      world: {
        sizeAdt: 128,
        minZoom: 0,
        maxZoom: 8,
        tileSize: 512,
        importedAt: "2026-11-29T16:05:09.123Z",
      },
      maps: [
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
    });
  });

  it("preserves a null display_baseline_z as null and never coerces it to 0", async () => {
    const undrawable: MapRow = {
      ...azeroth,
      display_baseline_z: null,
    };

    const body = await createMapsService(repositoryReturning([undrawable])).listMaps();

    expect(body).toEqual({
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
    });
  });

  it("describes the world pyramid once, next to the maps", async () => {
    const { world } = await createMapsService(repositoryReturning([azeroth])).listMaps();

    expect(world).toEqual({
      sizeAdt: 128,
      minZoom: 0,
      maxZoom: 8,
      tileSize: 512,
      importedAt: "2026-11-29T16:05:09.123Z",
    });
    expect(WORLD.sizeAdt).toBe(128);
  });

  it("gives the world the newest import time of its maps, whatever the order of the rows", async () => {
    const { world } = await createMapsService(repositoryReturning([azeroth, kalimdor])).listMaps();

    expect(world.importedAt).toBe("2026-11-30T09:00:00.000Z");
  });

  it("keeps null zooms, tile size, bounds and offsets as null instead of inventing values", async () => {
    const partial: MapRow = {
      ...azeroth,
      min_zoom: null,
      max_zoom: null,
      tile_size: null,
      adt_min_x: null,
      adt_max_x: null,
      adt_min_y: null,
      adt_max_y: null,
      world_x: null,
      world_y: null,
      display_baseline_z: null,
    };

    const [dto] = (await createMapsService(repositoryReturning([partial])).listMaps()).maps;

    expect(dto).toMatchObject({
      minZoom: null,
      maxZoom: null,
      tileSize: null,
      adtMinX: null,
      adtMaxY: null,
      worldX: null,
      worldY: null,
      displayBaselineZYards: null,
    });
  });

  it("returns no maps and no import time when nothing has been imported, with the world still described", async () => {
    await expect(createMapsService(repositoryReturning([])).listMaps()).resolves.toEqual({
      world: { sizeAdt: 128, minZoom: 0, maxZoom: 8, tileSize: 512, importedAt: null },
      maps: [],
    });
  });

  it("lets a repository failure reach the caller", async () => {
    const failing: MapsRepository = {
      listMaps: () => Promise.reject(new Error('relation "maps" does not exist')),
    };

    await expect(createMapsService(failing).listMaps()).rejects.toThrow('relation "maps" does not exist');
  });
});
