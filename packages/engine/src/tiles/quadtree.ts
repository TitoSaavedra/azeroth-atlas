/**
 * Quadtree tile selection by screen-space error, with frustum culling and bounded overzoom.
 *
 * The selector walks the XYZ quadtree from the root. A node is refined while its projected texel size is above a
 * threshold, and only while its children are needed (a culled node is never refined). Data stops at `dataMaxZoom`.
 * Deeper levels, up to `overzoomLevels` more, reuse the last data tile with a UV sub-rectangle.
 *
 * Everything the selector needs arrives as plain data: the eye position, the focal length in pixels and the frustum
 * planes. It reads no clock, no camera object and no GPU state. The planes come from `camera/frustum.ts`.
 *
 * This module is pure.
 */

import type { TileId } from "../core/tiles.js";
import { type BoundsYards, IMAGERY_TILE_PX, WORLD_EXTENT_YARDS } from "./world-grid.js";

/** Default cap on the number of selected tiles per call, a guard against runaway refinement. */
export const DEFAULT_MAX_SELECTED_TILES = 4096;

/** Number of floats in a frustum plane array: six planes of `(nx, ny, nz, d)`. */
export const FRUSTUM_PLANE_FLOATS = 24;

/** Number of zoom levels precomputed in {@link TILE_SIZE_BY_ZOOM} and {@link TEXEL_YARDS_BY_ZOOM}. */
const ZOOM_TABLE_SIZE = 32;

/** Precomputed tile edge lengths in yards (`WORLD_EXTENT_YARDS / 2^z`) for zooms `0..31`. */
const TILE_SIZE_BY_ZOOM = new Float64Array(ZOOM_TABLE_SIZE);

/** Precomputed texel sizes in yards (`tileSizeYards(z) / IMAGERY_TILE_PX`) for zooms `0..31`. */
const TEXEL_YARDS_BY_ZOOM = new Float64Array(ZOOM_TABLE_SIZE);

for (let z = 0; z < ZOOM_TABLE_SIZE; z++) {
  const size = WORLD_EXTENT_YARDS / 2 ** z;
  TILE_SIZE_BY_ZOOM[z] = size;
  TEXEL_YARDS_BY_ZOOM[z] = size / IMAGERY_TILE_PX;
}

/** Initial node capacity of the reusable quadtree traversal stack. */
const INITIAL_STACK_CAPACITY = 256;

/** Reusable struct-of-arrays stack used by {@link selectTiles} to traverse the quadtree without per-node allocations. */
interface TraversalStack {
  /** Current element capacity of every parallel array. */
  capacity: number;
  /** Logical tile zoom per stack slot. */
  z: Int32Array;
  /** Logical tile column per stack slot. */
  x: Float64Array;
  /** Logical tile row per stack slot. */
  y: Float64Array;
  /** Data tile zoom per stack slot. */
  dataZ: Int32Array;
  /** Data tile column per stack slot. */
  dataX: Float64Array;
  /** Data tile row per stack slot. */
  dataY: Float64Array;
  /** UV horizontal offset inside `dataId` per stack slot. */
  u: Float64Array;
  /** UV vertical offset inside `dataId` per stack slot. */
  v: Float64Array;
  /** UV scale inside `dataId` per stack slot. */
  scale: Float64Array;
  /** Overzoom depth per stack slot. */
  overzoom: Int32Array;
}

/**
 * Allocates a struct-of-arrays traversal stack with the given capacity.
 *
 * @param capacity - Number of nodes the stack can hold without resizing.
 * @returns The allocated stack buffers.
 */
function createTraversalStack(capacity: number): TraversalStack {
  return {
    capacity,
    z: new Int32Array(capacity),
    x: new Float64Array(capacity),
    y: new Float64Array(capacity),
    dataZ: new Int32Array(capacity),
    dataX: new Float64Array(capacity),
    dataY: new Float64Array(capacity),
    u: new Float64Array(capacity),
    v: new Float64Array(capacity),
    scale: new Float64Array(capacity),
    overzoom: new Int32Array(capacity),
  };
}

