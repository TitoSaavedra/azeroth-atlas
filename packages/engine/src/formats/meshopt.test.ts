import { describe, expect, it } from "vitest";
import { FormatError } from "./format-error.js";
import {
  MESHOPT_INDEX_HEADER,
  MESHOPT_INDEX_VERSION,
  MESHOPT_VERTEX_HEADER,
  MESHOPT_VERTEX_VERSION,
  decodeIndexBuffer,
  decodeVertexBuffer,
  encodeIndexBuffer,
  encodeVertexBuffer,
  getVertexBlockSize,
} from "./meshopt.js";

/**
 * Checks that two triangle index buffers represent the same sequence of triangles,
 * accounting for cyclic vertex rotation within each triangle (which preserves winding).
 *
 * @param actual - Decoded triangle indices.
 * @param expected - Original triangle indices.
 */
function expectTrianglesEquivalent(actual: Uint32Array, expected: Uint32Array): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i += 3) {
    const ea = expected[i];
    const eb = expected[i + 1];
    const ec = expected[i + 2];
    const aa = actual[i];
    const ab = actual[i + 1];
    const ac = actual[i + 2];
    const same =
      (aa === ea && ab === eb && ac === ec) ||
      (aa === eb && ab === ec && ac === ea) ||
      (aa === ec && ab === ea && ac === eb);
    expect(
      same,
      `triangle ${String(i / 3)}: got [${String(aa)},${String(ab)},${String(ac)}], expected [${String(ea)},${String(eb)},${String(ec)}]`,
    ).toBe(true);
  }
}

describe("meshopt vertex buffer codec v0", () => {
  it("computes standard block sizes for valid vertex strides", () => {
    expect(getVertexBlockSize(4)).toBe(256);
    expect(getVertexBlockSize(28)).toBe(256);
    expect(getVertexBlockSize(64)).toBe(128);
    expect(getVertexBlockSize(256)).toBe(32);
  });

  it("rejects invalid vertex strides", () => {
    expect(() => getVertexBlockSize(0)).toThrow(FormatError);
    expect(() => getVertexBlockSize(3)).toThrow(FormatError);
    expect(() => getVertexBlockSize(260)).toThrow(FormatError);
    expect(() => getVertexBlockSize(10)).toThrow(FormatError);
  });

  it("round-trips empty vertex buffers", () => {
    const encoded = encodeVertexBuffer(new Uint8Array(0), 0, 28);
    expect(encoded[0]).toBe(MESHOPT_VERTEX_HEADER | MESHOPT_VERTEX_VERSION);
    expect(encoded.byteLength).toBe(29);
    const decoded = decodeVertexBuffer(encoded, 0, 28);
    expect(decoded.byteLength).toBe(0);
  });

  it("round-trips 28-byte WMB2 vertices across all bit-width groups (0, 2, 4, 8 bits)", () => {
    // 300 vertices > 256 block size, exercising multi-block encoding and all four bitslog2 modes.
    const count = 300;
    const stride = 28;
    const raw = new Uint8Array(count * stride);
    for (let i = 0; i < count; i += 1) {
      const base = i * stride;
      // Channel 0..3: constant zeros -> bitslog2 = 0
      raw[base + 0] = 0;
      raw[base + 1] = 0;
      raw[base + 2] = 0;
      raw[base + 3] = 0;
      // Channel 4..7: +1 per vertex -> delta=1 -> zigzag=2 <= 3 -> bitslog2 = 1
      raw[base + 4] = i & 0xff;
      raw[base + 5] = (i * 1) & 0xff;
      raw[base + 6] = -i & 0xff;
      raw[base + 7] = 0;
      // Channel 8..11: +4 per vertex -> delta=4 -> zigzag=8 <= 15 -> bitslog2 = 2
      raw[base + 8] = (i * 4) & 0xff;
      raw[base + 9] = (-i * 4) & 0xff;
      raw[base + 10] = (i * 3) & 0xff;
      raw[base + 11] = (i * 5) & 0xff;
      // Channel 12..27: high-entropy bytes -> bitslog2 = 3
      for (let k = 12; k < stride; k += 1) {
        raw[base + k] = (i * 73 + k * 37 + ((i * k) & 0xff)) & 0xff;
      }
    }

    const encoded = encodeVertexBuffer(raw, count, stride);
    expect(encoded[0]).toBe(0xa0);
    expect(encoded.byteLength).toBeLessThan(raw.byteLength);

    const decoded = decodeVertexBuffer(encoded, count, stride);
    expect(decoded).toEqual(raw);
  });

  it("is deterministic for identical inputs", () => {
    const raw = new Uint8Array(3 * 28);
    for (let i = 0; i < raw.length; i += 1) {
      raw[i] = (i * 17 + 5) & 0xff;
    }
    const a = encodeVertexBuffer(raw, 3, 28);
    const b = encodeVertexBuffer(raw, 3, 28);
    expect(a).toEqual(b);
  });

  it("rejects malformed, truncated, or unsupported vertex streams", () => {
    const raw = new Uint8Array(2 * 28);
    const encoded = encodeVertexBuffer(raw, 2, 28);

    expect(() => encodeVertexBuffer(raw, -1, 28)).toThrow(FormatError);
    expect(() => encodeVertexBuffer(new Uint8Array(10), 2, 28)).toThrow(FormatError);
    expect(() => decodeVertexBuffer(encoded, -1, 28)).toThrow(FormatError);
    expect(() => decodeVertexBuffer(new Uint8Array(10), 2, 28)).toThrow(FormatError);

    const badMagic = new Uint8Array(encoded);
    badMagic[0] = 0xb0;
    expect(() => decodeVertexBuffer(badMagic, 2, 28)).toThrow(FormatError);

    const badVersion = new Uint8Array(encoded);
    badVersion[0] = 0xa1;
    expect(() => decodeVertexBuffer(badVersion, 2, 28)).toThrow(FormatError);

    const trailing = new Uint8Array(encoded.byteLength + 1);
    trailing.set(encoded);
    expect(() => decodeVertexBuffer(trailing, 2, 28)).toThrow(FormatError);

    // Truncate inside 2-bit / 4-bit / 8-bit group payloads
    const dense = new Uint8Array(16 * 4);
    for (let i = 0; i < dense.length; i += 1) {
      dense[i] = (i * 41) & 0xff;
    }
    const denseEnc = encodeVertexBuffer(dense, 16, 4);
    expect(() => decodeVertexBuffer(denseEnc.subarray(0, denseEnc.byteLength - 2), 16, 4)).toThrow(FormatError);
  });
});

