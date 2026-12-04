import { describe, expect, it } from "vitest";
import {
  BUILDINGS_MIN_ZOOM,
  buildingsIndexUrl,
  buildingsTileUrl,
  parseBuildingsIndex,
  parseWmbHeader,
  visibleBuildingTiles,
  WMB_HEADER_BYTES,
  WMB_MAGIC,
  WMB_VERTEX_STRIDE,
  WMB_VERSION,
  type BuildingsIndexEntry,
} from "../src/map/buildings-format";

function buildWmbBuffer(vertexCount: number, flags = 0, magic = WMB_MAGIC, version = WMB_VERSION): ArrayBuffer {
  const buffer = new ArrayBuffer(WMB_HEADER_BYTES + vertexCount * WMB_VERTEX_STRIDE);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < 4; i += 1) {
    bytes[i] = magic.charCodeAt(i) & 0xff;
  }
  const view = new DataView(buffer);
  view.setUint32(4, version, true);
  view.setUint32(8, vertexCount, true);
  view.setUint32(12, flags, true);

  for (let i = 0; i < vertexCount; i += 1) {
    const offset = WMB_HEADER_BYTES + i * WMB_VERTEX_STRIDE;
    view.setFloat32(offset, 0.5 + i * 0.01, true);
    view.setFloat32(offset + 4, 0.25 + i * 0.01, true);
    view.setFloat32(offset + 8, 120.5 + i, true);
    view.setInt8(offset + 12, 0);
    view.setInt8(offset + 13, 0);
    view.setInt8(offset + 14, 127);
    view.setInt8(offset + 15, 0);
    bytes[offset + 16] = 200;
    bytes[offset + 17] = 180;
    bytes[offset + 18] = 160;
    bytes[offset + 19] = 255;
  }
  return buffer;
}

describe("buildings-format constants", () => {
  it("matches the WMB1 binary specification", () => {
    expect(WMB_MAGIC).toBe("WMB1");
    expect(WMB_VERSION).toBe(1);
    expect(WMB_HEADER_BYTES).toBe(16);
    expect(WMB_VERTEX_STRIDE).toBe(20);
    expect(BUILDINGS_MIN_ZOOM).toBe(0);
  });
});

describe("parseWmbHeader", () => {
  it("parses a valid WMB1 buffer with interleaved vertex payload", () => {
    const buffer = buildWmbBuffer(3, 7);
    const parsed = parseWmbHeader(buffer);

    expect(parsed.version).toBe(1);
    expect(parsed.vertexCount).toBe(3);
    expect(parsed.flags).toBe(7);
    expect(parsed.vertexData.byteLength).toBe(60);

    const payloadView = new DataView(
      parsed.vertexData.buffer,
      parsed.vertexData.byteOffset,
      parsed.vertexData.byteLength,
    );
    expect(payloadView.getFloat32(0, true)).toBeCloseTo(0.5, 6);
    expect(payloadView.getFloat32(8, true)).toBeCloseTo(120.5, 6);
    expect(payloadView.getInt8(14)).toBe(127);
    expect(parsed.vertexData[16]).toBe(200);
  });

  it("parses an empty 0-vertex WMB1 buffer", () => {
    const parsed = parseWmbHeader(buildWmbBuffer(0));
    expect(parsed.vertexCount).toBe(0);
    expect(parsed.vertexData.byteLength).toBe(0);
  });

  it("throws on buffers shorter than the 16-byte header", () => {
    expect(() => parseWmbHeader(new ArrayBuffer(12))).toThrow(/too short/i);
  });

  it("throws on invalid magic bytes", () => {
    const buffer = buildWmbBuffer(1, 0, "NOPE");
    expect(() => parseWmbHeader(buffer)).toThrow(/magic/i);
  });

  it("throws on unsupported WMB version", () => {
    const buffer = buildWmbBuffer(1, 0, WMB_MAGIC, 2);
    expect(() => parseWmbHeader(buffer)).toThrow(/version/i);
  });

  it("throws on truncated or mismatched payload length", () => {
    const valid = buildWmbBuffer(2);
    const truncated = valid.slice(0, WMB_HEADER_BYTES + WMB_VERTEX_STRIDE + 4);
    expect(() => parseWmbHeader(truncated)).toThrow(/length/i);

    const oversized = new ArrayBuffer(valid.byteLength + 4);
    new Uint8Array(oversized).set(new Uint8Array(valid));
    expect(() => parseWmbHeader(oversized)).toThrow(/length/i);
  });
});