/**
 * Grows a traversal stack when fewer than `needed` slots remain.
 *
 * @param stack - Stack to resize in place.
 * @param needed - Minimum required total capacity.
 */
function ensureStackCapacity(stack: TraversalStack, needed: number): void {
  if (needed <= stack.capacity) {
    return;
  }
  let nextCapacity = stack.capacity * 2;
  while (nextCapacity < needed) {
    nextCapacity *= 2;
  }
  const grown = createTraversalStack(nextCapacity);
  grown.z.set(stack.z);
  grown.x.set(stack.x);
  grown.y.set(stack.y);
  grown.dataZ.set(stack.dataZ);
  grown.dataX.set(stack.dataX);
  grown.dataY.set(stack.dataY);
  grown.u.set(stack.u);
  grown.v.set(stack.v);
  grown.scale.set(stack.scale);
  grown.overzoom.set(stack.overzoom);
  stack.capacity = nextCapacity;
  stack.z = grown.z;
  stack.x = grown.x;
  stack.y = grown.y;
  stack.dataZ = grown.dataZ;
  stack.dataX = grown.dataX;
  stack.dataY = grown.dataY;
  stack.u = grown.u;
  stack.v = grown.v;
  stack.scale = grown.scale;
  stack.overzoom = grown.overzoom;
}

/** Shared reusable traversal stack. Safe because {@link selectTiles} is synchronous and non-reentrant. */
const sharedStack = createTraversalStack(INITIAL_STACK_CAPACITY);

/** A world point in yards with height, used as the eye position for selection. */
export interface EyeYards {
  /** East position in yards. */
  readonly x: number;
  /** South position in yards. */
  readonly y: number;
  /** Height in yards. */
  readonly z: number;
}

/** Input of {@link selectTiles}. Every field is plain data. */
export interface TileSelectionInput {
  /** Eye position in world yards (float64). */
  readonly eye: EyeYards;
  /**
   * Focal length in pixels, `(viewportHeightPx / 2) / tan(fovY / 2)`. It converts a size in yards at distance `d` into
   * pixels: `pixels = yards * focalPx / d`.
   */
  readonly focalPx: number;
  /**
   * Six normalised frustum planes, 24 floats in the order of `camera/frustum.ts`. A point is inside a plane when
   * `nx*x + ny*y + nz*z + d >= 0`. `null` disables culling.
   */
  readonly planes: Float64Array | null;
  /** Lowest and highest terrain heights of the data, in yards. Tile boxes span this height range. */
  readonly heightRangeYards?: { readonly min: number; readonly max: number };
  /** Highest zoom with data on disk: `IMAGERY_MAX_DATA_ZOOM` for imagery, `DEM_MAX_DATA_ZOOM` for the DEM. */
  readonly dataMaxZoom: number;
  /** Number of zoom levels beyond `dataMaxZoom` that may reuse the last data tile. Usually at most 2. */
  readonly overzoomLevels: number;
  /** A node is refined while its projected texel size, in pixels, is above this value. */
  readonly errorThresholdPx: number;
  /** Maximum number of selected tiles. Above it, refinement stops and `truncated` is set. */
  readonly maxSelectedTiles?: number;
}

/** One tile chosen by the selector. */
export interface SelectedTile {
  /** The logical tile at its own zoom. Deeper than `dataId` when it is overzoomed. */
  readonly id: TileId;
  /** The tile whose texels are sampled. It has `z <= dataMaxZoom`. */
  readonly dataId: TileId;
  /** UV offset of this tile inside `dataId`, in `0..1`. `[0, 0]` for tiles that are not overzoomed. */
  readonly uvOffset: readonly [number, number];
  /** UV scale of this tile inside `dataId`, in `(0, 1]`. `1` for tiles that are not overzoomed. */
  readonly uvScale: number;
  /** Number of levels beyond `dataMaxZoom`, `0` when the tile is not overzoomed. */
  readonly overzoom: number;
  /** Projected texel size in pixels. Used as the request priority (larger means more urgent). */
  readonly errorPx: number;
  /** Distance from the eye to the nearest point of the tile box, in yards. */
  readonly distanceYards: number;
}

