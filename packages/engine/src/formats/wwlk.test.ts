import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TILE_YD } from "../tiles/client-frame.js";
import { FormatError } from "./format-error.js";
import { decodeRasterRuns, parseWwlk, type WwlkExpected } from "./wwlk.js";

/** The golden fixture pair, read by path from the repository root. */
const FIXTURE_DIR = fileURLToPath(new URL("../../../../crates/bakers/tests/fixtures/wwlk/", import.meta.url));

interface FixtureJson {
  header: Record<string, number | string>;
  rasterRuns: [number, number][];
  vertices: [number, number, number][];
  indices: [number, number, number][];
  areas: number[];
  sources: number[];
  links: {
    aSouth: number;
    aEast: number;
    aZ: number;
    bSouth: number;
    bEast: number;
    bZ: number;
    linkId: number;
    bidirectional: boolean;
  }[];
  sourceRows: {
    kind: number;
    group: number;
    uniqueId: number;
    fileId: number;
    positionZ: number;
    boundsMaxZ: number | null;
    extentYd: number | null;
  }[];
}

const bytes = new Uint8Array(readFileSync(`${FIXTURE_DIR}synthetic-v1.wwlk`));
const json = JSON.parse(readFileSync(`${FIXTURE_DIR}synthetic-v1.json`, "utf8")) as FixtureJson;
const header = json.header as Record<string, number>;
const expected: WwlkExpected = {
  mapId: header["mapId"] as number,
  ax: header["ax"] as number,
  ay: header["ay"] as number,
  wx: header["wx"] as number,
  wy: header["wy"] as number,
};

/** Section offsets of the fixture, derived from its header counts. */
const rasterAt = 64;
const verticesAt = rasterAt + (header["rasterBytes"] as number);
const indicesAt = verticesAt + (header["vertexCount"] as number) * 8;
const areasAt = indicesAt + (header["triangleCount"] as number) * 12;
const sourcesAt = Math.ceil((areasAt + (header["triangleCount"] as number)) / 4) * 4;
const linksAt = sourcesAt + (header["triangleCount"] as number) * 4;
const rowsAt = linksAt + (header["linkCount"] as number) * 32;

/**
 * Copies the fixture and applies byte patches.
 *
 * @param patch - Called with a view of the copy.
 * @returns The patched copy.
 */
function patched(patch: (view: DataView, copy: Uint8Array) => void): Uint8Array {
  const copy = bytes.slice();
  patch(new DataView(copy.buffer), copy);
  return copy;
}

/**
 * Parses and returns the error it throws.
 *
 * @param input - File bytes.
 * @param cell - Expected cell.
 * @returns The thrown error.
 * @throws {Error} When parsing succeeds.
 */
function failure(input: Uint8Array, cell: WwlkExpected = expected): FormatError {
  try {
    parseWwlk(input, cell);
  } catch (error) {
    expect(error).toBeInstanceOf(FormatError);
    return error as FormatError;
  }
  throw new Error("parseWwlk did not throw");
}

/**
 * Expands run pairs to a raster.
 *
 * @param runs - `[length, class]` pairs.
 * @returns The raster.
 */
function expand(runs: readonly [number, number][]): Uint8Array {
  const out = new Uint8Array(512 * 512);
  let at = 0;
  for (const [length, value] of runs) {
    out.fill(value, at, at + length);
    at += length;
  }
  return out;
}

/**
 * Builds the bytes of a raster section alone.
 *
 * @param runs - `[length, class]` pairs.
 * @returns The section.
 */
function runSection(runs: readonly [number, number][]): Uint8Array {
  const out = new Uint8Array(runs.length * 4);
  const view = new DataView(out.buffer);
  runs.forEach(([length, value], i) => {
    view.setUint16(i * 4, length, true);
    out[i * 4 + 2] = value;
  });
  return out;
}

/**
 * Re-encodes a raster to maximal runs.
 *
 * @param raster - 512 x 512 classes.
 * @returns `[length, class]` pairs.
 */
function reencode(raster: Uint8Array): [number, number][] {
  const runs: [number, number][] = [];
  for (const value of raster) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[1] === value) {
      last[0] += 1;
    } else {
      runs.push([1, value]);
    }
  }
  return runs;
}

