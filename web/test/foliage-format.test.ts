import { describe, expect, it } from "vitest";
import {
  buildSpeciesRanges,
  foliageIndexUrl,
  foliagePageUrl,
  foliageSpeciesAtlasUrl,
  foliageSpeciesMeshUrl,
  foliageTileUrl,
  parseFoliageIndex,
  parseWtiTile,
  type TreeInstanceData,
} from "../src/map/foliage-format";

/** Minimal `WTI1` builder used to exercise the decoder from the test side. */
function buildTile(): ArrayBuffer {
  const buffer = new ArrayBuffer(64 + 16 + 28 + 12);
  const view = new DataView(buffer);
  const magic = "WTI1";
  for (let index = 0; index < 4; index += 1) {
    view.setUint8(index, magic.charCodeAt(index));
  }
  view.setUint16(4, 1, true);
  view.setUint16(6, 64, true);
  view.setInt16(8, 90, true);
  view.setInt16(10, 46, true);
  view.setUint16(12, 1, true);
  view.setUint16(14, 1, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, 64, true);
  view.setUint32(24, 80, true);
  view.setUint32(28, 108, true);
  view.setFloat64(32, 1000, true);
  view.setFloat64(40, 2000, true);
  view.setFloat64(48, 0, true);
  view.setUint32(64, 0x1234, true);
  view.setUint16(68, 3, true);
  view.setUint16(70, 0, true);
  view.setUint32(72, 64, true);
  view.setUint8(76, 8);
  view.setUint8(77, 7);
  view.setFloat32(80, 1.5, true);
  view.setFloat32(84, 2.5, true);
  view.setFloat32(88, 3.5, true);
  view.setUint16(92, 16384, true);
  view.setUint16(94, 3, true);
  view.setFloat32(96, 1.25, true);
  view.setUint16(100, 7, true);
  view.setUint8(102, 1);
  view.setUint16(108, 0, true);
  view.setUint32(110, 0, true);
  view.setUint32(114, 1, true);
  return buffer;
}

describe("parseWtiTile", () => {
  it("decodes the header, species table, instance and draw group", () => {
    const tile = parseWtiTile(buildTile());
    expect(tile.tileWx).toBe(90);
    expect(tile.tileWy).toBe(46);
    expect(tile.species[0]?.layerBase).toBe(64);
    expect(tile.instances[0]?.rtcX).toBeCloseTo(1.5);
    expect(tile.instances[0]?.yaw).toBe(16384);
    expect(tile.groups[0]?.instanceCount).toBe(1);
  });

  it("rejects a wrong magic", () => {
    const buffer = buildTile();
    new DataView(buffer).setUint8(0, 0);
    expect(() => parseWtiTile(buffer)).toThrow(/magic/);
  });
});

describe("buildSpeciesRanges", () => {
  it("merges contiguous instances of the same species", () => {
    const instances = [
      { species: 4 },
      { species: 4 },
      { species: 7 },
      { species: 4 },
    ] as TreeInstanceData[];
    expect(buildSpeciesRanges(instances)).toEqual([
      { species: 4, firstInstance: 0, instanceCount: 2 },
      { species: 7, firstInstance: 2, instanceCount: 1 },
      { species: 4, firstInstance: 3, instanceCount: 1 },
    ]);
  });
});

describe("foliage URLs", () => {
  it("adds the import timestamp when present", () => {
    expect(foliageIndexUrl({ importedAtMs: 123 })).toBe("/tiles/foliage/index.json?v=123");
    expect(foliageTileUrl({ importedAtMs: 123 }, "90_46.wti")).toBe("/tiles/foliage/90_46.wti?v=123");
    expect(foliagePageUrl({}, "pages/0000_albedo.ktx2")).toBe("/tiles/foliage/pages/0000_albedo.ktx2");
    expect(foliageSpeciesMeshUrl("/tiles/foliage", 7, 123)).toBe("/tiles/foliage/species/7.wmesh?v=123");
    expect(foliageSpeciesAtlasUrl("/tiles/foliage/", 7, 123)).toBe("/tiles/foliage/species/7.webp?v=123");
  });
});

describe("parseFoliageIndex", () => {
  it("parses a minimal v1 index and keeps optional bounds", () => {
    const payload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: 1,
      pages: [{ index: 0, layers: 64, albedo: "pages/0000_albedo.ktx2", surface: "pages/0000_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 1,
          fdid: 2,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 100,
          extentYards: 10,
          heightYards: 12,
          radiusYards: 4,
          centerZYards: 6,
          halfExtentYards: 7.4,
        },
      ],
      tiles: [{ wx: 1, wy: 2, file: "1_2.wti", instances: 3, bytes: 148 }],
    };
    const index = parseFoliageIndex(payload);
    expect(index.hasMeshes).toBe(false);
    expect(index.species[0]?.halfExtentYards).toBe(7.4);
    expect(index.tiles[0]?.file).toBe("1_2.wti");

    const withMeshes = parseFoliageIndex({ ...payload, hasMeshes: true });
    expect(withMeshes.hasMeshes).toBe(true);
  });

  it("rejects an unsupported version", () => {
    expect(() => parseFoliageIndex({ version: 2 })).toThrow(/version/);
  });
});
