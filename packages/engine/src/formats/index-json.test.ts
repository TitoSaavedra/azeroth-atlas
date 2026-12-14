import { describe, expect, it } from "vitest";

import { FormatError } from "./format-error.js";
import { BUILDINGS_INDEX_VERSION, parseBuildingsIndex } from "./index-json.js";

/**
 * Builds a minimal buildings index document at a given schema version.
 *
 * @param version - Schema version to stamp on the document.
 * @returns The parsed JSON shape, not yet validated.
 */
function makeIndex(version: number): unknown {
  return {
    version,
    tiles: [{ wx: 28, wy: 72, file: "28_72.wmb", triangles: 10, bytes: 20 }],
    chunks: [
      {
        cx: 7,
        cy: 18,
        wxMin: 28,
        wyMin: 72,
        wxMax: 31,
        wyMax: 75,
        file: "chunk_7_18.wmb",
        triangles: 160,
        bytes: 320,
      },
    ],
  };
}

/**
 * Runs a parse and returns the thrown `FormatError`, failing the test when nothing is thrown or a different error type is raised.
 *
 * @param json - Document to parse.
 * @returns The thrown `FormatError`.
 * @throws {Error} When the parser does not throw or throws a non-`FormatError`.
 */
function parseError(json: unknown): FormatError {
  try {
    parseBuildingsIndex(json);
  } catch (error) {
    if (error instanceof FormatError) {
      return error;
    }
    throw new Error(`expected FormatError, got ${String(error)}`);
  }
  throw new Error("expected the parser to throw");
}

describe("parseBuildingsIndex", () => {
  it("reads the version the buildings stage writes", () => {
    const index = parseBuildingsIndex(makeIndex(BUILDINGS_INDEX_VERSION));

    expect(index.version).toBe(3);
    expect(index.tiles).toHaveLength(1);
    expect(index.tiles[0]).toEqual({ wx: 28, wy: 72, file: "28_72.wmb", triangles: 10, bytes: 20 });
    expect(index.chunks).toHaveLength(1);
    expect(index.chunks?.[0]?.file).toBe("chunk_7_18.wmb");
    expect(index.chunks?.[0]?.wxMin).toBe(28);
  });

  it("accepts an index without derived chunks", () => {
    const index = parseBuildingsIndex({ version: BUILDINGS_INDEX_VERSION, tiles: [] });

    expect(index.tiles).toEqual([]);
    expect(index.chunks).toBeUndefined();
  });

  it("rejects the previous version, so a stale volume cannot render", () => {
    const error = parseError(makeIndex(2));

    expect(error).toBeInstanceOf(FormatError);
    expect(error.code).toBe("unsupported-version");
    expect(error.format).toBe("buildings/index.json");
  });

  it("rejects a chunk entry that lacks a field", () => {
    const index = makeIndex(BUILDINGS_INDEX_VERSION) as { chunks: Record<string, unknown>[] };
    delete index.chunks[0]?.["wxMax"];

    const error = parseError(index);

    expect(error.code).toBe("invalid-index");
  });
});
