/**
 * Reader of the walk `index.json` (route design part 00 Table 6.1, part 02 section 7.3).
 *
 * This module is pure: no WebGPU, DOM or global reads.
 */

import { FormatError } from "../formats/format-error.js";

/** One cell of a walk index. */
export interface WalkIndexCell {
  readonly wx: number;
  readonly wy: number;
  readonly ax: number;
  readonly ay: number;
  readonly status: "baked" | "empty" | "failed" | "pending";
  readonly file: string | null;
  readonly bytes: number | null;
  readonly sha256: string | null;
}

/** A parsed walk index. */
export interface WalkIndex {
  readonly mapId: number;
  readonly navGeneration: string;
  readonly settingsHash: string;
  readonly cells: readonly WalkIndexCell[];
}

/** Format name used in errors. */
const FORMAT = "walk index.json";

/** Statuses of a cell. */
const STATUSES: ReadonlySet<string> = new Set(["baked", "empty", "failed", "pending"]);

/** 16 lowercase hex characters. */
const HEX16 = /^[0-9a-f]{16}$/;

/** 64 lowercase hex characters. */
const HEX64 = /^[0-9a-f]{64}$/;

/**
 * Tells whether a value is a plain JSON object.
 *
 * @param value - Any value.
 * @returns True for a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Tells whether a value is an integer in a range.
 *
 * @param value - Any value.
 * @param min - Smallest allowed.
 * @param max - Largest allowed.
 * @returns True for an integer within `[min, max]`.
 */
function isIntIn(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Reads one cell, appending every problem to the list.
 *
 * @param raw - The JSON value of the cell.
 * @param path - JSON pointer of the cell, for messages.
 * @param problems - Problem list.
 * @returns The cell, or `null` when a problem makes it unusable.
 */
function readCell(raw: unknown, path: string, problems: string[]): WalkIndexCell | null {
  if (!isRecord(raw)) {
    problems.push(`${path}: not an object`);
    return null;
  }
  const before = problems.length;
  const wx = raw["wx"];
  const wy = raw["wy"];
  const ax = raw["ax"];
  const ay = raw["ay"];
  const status = raw["status"];
  if (!isIntIn(wx, 0, 65535)) {
    problems.push(`${path}/wx: not an integer 0 to 65535`);
  }
  if (!isIntIn(wy, 0, 65535)) {
    problems.push(`${path}/wy: not an integer 0 to 65535`);
  }
  if (!isIntIn(ax, 0, 63)) {
    problems.push(`${path}/ax: not an integer 0 to 63`);
  }
  if (!isIntIn(ay, 0, 63)) {
    problems.push(`${path}/ay: not an integer 0 to 63`);
  }
  if (typeof status !== "string" || !STATUSES.has(status)) {
    problems.push(`${path}/status: not baked, empty, failed or pending`);
    return null;
  }
  const hasFile = status === "baked" || status === "empty";
  const file = raw["file"];
  const bytes = raw["bytes"];
  const sha256 = raw["sha256"];
  if (hasFile) {
    if (typeof file !== "string") {
      problems.push(`${path}/file: required for ${status}`);
    }
    if (!isIntIn(bytes, 1, Number.MAX_SAFE_INTEGER)) {
      problems.push(`${path}/bytes: required for ${status}, a positive integer`);
    }
    if (typeof sha256 !== "string" || !HEX64.test(sha256)) {
      problems.push(`${path}/sha256: required for ${status}, 64 lowercase hex`);
    } else if (typeof file === "string" && isIntIn(wx, 0, 65535) && isIntIn(wy, 0, 65535)) {
      const expectedName = `${String(wx)}_${String(wy)}-${sha256.slice(0, 16)}.wwlk`;
      if (file !== expectedName) {
        problems.push(`${path}/file: does not match the cell and sha256`);
      }
    }
  } else {
    for (const [key, value] of [
      ["file", file],
      ["bytes", bytes],
      ["sha256", sha256],
    ] as const) {
      if (value !== undefined && value !== null) {
        problems.push(`${path}/${key}: must be absent for ${status}`);
      }
    }
  }
  if (problems.length > before) {
    return null;
  }
  return {
    wx: wx as number,
    wy: wy as number,
    ax: ax as number,
    ay: ay as number,
    status: status as WalkIndexCell["status"],
    file: hasFile ? (file as string) : null,
    bytes: hasFile ? (bytes as number) : null,
    sha256: hasFile ? (sha256 as string) : null,
  };
}

/**
 * Parses a walk `index.json`: `version` 1, `format: "wwlk"`, the map id, and per cell the fields above (`file`,
 * `bytes`, `sha256` present exactly for `baked` and `empty`; `sha256` 64 lowercase hex; `file` equal to
 * `{wx}_{wy}-{first 16 hex}.wwlk`), cells sorted by `(wy, wx)` without repeats, `navGeneration` and `settingsHash`
 * 16 lowercase hex. Every problem is listed.
 *
 * @param json - The parsed JSON.
 * @param mapId - The map the index must belong to.
 * @returns The index.
 * @throws {FormatError} `unsupported-version` or `invalid-field`, with every problem joined by `"; "`.
 */
export function parseWalkIndex(json: unknown, mapId: number): WalkIndex {
  if (!isRecord(json)) {
    throw new FormatError(FORMAT, "invalid-field", "the document is not an object");
  }
  const problems: string[] = [];
  const hasBadVersion = json["version"] !== 1;
  if (hasBadVersion) {
    problems.push(`/version: ${String(json["version"])} is not supported, expected 1`);
  }
  if (json["format"] !== "wwlk") {
    problems.push(`/format: expected "wwlk"`);
  }
  if (json["mapId"] !== mapId) {
    problems.push(`/mapId: expected ${String(mapId)}`);
  }
  const navGeneration = json["navGeneration"];
  const settingsHash = json["settingsHash"];
  if (typeof navGeneration !== "string" || !HEX16.test(navGeneration)) {
    problems.push("/navGeneration: not 16 lowercase hex");
  }
  if (typeof settingsHash !== "string" || !HEX16.test(settingsHash)) {
    problems.push("/settingsHash: not 16 lowercase hex");
  }
  const rawCells = json["cells"];
  const cells: WalkIndexCell[] = [];
  if (!Array.isArray(rawCells)) {
    problems.push("/cells: not an array");
  } else {
    let previous: WalkIndexCell | null = null;
    rawCells.forEach((raw: unknown, position: number) => {
      const cell = readCell(raw, `/cells/${String(position)}`, problems);
      if (cell === null) {
        return;
      }
      if (previous !== null) {
        const isSame = previous.wy === cell.wy && previous.wx === cell.wx;
        const isBefore = cell.wy < previous.wy || (cell.wy === previous.wy && cell.wx < previous.wx);
        if (isSame) {
          problems.push(`/cells/${String(position)}: duplicate cell`);
        } else if (isBefore) {
          problems.push(`/cells/${String(position)}: cells not sorted by (wy, wx)`);
        }
      }
      previous = cell;
      cells.push(cell);
    });
  }
  if (problems.length > 0) {
    const code = hasBadVersion ? "unsupported-version" : "invalid-field";
    throw new FormatError(FORMAT, code, problems.join("; "));
  }
  return {
    mapId,
    navGeneration: navGeneration as string,
    settingsHash: settingsHash as string,
    cells,
  };
}
