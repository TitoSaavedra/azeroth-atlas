import pino from "pino";
import { describe, expect, it } from "vitest";
import type { RouteDataRepository } from "../src/db/route-data.repository.js";
import {
  RouteDataUnavailableError,
  createRouteDataService,
  type CatalogInnkeeperDto,
  type CatalogTaxiNodeDto,
  type RouteImportInfo,
} from "../src/services/route-data.service.js";

const IMPORT: RouteImportInfo = {
  generation: "0123456789abcdef",
  build: "example-build",
  curatedVersion: 1,
  curatedRevision: 2,
  importedAt: "2030-01-02T03:04:05.000Z",
};

/**
 * Fake repository that serves rows by faction bit and records the requested bit.
 *
 * @param latest - Latest import row, or null.
 * @returns The fake repository and the bits it was asked for.
 */
function fakeRepository(latest: RouteImportInfo | null) {
  const bits: number[] = [];
  const nodes: Record<number, CatalogTaxiNodeDto[]> = {
    1: [{ id: 1, name: "Example Alliance Node", mapId: 9001, x: 1, y: 2, z: 3, factionMask: 1, onGrid: true }],
    2: [{ id: 2, name: "Example Horde Node", mapId: 9001, x: 4, y: 5, z: 6, factionMask: 2, onGrid: false }],
  };
  const repository: RouteDataRepository = {
    latestImport: () => Promise.resolve(latest),
    existingTaxiNodeIds: () => Promise.resolve(new Set<number>()),
    innkeeper: () => Promise.resolve(null),
    catalogTaxiNodes: (bit) => {
      bits.push(bit);
      return Promise.resolve(nodes[bit] ?? []);
    },
    catalogInnkeepers: (faction): Promise<CatalogInnkeeperDto[]> =>
      Promise.resolve([{ npcId: 7, name: "Example Keeper", faction, mapId: 9001, x: 7, y: 8 }]),
  };
  return { repository, bits };
}

describe("route data service", () => {
  const logger = pino({ level: "silent" });

  it("maps alliance to bit 1 and horde to bit 2", async () => {
    const { repository, bits } = fakeRepository(IMPORT);
    const service = createRouteDataService({ routeData: repository, logger });

    const alliance = await service.catalog("alliance");
    const horde = await service.catalog("horde");

    expect(bits).toEqual([1, 2]);
    expect(alliance.taxiNodes.map((node) => node.id)).toEqual([1]);
    expect(horde.taxiNodes.map((node) => node.id)).toEqual([2]);
    expect(horde).toMatchObject({ generation: IMPORT.generation, build: IMPORT.build, faction: "horde" });
  });

  it("throws RouteDataUnavailableError when there is no import", async () => {
    const { repository } = fakeRepository(null);
    const service = createRouteDataService({ routeData: repository, logger });

    await expect(service.catalog("horde")).rejects.toBeInstanceOf(RouteDataUnavailableError);
  });

  it("returns the repository's latest import or null", async () => {
    const withImport = createRouteDataService({ routeData: fakeRepository(IMPORT).repository, logger });
    const without = createRouteDataService({ routeData: fakeRepository(null).repository, logger });

    expect(await withImport.latestImport()).toEqual(IMPORT);
    expect(await without.latestImport()).toBeNull();
  });
});
