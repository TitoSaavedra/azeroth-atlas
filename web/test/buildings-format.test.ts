import { describe, expect, it } from "vitest";
import {
  BUILDINGS_LOD0_MAX_ZOOM,
  BUILDINGS_MIN_ZOOM,
  buildingsIndexUrl,
  buildingsTileUrl,
  buildingTextureUrl,
  parseBuildingsIndex,
  parseWmbHeader,
  popNearestBuildingTile,
  selectNearestBuildingTiles,
  visibleBuildingTiles,
  WMB_BATCH_BYTES,
  WMB_BATCH_FLAG_FOLIAGE,
  WMB_HEADER_BYTES,
  WMB_MAGIC,
  WMB_TEXTURE_FDID_MASK,
  WMB_VERTEX_STRIDE,
  WMB_VERSION,
  type BuildingsIndexEntry,
  type WmbBatch,
} from "../src/map/buildings-format";

interface WmbBatchInput {
  readonly textureFdid: number;
  readonly isFoliage?: boolean;
  readonly firstVertex: number;
  readonly vertexCount: number;
}

function buildWmbBuffer(
  vertexCount: number,
  batches: readonly WmbBatchInput[] = vertexCount > 0 ? [{ textureFdid: 12345, firstVertex: 0, vertexCount }] : [],
  magic = WMB_MAGIC,
  version = WMB_VERSION,
): ArrayBuffer {
  const batchTableBytes = batches.length * WMB_BATCH_BYTES;
  const vertexOffset = WMB_HEADER_BYTES + batchTableBytes;
  const buffer = new ArrayBuffer(vertexOffset + vertexCount * WMB_VERTEX_STRIDE);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < 4; i += 1) {
    bytes[i] = magic.charCodeAt(i) & 0xff;
  }
  const view = new DataView(buffer);
  view.setUint32(4, version, true);
  view.setUint32(8, vertexCount, true);
  view.setUint32(12, batches.length, true);

  for (const [i, batch] of batches.entries()) {
    const offset = WMB_HEADER_BYTES + i * WMB_BATCH_BYTES;
    const rawTextureFdid = batch.isFoliage
      ? ((batch.textureFdid & WMB_TEXTURE_FDID_MASK) | WMB_BATCH_FLAG_FOLIAGE) >>> 0
      : batch.textureFdid >>> 0;
    view.setUint32(offset, rawTextureFdid, true);
    view.setUint32(offset + 4, batch.firstVertex, true);
    view.setUint32(offset + 8, batch.vertexCount, true);
  }

  for (let i = 0; i < vertexCount; i += 1) {
    const offset = vertexOffset + i * WMB_VERTEX_STRIDE;
    view.setFloat32(offset, 0.5 + i * 0.01, true);
    view.setFloat32(offset + 4, 0.25 + i * 0.01, true);
    view.setFloat32(offset + 8, 120.5 + i, true);
    view.setFloat32(offset + 12, 0.25 + i * 0.5, true);
    view.setFloat32(offset + 16, 0.75 + i * 0.5, true);
    view.setInt8(offset + 20, 0);
    view.setInt8(offset + 21, 0);
    view.setInt8(offset + 22, 127);
    view.setInt8(offset + 23, 0);
    bytes[offset + 24] = 200;
    bytes[offset + 25] = 180;
    bytes[offset + 26] = 160;
    bytes[offset + 27] = 255;
  }
  return buffer;
}

describe("buildings-format constants", () => {
  it("matches the WMB2 binary specification", () => {
    expect(WMB_MAGIC).toBe("WMB2");
    expect(WMB_VERSION).toBe(2);
    expect(WMB_HEADER_BYTES).toBe(16);
    expect(WMB_BATCH_BYTES).toBe(12);
    expect(WMB_VERTEX_STRIDE).toBe(28);
    expect(WMB_BATCH_FLAG_FOLIAGE).toBe(0x80000000);
    expect(WMB_TEXTURE_FDID_MASK).toBe(0x7fffffff);
    expect(BUILDINGS_MIN_ZOOM).toBe(2.0);
  });
});

