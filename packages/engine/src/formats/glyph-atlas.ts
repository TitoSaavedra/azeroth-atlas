/**
 * Versioned MSDF glyph atlas metrics schema (`glyphs/metrics.json`) and its runtime validator.
 *
 * The build script (`scripts/build-ui-atlases.mjs`) writes a version 1 metrics JSON next to the MSDF atlas PNG.
 * Readers accept only version 1 and reject unknown versions or malformed fields with a {@link FormatError}.
 *
 * This module is pure.
 */

import { FormatError } from "./format-error.js";

/** Format name used in errors for glyph atlas metrics. */
const FORMAT = "glyphs/metrics.json";

/** Version of `glyphs/metrics.json` this reader accepts. */
export const GLYPH_ATLAS_VERSION = 1;

/**
 * Required character set for Spanish and English map labels: printable ASCII (`0x20..0x7E`) plus Spanish accented
 * letters, inverted punctuation, ellipsis, middle dot, en/em dashes, and degree sign.
 */
export const REQUIRED_CHARSET_ES_EN =
  " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~" +
  "áéíóúüñÁÉÍÓÚÜÑ¿¡…·–—°";

/** Axis-aligned rectangle in em or texel coordinates. */
export interface GlyphBounds {
  /** Left edge. */
  readonly left: number;
  /** Bottom edge. */
  readonly bottom: number;
  /** Right edge. */
  readonly right: number;
  /** Top edge. */
  readonly top: number;
}

/** Atlas texture dimensions and MSDF encoding parameters. */
export interface GlyphAtlasInfo {
  /** Atlas width in texels, positive integer. */
  readonly width: number;
  /** Atlas height in texels, positive integer. */
  readonly height: number;
  /** Signed distance field range in texels, positive finite number. */
  readonly distanceRange: number;
  /** Nominal em size in texels used during atlas generation, positive finite number. */
  readonly size: number;
}

/** Font-wide vertical metrics in em units. */
export interface GlyphFontMetrics {
  /** Line height in em units, positive finite number. */
  readonly lineHeight: number;
  /** Ascender above baseline in em units. */
  readonly ascender: number;
  /** Descender below baseline in em units (typically negative). */
  readonly descender: number;
}

/** Shaping and atlas metrics for one Unicode codepoint. */
export interface GlyphMetric {
  /** Unicode codepoint (`>= 0`, integer). */
  readonly codepoint: number;
  /** Single-codepoint UTF-8 character matching `codepoint`. */
  readonly char: string;
  /** Horizontal advance in em units (`>= 0`). */
  readonly advance: number;
  /** Glyph quad bounds in em units relative to the pen origin. Absent for whitespace. */
  readonly planeBounds?: GlyphBounds;
  /** Glyph rectangle in atlas texel coordinates. Absent for whitespace. */
  readonly atlasBounds?: GlyphBounds;
}

/** Parsed `glyphs/metrics.json`, version 1. */
export interface GlyphAtlasMetrics {
  /** Always `1`. */
  readonly version: 1;
  /** Font family name. */
  readonly fontFamily: string;
  /** Atlas dimensions and MSDF parameters. */
  readonly atlas: GlyphAtlasInfo;
  /** Font-wide vertical metrics. */
  readonly metrics: GlyphFontMetrics;
  /** Per-codepoint glyph entries. */
  readonly glyphs: readonly GlyphMetric[];
}

/**
 * Validates a glyph atlas metrics JSON document.
 *
 * @param json - Parsed JSON value.
 * @returns The validated glyph atlas metrics.
 * @throws {FormatError} With code `unsupported-version` for unknown versions, or `invalid-index` when a field is
 * missing, has the wrong type, is out of bounds, or duplicates a codepoint.
 */