describe("buildingsIndexUrl & buildingsTileUrl", () => {
  it("appends ?v= cache-buster when importedAtMs is finite", () => {
    const world = { importedAtMs: 1764840000000 };
    expect(buildingsIndexUrl(world)).toBe("/tiles/3d/index.json?v=1764840000000");
    expect(buildingsTileUrl(world, "80_64.wmb")).toBe("/tiles/3d/80_64.wmb?v=1764840000000");
    expect(buildingsTileUrl(world, "/80_64.wmb")).toBe("/tiles/3d/80_64.wmb?v=1764840000000");
  });

  it("omits ?v= when importedAtMs is missing or non-finite", () => {
    expect(buildingsIndexUrl({ importedAtMs: null })).toBe("/tiles/3d/index.json");
    expect(buildingsIndexUrl({ importedAtMs: Number.NaN })).toBe("/tiles/3d/index.json");
    expect(buildingsTileUrl({}, "80_64.wmb")).toBe("/tiles/3d/80_64.wmb");
  });
});

describe("parseBuildingsIndex", () => {
  it("parses valid index.json objects", () => {
    const index = parseBuildingsIndex({
      version: 1,
      tiles: [{ wx: 80, wy: 64, file: "80_64.wmb", triangles: 120, bytes: 7216 }],
    });
    expect(index.version).toBe(1);
    expect(index.tiles).toEqual([{ wx: 80, wy: 64, file: "80_64.wmb", triangles: 120, bytes: 7216 }]);
  });

  it("rejects malformed index payloads", () => {
    expect(() => parseBuildingsIndex(null)).toThrow(/object/i);
    expect(() => parseBuildingsIndex({ version: "1", tiles: [] })).toThrow(/version/i);
    expect(() => parseBuildingsIndex({ version: 1, tiles: "bad" })).toThrow(/tiles/i);
    expect(() =>
      parseBuildingsIndex({ version: 1, tiles: [{ wx: 80, wy: 64, file: "", triangles: 1, bytes: 16 }] }),
    ).toThrow(/invalid fields/i);
  });
});

describe("visibleBuildingTiles", () => {
  const tiles: BuildingsIndexEntry[] = [
    { wx: 79, wy: 63, file: "79_63.wmb", triangles: 10, bytes: 616 },
    { wx: 80, wy: 64, file: "80_64.wmb", triangles: 20, bytes: 1216 },
    { wx: 81, wy: 64, file: "81_64.wmb", triangles: 30, bytes: 1816 },
    { wx: 80, wy: 65, file: "80_65.wmb", triangles: 40, bytes: 2416 },
    { wx: 95, wy: 80, file: "95_80.wmb", triangles: 50, bytes: 3016 },
  ];

  it("filters tiles intersecting fractional viewport ADT bounds", () => {
    const visible = visibleBuildingTiles(tiles, 79.5, 64.2, 81.2, 65.1);
    expect(visible.map((t) => t.file)).toEqual(["80_64.wmb", "81_64.wmb", "80_65.wmb"]);
  });

  it("treats ADT cell bounds as half-open [wx, wx+1) so adjacent cells outside exact edges are excluded", () => {
    const visible = visibleBuildingTiles(tiles, 80, 64, 81, 65);
    expect(visible.map((t) => t.file)).toEqual(["80_64.wmb"]);
  });

  it("returns an empty array for empty or non-finite viewport bounds", () => {
    expect(visibleBuildingTiles(tiles, 81, 64, 80, 65)).toEqual([]);
    expect(visibleBuildingTiles(tiles, 80, 64, 80, 65)).toEqual([]);
    expect(visibleBuildingTiles(tiles, Number.NaN, 64, 82, 66)).toEqual([]);
  });
});
