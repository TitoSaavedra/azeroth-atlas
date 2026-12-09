import type { CameraState } from './camera.js';

/** A tile of the imagery quadtree, addressed as `/tiles/world/{z}/{x}/{y}` (map-renderer T1). */
export interface TileId {
  /** Zoom level, 0 to 8 for imagery. */
  readonly z: number;
  /** Column. */
  readonly x: number;
  /** Row, y down. */
  readonly y: number;
}

/** Inputs of one planning pass. */
export interface TilePlanInput {
  /** Camera pose of this frame. */
  readonly camera: CameraState;
  /** Viewport width in device pixels. */
  readonly viewportWidth: number;
  /** Viewport height in device pixels. */
  readonly viewportHeight: number;
}

/**
 * Quadtree selection by screen-space error (map-renderer T1). Pure: implemented by the `tiles/` module.
 */
export interface TilePlanner {
  /**
   * Selects the visible tiles for a camera pose.
   *
   * @param input - Camera and viewport.
   * @returns Tiles to draw, coarsest first.
   */
  select(input: TilePlanInput): readonly TileId[];
}
