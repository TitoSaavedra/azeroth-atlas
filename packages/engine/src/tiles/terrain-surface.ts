/**
 * TypeScript mirror of `terrain-surface.wgsl` (pure): the height of the terrain exactly as the terrain pass draws it.
 * Each function is the twin of the WGSL function of the same duty; keep the formulas line for line identical. The mesh
 * rule is the one of `buildTerrainMesh` in `terrain-grid.ts`: vertex `(row, column)` sits at `(column / quads,
 * row / quads)` and each cell holds the triangles `(a, c, b)` and `(b, c, d)`.
 *
 * Used by tests and by later planners that need the drawn height on the CPU. This module is pure.
 */
import { TERRAIN_LOD_QUADS } from "./terrain-grid.js";

/** The twelve floats of one terrain tile record (48 bytes), named as the shared WGSL struct `TerrainTileRecord`. */
export interface TerrainTileRecordView {
  /** South-west corner X relative to the origin, in yards (`rect.x`). */
  readonly rectX: number;
  /** South-west corner Y relative to the origin, in yards (`rect.y`). */
  readonly rectY: number;
  /** Edge length in yards (`rect.z`). */
  readonly size: number;
  /** Quads per tile side: `32`, `16` or `8` (`rect.w`). */
  readonly quads: number;
  /** UV offset U inside the DEM tile (`dem.x`). */
  readonly demU: number;
  /** UV offset V inside the DEM tile (`dem.y`). */
  readonly demV: number;
  /** UV scale inside the DEM tile (`dem.z`). */
  readonly demScale: number;
  /** DEM texture-array layer, `-1` for a flat tile (`dem.w`). */
  readonly demLayer: number;
  /** UV offset U inside the imagery layer (`img.x`). */
  readonly imgU: number;
  /** UV offset V inside the imagery layer (`img.y`). */
  readonly imgV: number;
  /** UV scale inside the imagery layer (`img.z`). */
  readonly imgScale: number;
  /** Imagery texture-array layer, `-1` for none (`img.w`). */
  readonly imgLayer: number;
}

/**
 * Height in yards at the nearest DEM texel of a UV position.
 *
 * @param u - Horizontal texture coordinate in `0..1`.
 * @param v - Vertical texture coordinate in `0..1`.
 * @param layer - DEM texture-array layer, `0` or more.
 * @returns The decoded height in yards (before exaggeration).
 */
export type DemHeightSampler = (u: number, v: number, layer: number) => number;

/** A grid vertex as the terrain mesh stores it: `x` and `y` in `0..1` across the tile, and the skirt flag. */
export type TerrainGridVertex = readonly [x: number, y: number, skirt: number];

/** Vertical scale below which the terrain is drawn flat (the WGSL `scale < 1e-4`). */
const MIN_HEIGHT_SCALE = 1e-4;

/**
 * Throws when any number is not finite.
 *
 * @param values - Named values to check.
 * @throws {RangeError} When a value is `NaN` or infinite.
 */
