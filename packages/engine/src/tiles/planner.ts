/**
 * Tile planning for a camera: the bridge from a camera pose and a viewport to the quadtree selection. It implements the
 * `TilePlanner` interface of `core/tiles.ts`.
 *
 * Layers that need the detail (UV sub-rectangles for overzoom, the urgency of each tile) call {@link planTiles}. The
 * `TilePlanner.select` contract returns the data tiles only, coarsest first, without duplicates.
 *
 * This module is pure. It reads no clock and no GPU state.
 */

import type { CameraState } from "../core/camera.js";
import type { TileId, TilePlanInput, TilePlanner } from "../core/tiles.js";
import type { ViewportSize } from "../camera/state.js";
import { computeCameraGeometry, worldFrustumPlanes } from "../camera/view.js";
import { type TileSelection, type TileSelectionInput, selectTiles } from "./quadtree.js";
import { IMAGERY_MAX_DATA_ZOOM, OVERZOOM_MAX_LEVELS } from "./world-grid.js";

/** Default projected texel size in pixels above which a node is refined. One texel per pixel. */
export const DEFAULT_ERROR_THRESHOLD_PX = 1;

/** Highest zoom whose `(z, x, y)` packs losslessly into a 36-bit numeric key (`x, y < 4096`). */
const PACKED_KEY_MAX_ZOOM = 12;

/** Axis stride used to pack `(z, x, y)` into one numeric key. */
const PACKED_KEY_AXIS = 4096;

/** Options of the planner. Every field is optional. */
export interface TilePlannerOptions {
  /** Refinement threshold in pixels. Defaults to {@link DEFAULT_ERROR_THRESHOLD_PX}. */
  readonly errorThresholdPx?: number;
  /** Highest zoom with data on disk. Defaults to `IMAGERY_MAX_DATA_ZOOM` (8). Use `DEM_MAX_DATA_ZOOM` for the DEM. */
  readonly dataMaxZoom?: number;
  /** Overzoom levels beyond the data. Defaults to `OVERZOOM_MAX_LEVELS` (2). */
  readonly overzoomLevels?: number;
  /** Lowest and highest terrain heights in yards, used for culling. Defaults to `0`. */
  readonly heightRangeYards?: { readonly min: number; readonly max: number };
  /** Cap on the number of selected tiles. */
  readonly maxSelectedTiles?: number;
}

/**
 * Selects the tiles for a camera pose and a viewport, with the full selection detail.
 *
 * @param camera - Camera pose of the frame.
 * @param viewport - Drawing surface size in pixels.
 * @param options - Planner options. Missing fields take their defaults.
 * @returns The selection: tiles with their data tile and UV rectangle, most urgent first, and the traversal counters.
 * @throws {RangeError} When the camera or the viewport is not finite or not positive.
 */
export function planTiles(
  camera: CameraState,
  viewport: ViewportSize,
  options: TilePlannerOptions = {},
): TileSelection {
  const geometry = computeCameraGeometry(camera, viewport);
  const input: {
    eye: TileSelectionInput["eye"];
    focalPx: number;
    planes: Float64Array;
    dataMaxZoom: number;
    overzoomLevels: number;
    errorThresholdPx: number;
    heightRangeYards?: { readonly min: number; readonly max: number };
    maxSelectedTiles?: number;
  } = {
    eye: geometry.eye,
    focalPx: geometry.focalPx,
    planes: worldFrustumPlanes(geometry),
    dataMaxZoom: options.dataMaxZoom ?? IMAGERY_MAX_DATA_ZOOM,
    overzoomLevels: options.overzoomLevels ?? OVERZOOM_MAX_LEVELS,
    errorThresholdPx: options.errorThresholdPx ?? DEFAULT_ERROR_THRESHOLD_PX,
  };
  if (options.heightRangeYards !== undefined) {
    input.heightRangeYards = options.heightRangeYards;
  }
  if (options.maxSelectedTiles !== undefined) {
    input.maxSelectedTiles = options.maxSelectedTiles;
  }
  return selectTiles(input);
}

/**
 * Creates a `TilePlanner` (core interface) with the given options.
 *
 * @param options - Planner options, used for every call.
 * @returns A planner whose `select` returns the data tiles, coarsest first, without duplicates.
 */
export function createTilePlanner(options: TilePlannerOptions = {}): TilePlanner {
  return {
    select(input: TilePlanInput): readonly TileId[] {
      const viewport: ViewportSize = { widthPx: input.viewportWidth, heightPx: input.viewportHeight };
      const selection = planTiles(input.camera, viewport, options);
      const unique = new Map<number | string, TileId>();
      const tiles = selection.tiles;
      for (let i = 0; i < tiles.length; i++) {
        const dataId = (tiles[i] as (typeof tiles)[number]).dataId;
        const key: number | string =
          dataId.z <= PACKED_KEY_MAX_ZOOM
            ? (dataId.z * PACKED_KEY_AXIS + dataId.x) * PACKED_KEY_AXIS + dataId.y
            : `${String(dataId.z)}/${String(dataId.x)}/${String(dataId.y)}`;
        if (!unique.has(key)) {
          unique.set(key, dataId);
        }
      }
      const result: TileId[] = [];
      for (const id of unique.values()) {
        result.push(id);
      }
      result.sort((a, b) => a.z - b.z || a.x - b.x || a.y - b.y);
      return result;
    },
  };
}
