/**
 * Pure route sample classifier and walk-cell LRU cache: 16 x 16 uniform triangle grid over decoded `WWLK`
 * cells, structure/terrain classification of ground samples, and in-flight-safe walk-cell caching
 * (route design part 05 sections 4.3, 4.7, 5.3, 5.5).
 *
 * This module is pure: no WebGPU, DOM or global reads.
 */

import { TILE_YD } from "../../tiles/client-frame.js";
import { SOURCE_KIND_NOT_FOUND, type WwlkCellPayload } from "../../tiles/walk-cell.js";
import { worldYardsToCell } from "../../tiles/world-grid.js";
import {
  ROUTE_SAMPLE_BYTES,
  SAMPLE_KIND_AIR,
  SAMPLE_KIND_MASK,
  SAMPLE_KIND_STRUCTURE,
  SAMPLE_KIND_TERRAIN,
  SAMPLE_SOURCE_MASK,
  SAMPLE_SOURCE_SHIFT,
  type RoutePlan,
} from "./planner.js";

/** Maximum vertical distance in yards between a ground sample and a surface triangle for a structure match. */
export const STRUCTURE_MATCH_YD = 1.0;

/** Default CPU walk-cell cache capacity in cells (route design part 05 section 4.7). */
export const ROUTE_WALK_CACHE_CELLS = 48;

/** Number of uniform grid bins along each axis of a walk cell (`16 x 16`). */
export const CELL_GRID_DIM = 16;

/** Source kind code for a WMO doodad triangle in `WwlkCellPayload.surface.sourceKinds`. */
const SOURCE_KIND_DOODAD = 2;

/** Source kind code for a standalone M2 triangle in `WwlkCellPayload.surface.sourceKinds`. */
const SOURCE_KIND_M2 = 3;

/** Barycentric inclusion tolerance so points on shared triangle edges are not missed. */
const BARY_EPSILON = 1e-6;

/** Minimum triangle 2D area determinant to treat a triangle as non-degenerate. */
const DEGENERATE_AREA_EPS = 1e-12;

/** Uniform 16 x 16 spatial index over a decoded `WWLK` cell's surface triangles. */
export interface CellGrid {
  /** Map identifier of the cell. */
  readonly mapId: number;
  /** World-grid column of the cell. */
  readonly wx: number;
  /** World-grid row of the cell. */
  readonly wy: number;
  /** Packed surface vertex attributes (`x, y, B, zEngine` per vertex, cell-local). */
  readonly positions: Float32Array;
  /** Triangle vertex indices (3 per triangle). */
  readonly indices: Uint32Array;
  /** Per-triangle source kind (`0` none, `1` wmo, `2` doodad, `3` m2, `4` not found). */
  readonly sourceKinds: Uint8Array;
  /** CSR bin offsets of length `CELL_GRID_DIM * CELL_GRID_DIM + 1`. */
  readonly binOffsets: Uint32Array;
  /** Packed triangle ids indexed by `binOffsets`. */
  readonly binTriangles: Uint32Array;
}

/** Cell lookup callback supplied to {@link classifyRoutePlan}. */
export type CellGridLookup = (mapId: number, wx: number, wy: number) => CellGrid | null | undefined;

/** Counters returned by {@link classifyRoutePlan}. */
export interface RouteClassStats {
  /** Samples matched to a surface triangle within {@link STRUCTURE_MATCH_YD}. */
  readonly structureSamples: number;
  /** Structure samples whose matched triangle had placement `not found` (`0xFFFF_FFFE`, source kind 4). */
  readonly structureWithoutPlacement: number;
  /** Structure samples matched to a `doodad` (kind 2) or `m2` (kind 3) triangle. */
  readonly detailSamples: number;
  /** Ground samples whose walk cell overlay is absent (`lookup` returned `null`). */
  readonly samplesWithoutOverlay: number;
  /** Ground samples whose walk cell has not arrived yet (`lookup` returned `undefined`). */
  readonly pending: number;
}

/**
 * Clamps a bin coordinate into `[0, CELL_GRID_DIM - 1]`.
 *
 * @param bin - Raw bin index.
 * @returns Clamped bin index.
 */
function clampBin(bin: number): number {
  if (bin < 0) {
    return 0;
  }
  if (bin >= CELL_GRID_DIM) {
    return CELL_GRID_DIM - 1;
  }
  return bin;
}

/**
 * Builds a 16 x 16 uniform triangle grid over a decoded {@link WwlkCellPayload}.
 *
 * @param payload - Decoded walk cell payload (`structuresOnly` or full).
 * @returns Uniform grid accelerating XY point-in-triangle queries.
 */