/** Output of {@link selectTiles}. */
export interface TileSelection {
  /** Selected tiles, most urgent first (largest `errorPx`, then nearest). */
  readonly tiles: SelectedTile[];
  /** Nodes visited, including culled ones. */
  readonly visitedNodes: number;
  /** Nodes rejected by the frustum test. */
  readonly culledNodes: number;
  /** `true` when refinement stopped early because `maxSelectedTiles` was reached. */
  readonly truncated: boolean;
}

/**
 * Allocation-free frustum intersection test against scalar AABB bounds.
 *
 * @param minX - West edge in yards.
 * @param minY - North edge in yards.
 * @param maxX - East edge in yards.
 * @param maxY - South edge in yards.
 * @param zMin - Lowest height in yards.
 * @param zMax - Highest height in yards.
 * @param planes - Validated 24-float frustum plane buffer.
 * @returns `false` when the box lies fully outside at least one plane, `true` otherwise.
 */
function boxIntersectsFrustum(
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  zMin: number,
  zMax: number,
  planes: Float64Array,
): boolean {
  for (let i = 0; i < FRUSTUM_PLANE_FLOATS; i += 4) {
    const nx = planes[i] as number;
    const ny = planes[i + 1] as number;
    const nz = planes[i + 2] as number;
    const d = planes[i + 3] as number;
    const px = nx >= 0 ? maxX : minX;
    const py = ny >= 0 ? maxY : minY;
    const pz = nz >= 0 ? zMax : zMin;
    if (nx * px + ny * py + nz * pz + d < 0) {
      return false;
    }
  }
  return true;
}

/**
 * Allocation-free Euclidean distance from a point to an axis-aligned box.
 *
 * @param eyeX - Point X in yards.
 * @param eyeY - Point Y in yards.
 * @param eyeZ - Point Z in yards.
 * @param minX - West edge in yards.
 * @param minY - North edge in yards.
 * @param maxX - East edge in yards.
 * @param maxY - South edge in yards.
 * @param zMin - Lowest height in yards.
 * @param zMax - Highest height in yards.
 * @returns Euclidean distance in yards, `0` when the point is inside the box.
 */
function pointToBoxDistance(
  eyeX: number,
  eyeY: number,
  eyeZ: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  zMin: number,
  zMax: number,
): number {
  const dxA = minX - eyeX;
  const dxB = eyeX - maxX;
  const dx = dxA > dxB ? (dxA > 0 ? dxA : 0) : dxB > 0 ? dxB : 0;
  const dyA = minY - eyeY;
  const dyB = eyeY - maxY;
  const dy = dyA > dyB ? (dyA > 0 ? dyA : 0) : dyB > 0 ? dyB : 0;
  const dzA = zMin - eyeZ;
  const dzB = eyeZ - zMax;
  const dz = dzA > dzB ? (dzA > 0 ? dzA : 0) : dzB > 0 ? dzB : 0;
  return Math.hypot(dx, dy, dz);
}

/**
 * Tells whether an axis-aligned box is at least partly inside a frustum.
 *
 * The test is conservative: it uses the positive vertex of each plane, so it can keep a box that lies just outside a
 * corner, but it never rejects a visible box.
 *
 * @param bounds - Box in the XY plane.
 * @param zMin - Lowest height of the box, in yards.
 * @param zMax - Highest height of the box, in yards.
 * @param planes - Six frustum planes, 24 floats, see {@link TileSelectionInput.planes}.
 * @returns `false` when the box is fully outside at least one plane, `true` otherwise.
 * @throws {RangeError} When `planes` does not hold exactly 24 floats.
 */
export function aabbIntersectsFrustum(bounds: BoundsYards, zMin: number, zMax: number, planes: Float64Array): boolean {
  if (planes.length !== FRUSTUM_PLANE_FLOATS) {
    throw new RangeError(`frustum planes need ${String(FRUSTUM_PLANE_FLOATS)} floats, got ${String(planes.length)}`);
  }
  return boxIntersectsFrustum(bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, zMin, zMax, planes);
}