describe("parseWmbHeader", () => {
  it("parses a valid multi-batch WMB2 buffer with interleaved 28-byte vertex payload", () => {
    const batches: WmbBatch[] = [
      { textureFdid: 100201, isFoliage: false, firstVertex: 0, vertexCount: 3 },
      { textureFdid: 0, isFoliage: false, firstVertex: 3, vertexCount: 3 },
    ];
    const buffer = buildWmbBuffer(6, batches);
    const parsed = parseWmbHeader(buffer);

    expect(parsed.version).toBe(2);
    expect(parsed.vertexCount).toBe(6);
    expect(parsed.batches).toEqual(batches);
    expect(parsed.vertexData.byteLength).toBe(6 * 28);

    const payloadView = new DataView(
      parsed.vertexData.buffer,
      parsed.vertexData.byteOffset,
      parsed.vertexData.byteLength,
    );
    expect(payloadView.getFloat32(0, true)).toBeCloseTo(0.5, 6);
    expect(payloadView.getFloat32(8, true)).toBeCloseTo(120.5, 6);
    expect(payloadView.getFloat32(12, true)).toBeCloseTo(0.25, 6);
    expect(payloadView.getFloat32(16, true)).toBeCloseTo(0.75, 6);
    expect(payloadView.getInt8(22)).toBe(127);
    expect(parsed.vertexData[24]).toBe(200);
    expect(parsed.vertexData[25]).toBe(180);
    expect(parsed.vertexData[26]).toBe(160);
  });

  it("extracts WMB_BATCH_FLAG_FOLIAGE and masks textureFdid for foliage batches while keeping normal batches backward-compatible", () => {
    const buffer = buildWmbBuffer(9, [
      { textureFdid: 100201, isFoliage: false, firstVertex: 0, vertexCount: 3 },
      { textureFdid: 456789, isFoliage: true, firstVertex: 3, vertexCount: 3 },
      { textureFdid: 0, isFoliage: true, firstVertex: 6, vertexCount: 3 },
    ]);
    const parsed = parseWmbHeader(buffer);

    expect(parsed.batches).toEqual([
      { textureFdid: 100201, isFoliage: false, firstVertex: 0, vertexCount: 3 },
      { textureFdid: 456789, isFoliage: true, firstVertex: 3, vertexCount: 3 },
      { textureFdid: 0, isFoliage: true, firstVertex: 6, vertexCount: 3 },
    ]);
  });

  it("parses an empty 0-vertex WMB2 buffer", () => {
    const parsed = parseWmbHeader(buildWmbBuffer(0, []));
    expect(parsed.vertexCount).toBe(0);
    expect(parsed.batches).toEqual([]);
    expect(parsed.vertexData.byteLength).toBe(0);
  });

  it("throws on buffers shorter than the 16-byte header", () => {
    expect(() => parseWmbHeader(new ArrayBuffer(12))).toThrow(/too short/i);
  });

  it("throws on invalid magic bytes", () => {
    const buffer = buildWmbBuffer(1, [{ textureFdid: 10, firstVertex: 0, vertexCount: 1 }], "WMB1");
    expect(() => parseWmbHeader(buffer)).toThrow(/magic/i);
  });

  it("throws on unsupported WMB version", () => {
    const buffer = buildWmbBuffer(1, [{ textureFdid: 10, firstVertex: 0, vertexCount: 1 }], WMB_MAGIC, 1);
    expect(() => parseWmbHeader(buffer)).toThrow(/version/i);
  });

  it("throws when a batch vertex range exceeds vertexCount", () => {
    const overflowCount = buildWmbBuffer(3, [{ textureFdid: 42, firstVertex: 2, vertexCount: 2 }]);
    expect(() => parseWmbHeader(overflowCount)).toThrow(/out of bounds/i);

    const overflowFirst = buildWmbBuffer(3, [{ textureFdid: 42, firstVertex: 4, vertexCount: 0 }]);
    expect(() => parseWmbHeader(overflowFirst)).toThrow(/out of bounds/i);
  });

  it("throws on truncated batch table, truncated payload, or oversized buffer", () => {
    const valid = buildWmbBuffer(2, [
      { textureFdid: 1, firstVertex: 0, vertexCount: 1 },
      { textureFdid: 2, firstVertex: 1, vertexCount: 1 },
    ]);
    const truncatedBatchTable = valid.slice(0, WMB_HEADER_BYTES + WMB_BATCH_BYTES + 4);
    expect(() => parseWmbHeader(truncatedBatchTable)).toThrow(/length/i);

    const truncatedPayload = valid.slice(0, valid.byteLength - 4);
    expect(() => parseWmbHeader(truncatedPayload)).toThrow(/length/i);

    const oversized = new ArrayBuffer(valid.byteLength + 4);
    new Uint8Array(oversized).set(new Uint8Array(valid));
    expect(() => parseWmbHeader(oversized)).toThrow(/length/i);
  });
});

