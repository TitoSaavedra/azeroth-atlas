import { describe, expect, it } from "vitest";
import { FormatError } from "./format-error.js";
import { encodeIndexBuffer, encodeVertexBuffer } from "./meshopt.js";
import {
  WMB2_BATCH_BYTES,
  WMB2_FLAG_KTX2_TEXTURES,
  WMB2_FOLIAGE_FLAG,
  WMB2_HEADER_BYTES,
  WMB2_V3_EXT_HEADER_BYTES,
  WMB2_VERSION,
  WMB2_VERSION_V3,
  WMB2_VERTEX_BYTES,
  parseWmb2,
} from "./wmb2.js";

/** Synthetic vertex attributes for test tile construction. */
interface TestVertex {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly u: number;
  readonly v: number;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/**
 * Packs an array of {@link TestVertex} into interleaved 28-byte little-endian records.
 *
 * @param vertices - Source vertices.
 * @returns Packed byte buffer.
 */
function packVertices(vertices: readonly TestVertex[]): Uint8Array {
  const bytes = new Uint8Array(vertices.length * WMB2_VERTEX_BYTES);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < vertices.length; i += 1) {
    const v = vertices[i];
    if (v === undefined) {
      continue;
    }
    const at = i * WMB2_VERTEX_BYTES;
    view.setFloat32(at, v.x, true);
    view.setFloat32(at + 4, v.y, true);
    view.setFloat32(at + 8, v.z, true);
    view.setFloat32(at + 12, v.u, true);
    view.setFloat32(at + 16, v.v, true);
    view.setInt8(at + 20, v.nx);
    view.setInt8(at + 21, v.ny);
    view.setInt8(at + 22, v.nz);
    view.setInt8(at + 23, 0);
    view.setUint8(at + 24, v.r);
    view.setUint8(at + 25, v.g);
    view.setUint8(at + 26, v.b);
    view.setUint8(at + 27, 0);
  }
  return bytes;
}

/**
 * Builds a synthetic WMB2 version 2 tile buffer.
 *
 * @param vertices - Vertices to embed.
 * @param batches - Batch definitions (`rawFdid`, `firstVertex`, `vertexCount`).
 * @returns Encoded WMB2 v2 bytes.
 */
function buildWmb2V2(
  vertices: readonly TestVertex[],
  batches: readonly { readonly rawFdid: number; readonly firstVertex: number; readonly vertexCount: number }[],
): Uint8Array {
  const rawVerts = packVertices(vertices);
  const total = WMB2_HEADER_BYTES + batches.length * WMB2_BATCH_BYTES + rawVerts.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([0x57, 0x4d, 0x42, 0x32], 0);
  view.setUint32(4, WMB2_VERSION, true);
  view.setUint32(8, vertices.length, true);
  view.setUint32(12, batches.length, true);
  for (let i = 0; i < batches.length; i += 1) {
    const b = batches[i];
    if (b === undefined) {
      continue;
    }
    const at = WMB2_HEADER_BYTES + i * WMB2_BATCH_BYTES;
    view.setUint32(at, b.rawFdid >>> 0, true);
    view.setUint32(at + 4, b.firstVertex, true);
    view.setUint32(at + 8, b.vertexCount, true);
  }
  out.set(rawVerts, WMB2_HEADER_BYTES + batches.length * WMB2_BATCH_BYTES);
  return out;
}

/**
 * Builds a synthetic WMB2 version 3 tile buffer using meshopt v0/v1 encoding.
 *
 * @param vertices - Deduplicated vertices.
 * @param indices - Triangle indices.
 * @param batches - Batch definitions (`rawFdid`, `firstIndex`, `indexCount`).
 * @param flags - Extension header flags.
 * @returns Encoded WMB2 v3 bytes.
 */