/**
 * Returns the distance from a point to the nearest point of a box.
 *
 * @param eye - Point position in yards.
 * @param bounds - Box in the XY plane.
 * @param zMin - Lowest height of the box, in yards.
 * @param zMax - Highest height of the box, in yards.
 * @returns Euclidean distance in yards, `0` when the point is inside the box.
 */
export function distanceToBox(eye: EyeYards, bounds: BoundsYards, zMin: number, zMax: number): number {
  return pointToBoxDistance(eye.x, eye.y, eye.z, bounds.minX, bounds.minY, bounds.maxX, bounds.maxY, zMin, zMax);
}

/**
 * Selects the tiles to draw for one view.
 *
 * For each visited node the projected texel size is `tileSize / 512 * focalPx / distance`. A node is refined while
 * that size is above `errorThresholdPx`, and only when the node is not culled. Above `dataMaxZoom`, a node may be
 * refined up to `overzoomLevels` times; its children reuse the data tile with a UV sub-rectangle.
 *
 * @param input - Eye, focal length, frustum planes, data limits and the error threshold.
 * @returns The selected tiles, most urgent first, and traversal counters.
 * @throws {RangeError} When a numeric input is not finite, the planes have the wrong length, or a limit is negative.
 */
export function selectTiles(input: TileSelectionInput): TileSelection {
  validateInput(input);
  const zMin = input.heightRangeYards === undefined ? 0 : input.heightRangeYards.min;
  const zMax = input.heightRangeYards === undefined ? 0 : input.heightRangeYards.max;
  const maxTiles = input.maxSelectedTiles ?? DEFAULT_MAX_SELECTED_TILES;
  const eyeX = input.eye.x;
  const eyeY = input.eye.y;
  const eyeZ = input.eye.z;
  const focalPx = input.focalPx;
  const planes = input.planes;
  const dataMaxZoom = input.dataMaxZoom;
  const overzoomLevels = input.overzoomLevels;
  const errorThresholdPx = input.errorThresholdPx;

  const stack = sharedStack;
  stack.z[0] = 0;
  stack.x[0] = 0;
  stack.y[0] = 0;
  stack.dataZ[0] = 0;
  stack.dataX[0] = 0;
  stack.dataY[0] = 0;
  stack.u[0] = 0;
  stack.v[0] = 0;
  stack.scale[0] = 1;
  stack.overzoom[0] = 0;
  let sp = 1;

  const selected: SelectedTile[] = [];
  let visitedNodes = 0;
  let culledNodes = 0;
  let truncated = false;

  while (sp > 0) {
    sp -= 1;
    const z = stack.z[sp] as number;
    const x = stack.x[sp] as number;
    const y = stack.y[sp] as number;
    const dataZ = stack.dataZ[sp] as number;
    const dataX = stack.dataX[sp] as number;
    const dataY = stack.dataY[sp] as number;
    const u = stack.u[sp] as number;
    const v = stack.v[sp] as number;
    const scale = stack.scale[sp] as number;
    const overzoom = stack.overzoom[sp] as number;
    visitedNodes += 1;

    const size = z < ZOOM_TABLE_SIZE ? (TILE_SIZE_BY_ZOOM[z] as number) : WORLD_EXTENT_YARDS / 2 ** z;
    const minX = x * size;
    const minY = y * size;
    const maxX = (x + 1) * size;
    const maxY = (y + 1) * size;

    if (planes !== null && !boxIntersectsFrustum(minX, minY, maxX, maxY, zMin, zMax, planes)) {
      culledNodes += 1;
      continue;
    }

    const distance = pointToBoxDistance(eyeX, eyeY, eyeZ, minX, minY, maxX, maxY, zMin, zMax);
    const texelYards = z < ZOOM_TABLE_SIZE ? (TEXEL_YARDS_BY_ZOOM[z] as number) : size / IMAGERY_TILE_PX;
    const clampedDistance = distance > Number.EPSILON ? distance : Number.EPSILON;
    const errorPx = (texelYards * focalPx) / clampedDistance;
    const canRefine = z < dataMaxZoom || overzoom < overzoomLevels;
    const wantsRefine = errorPx > errorThresholdPx && canRefine;

    if (wantsRefine && selected.length + sp + 4 <= maxTiles) {
      ensureStackCapacity(stack, sp + 4);
      const cz = z + 1;
      const cxBase = x * 2;
      const cyBase = y * 2;
      if (cz <= dataMaxZoom) {
        // Push north-west, north-east, south-west, south-east in the same order as `childTileIds`.
        for (let i = 0; i < 4; i++) {
          const cx = cxBase + (i & 1);
          const cy = cyBase + (i >> 1);
          const idx = sp + i;
          stack.z[idx] = cz;
          stack.x[idx] = cx;
          stack.y[idx] = cy;
          stack.dataZ[idx] = cz;
          stack.dataX[idx] = cx;
          stack.dataY[idx] = cy;
          stack.u[idx] = 0;
          stack.v[idx] = 0;
          stack.scale[idx] = 1;
          stack.overzoom[idx] = 0;
        }
      } else {
        const childScale = scale * 0.5;
        const childOverzoom = overzoom + 1;
        for (let i = 0; i < 4; i++) {
          const ox = i & 1;
          const oy = i >> 1;
          const idx = sp + i;
          stack.z[idx] = cz;
          stack.x[idx] = cxBase + ox;
          stack.y[idx] = cyBase + oy;
          stack.dataZ[idx] = dataZ;
          stack.dataX[idx] = dataX;
          stack.dataY[idx] = dataY;
          stack.u[idx] = u + ox * childScale;
          stack.v[idx] = v + oy * childScale;
          stack.scale[idx] = childScale;
          stack.overzoom[idx] = childOverzoom;
        }
      }
      sp += 4;
      continue;
    }
    if (wantsRefine) {
      truncated = true;
    }
    const id: TileId = { z, x, y };
    const dataId: TileId = overzoom === 0 ? id : { z: dataZ, x: dataX, y: dataY };
    selected.push({
      id,
      dataId,
      uvOffset: [u, v],
      uvScale: scale,
      overzoom,
      errorPx,
      distanceYards: distance,
    });
  }

  selected.sort((a, b) => b.errorPx - a.errorPx || a.distanceYards - b.distanceYards);
  return { tiles: selected, visitedNodes, culledNodes, truncated };
}

