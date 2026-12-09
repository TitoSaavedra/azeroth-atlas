/**
 * World-grid constants and conversions between world yards, ADT cells and XYZ tile indices.
 *
 * The world is a planar grid of 128 x 128 ADT cells. Positions are in yards. The origin is the north-west corner,
 * `x` grows east and `y` grows south, which matches the XYZ tile scheme of `/tiles/world`. Height (`z`) grows up.
 *
 * This module is pure: it imports nothing from the engine and reads no globals.
 */

/** Number of ADT cells along each world axis. */
export const WORLD_CELLS_PER_AXIS = 128;

/** Edge length of one ADT cell in yards (1600 / 3). */
export const CELL_SIZE_YARDS = 1600 / 3;

/** Edge length of the whole world grid in yards (`128 * 1600 / 3`, 68,266.67). */
export const WORLD_EXTENT_YARDS = WORLD_CELLS_PER_AXIS * CELL_SIZE_YARDS;

/** Edge length of one imagery, DEM and grid texture tile in pixels. */
export const IMAGERY_TILE_PX = 512;

/** Highest zoom level with imagery data on disk (`/tiles/world/{z}/{x}/{y}.ktx2`). */
export const IMAGERY_MAX_DATA_ZOOM = 8;

/** Highest zoom level with DEM data on disk (`/tiles/dem/{z}/{x}/{y}.png`). */
export const DEM_MAX_DATA_ZOOM = 7;

/** Number of zoom levels beyond the last data zoom that may reuse the last data tile. */
export const OVERZOOM_MAX_LEVELS = 2;

/** A point in world coordinates, in yards. */
export interface PointYards {
  /** East offset from the north-west corner, in yards. */
  readonly x: number;
  /** South offset from the north-west corner, in yards. */
  readonly y: number;
}

/** Axis-aligned rectangle in world coordinates, in yards. */
export interface BoundsYards {
  /** Smallest `x` (west edge). */
  readonly minX: number;
  /** Smallest `y` (north edge). */
  readonly minY: number;
  /** Largest `x` (east edge). */
  readonly maxX: number;
  /** Largest `y` (south edge). */
  readonly maxY: number;
}

/**
 * Asserts that a zoom level is a non-negative integer.
 *
 * @param zoom - Zoom level to check.
 * @throws {RangeError} When `zoom` is not a non-negative integer.
 */
function assertZoom(zoom: number): void {
  if (!Number.isInteger(zoom) || zoom < 0) {
    throw new RangeError(`zoom must be a non-negative integer, got ${zoom}`);
  }
}

/**
 * Returns the number of tiles along one axis at a zoom level.
 *
 * @param zoom - Non-negative integer zoom level. Zoom 0 has one tile over the whole grid.
 * @returns `2^zoom`.
 * @throws {RangeError} When `zoom` is not a non-negative integer.
 */
export function tilesPerAxis(zoom: number): number {
  assertZoom(zoom);
  return 2 ** zoom;
}

/**
 * Returns the edge length of one tile at a zoom level.
 *
 * @param zoom - Non-negative integer zoom level.
 * @returns Tile edge length in yards (`WORLD_EXTENT_YARDS / 2^zoom`).
 * @throws {RangeError} When `zoom` is not a non-negative integer.
 */
export function tileSizeYards(zoom: number): number {
  return WORLD_EXTENT_YARDS / tilesPerAxis(zoom);
}

/**
 * Converts a world position to the index of the tile that contains it. Positions outside the grid are clamped to the
 * edge tiles.
 *
 * @param x - East position in yards.
 * @param y - South position in yards.
 * @param zoom - Non-negative integer zoom level.
 * @returns Tile column and row (`x`, `y`) at that zoom.
 * @throws {RangeError} When `zoom` is not a non-negative integer or a position is not finite.
 */
export function worldYardsToTile(x: number, y: number, zoom: number): { x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError(`world position must be finite, got (${x}, ${y})`);
  }
  const size = tileSizeYards(zoom);
  const count = tilesPerAxis(zoom);
  const clampIndex = (value: number): number => Math.min(count - 1, Math.max(0, Math.floor(value / size)));
  return { x: clampIndex(x), y: clampIndex(y) };
}

/**
 * Returns the world-space bounds of one tile.
 *
 * @param zoom - Non-negative integer zoom level of the tile.
 * @param x - Tile column, `0 <= x < 2^zoom`.
 * @param y - Tile row, `0 <= y < 2^zoom`.
 * @returns The tile rectangle in yards.
 * @throws {RangeError} When the zoom is invalid or the tile index is outside the grid at that zoom.
 */
export function tileBoundsYards(zoom: number, x: number, y: number): BoundsYards {
  const count = tilesPerAxis(zoom);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= count || y >= count) {
    throw new RangeError(`tile (${x}, ${y}) is outside the ${count} x ${count} grid at zoom ${zoom}`);
  }
  const size = tileSizeYards(zoom);
  return {
    minX: x * size,
    minY: y * size,
    maxX: (x + 1) * size,
    maxY: (y + 1) * size,
  };
}

/**
 * Tells whether a cell index names an ADT cell of the world grid.
 *
 * @param wx - World-grid column.
 * @param wy - World-grid row.
 * @returns `true` when both indices are integers in `0..127`.
 */
export function isValidWorldCell(wx: number, wy: number): boolean {
  return (
    Number.isInteger(wx) &&
    Number.isInteger(wy) &&
    wx >= 0 &&
    wy >= 0 &&
    wx < WORLD_CELLS_PER_AXIS &&
    wy < WORLD_CELLS_PER_AXIS
  );
}

/**
 * Returns the north-west corner of an ADT cell in world yards.
 *
 * @param wx - World-grid column, `0..127`.
 * @param wy - World-grid row, `0..127`.
 * @returns The cell origin in yards.
 * @throws {RangeError} When the cell index is outside the world grid.
 */
export function cellOriginYards(wx: number, wy: number): PointYards {
  if (!isValidWorldCell(wx, wy)) {
    throw new RangeError(
      `world cell (${wx}, ${wy}) is outside the ${WORLD_CELLS_PER_AXIS} x ${WORLD_CELLS_PER_AXIS} grid`,
    );
  }
  return { x: wx * CELL_SIZE_YARDS, y: wy * CELL_SIZE_YARDS };
}

/**
 * Returns the ADT cell that contains a world position. Positions outside the grid are clamped to the edge cells.
 *
 * @param x - East position in yards.
 * @param y - South position in yards.
 * @returns The cell column and row.
 * @throws {RangeError} When a position is not finite.
 */
export function worldYardsToCell(x: number, y: number): { wx: number; wy: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new RangeError(`world position must be finite, got (${x}, ${y})`);
  }
  const clampCell = (value: number): number =>
    Math.min(WORLD_CELLS_PER_AXIS - 1, Math.max(0, Math.floor(value / CELL_SIZE_YARDS)));
  return { wx: clampCell(x), wy: clampCell(y) };
}