function buildWmb2V3(
  vertices: readonly TestVertex[],
  indices: Uint32Array,
  batches: readonly { readonly rawFdid: number; readonly firstIndex: number; readonly indexCount: number }[],
  flags = WMB2_FLAG_KTX2_TEXTURES,
): Uint8Array {
  if (vertices.length === 0) {
    const empty = new Uint8Array(WMB2_HEADER_BYTES);
    const view = new DataView(empty.buffer);
    empty.set([0x57, 0x4d, 0x42, 0x32], 0);
    view.setUint32(4, WMB2_VERSION_V3, true);
    view.setUint32(8, 0, true);
    view.setUint32(12, 0, true);
    return empty;
  }
  const rawVerts = packVertices(vertices);
  const vertStream = encodeVertexBuffer(rawVerts, vertices.length, WMB2_VERTEX_BYTES);
  const idxStream = encodeIndexBuffer(indices, vertices.length);
  const batchOffset = WMB2_HEADER_BYTES + WMB2_V3_EXT_HEADER_BYTES;
  const streamsOffset = batchOffset + batches.length * WMB2_BATCH_BYTES;
  const out = new Uint8Array(streamsOffset + vertStream.byteLength + idxStream.byteLength);
  const view = new DataView(out.buffer);
  out.set([0x57, 0x4d, 0x42, 0x32], 0);
  view.setUint32(4, WMB2_VERSION_V3, true);
  view.setUint32(8, vertices.length, true);
  view.setUint32(12, batches.length, true);
  view.setUint32(16, indices.length, true);
  view.setUint32(20, vertStream.byteLength, true);
  view.setUint32(24, idxStream.byteLength, true);
  view.setUint32(28, flags, true);
  for (let i = 0; i < batches.length; i += 1) {
    const b = batches[i];
    if (b === undefined) {
      continue;
    }
    const at = batchOffset + i * WMB2_BATCH_BYTES;
    view.setUint32(at, b.rawFdid >>> 0, true);
    view.setUint32(at + 4, b.firstIndex, true);
    view.setUint32(at + 8, b.indexCount, true);
  }
  out.set(vertStream, streamsOffset);
  out.set(idxStream, streamsOffset + vertStream.byteLength);
  return out;
}

const SAMPLE_TRIANGLE: readonly TestVertex[] = [
  { x: 0.25, y: 0.5, z: 10, u: 0, v: 0, nx: 0, ny: 0, nz: 127, r: 200, g: 180, b: 160 },
  { x: 0.26, y: 0.5, z: 10, u: 1, v: 0, nx: 0, ny: 0, nz: 127, r: 210, g: 190, b: 170 },
  { x: 0.25, y: 0.51, z: 22, u: 0, v: 1, nx: 0, ny: 0, nz: 127, r: 220, g: 200, b: 180 },
];

describe("parseWmb2 v2", () => {
  it("decodes an empty v2 tile", () => {
    const mesh = parseWmb2(buildWmb2V2([], []));
    expect(mesh.version).toBe(2);
    expect(mesh.vertexCount).toBe(0);
    expect(mesh.batches).toEqual([]);
    expect(mesh.indices).toBeUndefined();
  });

  it("decodes a v2 tile with textured and foliage batches", () => {
    const verts = [...SAMPLE_TRIANGLE, ...SAMPLE_TRIANGLE];
    const buf = buildWmb2V2(verts, [
      { rawFdid: 12345, firstVertex: 0, vertexCount: 3 },
      { rawFdid: (WMB2_FOLIAGE_FLAG | 99) >>> 0, firstVertex: 3, vertexCount: 3 },
    ]);
    const mesh = parseWmb2(buf);
    expect(mesh.version).toBe(2);
    expect(mesh.vertexCount).toBe(6);
    expect(mesh.batches).toEqual([
      { textureFdid: 12345, foliage: false, firstVertex: 0, vertexCount: 3 },
      { textureFdid: 99, foliage: true, firstVertex: 3, vertexCount: 3 },
    ]);
    expect(mesh.positions[0]).toBeCloseTo(0.25);
    expect(mesh.positions[8]).toBeCloseTo(22);
    expect(mesh.normals[2]).toBeCloseTo(1);
    expect(mesh.colors[0]).toBe(200);
  });

  it("rejects bad magic, unsupported versions, truncation, and invalid v2 batches", () => {
    expect(() => parseWmb2(new Uint8Array(8))).toThrow(FormatError);

    const badMagic = buildWmb2V2([], []);
    badMagic[0] = 0x58;
    expect(() => parseWmb2(badMagic)).toThrow(FormatError);

    const badVer = buildWmb2V2([], []);
    new DataView(badVer.buffer).setUint32(4, 4, true);
    try {
      parseWmb2(badVer);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(FormatError);
      expect((err as FormatError).code).toBe("unsupported-version");
    }

    const v1 = buildWmb2V2([], []);
    new DataView(v1.buffer).setUint32(4, 1, true);
    expect(() => parseWmb2(v1)).toThrow(FormatError);

    const badLen = new Uint8Array(WMB2_HEADER_BYTES + 2);
    badLen.set(buildWmb2V2([], []));
    expect(() => parseWmb2(badLen)).toThrow(FormatError);

    const badBatchCount = buildWmb2V2(SAMPLE_TRIANGLE, [{ rawFdid: 1, firstVertex: 0, vertexCount: 2 }]);
    expect(() => parseWmb2(badBatchCount)).toThrow(FormatError);

    const oobBatch = buildWmb2V2(SAMPLE_TRIANGLE, [{ rawFdid: 1, firstVertex: 3, vertexCount: 3 }]);
    expect(() => parseWmb2(oobBatch)).toThrow(FormatError);
  });
});

