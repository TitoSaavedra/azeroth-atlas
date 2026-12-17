import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { FormatError } from "./format-error.js";
import {
  GLYPH_ATLAS_VERSION,
  missingRequiredGlyphs,
  parseGlyphAtlasMetrics,
  REQUIRED_CHARSET_ES_EN,
} from "./glyph-atlas.js";

/**
 * Builds a valid version 1 glyph atlas metrics object for tests.
 *
 * @returns A valid metrics payload with space and `'A'`.
 */
function sampleMetrics(): Record<string, unknown> {
  return {
    version: 1,
    fontFamily: "WowMapSans",
    atlas: { width: 512, height: 512, distanceRange: 4, size: 32 },
    metrics: { lineHeight: 1.2, ascender: 0.9, descender: -0.25 },
    glyphs: [
      { codepoint: 32, char: " ", advance: 0.33 },
      {
        codepoint: 65,
        char: "A",
        advance: 0.68,
        planeBounds: { left: 0.04, bottom: 0, right: 0.64, top: 0.72 },
        atlasBounds: { left: 4, bottom: 4, right: 36, top: 36 },
      },
    ],
  };
}

/** Per-test timeout of this suite, far above its local run time, so a slow CI runner never hits the 5 s default. */
const GLYPH_ATLAS_TEST_TIMEOUT_MS = 30_000;

