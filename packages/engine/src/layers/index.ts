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