describe("parseWwlk on the golden fixture", () => {
  const tile = parseWwlk(bytes, expected);

  it("decodes the header", () => {
    expect(tile.header.mapId).toBe(header["mapId"]);
    expect([tile.header.ax, tile.header.ay, tile.header.wx, tile.header.wy]).toEqual([
      header["ax"],
      header["ay"],
      header["wx"],
      header["wy"],
    ]);
    expect(tile.header.surfaceBiasYd).toBe(Math.fround(header["surfaceBiasYd"] as number));
    expect(tile.header.zMin).toBe(header["zMin"]);
    expect(tile.header.zMax).toBe(header["zMax"]);
    const hex = Array.from(tile.header.wnavSha8, (b) => b.toString(16).padStart(2, "0")).join("");
    expect(hex).toBe(json.header["wnavSha8"]);
  });

  it("expands the raster runs and holds every class of the fixture", () => {
    expect(tile.raster).toEqual(expand(json.rasterRuns));
    const classes = new Set(tile.raster);
    for (const wanted of [0, 1, 2, 3, 4, 5, 7, 8, 16, 17, 18]) {
      expect(classes.has(wanted)).toBe(true);
    }
  });

  it("dequantises the stored vertices with u16 / 65535 * TILE_YD (east, south, z in the JSON)", () => {
    expect(tile.vertices.length).toBe(json.vertices.length * 3);
    json.vertices.forEach(([east, south, z], i) => {
      expect(tile.vertices[i * 3]).toBe(Math.fround((south / 65535) * TILE_YD));
      expect(tile.vertices[i * 3 + 1]).toBe(Math.fround((east / 65535) * TILE_YD));
      expect(tile.vertices[i * 3 + 2]).toBe(Math.fround(z));
    });
  });

  it("decodes indices, areas and sources", () => {
    expect(Array.from(tile.indices)).toEqual(json.indices.flat());
    expect(Array.from(tile.areas)).toEqual(json.areas);
    expect(Array.from(tile.sources)).toEqual(json.sources);
  });

  it("decodes links and source rows, NaN rows equal to null", () => {
    expect(tile.links).toHaveLength(json.links.length);
    json.links.forEach((link, i) => {
      const got = tile.links[i];
      expect(got?.a).toEqual([link.aSouth, link.aEast, link.aZ].map(Math.fround));
      expect(got?.b).toEqual([link.bSouth, link.bEast, link.bZ].map(Math.fround));
      expect(got?.linkId).toBe(link.linkId);
      expect(got?.bidirectional).toBe(link.bidirectional);
    });
    expect(tile.sourceRows).toHaveLength(json.sourceRows.length);
    json.sourceRows.forEach((row, i) => {
      const got = tile.sourceRows[i];
      expect(got?.kind).toBe(row.kind);
      expect(got?.group).toBe(row.group);
      expect(got?.uniqueId).toBe(row.uniqueId);
      expect(got?.fileId).toBe(row.fileId);
      expect(got?.positionZ).toBe(Math.fround(row.positionZ));
      for (const key of ["boundsMaxZ", "extentYd"] as const) {
        const want = row[key];
        if (want === null) {
          expect(got?.[key]).toBeNaN();
        } else {
          expect(got?.[key]).toBe(Math.fround(want));
        }
      }
    });
  });
});