export function buildCellGrid(payload: WwlkCellPayload): CellGrid {
  const { positions, indices, sourceKinds } = payload.surface;
  const triangleCount = sourceKinds.length;
  const binCount = CELL_GRID_DIM * CELL_GRID_DIM;
  const binSize = TILE_YD / CELL_GRID_DIM;
  const invBinSize = 1 / binSize;

  const counts = new Uint32Array(binCount);
  const triBounds = new Uint8Array(triangleCount * 4);

  for (let t = 0; t < triangleCount; t += 1) {
    const i0 = (indices[t * 3] as number) * 4;
    const i1 = (indices[t * 3 + 1] as number) * 4;
    const i2 = (indices[t * 3 + 2] as number) * 4;
    const x0 = positions[i0] as number;
    const y0 = positions[i0 + 1] as number;
    const x1 = positions[i1] as number;
    const y1 = positions[i1 + 1] as number;
    const x2 = positions[i2] as number;
    const y2 = positions[i2 + 1] as number;

    const minX = Math.min(x0, x1, x2);
    const maxX = Math.max(x0, x1, x2);
    const minY = Math.min(y0, y1, y2);
    const maxY = Math.max(y0, y1, y2);

    const bx0 = clampBin(Math.floor(minX * invBinSize));
    const bx1 = clampBin(Math.floor(maxX * invBinSize));
    const by0 = clampBin(Math.floor(minY * invBinSize));
    const by1 = clampBin(Math.floor(maxY * invBinSize));

    triBounds[t * 4] = bx0;
    triBounds[t * 4 + 1] = bx1;
    triBounds[t * 4 + 2] = by0;
    triBounds[t * 4 + 3] = by1;

    for (let by = by0; by <= by1; by += 1) {
      const row = by * CELL_GRID_DIM;
      for (let bx = bx0; bx <= bx1; bx += 1) {
        const bin = row + bx;
        counts[bin] = (counts[bin] as number) + 1;
      }
    }
  }

  const binOffsets = new Uint32Array(binCount + 1);
  let total = 0;
  for (let b = 0; b < binCount; b += 1) {
    binOffsets[b] = total;
    total += counts[b] as number;
  }
  binOffsets[binCount] = total;

  const binTriangles = new Uint32Array(total);
  const cursor = binOffsets.slice(0, binCount);

  for (let t = 0; t < triangleCount; t += 1) {
    const bx0 = triBounds[t * 4] as number;
    const bx1 = triBounds[t * 4 + 1] as number;
    const by0 = triBounds[t * 4 + 2] as number;
    const by1 = triBounds[t * 4 + 3] as number;
    for (let by = by0; by <= by1; by += 1) {
      const row = by * CELL_GRID_DIM;
      for (let bx = bx0; bx <= bx1; bx += 1) {
        const bin = row + bx;
        const pos = cursor[bin] as number;
        binTriangles[pos] = t;
        cursor[bin] = pos + 1;
      }
    }
  }

  return {
    mapId: payload.mapId,
    wx: payload.wx,
    wy: payload.wy,
    positions,
    indices,
    sourceKinds,
    binOffsets,
    binTriangles,
  };
}

/** Result of matching one sample against a {@link CellGrid}. */
interface SurfaceMatch {
  readonly b: number;
  readonly sourceKind: number;
}

/**
 * Finds the surface triangle covering `(localX, localY)` whose interpolated `zEngine` is closest to `sampleZ`
 * within {@link STRUCTURE_MATCH_YD}.
 *
 * @param grid - Cell triangle grid.
 * @param localX - Sample x relative to the cell's west edge, yards.
 * @param localY - Sample y relative to the cell's north edge, yards.
 * @param sampleZ - Sample `zEngine`, yards.
 * @returns The best matching triangle's interpolated `B` and source kind, or `null` if none matches.
 */