describe("parseWmb2 v3", () => {
  it("decodes a 16-byte empty v3 tile", () => {
    const empty = buildWmb2V3([], new Uint32Array(0), []);
    expect(empty.byteLength).toBe(16);
    const mesh = parseWmb2(empty);
    expect(mesh.version).toBe(3);
    expect(mesh.vertexCount).toBe(0);
    expect(mesh.batches).toEqual([]);
    expect(mesh.indices?.length).toBe(0);
    expect(mesh.usesKtx2Textures).toBe(false);
  });

  it("decodes a v3 meshopt-compressed tile with shared vertices and foliage flags", () => {
    const quadVerts: TestVertex[] = [
      ...SAMPLE_TRIANGLE,
      { x: 0.26, y: 0.51, z: 22, u: 1, v: 1, nx: 0, ny: 0, nz: 127, r: 230, g: 210, b: 190 },
    ];
    const indices = new Uint32Array([0, 1, 2, 1, 3, 2]);
    const buf = buildWmb2V3(
      quadVerts,
      indices,
      [
        { rawFdid: 55555, firstIndex: 0, indexCount: 3 },
        { rawFdid: (WMB2_FOLIAGE_FLAG | 77777) >>> 0, firstIndex: 3, indexCount: 3 },
      ],
      WMB2_FLAG_KTX2_TEXTURES,
    );

    const mesh = parseWmb2(buf);
    expect(mesh.version).toBe(3);
    expect(mesh.vertexCount).toBe(4);
    expect(mesh.usesKtx2Textures).toBe(true);
    expect(mesh.indices?.length).toBe(6);
    expect(mesh.batches).toEqual([
      { textureFdid: 55555, foliage: false, firstVertex: 0, vertexCount: 3, firstIndex: 0, indexCount: 3 },
      { textureFdid: 77777, foliage: true, firstVertex: 3, vertexCount: 3, firstIndex: 3, indexCount: 3 },
    ]);
    expect(mesh.positions[0]).toBeCloseTo(0.25);
    expect(mesh.positions[11]).toBeCloseTo(22);
    expect(mesh.uvs[6]).toBeCloseTo(1);
    expect(mesh.uvs[7]).toBeCloseTo(1);
    expect(mesh.colors[9]).toBe(230);
  });

  it("rejects malformed v3 headers, reserved flags, bad batches, and truncated streams", () => {
    // Empty v3 with extra bytes
    const badEmpty = new Uint8Array(20);
    badEmpty.set(buildWmb2V3([], new Uint32Array(0), []));
    expect(() => parseWmb2(badEmpty)).toThrow(FormatError);

    // Non-empty v3 truncated before extension header
    const truncExt = new Uint8Array(20);
    truncExt.set([0x57, 0x4d, 0x42, 0x32], 0);
    new DataView(truncExt.buffer).setUint32(4, 3, true);
    new DataView(truncExt.buffer).setUint32(8, 3, true);
    expect(() => parseWmb2(truncExt)).toThrow(FormatError);

    // Reserved flag bit set
    const badFlags = buildWmb2V3(
      SAMPLE_TRIANGLE,
      new Uint32Array([0, 1, 2]),
      [{ rawFdid: 0, firstIndex: 0, indexCount: 3 }],
      0x2,
    );
    expect(() => parseWmb2(badFlags)).toThrow(FormatError);

    // Non-multiple-of-3 indexCount in header
    const valid = buildWmb2V3(
      SAMPLE_TRIANGLE,
      new Uint32Array([0, 1, 2]),
      [{ rawFdid: 0, firstIndex: 0, indexCount: 3 }],
      0,
    );
    const badIndexCount = new Uint8Array(valid);
    new DataView(badIndexCount.buffer).setUint32(16, 4, true);
    expect(() => parseWmb2(badIndexCount)).toThrow(FormatError);

    // Truncated stream
    expect(() => parseWmb2(valid.subarray(0, valid.byteLength - 1))).toThrow(FormatError);

    // Extra trailing byte
    const extra = new Uint8Array(valid.byteLength + 1);
    extra.set(valid);
    expect(() => parseWmb2(extra)).toThrow(FormatError);

    // Batch firstIndex not multiple of 3
    const badFirst = buildWmb2V3(
      SAMPLE_TRIANGLE,
      new Uint32Array([0, 1, 2]),
      [{ rawFdid: 0, firstIndex: 1, indexCount: 3 }],
      0,
    );
    expect(() => parseWmb2(badFirst)).toThrow(FormatError);

    // Batch indexCount 0
    const zeroBatch = buildWmb2V3(
      SAMPLE_TRIANGLE,
      new Uint32Array([0, 1, 2]),
      [{ rawFdid: 0, firstIndex: 0, indexCount: 0 }],
      0,
    );
    expect(() => parseWmb2(zeroBatch)).toThrow(FormatError);

    // Batch exceeds indexCount
    const oobBatch = buildWmb2V3(
      SAMPLE_TRIANGLE,
      new Uint32Array([0, 1, 2]),
      [{ rawFdid: 0, firstIndex: 3, indexCount: 3 }],
      0,
    );
    expect(() => parseWmb2(oobBatch)).toThrow(FormatError);
  });

  it("decodes the cross-language Rust importer golden WMB2 v3 fixture byte-for-byte", () => {
    const hex =
      "574d423203000000030000000100000003000000990000001200000001000000" +
      "40e201000000000003000000a000000204300000000000000000000200400000" +
      "00000000000000030000df000000000000000000000000000000000300ffff00" +
      "00000000000000000000000003007e7d00000000000000000000000000000003" +
      "0000ff000000000000000000000000000300007e000000000000000000000000" +
      "0000000000000000000000003f0000003f00002041000000000000000000007f" +
      "00c8966400e1f0007687566778a9866589689801690000";
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    expect(bytes.byteLength).toBe(215);

    const mesh = parseWmb2(bytes);
    expect(mesh.version).toBe(3);
    expect(mesh.vertexCount).toBe(3);
    expect(mesh.usesKtx2Textures).toBe(true);
    expect(Array.from(mesh.indices ?? [])).toEqual([0, 1, 2]);
    expect(mesh.batches).toEqual([
      {
        textureFdid: 123456,
        foliage: false,
        firstVertex: 0,
        vertexCount: 3,
        firstIndex: 0,
        indexCount: 3,
      },
    ]);

    // v0: pos=[0.5, 0.5, 10.0], uv=[0.0, 0.0], normal=[0, 0, 127], color=[200, 150, 100]
    expect(mesh.positions[0]).toBeCloseTo(0.5);
    expect(mesh.positions[1]).toBeCloseTo(0.5);
    expect(mesh.positions[2]).toBeCloseTo(10.0);
    expect(mesh.uvs[0]).toBeCloseTo(0.0);
    expect(mesh.uvs[1]).toBeCloseTo(0.0);
    expect(mesh.normals[0]).toBeCloseTo(0.0);
    expect(mesh.normals[1]).toBeCloseTo(0.0);
    expect(mesh.normals[2]).toBeCloseTo(1.0);
    expect([mesh.colors[0], mesh.colors[1], mesh.colors[2]]).toEqual([200, 150, 100]);

    // v1: pos=[0.5078125, 0.5, 10.0], uv=[1.0, 0.0], normal=[0, 0, 127], color=[200, 150, 100]
    expect(mesh.positions[3]).toBeCloseTo(0.5078125);
    expect(mesh.positions[4]).toBeCloseTo(0.5);
    expect(mesh.positions[5]).toBeCloseTo(10.0);
    expect(mesh.uvs[2]).toBeCloseTo(1.0);
    expect(mesh.uvs[3]).toBeCloseTo(0.0);
    expect([mesh.colors[3], mesh.colors[4], mesh.colors[5]]).toEqual([200, 150, 100]);

    // v2: pos=[0.5, 0.5078125, 22.0], uv=[0.0, 1.0], normal=[0, 0, 127], color=[200, 150, 100]
    expect(mesh.positions[6]).toBeCloseTo(0.5);
    expect(mesh.positions[7]).toBeCloseTo(0.5078125);
    expect(mesh.positions[8]).toBeCloseTo(22.0);
    expect(mesh.uvs[4]).toBeCloseTo(0.0);
    expect(mesh.uvs[5]).toBeCloseTo(1.0);
    expect([mesh.colors[6], mesh.colors[7], mesh.colors[8]]).toEqual([200, 150, 100]);
  });
});