describe("parseWwlk rejections", () => {
  it("rejects a wrong magic with bad-magic", () => {
    const error = failure(
      patched((_v, copy) => {
        copy[0] = 0x58;
      }),
    );
    expect(error.code).toBe("bad-magic");
  });

  it("rejects version 2 with unsupported-version", () => {
    const error = failure(
      patched((v) => {
        v.setUint16(4, 2, true);
      }),
    );
    expect(error.code).toBe("unsupported-version");
  });

  it("rejects a truncated raster with truncated", () => {
    const error = failure(bytes.slice(0, rasterAt + 100));
    expect(error.code).toBe("truncated");
  });

  it("rejects a file shorter than the header with truncated", () => {
    expect(failure(bytes.slice(0, 10)).code).toBe("truncated");
  });

  it("rejects class 9 with invalid-field", () => {
    const error = failure(
      patched((_v, copy) => {
        copy[rasterAt + 2] = 9;
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("raster class");
  });

  it("rejects an index out of range", () => {
    const error = failure(
      patched((v) => {
        v.setUint32(indicesAt, header["vertexCount"] as number, true);
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("index not below the vertex count");
  });

  it("rejects a file for another cell, naming each difference", () => {
    const error = failure(bytes, { ...expected, mapId: 1, wx: expected.wx + 1 });
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("map id");
    expect(error.message).toContain("wx");
    expect(error.message).not.toContain("wy");
  });

  it("rejects a zero run length and the sum it breaks", () => {
    const error = failure(
      patched((v) => {
        v.setUint16(rasterAt, 0, true);
      }),
    );
    expect(error.message).toContain("run length 0");
    expect(error.message).toContain("sum to");
  });

  it("rejects runs that do not sum to 262,144", () => {
    const error = failure(
      patched((v) => {
        v.setUint16(rasterAt, 1027, true);
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("sum to 262145");
  });

  it("rejects a source index out of range but accepts both sentinels", () => {
    const error = failure(
      patched((v) => {
        v.setUint32(sourcesAt, header["sourceRowCount"] as number, true);
      }),
    );
    expect(error.message).toContain("source index");
    const ok = patched((v) => {
      v.setUint32(sourcesAt, 0xffff_fffe, true);
    });
    expect(parseWwlk(ok, expected).sources[0]).toBe(0xffff_fffe);
    const none = patched((v) => {
      v.setUint32(sourcesAt, 0xffff_ffff, true);
    });
    expect(parseWwlk(none, expected).sources[0]).toBe(0xffff_ffff);
  });

  it("rejects an area outside 1 to 8", () => {
    for (const bad of [0, 9]) {
      const error = failure(
        patched((_v, copy) => {
          copy[areasAt] = bad;
        }),
      );
      expect(error.code).toBe("invalid-field");
      expect(error.message).toContain("triangle area not in 1-8");
    }
  });

  it("rejects a row kind 4", () => {
    const error = failure(
      patched((_v, copy) => {
        copy[rowsAt] = 4;
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("row kind");
  });

  it("rejects a trailing byte", () => {
    const longer = new Uint8Array(bytes.length + 1);
    longer.set(bytes);
    const error = failure(longer);
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("trailing");
  });

  it("rejects non-zero flags", () => {
    const error = failure(
      patched((v) => {
        v.setUint32(60, 1, true);
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("flags 1, expected 0");
  });

  it("rejects a header size other than 64", () => {
    const error = failure(
      patched((v) => {
        v.setUint16(6, 72, true);
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("header size 72, expected 64");
  });

  it("rejects a raster side other than 512", () => {
    const error = failure(
      patched((v) => {
        v.setUint16(18, 256, true);
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("raster side 256, expected 512");
  });

  it("rejects a link area other than 6", () => {
    const error = failure(
      patched((_v, copy) => {
        copy[linksAt + 28] = 5;
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("link area not 6");
  });

  it("rejects a non-finite link coordinate", () => {
    const error = failure(
      patched((v) => {
        v.setFloat32(linksAt, Number.NaN, true);
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("link coordinate not finite");
  });

  it("lists both problems of a copy with two faults in one error", () => {
    const error = failure(
      patched((_v, copy) => {
        copy[rasterAt + 2] = 9;
        copy[rowsAt] = 4;
      }),
    );
    expect(error.code).toBe("invalid-field");
    expect(error.message).toContain("raster class");
    expect(error.message).toContain("row kind");
    expect(error.message).toContain("; ");
  });
});

describe("parseWwlk on mutated input", () => {
  it("throws only FormatError, whatever bytes change", () => {
    let seed = 0x9e3779b9;
    const next = (): number => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
      return seed / 0x1_0000_0000;
    };
    for (let round = 0; round < 400; round += 1) {
      const copy = bytes.slice();
      const flips = 1 + Math.floor(next() * 4);
      for (let k = 0; k < flips; k += 1) {
        copy[Math.floor(next() * copy.length)] = Math.floor(next() * 256);
      }
      const cut = next() < 0.2 ? copy.slice(0, Math.floor(next() * copy.length)) : copy;
      try {
        const tile = parseWwlk(cut, expected);
        expect(tile.raster.length).toBe(512 * 512);
      } catch (error) {
        expect(error).toBeInstanceOf(FormatError);
      }
    }
  });
});

describe("decodeRasterRuns", () => {
  it("re-encodes to the input runs for random valid run lists", () => {
    let seed = 12345;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    const classes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 16, 17, 18];
    for (let round = 0; round < 50; round += 1) {
      const runs: [number, number][] = [];
      let left = 512 * 512;
      let previous = -1;
      while (left > 0) {
        const length = Math.min(left, 1 + Math.floor(next() * (next() < 0.1 ? 65535 : 3000)));
        let value = classes[Math.floor(next() * classes.length)] as number;
        if (value === previous) {
          value = classes[(classes.indexOf(value) + 1) % classes.length] as number;
        }
        runs.push([length, value]);
        previous = value;
        left -= length;
      }
      const decoded = decodeRasterRuns(runSection(runs));
      expect(decoded.problems).toEqual([]);
      expect(reencode(decoded.raster)).toEqual(runs);
    }
  });

  it("reports a section that stops short of 262,144 cells", () => {
    const decoded = decodeRasterRuns(runSection([[100, 8]]));
    expect(decoded.problems.join(";")).toContain("sum to 100");
  });

  it("keeps the in-range part of an overshooting run and reports the sum", () => {
    const decoded = decodeRasterRuns(
      runSection([
        [65535, 8],
        [65535, 8],
        [65535, 8],
        [65535, 8],
        [10, 5],
      ]),
    );
    expect(decoded.raster).toHaveLength(512 * 512);
    expect(decoded.raster[262139]).toBe(8);
    expect(Array.from(decoded.raster.subarray(262140))).toEqual([5, 5, 5, 5]);
    expect(decoded.problems.join(";")).toContain("sum to 262150");
  });
});
