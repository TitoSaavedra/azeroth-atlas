import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FormatError } from "../formats/format-error.js";
import { parseWalkIndex } from "./walk-index.js";

const MAP_ID = 9001;

/**
 * SHA-256 of a synthetic payload, computed at test time.
 *
 * @param seed - Text to hash.
 * @returns 64 lowercase hex characters.
 */
function digest(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

/**
 * Builds a valid synthetic index document.
 *
 * @returns A fresh object the tests may edit.
 */
function validIndex(): Record<string, unknown> {
  const bakedSha = digest("baked");
  const emptySha = digest("empty");
  return {
    version: 1,
    format: "wwlk",
    mapId: MAP_ID,
    navGeneration: "0123456789abcdef",
    settingsHash: "fedcba9876543210",
    cells: [
      {
        wx: 3,
        wy: 5,
        ax: 1,
        ay: 2,
        status: "baked",
        file: `3_5-${bakedSha.slice(0, 16)}.wwlk`,
        bytes: 2300,
        sha256: bakedSha,
      },
      {
        wx: 4,
        wy: 5,
        ax: 2,
        ay: 2,
        status: "empty",
        file: `4_5-${emptySha.slice(0, 16)}.wwlk`,
        bytes: 64,
        sha256: emptySha,
      },
      { wx: 1, wy: 6, ax: 3, ay: 2, status: "failed" },
      { wx: 2, wy: 6, ax: 4, ay: 2, status: "pending" },
    ],
  };
}

/**
 * Parses and returns the error thrown.
 *
 * @param doc - The document.
 * @returns The error.
 * @throws {Error} When parsing succeeds.
 */
function failure(doc: unknown): FormatError {
  try {
    parseWalkIndex(doc, MAP_ID);
  } catch (error) {
    expect(error).toBeInstanceOf(FormatError);
    return error as FormatError;
  }
  throw new Error("parseWalkIndex did not throw");
}

/**
 * Edits the cell at a position of a fresh valid index.
 *
 * @param position - Cell position.
 * @param change - Edits the cell.
 * @returns The edited document.
 */
function withCell(position: number, change: (cell: Record<string, unknown>) => void): Record<string, unknown> {
  const doc = validIndex();
  change((doc["cells"] as Record<string, unknown>[])[position] as Record<string, unknown>);
  return doc;
}

describe("parseWalkIndex", () => {
  it("parses a valid index, null for the fields a failed or pending cell lacks", () => {
    const index = parseWalkIndex(validIndex(), MAP_ID);
    expect(index.mapId).toBe(MAP_ID);
    expect(index.navGeneration).toBe("0123456789abcdef");
    expect(index.settingsHash).toBe("fedcba9876543210");
    expect(index.cells.map((c) => c.status)).toEqual(["baked", "empty", "failed", "pending"]);
    expect(index.cells[0]?.bytes).toBe(2300);
    expect(index.cells[2]).toEqual({
      wx: 1,
      wy: 6,
      ax: 3,
      ay: 2,
      status: "failed",
      file: null,
      bytes: null,
      sha256: null,
    });
  });

  it("rejects a version other than 1 with unsupported-version", () => {
    const doc = validIndex();
    doc["version"] = 2;
    expect(failure(doc).code).toBe("unsupported-version");
  });

  it("rejects a wrong format and a wrong map id", () => {
    const doc = validIndex();
    doc["format"] = "wnav";
    doc["mapId"] = 1;
    const error = failure(doc);
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("/format");
    expect(error.message).toContain("/mapId");
  });

  it("rejects a document that is not an object", () => {
    expect(failure(null).code).toBe("invalid-field");
    expect(failure([]).code).toBe("invalid-field");
  });

  it("rejects bad generation and settings hashes", () => {
    const doc = validIndex();
    doc["navGeneration"] = "0123456789ABCDEF";
    doc["settingsHash"] = "abc";
    const error = failure(doc);
    expect(error.message).toContain("/navGeneration");
    expect(error.message).toContain("/settingsHash");
  });

  it("rejects a file on a failed or pending cell", () => {
    const sha = digest("x");
    const error = failure(
      withCell(2, (cell) => {
        cell["file"] = `1_6-${sha.slice(0, 16)}.wwlk`;
        cell["sha256"] = sha;
      }),
    );
    expect(error.message).toContain("/cells/2/file: must be absent");
    expect(error.message).toContain("/cells/2/sha256: must be absent");
  });

  it("rejects a baked cell without file, bytes or sha256, listing each", () => {
    const error = failure(
      withCell(0, (cell) => {
        delete cell["file"];
        delete cell["bytes"];
        delete cell["sha256"];
      }),
    );
    expect(error.message).toContain("/cells/0/file");
    expect(error.message).toContain("/cells/0/bytes");
    expect(error.message).toContain("/cells/0/sha256");
  });

  it("rejects upper-case hex in the hash", () => {
    const error = failure(withCell(0, (cell) => (cell["sha256"] = digest("baked").toUpperCase())));
    expect(error.message).toContain("/cells/0/sha256");
  });

  it("rejects a file name that does not match its hash", () => {
    const error = failure(withCell(1, (cell) => (cell["file"] = `4_5-${"0".repeat(16)}.wwlk`)));
    expect(error.message).toContain("does not match the cell and sha256");
  });

  it("rejects cells out of order and duplicates", () => {
    const doc = validIndex();
    const cells = doc["cells"] as unknown[];
    cells.reverse();
    expect(failure(doc).message).toContain("not sorted by (wy, wx)");
    const dup = validIndex();
    const list = dup["cells"] as unknown[];
    list[3] = { ...(list[2] as object) };
    expect(failure(dup).message).toContain("duplicate cell");
  });

  it("rejects out-of-range cell coordinates and an unknown status", () => {
    const error = failure(
      withCell(2, (cell) => {
        cell["ax"] = 64;
        cell["wx"] = -1;
        cell["status"] = "ready";
      }),
    );
    expect(error.message).toContain("/cells/2/wx");
    expect(error.message).toContain("/cells/2/ax");
    expect(error.message).toContain("/cells/2/status");
  });

  it("lists every problem of a document with several faults in one error", () => {
    const doc = withCell(0, (cell) => {
      cell["bytes"] = 0;
    });
    doc["format"] = "x";
    doc["navGeneration"] = "short";
    const error = failure(doc);
    expect(error.message.split("; ").length).toBeGreaterThanOrEqual(3);
  });

  it("rejects a cells member that is not an array", () => {
    const doc = validIndex();
    doc["cells"] = {};
    expect(failure(doc).message).toContain("/cells");
  });
});