/**
 * Checks that a single numeric input is finite.
 *
 * @param name - Parameter name for the error message.
 * @param value - Value to check.
 * @throws {RangeError} When `value` is not finite.
 */
function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be finite, got ${String(value)}`);
  }
}

/**
 * Validates the numeric inputs of {@link selectTiles}.
 *
 * @param input - Input to check.
 * @throws {RangeError} When a value is not finite or is out of range.
 */
function validateInput(input: TileSelectionInput): void {
  assertFinite("eye.x", input.eye.x);
  assertFinite("eye.y", input.eye.y);
  assertFinite("eye.z", input.eye.z);
  assertFinite("focalPx", input.focalPx);
  assertFinite("errorThresholdPx", input.errorThresholdPx);
  if (input.focalPx <= 0) {
    throw new RangeError(`focalPx must be positive, got ${String(input.focalPx)}`);
  }
  if (!Number.isInteger(input.dataMaxZoom) || input.dataMaxZoom < 0) {
    throw new RangeError(`dataMaxZoom must be a non-negative integer, got ${String(input.dataMaxZoom)}`);
  }
  if (!Number.isInteger(input.overzoomLevels) || input.overzoomLevels < 0) {
    throw new RangeError(`overzoomLevels must be a non-negative integer, got ${String(input.overzoomLevels)}`);
  }
  if (input.planes !== null && input.planes.length !== FRUSTUM_PLANE_FLOATS) {
    throw new RangeError(
      `frustum planes need ${String(FRUSTUM_PLANE_FLOATS)} floats, got ${String(input.planes.length)}`,
    );
  }
}
