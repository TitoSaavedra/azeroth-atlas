/**
 * `WWLK` v1 reader: the walkability tile of one walk cell (route design part 02 section 7.2).
 *
 * Little-endian. A 64-byte header, then seven sections each on a 4-byte boundary: raster runs, surface vertices,
 * indices, areas, sources, links and source rows. This module is pure: no WebGPU, DOM or global reads.
 */

import { TILE_YD } from "../tiles/client-frame.js";
import { FormatError, type FormatErrorCode } from "./format-error.js";

/** Raster classes of part 02 section 7.2: 0 void, 1 to 8 the areas of part 00 Table 3.1, 16 TooSteep, 17 Hole, 18 Obstructed. */
export type WwlkRasterClass = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 16 | 17 | 18;

/** The cell a file must describe; taken from the walk index entry. */
export interface WwlkExpected {
  readonly mapId: number;
  readonly ax: number;
  readonly ay: number;
  readonly wx: number;
  readonly wy: number;
}

/** A decoded `WWLK` v1 file, frame F; z values are bias-corrected as stored. */
export interface WwlkTile {
  readonly header: {
    readonly mapId: number;
    readonly ax: number;
    readonly ay: number;
    readonly wx: number;
    readonly wy: number;
    readonly surfaceBiasYd: number;
    readonly zMin: number;
    readonly zMax: number;
    readonly wnavSha8: Uint8Array;
  };
  /** 512 x 512 classes, row-major, row 0 north (part 00 Table 2.1). */
  readonly raster: Uint8Array;
  /** Surface vertices: south, east (yards, dequantised `u16 / 65535 * TILE_YD`), z; 3 floats per vertex. */
  readonly vertices: Float32Array;
  /** Triangle vertex indices, 3 per triangle. */
  readonly indices: Uint32Array;
  /** Area id per triangle (1 to 8). */
  readonly areas: Uint8Array;
  /** Source row index per triangle; `0xFFFF_FFFF` = no placement by nature, `0xFFFF_FFFE` = not found (L107). */
  readonly sources: Uint32Array;
  /** Off-mesh links: end a and end b as (south, east, z). */
  readonly links: readonly {
    readonly a: readonly [number, number, number];
    readonly b: readonly [number, number, number];
    readonly linkId: number;
    readonly bidirectional: boolean;
  }[];
  /** Placement rows the triangles point at. */
  readonly sourceRows: readonly {
    readonly kind: 1 | 2 | 3;
    readonly group: number;
    readonly uniqueId: number;
    readonly fileId: number;
    readonly positionZ: number;
    readonly boundsMaxZ: number;
    readonly extentYd: number;
  }[];
}

/** Format name used in errors. */
const FORMAT = "WWLK";

/** Header size in bytes. */
const HEADER_BYTES = 64;

/** Raster side in cells. */
export const WWLK_RASTER_SIDE = 512;

/** Cells of the raster. */
export const WWLK_RASTER_CELLS = WWLK_RASTER_SIDE * WWLK_RASTER_SIDE;

/** Source index of a triangle with no placement by nature. */
export const WWLK_SOURCE_NONE = 0xffff_ffff;

/** Source index of a triangle whose placement was not found. */
export const WWLK_SOURCE_NOT_FOUND = 0xffff_fffe;

/** Link area id. */
const LINK_AREA = 6;

/** Bytes of one raster run. */
const RUN_BYTES = 4;

/** Valid raster classes (6 is allowed by the format although the baker never produces it). */
const RASTER_CLASSES_ALLOWED: ReadonlySet<number> = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 16, 17, 18]);

/** Precedence of error codes when a parse has several problems. */
const CODE_ORDER: readonly FormatErrorCode[] = ["bad-magic", "unsupported-version", "truncated", "invalid-field"];

/** One problem found while parsing. */
interface Problem {
  readonly code: FormatErrorCode;
  readonly message: string;
}

/** Counts the elements that break one rule and remembers the first. */
class Tally {
  count = 0;
  first = -1;

  /**
   * Records one offending element.
   *
   * @param index - Index of the element.
   */
  hit(index: number): void {
    if (this.count === 0) {
      this.first = index;
    }
    this.count += 1;
  }