function assertFinite(values: Readonly<Record<string, number>>): void {
  for (const [name, value] of Object.entries(values)) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${name} must be a finite number, got ${String(value)}`);
    }
  }
}

/**
 * Throws when a record holds a non-finite float or a quad count the mesh does not have.
 *
 * @param tile - The record to check.
 * @throws {RangeError} When a float is not finite, `quads` is not in `TERRAIN_LOD_QUADS`, or `size` is not positive.
 */
function assertValidRecord(tile: TerrainTileRecordView): void {
  assertFinite({
    rectX: tile.rectX,
    rectY: tile.rectY,
    size: tile.size,
    quads: tile.quads,
    demU: tile.demU,
    demV: tile.demV,
    demScale: tile.demScale,
    demLayer: tile.demLayer,
    imgU: tile.imgU,
    imgV: tile.imgV,
    imgScale: tile.imgScale,
    imgLayer: tile.imgLayer,
  });
  const isKnownQuadCount = (TERRAIN_LOD_QUADS as readonly number[]).includes(tile.quads);
  if (!isKnownQuadCount) {
    throw new RangeError(`quads must be one of ${TERRAIN_LOD_QUADS.join(", ")}, got ${String(tile.quads)}`);
  }
  if (!(tile.size > 0)) {
    throw new RangeError(`size must be positive, got ${String(tile.size)}`);
  }
}

/**
 * Rounds to the nearest integer and sends ties to the even neighbour, like WGSL `round` on a layer index.
 *
 * @param value - Any finite number.
 * @returns The rounded integer.
 */
function roundLayer(value: number): number {
  const lower = Math.floor(value);
  const fraction = value - lower;
  const roundsUp = fraction > 0.5 || (fraction === 0.5 && lower % 2 !== 0);
  const rounded = roundsUp ? lower + 1 : lower;
  return rounded;
}

/**
 * Builds a {@link DemHeightSampler} over one synthetic DEM layer, sampling the nearest texel.
 *
 * @param heights - Heights in yards, row by row from the top: `texels * texels` values.
 * @param texels - Edge length of the layer in texels, a positive integer.
 * @returns A sampler that reads `heights[row * texels + column]` with `column = floor(u * texels)` and
 * `row = floor(v * texels)`, both clamped to `texels - 1`. The layer argument is ignored.
 * @throws {RangeError} When `texels` is not a positive integer or `heights` has the wrong length.
 */
export function nearestDemSampler(heights: Float32Array, texels: number): DemHeightSampler {
  if (!Number.isInteger(texels) || texels < 1) {
    throw new RangeError(`texels must be a positive integer, got ${String(texels)}`);
  }
  if (heights.length !== texels * texels) {
    throw new RangeError(`heights must hold ${String(texels * texels)} values, got ${String(heights.length)}`);
  }
  const last = texels - 1;
  const sampler: DemHeightSampler = (u, v) => {
    const column = Math.min(Math.max(Math.floor(u * texels), 0), last);
    const row = Math.min(Math.max(Math.floor(v * texels), 0), last);
    return heights[row * texels + column] ?? 0;
  };
  return sampler;
}

/**
 * Height of one grid vertex as drawn (the twin of WGSL `terrain_vertex_z`). Flat when the tile has no DEM layer or the
 * scale is off; a skirt vertex hangs `skirtDepthYd` below that.
 *
 * @param grid - The vertex: `x` and `y` in `0..1` across the tile, and the skirt flag (`1` for a skirt vertex).
 * @param tile - The tile record.
 * @param scale - Vertical scale: exaggeration times the tilt factor.
 * @param skirtDepthYd - Skirt depth in yards.
 * @param sample - Nearest-texel DEM height in yards.
 * @returns The height in yards.
 * @throws {RangeError} When an input is not finite, or `tile.quads` is not in `TERRAIN_LOD_QUADS`.
 */
export function terrainVertexZ(
  grid: TerrainGridVertex,
  tile: TerrainTileRecordView,
  scale: number,
  skirtDepthYd: number,
  sample: DemHeightSampler,
): number {
  assertFinite({ gridX: grid[0], gridY: grid[1], gridSkirt: grid[2], scale, skirtDepthYd });
  assertValidRecord(tile);
  return vertexZ(grid[0], grid[1], grid[2], tile, scale, skirtDepthYd, sample);
}

/**
 * Height of one grid vertex without input checks; the shared body of {@link terrainVertexZ} and
 * {@link displayedTerrainZ}.
 *
 * @param gridX - Vertex X across the tile in `0..1`.
 * @param gridY - Vertex Y across the tile in `0..1`.
 * @param gridSkirt - Skirt flag.
 * @param tile - A validated record.
 * @param scale - Vertical scale.
 * @param skirtDepthYd - Skirt depth in yards.
 * @param sample - Nearest-texel DEM height in yards.
 * @returns The height in yards.
 */
function vertexZ(
  gridX: number,
  gridY: number,
  gridSkirt: number,
  tile: TerrainTileRecordView,
  scale: number,
  skirtDepthYd: number,
  sample: DemHeightSampler,
): number {
  const layer = roundLayer(tile.demLayer);
  const isSkirt = gridSkirt > 0.5;
  const flatMode = layer < 0 || scale < MIN_HEIGHT_SCALE;

  const demU = tile.demU + gridX * tile.demScale;
  const demV = tile.demV + gridY * tile.demScale;
  let height = 0;
  if (!flatMode) {
    height = sample(demU, demV, layer) * scale;
  }
  let z = height;
  if (isSkirt) {
    z = z - skirtDepthYd;
  }
  return z;
}

/**
 * Height of the drawn triangle at an XY position (the twin of WGSL `displayed_terrain_z`). The cell comes from the
 * record's rectangle and quad count (clamped to the tile), the corner heights from {@link terrainVertexZ} rules, and the
 * diagonal `b-c` of `buildTerrainMesh` splits the cell.
 *
 * @param x - X in the record's frame (the same frame as `tile.rectX`), in yards.
 * @param y - Y in the record's frame, in yards.
 * @param tile - The tile record.
 * @param scale - Vertical scale: exaggeration times the tilt factor.
 * @param sample - Nearest-texel DEM height in yards.
 * @returns The displayed height in yards.
 * @throws {RangeError} When an input is not finite, `tile.quads` is not in `TERRAIN_LOD_QUADS`, or `tile.size` is not
 * positive.
 */
export function displayedTerrainZ(
  x: number,
  y: number,
  tile: TerrainTileRecordView,
  scale: number,
  sample: DemHeightSampler,
): number {
  assertFinite({ x, y, scale });
  assertValidRecord(tile);
  const quads = tile.quads;
  const positionX = Math.min(Math.max(((x - tile.rectX) / tile.size) * quads, 0), quads);
  const positionY = Math.min(Math.max(((y - tile.rectY) / tile.size) * quads, 0), quads);
  const cellX = Math.min(Math.floor(positionX), quads - 1);
  const cellY = Math.min(Math.floor(positionY), quads - 1);
  const u = positionX - cellX;
  const v = positionY - cellY;
  const ha = vertexZ(cellX / quads, cellY / quads, 0, tile, scale, 0, sample);
  const hb = vertexZ((cellX + 1) / quads, cellY / quads, 0, tile, scale, 0, sample);
  const hc = vertexZ(cellX / quads, (cellY + 1) / quads, 0, tile, scale, 0, sample);
  const hd = vertexZ((cellX + 1) / quads, (cellY + 1) / quads, 0, tile, scale, 0, sample);
  if (u + v <= 1) {
    return ha + u * (hb - ha) + v * (hc - ha);
  }
  return hd + (1 - u) * (hc - hd) + (1 - v) * (hb - hd);
}