export function parseGlyphAtlasMetrics(json: unknown): GlyphAtlasMetrics {
  const root = expectObject(json, "$");
  const version = root["version"];
  if (typeof version !== "number" || !Number.isInteger(version)) {
    throw new FormatError(FORMAT, "invalid-index", "$.version must be an integer");
  }
  if (version !== GLYPH_ATLAS_VERSION) {
    throw new FormatError(
      FORMAT,
      "unsupported-version",
      `version ${String(version)}, this reader reads ${String(GLYPH_ATLAS_VERSION)}`,
    );
  }

  const fontFamily = expectNonEmptyString(root, "fontFamily", "$");
  const atlasObj = expectObject(root["atlas"], "$.atlas");
  const width = expectPositiveInteger(atlasObj, "width", "$.atlas");
  const height = expectPositiveInteger(atlasObj, "height", "$.atlas");
  const distanceRange = expectPositiveNumber(atlasObj, "distanceRange", "$.atlas");
  const size = expectPositiveNumber(atlasObj, "size", "$.atlas");
  const atlas: GlyphAtlasInfo = { width, height, distanceRange, size };

  const metricsObj = expectObject(root["metrics"], "$.metrics");
  const metrics: GlyphFontMetrics = {
    lineHeight: expectPositiveNumber(metricsObj, "lineHeight", "$.metrics"),
    ascender: expectFiniteNumber(metricsObj, "ascender", "$.metrics"),
    descender: expectFiniteNumber(metricsObj, "descender", "$.metrics"),
  };

  const rawGlyphs = root["glyphs"];
  if (!Array.isArray(rawGlyphs)) {
    throw new FormatError(FORMAT, "invalid-index", "$.glyphs must be an array");
  }

  const seen = new Set<number>();
  const glyphs: GlyphMetric[] = [];
  for (let i = 0; i < rawGlyphs.length; i++) {
    const path = `$.glyphs[${String(i)}]`;
    const entry = expectObject(rawGlyphs[i], path);
    const codepoint = expectNonNegativeInteger(entry, "codepoint", path);
    if (codepoint > 0x10ffff) {
      throw new FormatError(FORMAT, "invalid-index", `${path}.codepoint exceeds Unicode maximum`);
    }
    if (seen.has(codepoint)) {
      throw new FormatError(FORMAT, "invalid-index", `${path}.codepoint ${String(codepoint)} is duplicated`);
    }
    seen.add(codepoint);

    const char = expectString(entry, "char", path);
    if (char !== String.fromCodePoint(codepoint)) {
      throw new FormatError(FORMAT, "invalid-index", `${path}.char does not match codepoint ${String(codepoint)}`);
    }

    const advance = expectNonNegativeNumber(entry, "advance", path);
    const planeBounds = optionalBounds(entry, "planeBounds", path);
    const atlasBounds = optionalBounds(entry, "atlasBounds", path);
    if (atlasBounds !== undefined) {
      if (atlasBounds.left < 0 || atlasBounds.bottom < 0 || atlasBounds.right > width || atlasBounds.top > height) {
        throw new FormatError(FORMAT, "invalid-index", `${path}.atlasBounds exceeds atlas dimensions`);
      }
    }

    glyphs.push({
      codepoint,
      char,
      advance,
      ...(planeBounds === undefined ? {} : { planeBounds }),
      ...(atlasBounds === undefined ? {} : { atlasBounds }),
    });
  }

  return {
    version: 1,
    fontFamily,
    atlas,
    metrics,
    glyphs,
  };
}

/**
 * Returns characters from `charset` that are missing from a parsed glyph atlas.
 *
 * @param metrics - Validated glyph atlas metrics.
 * @param charset - Required character string. Defaults to {@link REQUIRED_CHARSET_ES_EN}.
 * @returns Array of missing characters in charset order (empty when coverage is complete).
 */
export function missingRequiredGlyphs(metrics: GlyphAtlasMetrics, charset: string = REQUIRED_CHARSET_ES_EN): string[] {
  const present = new Set<number>();
  for (const glyph of metrics.glyphs) {
    present.add(glyph.codepoint);
  }
  const missing: string[] = [];
  for (const ch of charset) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && !present.has(cp)) {
      missing.push(ch);
    }
  }
  return missing;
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
 * Reads a string field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The string value.
 * @throws {FormatError} With code `invalid-index` when the field is not a string.
 */
function expectString(object: Record<string, unknown>, key: string, path: string): string {
  const value = object[key];
  if (typeof value !== "string") {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be a string`);
  }
  return value;
}

/**
 * Reads a non-empty string field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The non-empty string value.
 * @throws {FormatError} With code `invalid-index` when the field is missing or empty.
 */
function expectNonEmptyString(object: Record<string, unknown>, key: string, path: string): string {
  const value = expectString(object, key, path);
  if (value.trim().length === 0) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must not be empty`);
  }
  return value;
}

/**
 * Reads a finite number field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The finite number.
 * @throws {FormatError} With code `invalid-index` when the field is not a finite number.
 */
function expectFiniteNumber(object: Record<string, unknown>, key: string, path: string): number {
  const value = object[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be a finite number`);
  }
  return value;
}

/**
 * Reads a positive finite number field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The positive finite number.
 * @throws {FormatError} With code `invalid-index` when the field is not positive and finite.
 */
function expectPositiveNumber(object: Record<string, unknown>, key: string, path: string): number {
  const value = expectFiniteNumber(object, key, path);
  if (value <= 0) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be positive`);
  }
  return value;
}

/**
 * Reads a non-negative finite number field.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The non-negative finite number.
 * @throws {FormatError} With code `invalid-index` when the field is negative or not finite.
 */
function expectNonNegativeNumber(object: Record<string, unknown>, key: string, path: string): number {
  const value = expectFiniteNumber(object, key, path);
  if (value < 0) {
    throw new FormatError(FORMAT, "invalid-index", `${path}.${key} must be non-negative`);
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
 * Reads an optional {@link GlyphBounds} field and verifies `left <= right` and `bottom <= top`.
 *
 * @param object - Parent object.
 * @param key - Field name.
 * @param path - JSON path of the parent.
 * @returns The bounds, or `undefined` when absent.
 * @throws {FormatError} With code `invalid-index` when present but malformed or inverted.
 */
function optionalBounds(object: Record<string, unknown>, key: string, path: string): GlyphBounds | undefined {
  const raw = object[key];
  if (raw === undefined) {
    return undefined;
  }
  const subPath = `${path}.${key}`;
  const boundsObj = expectObject(raw, subPath);
  const left = expectFiniteNumber(boundsObj, "left", subPath);
  const bottom = expectFiniteNumber(boundsObj, "bottom", subPath);
  const right = expectFiniteNumber(boundsObj, "right", subPath);
  const top = expectFiniteNumber(boundsObj, "top", subPath);
  if (left > right || bottom > top) {
    throw new FormatError(FORMAT, "invalid-index", `${subPath} must satisfy left <= right and bottom <= top`);
  }
  return { left, bottom, right, top };
}
