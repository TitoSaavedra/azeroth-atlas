/**
 * Terrain grid (pure). The shared displaced grid of one DEM tile with its skirts, the three mesh LODs packed into one
 * vertex and one index buffer, and the vertical scale of the terrain. The terrain layer draws this grid, and
 * `terrain-surface.ts` evaluates the same triangles, so the two cannot drift apart.
 *
 * This module is pure: no GPU, DOM or clock globals.
 */
import { tiltFactorFromPitch } from "../camera/projection.js";

/**
 * Vertical exaggeration of the terrain. Shared with the importer through `crates/bakers/src/constants.rs`
 * (`TERRAIN_EXAGGERATION`); the two values must stay equal.
 */
export const TERRAIN_EXAGGERATION = 0.55;

/** Elevation bounds in yards for terrain culling. */
export interface TerrainHeightBounds {
  /** Minimum height in yards. */
  readonly min: number;
  /** Maximum height in yards. */
  readonly max: number;
}

/** Realistic default elevation bounds in raw yards (before vertical exaggeration and tilt scaling). */
export const DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS: TerrainHeightBounds = {
  min: -500,
  max: 1500,
};

/** Pitch threshold in degrees at or below which the view is treated as flat 2D and terrain meshes are skipped. */
export const FLAT_PITCH_EPSILON_DEG = 0.01;

/** Mesh LOD quad counts per tile side, ordered from finest (near) to coarsest (far/flat). */
export const TERRAIN_LOD_QUADS = [32, 16, 8] as const;

/** Index into {@link TERRAIN_LOD_QUADS}: `0` = `32x32` near, `1` = `16x16` mid, `2` = `8x8` far/flat. */
export type TerrainLodIndex = 0 | 1 | 2;

/** Finest quads per side of one DEM tile in the shared LOD mesh pack. */
export const GRID_QUADS = TERRAIN_LOD_QUADS[0];

/** Maximum vertices representable in a `uint16` index buffer. */
const MAX_UINT16_VERTICES = 65535;

/** Depth in yards that a skirt hangs below the edge of its tile, hiding cracks between tiles of different size. */
export const SKIRT_DEPTH_YARDS = 128;

/** Edge length of one DEM tile in texels. */
export const DEM_TILE_TEXELS = 512;

/**
 * Scales raw terrain elevation bounds by the active vertical exaggeration and camera tilt factor.
 * In flat 2D (`pitchDeg <= 0`) returns `{ min: 0, max: 0 }` so quadtree distance and frustum culling stay exact.
 *
 * @param rawRange - Unscaled elevation bounds in yards.
 * @param pitchDeg - Camera pitch in degrees.
 * @returns Effective world-space height bounds in yards for quadtree culling.
 * @throws {RangeError} When `pitchDeg` is not finite.
 */
export function effectiveTerrainHeightRange(rawRange: TerrainHeightBounds, pitchDeg: number): TerrainHeightBounds {
  const scale = TERRAIN_EXAGGERATION * tiltFactorFromPitch(pitchDeg);
  if (scale <= 0) {
    return { min: 0, max: 0 };
  }
  return {
    min: rawRange.min * scale,
    max: rawRange.max * scale,
  };
}

/** The shared grid mesh: positions and `uint16` indices of one DEM tile, skirts included. */
export interface TerrainMesh {
  /** Vertex positions, three floats each: `x` and `y` in `0..1` across the tile, and a skirt flag (`0` or `1`). */
  readonly vertices: Float32Array;
  /** Triangle indices into the vertices (`uint16`). */
  readonly indices: Uint16Array;
  /** Number of vertices in the mesh. */
  readonly vertexCount: number;
  /** Number of indices, the draw count of one tile. */
  readonly indexCount: number;
}

/** Descriptor of one LOD mesh inside a combined {@link TerrainLodPack}. */
export interface TerrainLodSlice {
  /** Quads per tile side for this LOD (`32`, `16`, or `8`). */
  readonly quads: number;
  /** Starting vertex offset inside the shared vertex buffer. */
  readonly vertexOffset: number;
  /** Vertex count of this LOD. */
  readonly vertexCount: number;
  /** Starting index inside the shared `uint16` index buffer. */
  readonly firstIndex: number;
  /** Number of indices to draw for one tile at this LOD. */
  readonly indexCount: number;
}

/** Combined 3-LOD terrain mesh pack (`32x32`, `16x16`, `8x8`) sharing one vertex buffer and one `uint16` index buffer. */
export interface TerrainLodPack {
  /** Packed vertices of all 3 LODs (three floats per vertex). */
  readonly vertices: Float32Array;
  /** Packed `uint16` indices of all 3 LODs with vertex offsets pre-applied. */
  readonly indices: Uint16Array;
  /** Total vertex count across all 3 LODs. */
  readonly totalVertices: number;
  /** Total index count across all 3 LODs. */
  readonly totalIndices: number;
  /** Slice metadata per LOD index (`0` = `32x32`, `1` = `16x16`, `2` = `8x8`). */
  readonly lods: readonly [TerrainLodSlice, TerrainLodSlice, TerrainLodSlice];
}

/**
 * Builds the grid of one DEM tile: `quads x quads` cells, plus four outward-facing skirts that hide cracks between
 * tiles of different sizes. Top surface triangles are wound CCW in NDC (upward `+Z` front-facing with `cullMode: 'back'`),
 * and all four skirts are wound CCW in NDC when viewed from outside the tile.
 *
 * @param quads - Quads per side, at least 1 and fitting in `uint16` vertex indices.
 * @returns The vertices and `uint16` indices.
 * @throws {RangeError} When `quads` is not a positive integer or exceeds `uint16` vertex capacity.
 */
