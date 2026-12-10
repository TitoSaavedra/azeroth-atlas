import { describe, expect, it } from "vitest";
import {
  COAST_FIELD_SIZE,
  COAST_MAX_DISTANCE_PX,
  LAND_ALPHA_THRESHOLD,
  OCEAN_CATEGORY_THRESHOLD,
  WCST_HEADER_BYTES,
  WCST_MAGIC,
  WCST_VERSION,
  computeCoastDistanceField,
  computeCoastFieldFromLiquids,
  computeCoastFieldFromRgba,
  parseCoastField,
} from "./coast.js";
import { FormatError } from "./format-error.js";

/** Options for building a synthetic `WCST` binary buffer in tests. */
interface BuildWcstOptions {
  /** 4-character magic string. */
  readonly magic?: string;
  /** Format version number. */
  readonly version?: number;
  /** Grid width in texels. */
  readonly width?: number;
  /** Grid height in texels. */
  readonly height?: number;
  /** Maximum coastal distance in ADT cells. */
  readonly maxDistCells?: number;
  /** Distance byte payload. */
  readonly pixels?: readonly number[];
  /** Extra trailing bytes to append. */
  readonly extraBytes?: number;
}

/**
 * Builds a synthetic `WCST` binary buffer for parser tests.
 *
 * @param options - Header fields and payload bytes.
 * @returns Encoded `ArrayBuffer`.
 */
function buildWcst(options: BuildWcstOptions): ArrayBuffer {
  const magic = options.magic ?? WCST_MAGIC;
  const version = options.version ?? WCST_VERSION;
  const width = options.width ?? 2;
  const height = options.height ?? 2;
  const maxDistCells = options.maxDistCells ?? 14.0;
  const pixels = options.pixels ?? new Array<number>(width * height).fill(128);
  const extra = options.extraBytes ?? 0;

  const buffer = new ArrayBuffer(WCST_HEADER_BYTES + pixels.length + extra);
  const view = new DataView(buffer);
  for (let i = 0; i < 4; i += 1) {
    view.setUint8(i, magic.charCodeAt(i) || 0);
  }
  view.setUint32(4, version, true);
  view.setUint32(8, width, true);
  view.setUint32(12, height, true);
  view.setFloat32(16, maxDistCells, true);
  const bytes = new Uint8Array(buffer, WCST_HEADER_BYTES);
  for (let i = 0; i < pixels.length; i += 1) {
    bytes[i] = pixels[i] ?? 0;
  }
  return buffer;
}

