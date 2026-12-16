/**
 * Layer factories of the engine. Each layer implements the `Layer` contract of `core/layer.ts` and uses only the render
 * context. Layers never import each other: the terrain and the overlay receive the imagery through the structural
 * `TerrainImagerySource` and `ChunkSource` shapes that the imagery layer already satisfies.
 */
export {
  createImageryLayer,
  type ImageryAtlas,
  type ImageryChunk,
  type ImageryChunks,
  type ImageryLayer,
  type ImageryLayerOptions,
  type ImagerySample,
} from "./imagery/layer.js";
export {
  createTerrainLayer,
  type TerrainChunk,
  type TerrainChunks,
  type TerrainImagerySource,
  type TerrainLayer,
  type TerrainLayerOptions,
} from "./terrain/layer.js";
export { createGridLayer, type GridLayer, type GridLayerOptions } from "./grid/layer.js";
export {
  createLoadingChunksLayer,
  type LoadingChunksLayer,
  type LoadingChunksLayerOptions,
} from "./loading-chunks/layer.js";
export type { ChunkEntry, ChunkSource, ChunkState } from "./loading-chunks/planner.js";
export { createWaterLayer, type CoastLoader, type WaterLayer, type WaterLayerOptions } from "./water/layer.js";
export { createBuildingsLayer, type BuildingsLayer, type BuildingsLayerOptions } from "./buildings/layer.js";
export { createIconsLayer, type IconsLayer, type IconsLayerOptions } from "./icons/layer.js";
export type { IconPin } from "./icons/planner.js";
export { createLabelsLayer, type LabelsLayer, type LabelsLayerOptions } from "./labels/layer.js";
export type { MapLabel } from "./labels/planner.js";
export {
  createWalkabilityLayer,
  type WalkabilityLayer,
  type WalkabilityLayerOptions,
  type WalkabilityLegendEntry,
} from "./walkability/layer.js";
export { createRouteLayer, type RouteLayer, type RouteLayerOptions, type RouteSetResult } from "./route/layer.js";
export {
  ROUTE_MODES,
  RouteInputError,
  type RouteGeometry,
  type RouteMode,
  type RouteOverlayInput,
  type RouteOverlayLeg,
  type RouteOverlayPiece,
  type RouteOverlayStop,
  type RouteProbeSample,
  type RouteStyle,
} from "./route/types.js";
