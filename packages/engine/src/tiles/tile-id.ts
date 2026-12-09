/**
 * XYZ tile identifiers for the world grid: value type, validation, keys, parents and children.
 *
 * A tile id `{ z, x, y }` names one tile of the XYZ scheme in `world-grid.ts`. Keys use the `z/x/y` form that matches
 * the asset paths, for example `/tiles/world/8/120/64.ktx2`.
 *
 * This module is pure.
 */

import type { TileId } from "../core/tiles.js";
import { tilesPerAxis } from "./world-grid.js";

export type { TileId };

/**
 * Creates a validated tile id.
 *
 * @param z - Zoom level, a non-negative integer.
 * @param x - Tile column, `0 <= x < 2^z`.
 * @param y - Tile row, `0 <= y < 2^z`.
 * @returns A frozen tile id.
 * @throws {RangeError} When any component is not an integer in range for the zoom.
 */
export function createTileId(z: number, x: number, y: number): TileId {
  const count = tilesPerAxis(z);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= count || y >= count) {
    throw new RangeError(`tile ${z}/${x}/${y} is outside the ${count} x ${count} grid`);
  }
  return Object.freeze({ z, x, y });
}

/**
 * Returns the canonical `z/x/y` key of a tile id, used as a map key and in logs.
 *
 * @param id - Tile id to format.
 * @returns The key, for example `"8/120/64"`.
 */
export function tileKey(id: TileId): string {
  return `${id.z}/${id.x}/${id.y}`;
}

/**
 * Parses a `z/x/y` key back into a validated tile id.
 *
 * @param key - Key produced by {@link tileKey}.
 * @returns The tile id.
 * @throws {RangeError} When the key is not three integers separated by slashes, or the tile is outside its grid.
 */
export function parseTileKey(key: string): TileId {
  const parts = key.split("/");
  if (parts.length !== 3 || parts.some((part) => !/^\d+$/.test(part))) {
    throw new RangeError(`tile key must look like "z/x/y", got "${key}"`);
  }
  const [z, x, y] = parts.map((part) => Number(part));
  return createTileId(z as number, x as number, y as number);
}

/**
 * Returns the parent tile one zoom level up.
 *
 * @param id - Tile id, not at zoom 0.
 * @returns The parent tile, or `null` for the root tile at zoom 0.
 */
export function parentTileId(id: TileId): TileId | null {
  if (id.z === 0) {
    return null;
  }
  return createTileId(id.z - 1, id.x >> 1, id.y >> 1);
}

/**
 * Returns the four children of a tile one zoom level down, in the order north-west, north-east, south-west and
 * south-east.
 *
 * @param id - Tile id.
 * @returns Four child tile ids.
 */
export function childTileIds(id: TileId): readonly [TileId, TileId, TileId, TileId] {
  const z = id.z + 1;
  const x = id.x * 2;
  const y = id.y * 2;
  return [
    createTileId(z, x, y),
    createTileId(z, x + 1, y),
    createTileId(z, x, y + 1),
    createTileId(z, x + 1, y + 1),
  ];
}

/**
 * Builds the relative asset path of a tile, without a leading slash.
 *
 * @param id - Tile id.
 * @param extension - File extension including the leading dot, for example `".ktx2"` or `".png"`.
 * @returns The path, for example `"8/120/64.ktx2"`.
 */
export function tileRelativePath(id: TileId, extension: string): string {
  return `${id.z}/${id.x}/${id.y}${extension}`;
}

/**
 * Tells whether two tile ids name the same tile.
 *
 * @param a - First tile id.
 * @param b - Second tile id.
 * @returns `true` when zoom, column and row are equal.
 */
export function sameTile(a: TileId, b: TileId): boolean {
  return a.z === b.z && a.x === b.x && a.y === b.y;
}