describe("parseCoastField (WCST v1)", () => {
  it("decodes a valid WCST v1 buffer and shares the underlying pixel slice", () => {
    const pixels = [0, 32, 128, 255, 64, 200];
    const buffer = buildWcst({ width: 3, height: 2, maxDistCells: 14.5, pixels });
    const parsed = parseCoastField(buffer);

    expect(parsed.version).toBe(1);
    expect(parsed.width).toBe(3);
    expect(parsed.height).toBe(2);
    expect(parsed.maxDistCells).toBeCloseTo(14.5, 5);
    expect(Array.from(parsed.distances)).toEqual(pixels);
    expect(parsed.distances.buffer).toBe(buffer);
  });

  it("accepts a sliced Uint8Array view with non-zero byteOffset", () => {
    const inner = new Uint8Array(buildWcst({ width: 2, height: 1, pixels: [10, 240] }));
    const padded = new Uint8Array(inner.byteLength + 8);
    padded.set(inner, 4);
    const slice = padded.subarray(4, 4 + inner.byteLength);

    const parsed = parseCoastField(slice);
    expect(parsed.width).toBe(2);
    expect(parsed.height).toBe(1);
    expect(Array.from(parsed.distances)).toEqual([10, 240]);
  });

  it("rejects truncated headers", () => {
    const shortBuffer = new ArrayBuffer(WCST_HEADER_BYTES - 1);
    expect(() => parseCoastField(shortBuffer)).toThrow(FormatError);
    try {
      parseCoastField(shortBuffer);
    } catch (error) {
      expect(error).toBeInstanceOf(FormatError);
      expect((error as FormatError).code).toBe("truncated");
    }
  });

  it("rejects invalid magic bytes with bad-magic", () => {
    const buffer = buildWcst({ magic: "WCSX" });
    try {
      parseCoastField(buffer);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FormatError);
      expect((error as FormatError).code).toBe("bad-magic");
      expect((error as FormatError).offset).toBe(0);
    }
  });

  it("rejects any version other than 1 with unsupported-version", () => {
    for (const badVersion of [0, 2, 99]) {
      const buffer = buildWcst({ version: badVersion });
      try {
        parseCoastField(buffer);
        expect.unreachable("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FormatError);
        expect((error as FormatError).code).toBe("unsupported-version");
        expect((error as FormatError).offset).toBe(4);
      }
    }
  });

  it("rejects zero width, zero height, and non-positive or non-finite maxDistCells", () => {
    const cases = [
      { buf: buildWcst({ width: 0, height: 2, pixels: [] }), offset: 8 },
      { buf: buildWcst({ width: 2, height: 0, pixels: [] }), offset: 12 },
      { buf: buildWcst({ maxDistCells: 0 }), offset: 16 },
      { buf: buildWcst({ maxDistCells: -5 }), offset: 16 },
      { buf: buildWcst({ maxDistCells: Number.NaN }), offset: 16 },
      { buf: buildWcst({ maxDistCells: Number.POSITIVE_INFINITY }), offset: 16 },
    ];
    for (const entry of cases) {
      try {
        parseCoastField(entry.buf);
        expect.unreachable("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FormatError);
        expect((error as FormatError).code).toBe("invalid-field");
        expect((error as FormatError).offset).toBe(entry.offset);
      }
    }
  });

  it("rejects truncated pixel payloads and trailing extra bytes", () => {
    const truncated = buildWcst({ width: 4, height: 4, pixels: [0, 1, 2] });
    try {
      parseCoastField(truncated);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FormatError);
      expect((error as FormatError).code).toBe("truncated");
    }

    const trailing = buildWcst({ width: 2, height: 2, pixels: [1, 2, 3, 4], extraBytes: 3 });
    try {
      parseCoastField(trailing);
      expect.unreachable("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FormatError);
      expect((error as FormatError).code).toBe("invalid-field");
    }
  });
});

describe("computeCoastDistanceField", () => {
  it("throws RangeError for non-positive or non-finite maxDistPx", () => {
    const rgba = new Uint8ClampedArray(4);
    expect(() => computeCoastDistanceField(rgba, 1, 1, 0)).toThrow(RangeError);
    expect(() => computeCoastDistanceField(rgba, 1, 1, -1)).toThrow(RangeError);
    expect(() => computeCoastDistanceField(rgba, 1, 1, Number.NaN)).toThrow(RangeError);
  });

  it("returns an empty array for non-positive dimensions", () => {
    expect(computeCoastDistanceField(new Uint8ClampedArray(0), 0, 4)).toHaveLength(0);
    expect(computeCoastDistanceField(new Uint8ClampedArray(0), 4, 0)).toHaveLength(0);
  });

  it("fills with 255 (deep ocean) when there are no land pixels", () => {
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    for (let i = 0; i < 16; i += 1) {
      rgba[i * 4 + 3] = LAND_ALPHA_THRESHOLD - 1;
    }
    const field = computeCoastDistanceField(rgba, 4, 4, COAST_MAX_DISTANCE_PX);
    expect(Array.from(field)).toEqual(new Array<number>(16).fill(255));
  });

  it("computes symmetric Chamfer distances around a central land pixel", () => {
    const size = 5;
    const rgba = new Uint8ClampedArray(size * size * 4);
    // Centre (2, 2) is land (alpha >= 96).
    rgba[(2 * size + 2) * 4 + 3] = LAND_ALPHA_THRESHOLD;

    const field = computeCoastDistanceField(rgba, size, size, 4);
    // Centre is 0.
    expect(field[2 * size + 2]).toBe(0);
    // 4-neighbors at distance 1 -> round(1/4 * 255) = 64.
    expect(field[2 * size + 1]).toBe(64);
    expect(field[2 * size + 3]).toBe(64);
    expect(field[1 * size + 2]).toBe(64);
    expect(field[3 * size + 2]).toBe(64);
    // Diagonal neighbors at distance sqrt(2) -> round(1.4142/4 * 255) = 90.
    expect(field[1 * size + 1]).toBe(90);
    expect(field[1 * size + 3]).toBe(90);
    expect(field[3 * size + 1]).toBe(90);
    expect(field[3 * size + 3]).toBe(90);
    // Monotonic increase toward corners.
    expect(field[0]).toBeGreaterThan(field[1 * size + 1] ?? 0);
  });
});

describe("computeCoastFieldFromLiquids", () => {
  it("classifies R < 20 as ocean and R >= 20 as non-ocean boundary", () => {
    const width = 4;
    const height = 4;
    const rgba = new Uint8Array(width * height * 4);
    // Left column is inland lake (R = 42 >= 20); remaining columns are ocean (R = 0 < 20).
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = (y * width + x) * 4;
        rgba[idx] = x === 0 ? OCEAN_CATEGORY_THRESHOLD + 22 : 0;
        rgba[idx + 1] = 128;
        rgba[idx + 2] = 128;
        rgba[idx + 3] = 255;
      }
    }

    const field = computeCoastFieldFromLiquids(rgba, width, height);
    expect(field.version).toBe(WCST_VERSION);
    expect(field.width).toBe(width);
    expect(field.height).toBe(height);
    expect(field.maxDistCells).toBeGreaterThan(0);
    // Column 0 is non-ocean (distance 0); column 3 is furthest ocean.
    expect(field.distances[0]).toBe(0);
    expect(field.distances[1]).toBeGreaterThan(0);
    expect(field.distances[3]).toBeGreaterThanOrEqual(field.distances[1] ?? 0);
  });

  it("downsamples large liquids textures to COAST_FIELD_SIZE", () => {
    const width = 512;
    const height = 512;
    const rgba = new Uint8Array(width * height * 4);
    // Put a non-ocean block in the centre.
    for (let y = 240; y < 272; y += 1) {
      for (let x = 240; x < 272; x += 1) {
        rgba[(y * width + x) * 4] = 85;
      }
    }
    const field = computeCoastFieldFromLiquids(rgba, width, height);
    expect(field.width).toBe(COAST_FIELD_SIZE);
    expect(field.height).toBe(COAST_FIELD_SIZE);
    expect(field.distances[128 * COAST_FIELD_SIZE + 128]).toBe(0);
    expect(field.distances[0]).toBe(255);
  });

  it("validates dimensions, targetSize and maxDistPx", () => {
    const rgba = new Uint8Array(16);
    expect(() => computeCoastFieldFromLiquids(rgba, 0, 2)).toThrow(RangeError);
    expect(() => computeCoastFieldFromLiquids(rgba, 2, 0)).toThrow(RangeError);
    expect(() => computeCoastFieldFromLiquids(rgba, 2, 2, 0)).toThrow(RangeError);
    expect(() => computeCoastFieldFromLiquids(rgba, 2, 2, 16, 0)).toThrow(RangeError);
  });
});

