import { describe, expect, it } from "vitest";
import { FormatError } from "./format-error.js";
import { ICON_ATLAS_VERSION, parseIconAtlasIndex } from "./icon-atlas.js";

/**
 * Builds a valid version 1 icon atlas index payload for tests.
 *
 * @returns A valid icon index object.
 */
function sampleIconIndex(): Record<string, unknown> {
  return {
    version: 1,
    atlas: { width: 512, height: 512, file: "icons.ktx2" },
    sprites: {
      vendor: { x: 0, y: 0, w: 64, h: 64 },
      flight_master: { x: 64, y: 0, w: 64, h: 64, anchorX: 0.5, anchorY: 1.0 },
    },
  };
}

describe("formats/icon-atlas", () => {
  it("parses a valid version 1 icon atlas index", () => {
    const parsed = parseIconAtlasIndex(sampleIconIndex());
    expect(parsed.version).toBe(ICON_ATLAS_VERSION);
    expect(parsed.atlas).toEqual({ width: 512, height: 512, file: "icons.ktx2" });
    expect(parsed.sprites["vendor"]).toEqual({ x: 0, y: 0, w: 64, h: 64 });
    expect(parsed.sprites["flight_master"]).toEqual({ x: 64, y: 0, w: 64, h: 64, anchorX: 0.5, anchorY: 1.0 });
  });

  it("rejects unknown versions with FormatError(unsupported-version)", () => {
    const doc = { ...sampleIconIndex(), version: 99 };
    let caught: unknown;
    try {
      parseIconAtlasIndex(doc);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(FormatError);
    expect((caught as FormatError).code).toBe("unsupported-version");
    expect((caught as FormatError).format).toBe("icons/index.json");
  });

  it("rejects non-object root, bad version, and invalid atlas metadata", () => {
    expect(() => parseIconAtlasIndex(null)).toThrow(FormatError);
    expect(() => parseIconAtlasIndex([])).toThrow(FormatError);
    expect(() => parseIconAtlasIndex({ ...sampleIconIndex(), version: "1" })).toThrow(FormatError);
    expect(() =>
      parseIconAtlasIndex({ ...sampleIconIndex(), atlas: { width: 0, height: 512, file: "a.ktx2" } }),
    ).toThrow(FormatError);
    expect(() => parseIconAtlasIndex({ ...sampleIconIndex(), atlas: { width: 512, height: 512, file: "  " } })).toThrow(
      FormatError,
    );
  });

  it("rejects malformed sprite entries, empty keys, out-of-bounds rects, and non-finite anchors", () => {
    expect(() => parseIconAtlasIndex({ ...sampleIconIndex(), sprites: [] })).toThrow(FormatError);
    expect(() =>
      parseIconAtlasIndex({
        ...sampleIconIndex(),
        sprites: { " ": { x: 0, y: 0, w: 32, h: 32 } },
      }),
    ).toThrow(FormatError);
    expect(() =>
      parseIconAtlasIndex({
        ...sampleIconIndex(),
        sprites: { bad: { x: -1, y: 0, w: 32, h: 32 } },
      }),
    ).toThrow(FormatError);
    expect(() =>
      parseIconAtlasIndex({
        ...sampleIconIndex(),
        sprites: { bad: { x: 0, y: 0, w: 0, h: 32 } },
      }),
    ).toThrow(FormatError);
    expect(() =>
      parseIconAtlasIndex({
        ...sampleIconIndex(),
        sprites: { overflow: { x: 480, y: 0, w: 64, h: 64 } },
      }),
    ).toThrow(FormatError);
    expect(() =>
      parseIconAtlasIndex({
        ...sampleIconIndex(),
        sprites: { badAnchor: { x: 0, y: 0, w: 32, h: 32, anchorX: NaN } },
      }),
    ).toThrow(FormatError);
  });
});