function matchSurfaceTriangle(grid: CellGrid, localX: number, localY: number, sampleZ: number): SurfaceMatch | null {
  const binSize = TILE_YD / CELL_GRID_DIM;
  const bx = clampBin(Math.floor(localX / binSize));
  const by = clampBin(Math.floor(localY / binSize));
  const bin = by * CELL_GRID_DIM + bx;
  const start = grid.binOffsets[bin] as number;
  const end = grid.binOffsets[bin + 1] as number;

  const { positions, indices, sourceKinds, binTriangles } = grid;
  let bestDz = Infinity;
  let bestB = 0;
  let bestSourceKind = 0;
  let found = false;

  for (let idx = start; idx < end; idx += 1) {
    const t = binTriangles[idx] as number;
    const i0 = (indices[t * 3] as number) * 4;
    const i1 = (indices[t * 3 + 1] as number) * 4;
    const i2 = (indices[t * 3 + 2] as number) * 4;

    const x0 = positions[i0] as number;
    const y0 = positions[i0 + 1] as number;
    const x1 = positions[i1] as number;
    const y1 = positions[i1 + 1] as number;
    const x2 = positions[i2] as number;
    const y2 = positions[i2 + 1] as number;

    const d00 = x1 - x0;
    const d01 = y1 - y0;
    const d10 = x2 - x0;
    const d11 = y2 - y0;
    const denom = d00 * d11 - d01 * d10;
    if (Math.abs(denom) < DEGENERATE_AREA_EPS) {
      continue;
    }

    const dx = localX - x0;
    const dy = localY - y0;
    const v = (dx * d11 - dy * d10) / denom;
    const w = (d00 * dy - d01 * dx) / denom;
    const u = 1 - v - w;
    if (u < -BARY_EPSILON || v < -BARY_EPSILON || w < -BARY_EPSILON) {
      continue;
    }

    const z0 = positions[i0 + 3] as number;
    const z1 = positions[i1 + 3] as number;
    const z2 = positions[i2 + 3] as number;
    const triZ = u * z0 + v * z1 + w * z2;
    const dz = Math.abs(triZ - sampleZ);
    if (dz <= STRUCTURE_MATCH_YD && dz < bestDz) {
      const b0 = positions[i0 + 2] as number;
      const b1 = positions[i1 + 2] as number;
      const b2 = positions[i2 + 2] as number;
      bestDz = dz;
      bestB = u * b0 + v * b1 + w * b2;
      bestSourceKind = (sourceKinds[t] as number) & 0x7;
      found = true;
    }
  }

  if (!found) {
    return null;
  }
  return { b: bestB, sourceKind: bestSourceKind };
}

/**
 * Classifies every non-air sample in a {@link RoutePlan} against decoded walk cells, rewriting sample words
 * 2 (`B`) and 6 (`kind` and `sourceKind`) in place.
 *
 * Re-running this function as additional cells arrive is idempotent: every non-air sample is re-evaluated against
 * the latest `lookup` result.
 *
 * @param plan - Route plan whose packed sample buffer is updated in place.
 * @param lookup - Returns a {@link CellGrid} when present, `null` when the cell overlay is absent, or
 *   `undefined` when the cell has not arrived yet.
 * @returns Aggregate classification counters across the plan.
 */
export function classifyRoutePlan(plan: RoutePlan, lookup: CellGridLookup): RouteClassStats {
  const view = new DataView(plan.samples);
  const { origin, sampleCount, sampleMapIds, sampleSkipClassify } = plan;

  let structureSamples = 0;
  let structureWithoutPlacement = 0;
  let detailSamples = 0;
  let samplesWithoutOverlay = 0;
  let pending = 0;

  const clearMask = ~(SAMPLE_KIND_MASK | SAMPLE_SOURCE_MASK);

  for (let i = 0; i < sampleCount; i += 1) {
    const base = i * ROUTE_SAMPLE_BYTES;
    const flags = view.getUint32(base + 24, true);
    const kind = flags & SAMPLE_KIND_MASK;
    if (kind === SAMPLE_KIND_AIR) {
      continue;
    }

    if ((sampleSkipClassify[i] as number) !== 0) {
      view.setFloat32(base + 8, 0, true);
      view.setUint32(base + 24, ((flags & clearMask) | SAMPLE_KIND_TERRAIN) >>> 0, true);
      continue;
    }

    const x = origin.x + view.getFloat32(base, true);
    const y = origin.y + view.getFloat32(base + 4, true);
    const zEngine = view.getFloat32(base + 12, true);
    const mapId = sampleMapIds[i] as number;
    const { wx, wy } = worldYardsToCell(x, y);

    const grid = lookup(mapId, wx, wy);
    if (grid === undefined) {
      view.setFloat32(base + 8, 0, true);
      view.setUint32(base + 24, ((flags & clearMask) | SAMPLE_KIND_TERRAIN) >>> 0, true);
      pending += 1;
      continue;
    }
    if (grid === null) {
      view.setFloat32(base + 8, 0, true);
      view.setUint32(base + 24, ((flags & clearMask) | SAMPLE_KIND_TERRAIN) >>> 0, true);
      samplesWithoutOverlay += 1;
      continue;
    }

    const localX = x - wx * TILE_YD;
    const localY = y - wy * TILE_YD;
    const match = matchSurfaceTriangle(grid, localX, localY, zEngine);
    if (match === null) {
      view.setFloat32(base + 8, 0, true);
      view.setUint32(base + 24, ((flags & clearMask) | SAMPLE_KIND_TERRAIN) >>> 0, true);
      continue;
    }

    view.setFloat32(base + 8, match.b, true);
    const nextFlags = (flags & clearMask) | SAMPLE_KIND_STRUCTURE | ((match.sourceKind & 0x7) << SAMPLE_SOURCE_SHIFT);
    view.setUint32(base + 24, nextFlags >>> 0, true);

    structureSamples += 1;
    if (match.sourceKind === SOURCE_KIND_DOODAD || match.sourceKind === SOURCE_KIND_M2) {
      detailSamples += 1;
    }
    if (match.sourceKind === SOURCE_KIND_NOT_FOUND) {
      structureWithoutPlacement += 1;
    }
  }

  return {
    structureSamples,
    structureWithoutPlacement,
    detailSamples,
    samplesWithoutOverlay,
    pending,
  };
}

