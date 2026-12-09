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
import { type BoundsYards, IMAGERY_TILE_PX, tileBoundsYards, tileSizeYards } from "./world-grid.js";
import { childTileIds } from "./tile-id.js";

/** Default cap on the number of selected tiles per call, a guard against runaway refinement. */
export const DEFAULT_MAX_SELECTED_TILES = 4096;

/** Number of floats in a frustum plane array: six planes of `(nx, ny, nz, d)`. */
export const FRUSTUM_PLANE_FLOATS = 24;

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

/** Work item of the explicit traversal stack. */
interface Node {
  /** Logical tile. */
  readonly id: TileId;
  /** Data tile that the node samples. */
  readonly dataId: TileId;
  /** UV offset inside `dataId`. */
  readonly u: number;
  /** UV offset inside `dataId`. */
  readonly v: number;
  /** UV scale inside `dataId`. */
  readonly scale: number;
  /** Overzoom depth of the node, `0` for data tiles. */
  readonly overzoom: number;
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
export function aabbIntersectsFrustum(
  bounds: BoundsYards,
  zMin: number,
  zMax: number,
  planes: Float64Array,
): boolean {
  if (planes.length !== FRUSTUM_PLANE_FLOATS) {
    throw new RangeError(`frustum planes need ${FRUSTUM_PLANE_FLOATS} floats, got ${planes.length}`);
  }
  for (let i = 0; i < FRUSTUM_PLANE_FLOATS; i += 4) {
    const nx = planes[i] as number;
    const ny = planes[i + 1] as number;
    const nz = planes[i + 2] as number;
    const d = planes[i + 3] as number;
    const px = nx >= 0 ? bounds.maxX : bounds.minX;
    const py = ny >= 0 ? bounds.maxY : bounds.minY;
    const pz = nz >= 0 ? zMax : zMin;
    if (nx * px + ny * py + nz * pz + d < 0) {
      return false;
    }
  }
  return true;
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
  const dx = Math.max(bounds.minX - eye.x, 0, eye.x - bounds.maxX);
  const dy = Math.max(bounds.minY - eye.y, 0, eye.y - bounds.maxY);
  const dz = Math.max(zMin - eye.z, 0, eye.z - zMax);
  return Math.hypot(dx, dy, dz);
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
  const heights = input.heightRangeYards ?? { min: 0, max: 0 };
  const maxTiles = input.maxSelectedTiles ?? DEFAULT_MAX_SELECTED_TILES;
  const stack: Node[] = [rootNode()];
  const selected: SelectedTile[] = [];
  let visitedNodes = 0;
  let culledNodes = 0;
  let truncated = false;

  while (stack.length > 0) {
    const node = stack.pop() as Node;
    visitedNodes += 1;
    const bounds = tileBoundsYards(node.id.z, node.id.x, node.id.y);

    if (input.planes !== null && !aabbIntersectsFrustum(bounds, heights.min, heights.max, input.planes)) {
      culledNodes += 1;
      continue;
    }

    const distance = distanceToBox(input.eye, bounds, heights.min, heights.max);
    const texelYards = tileSizeYards(node.id.z) / IMAGERY_TILE_PX;
    const errorPx = (texelYards * input.focalPx) / Math.max(distance, Number.EPSILON);
    const canRefine = node.id.z < input.dataMaxZoom || node.overzoom < input.overzoomLevels;
    const wantsRefine = errorPx > input.errorThresholdPx && canRefine;

    if (wantsRefine && selected.length + stack.length + 4 <= maxTiles) {
      for (const child of childNodes(node, input.dataMaxZoom)) {
        stack.push(child);
      }
      continue;
    }
    if (wantsRefine) {
      truncated = true;
    }
    selected.push(toSelected(node, errorPx, distance));
  }

  selected.sort((a, b) => b.errorPx - a.errorPx || a.distanceYards - b.distanceYards);
  return { tiles: selected, visitedNodes, culledNodes, truncated };
}

/**
 * Builds the root node of the quadtree, the single tile at zoom 0.
 *
 * @returns The root traversal node.
 */
function rootNode(): Node {
  const root = { z: 0, x: 0, y: 0 };
  return { id: root, dataId: root, u: 0, v: 0, scale: 1, overzoom: 0 };
}

/**
 * Creates the four child nodes of a node. Children below the data limit sample their own tile. Children above it
 * sample the data tile of their parent with half the UV scale.
 *
 * @param node - Node to refine.
 * @param dataMaxZoom - Highest zoom with data on disk.
 * @returns Four child nodes in north-west, north-east, south-west, south-east order.
 */
function childNodes(node: Node, dataMaxZoom: number): Node[] {
  const kids = childTileIds(node.id);
  const childScale = node.scale / 2;
  return kids.map((id, index) => {
    if (id.z <= dataMaxZoom) {
      return { id, dataId: id, u: 0, v: 0, scale: 1, overzoom: 0 };
    }
    const cx = index % 2;
    const cy = index >> 1;
    return {
      id,
      dataId: node.dataId,
      u: node.u + cx * childScale,
      v: node.v + cy * childScale,
      scale: childScale,
      overzoom: node.overzoom + 1,
    };
  });
}

/**
 * Converts a traversal node into the public selected-tile record.
 *
 * @param node - Node that was emitted as a leaf.
 * @param errorPx - Projected texel size of the node, in pixels.
 * @param distance - Distance from the eye to the node box, in yards.
 * @returns The selected tile.
 */
function toSelected(node: Node, errorPx: number, distance: number): SelectedTile {
  return {
    id: node.id,
    dataId: node.dataId,
    uvOffset: [node.u, node.v],
    uvScale: node.scale,
    overzoom: node.overzoom,
    errorPx,
    distanceYards: distance,
  };
}

/**
 * Validates the numeric inputs of {@link selectTiles}.
 *
 * @param input - Input to check.
 * @throws {RangeError} When a value is not finite or is out of range.
 */
function validateInput(input: TileSelectionInput): void {
  const finite: [string, number][] = [
    ["eye.x", input.eye.x],
    ["eye.y", input.eye.y],
    ["eye.z", input.eye.z],
    ["focalPx", input.focalPx],
    ["errorThresholdPx", input.errorThresholdPx],
  ];
  for (const [name, value] of finite) {
    if (!Number.isFinite(value)) {
      throw new RangeError(`${name} must be finite, got ${value}`);
    }
  }
  if (input.focalPx <= 0) {
    throw new RangeError(`focalPx must be positive, got ${input.focalPx}`);
  }
  if (!Number.isInteger(input.dataMaxZoom) || input.dataMaxZoom < 0) {
    throw new RangeError(`dataMaxZoom must be a non-negative integer, got ${input.dataMaxZoom}`);
  }
  if (!Number.isInteger(input.overzoomLevels) || input.overzoomLevels < 0) {
    throw new RangeError(`overzoomLevels must be a non-negative integer, got ${input.overzoomLevels}`);
  }
  if (input.planes !== null && input.planes.length !== FRUSTUM_PLANE_FLOATS) {
    throw new RangeError(`frustum planes need ${FRUSTUM_PLANE_FLOATS} floats, got ${input.planes.length}`);
  }
}