export function buildTerrainMesh(quads: number): TerrainMesh {
  if (!Number.isInteger(quads) || quads < 1) {
    throw new RangeError(`grid quads must be a positive integer, got ${String(quads)}`);
  }
  const side = quads + 1;
  const gridVertices = side * side;
  const vertexCount = gridVertices + 4 * side;
  if (vertexCount > MAX_UINT16_VERTICES) {
    throw new RangeError(
      `grid quads ${String(quads)} requires ${String(vertexCount)} vertices (max ${String(MAX_UINT16_VERTICES)})`,
    );
  }
  const vertices = new Float32Array(vertexCount * 3);
  const indexCount = 6 * quads * quads + 24 * quads;
  const indices = new Uint16Array(indexCount);

  for (let row = 0; row < side; row += 1) {
    for (let column = 0; column < side; column += 1) {
      const index = row * side + column;
      vertices[index * 3] = column / quads;
      vertices[index * 3 + 1] = row / quads;
      vertices[index * 3 + 2] = 0;
    }
  }

  let writeIdx = 0;
  for (let row = 0; row < quads; row += 1) {
    for (let column = 0; column < quads; column += 1) {
      const a = row * side + column;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      indices[writeIdx] = a;
      indices[writeIdx + 1] = c;
      indices[writeIdx + 2] = b;
      indices[writeIdx + 3] = b;
      indices[writeIdx + 4] = c;
      indices[writeIdx + 5] = d;
      writeIdx += 6;
    }
  }

  // Perimeter edges ordered so every skirt quad faces outward (CCW in NDC from outside) under `cullMode: 'back'`:
  // north (E->W), west (N->S), south (W->E), east (S->N).
  const edges: readonly (readonly number[])[] = [
    Array.from({ length: side }, (_, i) => quads - i),
    Array.from({ length: side }, (_, i) => i * side),
    Array.from({ length: side }, (_, i) => quads * side + i),
    Array.from({ length: side }, (_, i) => (quads - i) * side + quads),
  ];
  let skirtBase = gridVertices;
  for (const edge of edges) {
    for (let i = 0; i < side; i += 1) {
      const source = edge[i] ?? 0;
      const target = skirtBase + i;
      vertices[target * 3] = vertices[source * 3] ?? 0;
      vertices[target * 3 + 1] = vertices[source * 3 + 1] ?? 0;
      vertices[target * 3 + 2] = 1;
    }
    for (let i = 0; i < quads; i += 1) {
      const a = edge[i] ?? 0;
      const b = edge[i + 1] ?? 0;
      const aSkirt = skirtBase + i;
      const bSkirt = skirtBase + i + 1;
      indices[writeIdx] = a;
      indices[writeIdx + 1] = aSkirt;
      indices[writeIdx + 2] = b;
      indices[writeIdx + 3] = b;
      indices[writeIdx + 4] = aSkirt;
      indices[writeIdx + 5] = bSkirt;
      writeIdx += 6;
    }
    skirtBase += side;
  }

  return { vertices, indices, vertexCount, indexCount };
}

/**
 * Packs all 3 terrain mesh LODs (`32x32`, `16x16`, `8x8`) into one shared vertex buffer and one shared `uint16` index
 * buffer with vertex offsets pre-applied.
 *
 * @returns The combined vertex/index buffers and per-LOD slice metadata.
 * @throws {RangeError} When combined vertices exceed `uint16` index capacity.
 */
export function buildTerrainLodPack(): TerrainLodPack {
  const m0 = buildTerrainMesh(TERRAIN_LOD_QUADS[0]);
  const m1 = buildTerrainMesh(TERRAIN_LOD_QUADS[1]);
  const m2 = buildTerrainMesh(TERRAIN_LOD_QUADS[2]);
  const meshes: readonly [TerrainMesh, TerrainMesh, TerrainMesh] = [m0, m1, m2];

  const totalVertices = m0.vertexCount + m1.vertexCount + m2.vertexCount;
  if (totalVertices > MAX_UINT16_VERTICES) {
    throw new RangeError(`combined LOD vertices ${String(totalVertices)} exceed uint16 capacity`);
  }
  const totalIndices = m0.indexCount + m1.indexCount + m2.indexCount;
  const vertices = new Float32Array(totalVertices * 3);
  const indices = new Uint16Array(totalIndices);

  const slices: TerrainLodSlice[] = [];
  let vertexOffset = 0;
  let firstIndex = 0;
  for (let lodIndex = 0; lodIndex < 3; lodIndex += 1) {
    const mesh = meshes[lodIndex];
    const quads = TERRAIN_LOD_QUADS[lodIndex];
    if (mesh === undefined || quads === undefined) {
      continue;
    }
    vertices.set(mesh.vertices, vertexOffset * 3);
    for (let i = 0; i < mesh.indexCount; i += 1) {
      indices[firstIndex + i] = (mesh.indices[i] ?? 0) + vertexOffset;
    }
    slices.push({
      quads,
      vertexOffset,
      vertexCount: mesh.vertexCount,
      firstIndex,
      indexCount: mesh.indexCount,
    });
    vertexOffset += mesh.vertexCount;
    firstIndex += mesh.indexCount;
  }

  return {
    vertices,
    indices,
    totalVertices,
    totalIndices,
    lods: [slices[0] as TerrainLodSlice, slices[1] as TerrainLodSlice, slices[2] as TerrainLodSlice],
  };
}