describe("buildingsIndexUrl, buildingsTileUrl & buildingTextureUrl", () => {
  it("appends ?v= cache-buster when importedAtMs is finite", () => {
    const world = { importedAtMs: 1764840000000 };
    expect(buildingsIndexUrl(world)).toBe("/tiles/3d/index.json?v=1764840000000");
    expect(buildingsTileUrl(world, "80_64.wmb")).toBe("/tiles/3d/80_64.wmb?v=1764840000000");
    expect(buildingsTileUrl(world, "/80_64.wmb")).toBe("/tiles/3d/80_64.wmb?v=1764840000000");
    expect(buildingTextureUrl(world, 189456)).toBe("/tiles/3d/tex/189456.webp?v=1764840000000");
  });

  it("omits ?v= when importedAtMs is missing or non-finite", () => {
    expect(buildingsIndexUrl({ importedAtMs: null })).toBe("/tiles/3d/index.json");
    expect(buildingsIndexUrl({ importedAtMs: Number.NaN })).toBe("/tiles/3d/index.json");
    expect(buildingsTileUrl({}, "80_64.wmb")).toBe("/tiles/3d/80_64.wmb");
    expect(buildingTextureUrl({ importedAtMs: null }, 189456)).toBe("/tiles/3d/tex/189456.webp");
    expect(buildingTextureUrl({}, 189456)).toBe("/tiles/3d/tex/189456.webp");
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

describe("selectNearestBuildingTiles", () => {
  const tiles: BuildingsIndexEntry[] = [
    { wx: 85, wy: 64, file: "85_64.wmb", triangles: 10, bytes: 616 },
    { wx: 80, wy: 64, file: "80_64.wmb", triangles: 20, bytes: 1216 },
    { wx: 81, wy: 64, file: "81_64.wmb", triangles: 30, bytes: 1816 },
    { wx: 82, wy: 66, file: "82_66.wmb", triangles: 40, bytes: 2416 },
    { wx: 79, wy: 64, file: "79_64.wmb", triangles: 50, bytes: 3016 },
  ];

  it("sorts tiles by squared distance from cell center (wx+0.5, wy+0.5) to viewport center and caps to maxTiles", () => {
    // Center at (80.6, 64.5):
    // 80_64 -> (80.5, 64.5) d2 = 0.01
    // 81_64 -> (81.5, 64.5) d2 = 0.81
    // 79_64 -> (79.5, 64.5) d2 = 1.21
    // 82_66 -> (82.5, 66.5) d2 = 1.9^2 + 2.0^2 = 7.61
    // 85_64 -> (85.5, 64.5) d2 = 4.9^2 = 24.01
    const selected = selectNearestBuildingTiles(tiles, 80.6, 64.5, 3);
    expect(selected.map((t) => t.file)).toEqual(["80_64.wmb", "81_64.wmb", "79_64.wmb"]);
  });

  it("returns an empty array for non-positive caps or non-finite centers without mutating input", () => {
    const copy = [...tiles];
    expect(selectNearestBuildingTiles(tiles, 80.5, 64.5, 0)).toEqual([]);
    expect(selectNearestBuildingTiles(tiles, 80.5, 64.5, -2)).toEqual([]);
    expect(selectNearestBuildingTiles(tiles, Number.NaN, 64.5, 3)).toEqual([]);
    expect(selectNearestBuildingTiles(tiles, 80.5, 64.5, Number.NaN)).toEqual([]);
    expect(tiles).toEqual(copy);
  });
});

describe("popNearestBuildingTile", () => {
  it("pops tiles in nearest-first order relative to the given center", () => {
    const queue: BuildingsIndexEntry[] = [
      { wx: 85, wy: 64, file: "85_64.wmb", triangles: 10, bytes: 616 },
      { wx: 80, wy: 64, file: "80_64.wmb", triangles: 20, bytes: 1216 },
      { wx: 81, wy: 64, file: "81_64.wmb", triangles: 30, bytes: 1816 },
    ];
    const order: string[] = [];
    while (queue.length > 0) {
      const next = popNearestBuildingTile(queue, 80.6, 64.5);
      if (next !== undefined) {
        order.push(next.file);
      }
    }
    expect(order).toEqual(["80_64.wmb", "81_64.wmb", "85_64.wmb"]);
    expect(popNearestBuildingTile(queue, 80.6, 64.5)).toBeUndefined();
  });
});
