/**
 * Versioned icon atlas index schema (`icons/index.json`) and its runtime validator.
 *
 * The build script (`scripts/build-ui-atlases.mjs`) writes a version 1 index JSON next to the KTX2 icon atlas.
 * Readers accept only version 1 and reject unknown versions or malformed fields with a {@link FormatError}.
 *
 * This module is pure.
 */

import { FormatError } from "./format-error.js";

/** Format name used in errors for icon atlas indexes. */
const FORMAT = "icons/index.json";

/** Version of `icons/index.json` this reader accepts. */
export const ICON_ATLAS_VERSION = 1;

/** Atlas image dimensions and relative file name. */
export interface IconAtlasMeta {
  /** Atlas width in texels, positive integer. */
  readonly width: number;
  /** Atlas height in texels, positive integer. */
  readonly height: number;
  /** Relative file name of the atlas texture (for example `"icons.ktx2"`). */
  readonly file: string;
}

/** One sprite rectangle inside the icon atlas. */
export interface IconSpriteRect {
  /** Left edge in texels, non-negative integer. */
  readonly x: number;
  /** Top edge in texels, non-negative integer. */
  readonly y: number;
  /** Width in texels, positive integer. */
  readonly w: number;
  /** Height in texels, positive integer. */
  readonly h: number;
  /** Optional horizontal anchor in `[0, 1]` (defaults to `0.5`). */
  readonly anchorX?: number;
  /** Optional vertical anchor in `[0, 1]` (defaults to `0.5`). */
  readonly anchorY?: number;
}

/** Parsed `icons/index.json`, version 1. */
export interface IconAtlasIndex {
  /** Always `1`. */
  readonly version: 1;
  /** Atlas metadata. */
  readonly atlas: IconAtlasMeta;
  /** Sprite rectangles keyed by semantic icon name. */
  readonly sprites: Readonly<Record<string, IconSpriteRect>>;
}

/**
 * Validates an icon atlas index JSON document.
 *
 * @param json - Parsed JSON value.
 * @returns The validated icon atlas index.
 * @throws {FormatError} With code `unsupported-version` for unknown versions, or `invalid-index` when a field is
 * missing, has the wrong type, or a sprite rectangle exceeds atlas bounds.
 */
export function parseIconAtlasIndex(json: unknown): IconAtlasIndex {
  const root = expectObject(json, "$");
  const version = root["version"];
  if (typeof version !== "number" || !Number.isInteger(version)) {
    throw new FormatError(FORMAT, "invalid-index", "$.version must be an integer");
  }
  if (version !== ICON_ATLAS_VERSION) {
    throw new FormatError(
      FORMAT,
      "unsupported-version",
      `version ${String(version)}, this reader reads ${String(ICON_ATLAS_VERSION)}`,
    );
  }

  const atlasObj = expectObject(root["atlas"], "$.atlas");
  const width = expectPositiveInteger(atlasObj, "width", "$.atlas");
  const height = expectPositiveInteger(atlasObj, "height", "$.atlas");
  const file = expectNonEmptyString(atlasObj, "file", "$.atlas");
  const atlas: IconAtlasMeta = { width, height, file };

  const spritesObj = expectObject(root["sprites"], "$.sprites");
  const sprites: Record<string, IconSpriteRect> = {};
  for (const [name, raw] of Object.entries(spritesObj)) {
    if (name.trim().length === 0) {
      throw new FormatError(FORMAT, "invalid-index", "$.sprites keys must not be empty");
    }
    const path = `$.sprites.${name}`;
    const entry = expectObject(raw, path);
    const x = expectNonNegativeInteger(entry, "x", path);
    const y = expectNonNegativeInteger(entry, "y", path);
    const w = expectPositiveInteger(entry, "w", path);
    const h = expectPositiveInteger(entry, "h", path);
    if (x + w > width || y + h > height) {
      throw new FormatError(FORMAT, "invalid-index", `${path} exceeds atlas dimensions (${width}x${height})`);
    }
    const anchorX = optionalFiniteNumber(entry, "anchorX", path);
    const anchorY = optionalFiniteNumber(entry, "anchorY", path);
    sprites[name] = {
      x,
      y,
      w,
      h,
      ...(anchorX === undefined ? {} : { anchorX }),
      ...(anchorY === undefined ? {} : { anchorY }),
    };
  }

  return {
    version: 1,
    atlas,
    sprites,
  };
}

/**
 * Asserts that a value is a plain non-array object.
 *
 * @param value - Value to check.
 * @param path - JSON path for error messages.
 * @returns The value typed as a record.
 * @throws {FormatError} With code `invalid-index` when the value is not an object.
 */
function expectObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new FormatError(FORMAT, "invalid-index", `${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * Reads a non-empty string field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The non-empty string value.
 * @throws {FormatError} With code `invalid-index` when the field is not a non-empty string.
 */
function expectNonEmptyString(object: Record<string, unknown>, key: string, path: string): string {
  const value = object[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be a non-empty string`);
  }
  return value;
}

/**
 * Reads a positive integer field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The positive integer.
 * @throws {FormatError} With code `invalid-index` when the field is not a positive integer.
 */
function expectPositiveInteger(object: Record<string, unknown>, key: string, path: string): number {
  const value = object[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be a positive integer`);
  }
  return value;
}

/**
 * Reads a non-negative integer field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The non-negative integer.
 * @throws {FormatError} With code `invalid-index` when the field is not a non-negative integer.
 */
function expectNonNegativeInteger(object: Record<string, unknown>, key: string, path: string): number {
  const value = object[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be a non-negative integer`);
  }
  return value;
}

/**
 * Reads an optional finite number field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The number, or `undefined` when absent.
 * @throws {FormatError} With code `invalid-index` when present but not a finite number.
 */
function optionalFiniteNumber(object: Record<string, unknown>, key: string, path: string): number | undefined {
  const value = object[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be a finite number`);
  }
  return value;
}
