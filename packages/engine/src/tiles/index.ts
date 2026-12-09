/**
 * Public surface of the tiles module: the planner that implements `TilePlanner` (core/tiles.ts), the detailed selection for
 * layers that need UV rectangles, the tile id helpers and the world grid constants.
 *
 * This module is pure.
 */

export {
  DEFAULT_ERROR_THRESHOLD_PX,
  createTilePlanner,
  planTiles,
  type TilePlannerOptions,
} from "./planner.js";
export type { SelectedTile, TileSelection } from "./quadtree.js";
export {
  childTileIds,
  createTileId,
  parentTileId,
  parseTileKey,
  sameTile,
  tileKey,
  tileRelativePath,
} from "./tile-id.js";
export {
  DEM_MAX_DATA_ZOOM,
  IMAGERY_MAX_DATA_ZOOM,
  IMAGERY_TILE_PX,
  OVERZOOM_MAX_LEVELS,
  WORLD_EXTENT_YARDS,
} from "./world-grid.js";
