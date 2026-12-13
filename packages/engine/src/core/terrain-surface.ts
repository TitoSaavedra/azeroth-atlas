/**
 * Read-only view of the terrain as drawn this frame, published by the terrain layer. Overlay layers that need the
 * displayed terrain height (the walkability drape, the route ribbon) read it through this interface and the shared
 * WGSL functions of `tiles/terrain-surface.wgsl`; they never duplicate the height function.
 */

/** One drawn run of terrain records that share a mesh LOD. */
export interface TerrainSurfaceBatch {
  /** Index of the first record of the run, counted from {@link TerrainSurfaceSource.recordOffsetBytes}. */
  readonly firstRecord: number;
  /** Number of records in the run. */
  readonly count: number;
  /** Quads per tile side of the run's mesh LOD: `32`, `16` or `8`. */
  readonly quads: number;
}

/** Read-only view of the terrain as drawn this frame. Owned by the terrain layer; never written by readers. */
export interface TerrainSurfaceSource {
  /** Terrain frame buffer: uniform header then tile records; `null` before init. */
  readonly frameBuffer: GPUBuffer | null;
  /** Byte offset of the first tile record. */
  readonly recordOffsetBytes: number;
  /** Drawn records per LOD, in LOD order 32, 16, 8 quads. */
  readonly batches: readonly TerrainSurfaceBatch[];
  /** DEM texture array view and its nearest sampler; `null` before the first DEM tile. */
  readonly dem: { readonly view: GPUTextureView; readonly sampler: GPUSampler } | null;
  /** RTC origin X of `frameBuffer` coordinates, engine-plane yards. */
  readonly originX: number;
  /** RTC origin Y of `frameBuffer` coordinates, engine-plane yards. */
  readonly originY: number;
  /** Increments whenever any field or the buffer contents change. */
  readonly generation: number;
}