/** Internal cache entry stored in {@link RouteWalkCache}. */
interface CacheEntry {
  grid: CellGrid | null;
  inFlight: boolean;
}

/**
 * CPU-only LRU cache for decoded walk-cell triangle grids (default capacity 48 cells).
 *
 * Entries marked in flight via {@link begin} are never evicted while in flight.
 */
export class RouteWalkCache {
  private readonly capacity: number;
  private readonly entries = new Map<string, CacheEntry>();

  /**
   * Creates a walk-cell LRU cache with the given capacity.
   *
   * @param capacity - Maximum number of cached cells (positive integer, defaults to {@link ROUTE_WALK_CACHE_CELLS}).
   * @throws {RangeError} When `capacity` is not a positive integer.
   */
  constructor(capacity: number = ROUTE_WALK_CACHE_CELLS) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new RangeError(`capacity must be a positive integer, got ${capacity}`);
    }
    this.capacity = capacity;
  }

  /**
   * Returns the current number of entries held in the cache, including in-flight entries.
   *
   * @returns Number of tracked keys.
   */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Tells whether `key` is currently marked in flight.
   *
   * @param key - Cache key.
   * @returns `true` if `key` is in flight.
   */
  isInFlight(key: string): boolean {
    return this.entries.get(key)?.inFlight === true;
  }

  /**
   * Marks `key` as in flight so eviction will never drop it while its fetch/decode is active.
   *
   * @param key - Cache key.
   */
  begin(key: string): void {
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.entries.delete(key);
      existing.inFlight = true;
      this.entries.set(key, existing);
    } else {
      this.entries.set(key, { grid: null, inFlight: true });
    }
    this.evictIfNeeded();
  }

  /**
   * Stores a decoded {@link CellGrid} for `key`, clears its in-flight mark and evicts LRU idle entries if over
   * capacity.
   *
   * @param key - Cache key.
   * @param grid - Decoded triangle grid.
   */
  put(key: string, grid: CellGrid): void {
    this.entries.delete(key);
    this.entries.set(key, { grid, inFlight: false });
    this.evictIfNeeded();
  }

  /**
   * Records that `key` has no walk overlay (absent / failed / unreadable), clears its in-flight mark and evicts
   * LRU idle entries if over capacity.
   *
   * @param key - Cache key.
   */
  fail(key: string): void {
    this.entries.delete(key);
    this.entries.set(key, { grid: null, inFlight: false });
    this.evictIfNeeded();
  }

  /**
   * Looks up a cached cell and refreshes its LRU recency when present and not in flight.
   *
   * @param key - Cache key.
   * @returns The {@link CellGrid}, `null` if recorded absent via {@link fail}, or `undefined` if missing or in
   *   flight.
   */
  get(key: string): CellGrid | null | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined || entry.inFlight) {
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.grid;
  }

  /**
   * Cancels an in-flight entry so it can be requested again later; no-op when `key` is not in flight.
   *
   * @param key - Cache key.
   */
  abort(key: string): void {
    const entry = this.entries.get(key);
    if (entry !== undefined && entry.inFlight) {
      this.entries.delete(key);
    }
  }

  /**
   * Evicts the least recently used non-in-flight entries until `entries.size <= capacity` or only in-flight
   * entries remain.
   */
  private evictIfNeeded(): void {
    if (this.entries.size <= this.capacity) {
      return;
    }
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.capacity) {
        break;
      }
      if (!entry.inFlight) {
        this.entries.delete(key);
      }
    }
  }
}