  /**
   * Adds the summary to the list when anything was recorded.
   *
   * @param problems - Problem list.
   * @param label - What the rule is.
   */
  report(problems: Problem[], label: string): void {
    if (this.count > 0) {
      problems.push({
        code: "invalid-field",
        message: `${label}: ${String(this.count)} offending (first at ${String(this.first)})`,
      });
    }
  }
}

/**
 * Throws one {@link FormatError} for a list of problems.
 *
 * @param problems - Problems, at least one.
 * @param offset - Optional byte offset.
 * @returns Never.
 * @throws {FormatError} With the first applicable code of the precedence and every message joined by `"; "`.
 */
function throwProblems(problems: readonly Problem[], offset?: number): never {
  const code = CODE_ORDER.find((candidate) => problems.some((p) => p.code === candidate)) ?? "invalid-field";
  const message = problems.map((p) => p.message).join("; ");
  throw new FormatError(FORMAT, code, message, offset);
}

/**
 * Rounds up to a 4-byte boundary.
 *
 * @param value - Offset.
 * @returns The next multiple of 4.
 */
function align4(value: number): number {
  return Math.ceil(value / 4) * 4;
}

/** Result of {@link decodeRasterRuns}. */
export interface RasterDecode {
  /** 512 x 512 classes. Cells not covered by a run stay 0. */
  readonly raster: Uint8Array;
  /** Every problem found, empty when the section is valid. */
  readonly problems: readonly string[];
}

/**
 * Expands the raster section: runs of `(u16 length 1..=65535, u8 class, u8 0)`, row-major, row 0 north.
 *
 * @param section - The raster section bytes, a multiple of 4 long.
 * @returns The raster and every problem: a zero length, a reserved class, a non-zero pad byte, a length sum other than
 *   262,144.
 */
export function decodeRasterRuns(section: Uint8Array): RasterDecode {
  const view = new DataView(section.buffer, section.byteOffset, section.byteLength);
  const raster = new Uint8Array(WWLK_RASTER_CELLS);
  const problems: string[] = [];
  const zeroLength = new Tally();
  const badClass = new Tally();
  const badPad = new Tally();
  const runCount = Math.floor(section.byteLength / RUN_BYTES);
  let position = 0;
  let total = 0;
  for (let run = 0; run < runCount; run += 1) {
    const at = run * RUN_BYTES;
    const length = view.getUint16(at, true);
    const rasterClass = section[at + 2] as number;
    if (length === 0) {
      zeroLength.hit(run);
    }
    if (!RASTER_CLASSES_ALLOWED.has(rasterClass)) {
      badClass.hit(run);
    }
    if (section[at + 3] !== 0) {
      badPad.hit(run);
    }
    total += length;
    const room = WWLK_RASTER_CELLS - position;
    const fill = Math.min(length, room);
    if (fill > 0) {
      raster.fill(rasterClass, position, position + fill);
      position += fill;
    }
  }
  const collected: Problem[] = [];
  zeroLength.report(collected, "raster run length 0");
  badClass.report(collected, "raster class not in 0-8, 16-18");
  badPad.report(collected, "raster run pad byte not 0");
  for (const problem of collected) {
    problems.push(problem.message);
  }
  if (total !== WWLK_RASTER_CELLS) {
    problems.push(`raster runs sum to ${String(total)}, expected ${String(WWLK_RASTER_CELLS)}`);
  }
  return { raster, problems };
}

/**
 * Parses `WWLK` v1. Checks, every problem listed in one error: magic `WWLK`; version 1 (else `unsupported-version`);
 * header size 64; raster side 512; header map id, ADT and world cell equal `expected`; RLE run lengths 1 to 65,535
 * summing to 262,144; every class in `WwlkRasterClass`; sections 4-byte aligned and inside the buffer; indices below the
 * vertex count; areas 1 to 8; source indices below the row count or one of `0xFFFF_FFFF`, `0xFFFF_FFFE`; row kinds 1 to 3;
 * exact length. Also rejected: non-zero flags, non-finite floats, a link area other than 6, a WMO row without a finite
 * extent.
 *
 * @param bytes - The file.
 * @param expected - The cell the file must describe.
 * @returns The decoded tile.
 * @throws {FormatError} `bad-magic`, `unsupported-version`, `truncated` or `invalid-field`, with the list of problems.
 */