describe("computeCoastFieldFromRgba", () => {
  it("classifies alpha >= 96 as land (0) and transparent pixels as ocean (> 0)", () => {
    const width = 4;
    const height = 4;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = (y * width + x) * 4;
        rgba[idx + 3] = x === 0 ? LAND_ALPHA_THRESHOLD : LAND_ALPHA_THRESHOLD - 1;
      }
    }

    const field = computeCoastFieldFromRgba(rgba, width, height);
    expect(field.version).toBe(WCST_VERSION);
    expect(field.width).toBe(width);
    expect(field.height).toBe(height);
    expect(field.maxDistCells).toBeGreaterThan(0);
    expect(field.distances[0]).toBe(0);
    expect(field.distances[1]).toBeGreaterThan(0);
    expect(field.distances[3]).toBeGreaterThanOrEqual(field.distances[1] ?? 0);
  });

  it("downsamples 512x512 RGBA world tiles to 256x256 with deep ocean at corners", () => {
    const width = 512;
    const height = 512;
    const rgba = new Uint8Array(width * height * 4);
    for (let y = 240; y < 272; y += 1) {
      for (let x = 240; x < 272; x += 1) {
        rgba[(y * width + x) * 4 + 3] = 255;
      }
    }

    const field = computeCoastFieldFromRgba(rgba, width, height);
    expect(field.width).toBe(COAST_FIELD_SIZE);
    expect(field.height).toBe(COAST_FIELD_SIZE);
    expect(field.distances[128 * COAST_FIELD_SIZE + 128]).toBe(0);
    expect(field.distances[0]).toBe(255);
  });

  it("validates dimensions, targetSize, maxDistPx, and RGBA byteLength", () => {
    const rgba = new Uint8Array(16);
    expect(() => computeCoastFieldFromRgba(rgba, 0, 2)).toThrow(RangeError);
    expect(() => computeCoastFieldFromRgba(rgba, 2, 0)).toThrow(RangeError);
    expect(() => computeCoastFieldFromRgba(rgba, 2, 2, 0)).toThrow(RangeError);
    expect(() => computeCoastFieldFromRgba(rgba, 2, 2, 16, 0)).toThrow(RangeError);
    expect(() => computeCoastFieldFromRgba(new Uint8Array(12), 2, 2)).toThrow(RangeError);
  });
});
