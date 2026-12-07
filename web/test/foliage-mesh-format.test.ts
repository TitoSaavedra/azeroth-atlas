import { describe, expect, it } from "vitest";
import {
  parseWmesh,
  WMSH_FLAG_ATLAS_CELL_UV,
  WMSH_FLAG_INDEX_U32,
  WMSH_HEADER_SIZE,
  WMSH_MAGIC,
  WMSH_VERSION,
  WMSH_VERTEX_SIZE,
} from "../src/map/foliage-mesh-format";

function buildWmeshBuffer(options: {
  vertexCount?: number;
  indices?: number[];
  useU32?: boolean;
  atlasGrid?: number;
  halfExtent?: number;
  centerZ?: number;
  height?: number;
}): ArrayBuffer {
  const vertexCount = options.vertexCount ?? 3;
  const indices = options.indices ?? [0, 1, 2];
  const useU32 = options.useU32 ?? vertexCount > 0xffff;
  const atlasGrid = options.atlasGrid ?? 1;
  const flags = (useU32 ? WMSH_FLAG_INDEX_U32 : 0) | (atlasGrid >= 2 ? WMSH_FLAG_ATLAS_CELL_UV : 0);
  const indexStride = useU32 ? 4 : 2;
  const totalBytes = WMSH_HEADER_SIZE + vertexCount * WMSH_VERTEX_SIZE + indices.length * indexStride;
  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);

  for (let i = 0; i < 4; i += 1) {
    view.setUint8(i, WMSH_MAGIC.charCodeAt(i));
  }
  view.setUint16(4, WMSH_VERSION, true);
  view.setUint16(6, flags, true);
  view.setUint32(8, vertexCount, true);
  view.setUint32(12, indices.length, true);
  view.setFloat32(16, options.halfExtent ?? 4.5, true);
  view.setFloat32(20, options.centerZ ?? 3.0, true);
  view.setFloat32(24, options.height ?? 6.0, true);
  view.setUint32(28, atlasGrid >= 2 ? atlasGrid : 0, true);

  for (let v = 0; v < vertexCount; v += 1) {
    const off = WMSH_HEADER_SIZE + v * WMSH_VERTEX_SIZE;
    view.setFloat32(off, v, true);
    view.setFloat32(off + 4, v * 0.5, true);
    view.setFloat32(off + 8, v * 2.0, true);
    view.setFloat32(off + 12, 0.25, true);
    view.setFloat32(off + 16, 0.75, true);
    view.setInt8(off + 20, 0);
    view.setInt8(off + 21, 0);
    view.setInt8(off + 22, 127);
    view.setUint8(off + 23, 255);
    view.setUint8(off + 24, 255);
    view.setUint8(off + 25, 255);
    view.setUint8(off + 26, 255);
    view.setUint8(off + 27, 255);
  }

  const indexOffset = WMSH_HEADER_SIZE + vertexCount * WMSH_VERTEX_SIZE;
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    if (useU32) {
      view.setUint32(indexOffset + i * 4, idx, true);
    } else {
      view.setUint16(indexOffset + i * 2, idx, true);
    }
  }
  return buffer;
}

describe("parseWmesh", () => {
  it("decodes a uint16 WMSH v1 payload", () => {
    const buffer = buildWmeshBuffer({
      vertexCount: 4,
      indices: [0, 1, 2, 1, 3, 2],
      halfExtent: 5.5,
      centerZ: 3.25,
      height: 6.5,
    });
    const parsed = parseWmesh(buffer);
    expect(parsed.vertexCount).toBe(4);
    expect(parsed.indexCount).toBe(6);
    expect(parsed.indexIsU32).toBe(false);
    expect(parsed.atlasGrid).toBe(1);
    expect(parsed.halfExtentYards).toBeCloseTo(5.5);
    expect(parsed.centerZYards).toBeCloseTo(3.25);
    expect(parsed.heightYards).toBeCloseTo(6.5);
    expect(parsed.vertices.byteLength).toBe(4 * WMSH_VERTEX_SIZE);
    expect(parsed.indices).toBeInstanceOf(Uint16Array);
    expect(Array.from(parsed.indices)).toEqual([0, 1, 2, 1, 3, 2]);
  });

  it("decodes a uint32 WMSH v1 payload", () => {
    const vertexCount = 65540;
    const buffer = buildWmeshBuffer({
      vertexCount,
      indices: [0, 100, 65539],
      useU32: true,
    });
    const parsed = parseWmesh(buffer);
    expect(parsed.indexIsU32).toBe(true);
    expect(parsed.vertexCount).toBe(vertexCount);
    expect(parsed.indices).toBeInstanceOf(Uint32Array);
    expect(Array.from(parsed.indices)).toEqual([0, 100, 65539]);
  });

  it("decodes WMSH_FLAG_ATLAS_CELL_UV with atlasGrid 2..4 and rejects invalid grid values", () => {
    const buffer = buildWmeshBuffer({ atlasGrid: 3 });
    const parsed = parseWmesh(buffer);
    expect(parsed.atlasGrid).toBe(3);

    const invalidGrid = buffer.slice(0);
    new DataView(invalidGrid).setUint32(28, 1, true);
    expect(() => parseWmesh(invalidGrid)).toThrow(/atlasGrid/);
  });

  it("rejects invalid magic, version, byte length, and out-of-range indices", () => {
    const base = buildWmeshBuffer({ vertexCount: 3, indices: [0, 1, 2] });

    expect(() => parseWmesh(base.slice(0, 16))).toThrow(/at least/);

    const badMagic = base.slice(0);
    new DataView(badMagic).setUint8(0, 0x58);
    expect(() => parseWmesh(badMagic)).toThrow(/magic/);

    const badVersion = base.slice(0);
    new DataView(badVersion).setUint16(4, 2, true);
    expect(() => parseWmesh(badVersion)).toThrow(/version/);

    expect(() => parseWmesh(base.slice(0, base.byteLength - 2))).toThrow(/length/);

    const badIndex = buildWmeshBuffer({ vertexCount: 3, indices: [0, 1, 9] });
    expect(() => parseWmesh(badIndex)).toThrow(/exceeds/);
  });
});