describe("meshopt index buffer codec v1", () => {
  it("round-trips empty index buffers", () => {
    const encoded = encodeIndexBuffer(new Uint32Array(0), 0);
    expect(encoded[0]).toBe(MESHOPT_INDEX_HEADER | MESHOPT_INDEX_VERSION);
    expect(encoded.byteLength).toBe(17);
    const decoded = decodeIndexBuffer(encoded, 0);
    expect(decoded.length).toBe(0);
  });

  it("round-trips a single triangle and a connected grid mesh", () => {
    const single = new Uint32Array([0, 1, 2]);
    const encSingle = encodeIndexBuffer(single, 3);
    expect(encSingle[0]).toBe(0xe1);
    expectTrianglesEquivalent(decodeIndexBuffer(encSingle, 3), single);

    // 8 x 8 quad grid (128 triangles) exercises edge FIFO, vertex FIFO, and sequential next paths.
    const cols = 8;
    const rows = 8;
    const indices: number[] = [];
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        const tl = y * (cols + 1) + x;
        const tr = tl + 1;
        const bl = tl + (cols + 1);
        const br = bl + 1;
        indices.push(tl, bl, tr, tr, bl, br);
      }
    }
    const grid = new Uint32Array(indices);
    const encGrid = encodeIndexBuffer(grid, (cols + 1) * (rows + 1));
    expect(encGrid.byteLength).toBeLessThan(grid.byteLength);
    expectTrianglesEquivalent(decodeIndexBuffer(encGrid, grid.length), grid);
  });

  it("round-trips non-local jumps, negative deltas, last+/-1, and escape codes", () => {
    // Disconnected triangles with large jumps, backward jumps, and reused edges with last+1 / last-1.
    const indices = new Uint32Array([
      500, 1000, 200, 1000, 500, 201, 500, 201, 200, 201, 500, 199, 0, 1, 2, 10, 0, 1, 70000, 12, 70001, 70001, 70000,
      70002, 70000, 70002, 70001, 400, 3, 4,
    ]);
    const encoded = encodeIndexBuffer(indices, 80000);
    const decoded = decodeIndexBuffer(encoded, indices.length);
    expectTrianglesEquivalent(decoded, indices);
  });

  it("supports explicit 0xfe/0xff reset (codeaux === 0) streams", () => {
    // Construct a 2-triangle stream where triangle 1 is [0,1,2] (0xf0) and triangle 2 uses 0xfe + codeaux 0x00 to reset next=0 -> [0,1,2].
    const buf = new Uint8Array(1 + 2 + 1 + 16);
    buf[0] = 0xe1;
    buf[1] = 0xf0;
    buf[2] = 0xfe;
    buf[3] = 0x00;
    // codeauxTable[0] = 0x00 at offset 4
    const decoded = decodeIndexBuffer(buf, 6);
    expect(Array.from(decoded)).toEqual([0, 1, 2, 0, 1, 2]);
  });

  it("rejects invalid index counts, bad headers, truncation, and trailing bytes", () => {
    expect(() => encodeIndexBuffer(new Uint32Array([0, 1]), 3)).toThrow(FormatError);
    expect(() => encodeIndexBuffer(new Uint32Array([0, 1, 2]), -1)).toThrow(FormatError);
    expect(() => encodeIndexBuffer(new Uint32Array([0, 1, 5]), 3)).toThrow(FormatError);
    expect(() => decodeIndexBuffer(new Uint8Array(20), 2)).toThrow(FormatError);
    expect(() => decodeIndexBuffer(new Uint8Array(5), 3)).toThrow(FormatError);

    const valid = encodeIndexBuffer(new Uint32Array([0, 1, 2]), 3);
    const badMagic = new Uint8Array(valid);
    badMagic[0] = 0xd1;
    expect(() => decodeIndexBuffer(badMagic, 3)).toThrow(FormatError);

    const badVer = new Uint8Array(valid);
    badVer[0] = 0xe0;
    expect(() => decodeIndexBuffer(badVer, 3)).toThrow(FormatError);

    const trailing = new Uint8Array(valid.byteLength + 1);
    trailing.set(valid);
    expect(() => decodeIndexBuffer(trailing, 3)).toThrow(FormatError);
  });
});