describe("formats/glyph-atlas", { timeout: GLYPH_ATLAS_TEST_TIMEOUT_MS }, () => {
  it("exports REQUIRED_CHARSET_ES_EN covering ASCII 0x20..0x7E and Spanish/English punctuation", () => {
    for (let cp = 0x20; cp <= 0x7e; cp++) {
      expect(REQUIRED_CHARSET_ES_EN.includes(String.fromCodePoint(cp))).toBe(true);
    }
    for (const ch of "áéíóúüñÁÉÍÓÚÜÑ¿¡…·–—°") {
      expect(REQUIRED_CHARSET_ES_EN.includes(ch)).toBe(true);
    }
    const chars = Array.from(REQUIRED_CHARSET_ES_EN);
    expect(new Set(chars).size).toBe(chars.length);
  });

  it("parses a valid version 1 glyph atlas metrics document", () => {
    const parsed = parseGlyphAtlasMetrics(sampleMetrics());
    expect(parsed.version).toBe(GLYPH_ATLAS_VERSION);
    expect(parsed.fontFamily).toBe("WowMapSans");
    expect(parsed.atlas).toEqual({ width: 512, height: 512, distanceRange: 4, size: 32 });
    expect(parsed.metrics).toEqual({ lineHeight: 1.2, ascender: 0.9, descender: -0.25 });
    expect(parsed.glyphs).toHaveLength(2);
    expect(parsed.glyphs[0]?.planeBounds).toBeUndefined();
    expect(parsed.glyphs[1]?.atlasBounds).toEqual({ left: 4, bottom: 4, right: 36, top: 36 });
  });

  it("rejects unknown versions with FormatError(unsupported-version)", () => {
    const doc = { ...sampleMetrics(), version: 2 };
    let caught: unknown;
    try {
      parseGlyphAtlasMetrics(doc);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FormatError);
    expect((caught as FormatError).code).toBe("unsupported-version");
    expect((caught as FormatError).format).toBe("glyphs/metrics.json");
  });

  it("rejects non-object root and non-integer version", () => {
    expect(() => parseGlyphAtlasMetrics(null)).toThrow(FormatError);
    expect(() => parseGlyphAtlasMetrics([])).toThrow(FormatError);
    expect(() => parseGlyphAtlasMetrics({ ...sampleMetrics(), version: "1" })).toThrow(FormatError);
    expect(() => parseGlyphAtlasMetrics({ ...sampleMetrics(), version: 1.5 })).toThrow(FormatError);
  });

  it("rejects invalid fontFamily, atlas dimensions, and font metrics", () => {
    expect(() => parseGlyphAtlasMetrics({ ...sampleMetrics(), fontFamily: "" })).toThrow(FormatError);
    expect(() => parseGlyphAtlasMetrics({ ...sampleMetrics(), fontFamily: 123 })).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), atlas: { width: 0, height: 512, distanceRange: 4, size: 32 } }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), atlas: { width: 512, height: -1, distanceRange: 4, size: 32 } }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), atlas: { width: 512, height: 512, distanceRange: 0, size: 32 } }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), atlas: { width: 512, height: 512, distanceRange: 4, size: NaN } }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), metrics: { lineHeight: 0, ascender: 0.9, descender: -0.25 } }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), metrics: { lineHeight: 1.2, ascender: Infinity, descender: -0.2 } }),
    ).toThrow(FormatError);
  });

  it("rejects malformed glyph entries, duplicate codepoints, mismatched chars, and out-of-bounds rects", () => {
    expect(() => parseGlyphAtlasMetrics({ ...sampleMetrics(), glyphs: "bad" })).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), glyphs: [{ codepoint: -1, char: " ", advance: 0.3 }] }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), glyphs: [{ codepoint: 0x110000, char: " ", advance: 0.3 }] }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({
        ...sampleMetrics(),
        glyphs: [
          { codepoint: 65, char: "A", advance: 0.6 },
          { codepoint: 65, char: "A", advance: 0.6 },
        ],
      }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), glyphs: [{ codepoint: 65, char: "B", advance: 0.6 }] }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({ ...sampleMetrics(), glyphs: [{ codepoint: 65, char: "A", advance: -0.1 }] }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({
        ...sampleMetrics(),
        glyphs: [
          {
            codepoint: 65,
            char: "A",
            advance: 0.6,
            planeBounds: { left: 1, bottom: 0, right: 0.5, top: 1 },
          },
        ],
      }),
    ).toThrow(FormatError);
    expect(() =>
      parseGlyphAtlasMetrics({
        ...sampleMetrics(),
        glyphs: [
          {
            codepoint: 65,
            char: "A",
            advance: 0.6,
            atlasBounds: { left: 0, bottom: 0, right: 600, top: 32 },
          },
        ],
      }),
    ).toThrow(FormatError);
  });

  it("reports missing required glyphs accurately", () => {
    const parsed = parseGlyphAtlasMetrics(sampleMetrics());
    expect(missingRequiredGlyphs(parsed, " A")).toEqual([]);
    expect(missingRequiredGlyphs(parsed, " Aáñ")).toEqual(["á", "ñ"]);
  });

  it("generates a valid UI glyph atlas with clean cell borders and zero missing ES/EN glyphs", () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const scriptPath = resolve(testDir, "../../../../scripts/build-ui-atlases.mjs");
    const outDir = mkdtempSync(join(tmpdir(), "wowmap-ui-atlas-"));
    try {
      execFileSync(process.execPath, [scriptPath, "--out", outDir], { stdio: "pipe" });
      const rawMetrics = JSON.parse(readFileSync(join(outDir, "glyphs", "metrics.json"), "utf8")) as unknown;
      const metrics = parseGlyphAtlasMetrics(rawMetrics);
      expect(missingRequiredGlyphs(metrics, REQUIRED_CHARSET_ES_EN)).toEqual([]);

      const pngBytes = readFileSync(join(outDir, "glyphs", "glyphs.png"));
      const decoded = decodeFilterNoneRgbaPng(pngBytes);
      expect(decoded.width).toBe(metrics.atlas.width);
      expect(decoded.height).toBe(metrics.atlas.height);

      for (const glyph of metrics.glyphs) {
        const bounds = glyph.atlasBounds;
        if (bounds === undefined) {
          continue;
        }
        const x0 = bounds.left;
        const y0 = bounds.bottom;
        const x1 = bounds.right - 1;
        const y1 = bounds.top - 1;
        for (let x = x0; x <= x1; x += 1) {
          assertBorderTexelClean(decoded.rgba, decoded.width, x, y0, glyph.char);
          assertBorderTexelClean(decoded.rgba, decoded.width, x, y1, glyph.char);
        }
        for (let y = y0; y <= y1; y += 1) {
          assertBorderTexelClean(decoded.rgba, decoded.width, x0, y, glyph.char);
          assertBorderTexelClean(decoded.rgba, decoded.width, x1, y, glyph.char);
        }
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});

/**
 * Decodes an uncompressed-filter (`filter === 0`) 8-bit RGBA PNG into raw pixels.
 *
 * @param png - Raw PNG file bytes.
 * @returns Decoded image dimensions and RGBA8 pixel buffer.
 * @throws {Error} When the PNG signature, chunks, or filter type are invalid.
 */
function decodeFilterNoneRgbaPng(png: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
} {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatChunks: Uint8Array[] = [];

  while (offset + 8 <= png.byteLength) {
    const length = view.getUint32(offset, false);
    const type = String.fromCharCode(
      png[offset + 4] ?? 0,
      png[offset + 5] ?? 0,
      png[offset + 6] ?? 0,
      png[offset + 7] ?? 0,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === "IHDR") {
      width = view.getUint32(dataStart, false);
      height = view.getUint32(dataStart + 4, false);
    } else if (type === "IDAT") {
      idatChunks.push(png.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  const totalIdat = idatChunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const compressed = new Uint8Array(totalIdat);
  let writeAt = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, writeAt);
    writeAt += chunk.byteLength;
  }

  const raw = inflateSync(compressed);
  const stride = width * 4;
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + stride);
    if (raw[rowStart] !== 0) {
      throw new Error(`Unexpected PNG row filter ${String(raw[rowStart])} at row ${String(y)}`);
    }
    rgba.set(raw.subarray(rowStart + 1, rowStart + 1 + stride), y * stride);
  }
  return { width, height, rgba };
}

/**
 * Verifies a 1-pixel cell border texel stays outside the glyph (`<= 38`, preventing starburst ray leaks).
 *
 * @param rgba - Atlas RGBA8 buffer.
 * @param width - Atlas width in texels.
 * @param x - Texel X coordinate.
 * @param y - Texel Y coordinate.
 * @param ch - Glyph character for failure diagnostics.
 */
function assertBorderTexelClean(rgba: Uint8Array, width: number, x: number, y: number, ch: string): void {
  const off = (y * width + x) * 4;
  const r = rgba[off] ?? 255;
  const g = rgba[off + 1] ?? 255;
  const b = rgba[off + 2] ?? 255;
  expect(r, `cell border R leak for '${ch}' at (${String(x)}, ${String(y)})`).toBeLessThanOrEqual(38);
  expect(g, `cell border G leak for '${ch}' at (${String(x)}, ${String(y)})`).toBeLessThanOrEqual(38);
  expect(b, `cell border B leak for '${ch}' at (${String(x)}, ${String(y)})`).toBeLessThanOrEqual(38);
}