export function parseWwlk(bytes: Uint8Array, expected: WwlkExpected): WwlkTile {
  if (bytes.byteLength < HEADER_BYTES) {
    throwProblems([{ code: "truncated", message: `file has ${String(bytes.byteLength)} bytes, header needs 64` }], 0);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isMagic = bytes[0] === 0x57 && bytes[1] === 0x57 && bytes[2] === 0x4c && bytes[3] === 0x4b;
  if (!isMagic) {
    throwProblems([{ code: "bad-magic", message: "magic is not WWLK" }], 0);
  }
  const version = view.getUint16(4, true);
  if (version !== 1) {
    throwProblems([{ code: "unsupported-version", message: `version ${String(version)} is not supported` }], 4);
  }
  const problems: Problem[] = [];
  const invalid = (message: string): void => {
    problems.push({ code: "invalid-field", message });
  };
  const headerSize = view.getUint16(6, true);
  const side = view.getUint16(18, true);
  if (headerSize !== HEADER_BYTES) {
    invalid(`header size ${String(headerSize)}, expected 64`);
  }
  if (side !== WWLK_RASTER_SIDE) {
    invalid(`raster side ${String(side)}, expected 512`);
  }
  const mapId = view.getUint32(8, true);
  const ax = view.getUint8(12);
  const ay = view.getUint8(13);
  const wx = view.getUint16(14, true);
  const wy = view.getUint16(16, true);
  const cellChecks: readonly [string, number, number][] = [
    ["map id", mapId, expected.mapId],
    ["ax", ax, expected.ax],
    ["ay", ay, expected.ay],
    ["wx", wx, expected.wx],
    ["wy", wy, expected.wy],
  ];
  for (const [name, found, wanted] of cellChecks) {
    if (found !== wanted) {
      invalid(`${name} ${String(found)}, expected ${String(wanted)}`);
    }
  }
  const rasterBytes = view.getUint32(28, true);
  const vertexCount = view.getUint32(32, true);
  const triangleCount = view.getUint32(36, true);
  const linkCount = view.getUint32(40, true);
  const rowCount = view.getUint32(44, true);
  const surfaceBiasYd = view.getFloat32(48, true);
  const zMin = view.getFloat32(52, true);
  const zMax = view.getFloat32(56, true);
  const flags = view.getUint32(60, true);
  if (flags !== 0) {
    invalid(`flags ${String(flags)}, expected 0`);
  }
  for (const [name, value] of [
    ["surfaceBiasYd", surfaceBiasYd],
    ["zMin", zMin],
    ["zMax", zMax],
  ] as const) {
    if (!Number.isFinite(value)) {
      invalid(`${name} is not finite`);
    }
  }
  if (rasterBytes % RUN_BYTES !== 0) {
    invalid(`raster section ${String(rasterBytes)} bytes is not a multiple of 4`);
  }

  const rasterAt = HEADER_BYTES;
  const verticesAt = align4(rasterAt + rasterBytes);
  const indicesAt = align4(verticesAt + vertexCount * 8);
  const areasAt = align4(indicesAt + triangleCount * 12);
  const sourcesAt = align4(areasAt + triangleCount);
  const linksAt = align4(sourcesAt + triangleCount * 4);
  const rowsAt = align4(linksAt + linkCount * 32);
  const end = rowsAt + rowCount * 24;
  if (end > bytes.byteLength) {
    problems.push({
      code: "truncated",
      message: `sections need ${String(end)} bytes, file has ${String(bytes.byteLength)}`,
    });
    throwProblems(problems, bytes.byteLength);
  }
  if (end < bytes.byteLength) {
    invalid(`${String(bytes.byteLength - end)} trailing bytes after the last section`);
  }

  const decoded = decodeRasterRuns(bytes.subarray(rasterAt, rasterAt + rasterBytes));
  for (const message of decoded.problems) {
    invalid(message);
  }

  const vertices = new Float32Array(vertexCount * 3);
  const badVertexZ = new Tally();
  for (let v = 0; v < vertexCount; v += 1) {
    const at = verticesAt + v * 8;
    vertices[v * 3] = (view.getUint16(at + 2, true) / 65535) * TILE_YD;
    vertices[v * 3 + 1] = (view.getUint16(at, true) / 65535) * TILE_YD;
    const z = view.getFloat32(at + 4, true);
    vertices[v * 3 + 2] = z;
    if (!Number.isFinite(z)) {
      badVertexZ.hit(v);
    }
  }
  badVertexZ.report(problems, "vertex z not finite");

  const indices = new Uint32Array(triangleCount * 3);
  const badIndex = new Tally();
  for (let i = 0; i < indices.length; i += 1) {
    const value = view.getUint32(indicesAt + i * 4, true);
    indices[i] = value;
    if (value >= vertexCount) {
      badIndex.hit(i);
    }
  }
  badIndex.report(problems, "index not below the vertex count");

  const areas = new Uint8Array(triangleCount);
  const badArea = new Tally();
  const badSource = new Tally();
  const sources = new Uint32Array(triangleCount);
  for (let t = 0; t < triangleCount; t += 1) {
    const area = bytes[areasAt + t] as number;
    areas[t] = area;
    if (area < 1 || area > 8) {
      badArea.hit(t);
    }
    const source = view.getUint32(sourcesAt + t * 4, true);
    sources[t] = source;
    const isSentinel = source === WWLK_SOURCE_NONE || source === WWLK_SOURCE_NOT_FOUND;
    if (!isSentinel && source >= rowCount) {
      badSource.hit(t);
    }
  }
  badArea.report(problems, "triangle area not in 1-8");
  badSource.report(problems, "source index not a row or a sentinel");

  const links: WwlkTile["links"][number][] = [];
  const badLinkFloat = new Tally();
  const badLinkArea = new Tally();
  const badBidirectional = new Tally();
  for (let l = 0; l < linkCount; l += 1) {
    const at = linksAt + l * 32;
    const floats = [0, 1, 2, 3, 4, 5].map((k) => view.getFloat32(at + k * 4, true));
    if (!floats.every((value) => Number.isFinite(value))) {
      badLinkFloat.hit(l);
    }
    if (view.getUint8(at + 28) !== LINK_AREA) {
      badLinkArea.hit(l);
    }
    const bidirectional = view.getUint8(at + 29);
    if (bidirectional > 1) {
      badBidirectional.hit(l);
    }
    links.push({
      a: [floats[0] as number, floats[1] as number, floats[2] as number],
      b: [floats[3] as number, floats[4] as number, floats[5] as number],
      linkId: view.getUint32(at + 24, true),
      bidirectional: bidirectional === 1,
    });
  }
  badLinkFloat.report(problems, "link coordinate not finite");
  badLinkArea.report(problems, "link area not 6");
  badBidirectional.report(problems, "link bidirectional flag not 0 or 1");

  const sourceRows: WwlkTile["sourceRows"][number][] = [];
  const badKind = new Tally();
  const badPlacement = new Tally();
  for (let r = 0; r < rowCount; r += 1) {
    const at = rowsAt + r * 24;
    const kind = view.getUint8(at);
    const positionZ = view.getFloat32(at + 12, true);
    const extentYd = view.getFloat32(at + 20, true);
    if (kind < 1 || kind > 3) {
      badKind.hit(r);
    }
    const needsExtent = kind === 1;
    if (!Number.isFinite(positionZ) || (needsExtent && !Number.isFinite(extentYd))) {
      badPlacement.hit(r);
    }
    sourceRows.push({
      kind: kind as 1 | 2 | 3,
      group: view.getUint16(at + 2, true),
      uniqueId: view.getUint32(at + 4, true),
      fileId: view.getUint32(at + 8, true),
      positionZ,
      boundsMaxZ: view.getFloat32(at + 16, true),
      extentYd,
    });
  }
  badKind.report(problems, "source row kind not 1-3");
  badPlacement.report(problems, "source row positionZ not finite, or WMO extent not finite");

  if (problems.length > 0) {
    throwProblems(problems);
  }
  return {
    header: {
      mapId,
      ax,
      ay,
      wx,
      wy,
      surfaceBiasYd,
      zMin,
      zMax,
      wnavSha8: bytes.slice(20, 28),
    },
    raster: decoded.raster,
    vertices,
    indices,
    areas,
    sources,
    links,
    sourceRows,
  };
}
