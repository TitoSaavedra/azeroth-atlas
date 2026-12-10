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

describe("formats/glyph-atlas", () => {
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
});
