/**
 * Terrain planner (pure). Decides which DEM tiles are drawn and with which stand-in, keeps the residency of the DEM
 * texture array, and builds the shared displaced grid with its skirts (map-renderer T2 to T4, F6).
 *
 * This module is pure: no GPU, DOM or clock globals. Time is a parameter.
 */
import type { TileId } from '../../core/tiles.js';
import { VramLru } from '../../resources/vram-lru.js';
import type { SelectedTile } from '../../tiles/quadtree.js';
import { parentTileId, tileKey } from '../../tiles/tile-id.js';

/**
 * Vertical exaggeration of the terrain. Shared with the importer through `crates/bakers/src/constants.rs`
 * (`TERRAIN_EXAGGERATION`); the two values must stay equal.
 */
export const TERRAIN_EXAGGERATION = 0.55;

/** Quads per side of one DEM tile in the shared grid. */
export const GRID_QUADS = 64;

/** Depth in yards that a skirt hangs below the edge of its tile, hiding cracks between tiles of different size. */
export const SKIRT_DEPTH_YARDS = 128;

/** Edge length of one DEM tile in texels. */
export const DEM_TILE_TEXELS = 512;

/** Seconds before a failed DEM tile may be requested again. */
export const TERRAIN_RETRY_SECONDS = 5;

/** Bytes of one DEM tile in RGBA8. */
export const DEM_SLOT_BYTES = DEM_TILE_TEXELS * DEM_TILE_TEXELS * 4;

/** Ancestors searched for a DEM stand-in. */
export const DEFAULT_TERRAIN_FALLBACK_LEVELS = 3;

/** Lifecycle of one DEM tile. Same meaning as the imagery states, without fades. */
export type TerrainTileState = 'queued' | 'uploading' | 'ready' | 'failed' | 'missing';

/** Mutable slot reference shared by the residency table and the LRU. */
export interface TerrainSlotRef {
  /** Array layer of the DEM texture. `-1` while no slot is reserved. */
  index: number;
}

/** One DEM tile in the residency table. */
export interface TerrainRecord {
  /** Canonical `z/x/y` key. */
  readonly key: string;
  /** The tile. */
  readonly id: TileId;
  /** Current state. */
  state: TerrainTileState;
  /** Slot reserved for the tile. */
  readonly slot: TerrainSlotRef;
  /** Engine time after which a failed tile may be requested again, in seconds. */
  retryAtSeconds: number;
}

/**
 * Residency table of the DEM texture array: states, slot reservation and the LRU that evicts slots (F6).
 */
export class TerrainResidency {
  /** Records by key. */
  private readonly records = new Map<string, TerrainRecord>();
  /** LRU over the slots. The payload is the slot reference. */
  private readonly lru: VramLru<string, TerrainSlotRef>;
  /** Slots that hold no tile. */
  private readonly freeSlots: number[];
  /** Counter of record changes. */
  private changes = 0;

  /**
   * Creates an empty table.
   *
   * @param slotCount - Layers of the DEM texture array.
   * @throws {RangeError} When `slotCount` is not a positive integer.
   */
  constructor(slotCount: number) {
    if (!Number.isInteger(slotCount) || slotCount < 1) {
      throw new RangeError(`DEM slot count must be a positive integer, got ${slotCount}`);
    }
    this.lru = new VramLru<string, TerrainSlotRef>(slotCount * DEM_SLOT_BYTES);
    this.freeSlots = [];
    for (let index = slotCount - 1; index >= 0; index -= 1) {
      this.freeSlots.push(index);
    }
  }

  /**
   * Counter of record changes. Equal values mean no tile changed since the last read.
   *
   * @returns The counter.
   */
  get revision(): number {
    return this.changes;
  }

  /**
   * Starts a frame for the LRU.
   */
  beginFrame(): void {
    this.lru.beginFrame();
  }

  /**
   * Returns the record of a tile.
   *
   * @param id - The tile.
   * @returns The record or `undefined`.
   */
  record(id: TileId): TerrainRecord | undefined {
    return this.records.get(tileKey(id));
  }

  /**
   * Starts tracking a tile as queued.
   *
   * @param id - The tile. Must not be tracked yet.
   * @returns The new record.
   */
  markQueued(id: TileId): TerrainRecord {
    const record: TerrainRecord = {
      key: tileKey(id),
      id,
      state: 'queued',
      slot: { index: -1 },
      retryAtSeconds: Number.NEGATIVE_INFINITY,
    };
    this.records.set(record.key, record);
    this.changes += 1;
    return record;
  }

  /**
   * Stops tracking a queued tile (an aborted request or a tile that found no slot).
   *
   * @param key - Canonical tile key. Unknown keys are ignored.
   */
  forget(key: string): void {
    if (this.records.delete(key)) {
      this.changes += 1;
    }
  }

  /**
   * Marks a tile as failed until a retry time.
   *
   * @param record - The record.
   * @param nowSeconds - Engine time in seconds.
   */
  markFailed(record: TerrainRecord, nowSeconds: number): void {
    record.state = 'failed';
    record.retryAtSeconds = nowSeconds + TERRAIN_RETRY_SECONDS;
    this.changes += 1;
  }

  /**
   * Marks a tile as having no data on the server (a sea tile that was not written).
   *
   * @param record - The record.
   */
  markMissing(record: TerrainRecord): void {
    record.state = 'missing';
    this.changes += 1;
  }

  /**
   * Drops failed records whose retry time has passed.
   *
   * @param nowSeconds - Engine time in seconds.
   */
  expireFailures(nowSeconds: number): void {
    for (const [key, record] of this.records) {
      if (record.state === 'failed' && nowSeconds >= record.retryAtSeconds) {
        this.records.delete(key);
        this.changes += 1;
      }
    }
  }

  /**
   * Reserves a slot for a decoded DEM tile, evicting the least recently used tiles that are not used this frame.
   *
   * @param record - A queued record.
   * @returns `true` when the record holds a slot; `false` when every slot is used this frame.
   */
  reserveSlot(record: TerrainRecord): boolean {
    const result = this.lru.reserve(record.key, DEM_SLOT_BYTES, record.slot);
    if (!result.accepted) {
      return false;
    }
    for (const eviction of result.evicted) {
      this.freeSlots.push(eviction.payload.index);
      eviction.payload.index = -1;
      this.records.delete(eviction.key);
      this.changes += 1;
    }
    const index = this.freeSlots.pop();
    if (index === undefined) {
      this.lru.remove(record.key);
      return false;
    }
    record.slot.index = index;
    record.state = 'uploading';
    this.changes += 1;
    return true;
  }

  /**
   * Marks a tile as written and sampleable.
   *
   * @param record - A record in state `uploading`.
   */
  markReady(record: TerrainRecord): void {
    record.state = 'ready';
    this.changes += 1;
  }

  /**
   * Marks a resident tile as used in the current frame.
   *
   * @param key - Canonical tile key.
   */
  touch(key: string): void {
    this.lru.touch(key);
  }

  /**
   * Counts records that still wait for a decode or an upload.
   *
   * @returns The number of records in state `queued` or `uploading`.
   */
  pendingCount(): number {
    let pending = 0;
    for (const record of this.records.values()) {
      if (record.state === 'queued' || record.state === 'uploading') {
        pending += 1;
      }
    }
    return pending;
  }

  /**
   * Lists every record, in insertion order.
   *
   * @returns A new array.
   */
  all(): readonly TerrainRecord[] {
    return [...this.records.values()];
  }
}

/** One terrain tile the frame draws. */
export interface TerrainDraw {
  /** The logical tile whose footprint is drawn. */
  readonly target: TileId;
  /** Texture-array layer of the DEM tile, or `-1` for a flat tile at sea level. */
  readonly layer: number;
  /** UV offset of the footprint inside the DEM tile. */
  readonly uvOffset: readonly [number, number];
  /** UV scale of the footprint inside the DEM tile. */
  readonly uvScale: number;
  /** The DEM tile that holds the texels, when there is one. */
  readonly source: TileId | null;
}

/** A DEM tile the planner wants decoded. */
export interface TerrainWanted {
  /** The tile. */
  readonly id: TileId;
  /** Lower values are requested first. */
  readonly priority: number;
}

/** Output of {@link planTerrainDraws}. */
export interface TerrainPlan {
  /** Draws, one per selected footprint at most. Tiles that are still loading and have no stand-in are left out. */
  readonly draws: readonly TerrainDraw[];
  /** DEM tiles that need a decode. */
  readonly wanted: readonly TerrainWanted[];
}

/**
 * Turns the quadtree selection into terrain draws and DEM requests. A ready DEM tile is drawn; otherwise the nearest
 * ready ancestor stands in. When every tile of the chain is known to have no data (missing), the footprint is drawn
 * flat at sea level. When nothing is known yet, nothing is drawn and the chain is requested.
 *
 * @param selection - Selected tiles from the quadtree.
 * @param maxFallbackLevels - Ancestors searched for a stand-in.
 * @param lookup - Returns the record of a DEM tile, if tracked.
 * @returns The draws and the wanted tiles.
 */
export function planTerrainDraws(
  selection: readonly SelectedTile[],
  maxFallbackLevels: number,
  lookup: (id: TileId) => TerrainRecord | undefined,
): TerrainPlan {
  const draws: TerrainDraw[] = [];
  const wanted = new Map<string, TerrainWanted>();

  for (const tile of selection) {
    const primary = lookup(tile.dataId);
    const ancestors = ancestorIds(tile.dataId, maxFallbackLevels);
    const chain = [tile.dataId, ...ancestors].map((id) => ({ id, record: lookup(id) }));
    const readyEntry = chain.find((entry) => entry.record?.state === 'ready');

    if (readyEntry !== undefined && readyEntry.record !== undefined) {
      const uv = uvWithin(tile.id, readyEntry.id);
      draws.push({ target: tile.id, layer: readyEntry.record.slot.index, uvOffset: uv.offset, uvScale: uv.scale, source: readyEntry.id });
    } else if (chain.every((entry) => entry.record?.state === 'missing')) {
      draws.push({ target: tile.id, layer: -1, uvOffset: [0, 0], uvScale: 1, source: null });
    }

    if (primary === undefined) {
      addWanted(wanted, tile.dataId, tile.distanceYards);
    }
    if (readyEntry === undefined) {
      const parent = ancestors[0];
      if (parent !== undefined && lookup(parent) === undefined) {
        addWanted(wanted, parent, tile.distanceYards * 2);
      }
    }
  }

  return { draws, wanted: [...wanted.values()] };
}

/**
 * UV rectangle of a target tile inside one of its ancestors (or itself). Exact for integer tile indices. Kept here,
 * not imported from the imagery layer, because a layer never imports another layer.
 *
 * @param target - The footprint.
 * @param source - The tile that holds the texels; an ancestor of `target` or `target` itself.
 * @returns The UV offset and scale of the footprint inside the source.
 * @throws {RangeError} When `source` is deeper than `target`.
 */
export function uvWithin(target: TileId, source: TileId): { readonly offset: readonly [number, number]; readonly scale: number } {
  const levels = target.z - source.z;
  if (levels < 0) {
    throw new RangeError(`source ${source.z}/${source.x}/${source.y} is deeper than target ${target.z}/${target.x}/${target.y}`);
  }
  const count = 2 ** levels;
  return { offset: [(target.x - source.x * count) / count, (target.y - source.y * count) / count], scale: 1 / count };
}

/**
 * Ancestors of a tile, nearest first, at most `levels` of them.
 *
 * @param id - The tile.
 * @param levels - How many ancestors to return.
 * @returns The ancestors; shorter when the root is reached.
 */
function ancestorIds(id: TileId, levels: number): TileId[] {
  const chain: TileId[] = [];
  let current: TileId | null = id;
  for (let level = 0; level < levels; level += 1) {
    current = current === null ? null : parentTileId(current);
    if (current === null) {
      break;
    }
    chain.push(current);
  }
  return chain;
}

/**
 * Adds a tile to the wanted map, keeping the nearest priority.
 *
 * @param wanted - The map keyed by tile key.
 * @param id - The tile.
 * @param priority - Priority of the request.
 */
function addWanted(wanted: Map<string, TerrainWanted>, id: TileId, priority: number): void {
  const key = tileKey(id);
  const existing = wanted.get(key);
  if (existing === undefined || priority < existing.priority) {
    wanted.set(key, { id, priority });
  }
}

/** The shared grid mesh: positions and indices of one DEM tile, skirts included. */
export interface TerrainMesh {
  /** Vertex positions, three floats each: `x` and `y` in `0..1` across the tile, and a skirt flag (`0` or `1`). */
  readonly vertices: Float32Array;
  /** Triangle indices into the vertices. */
  readonly indices: Uint32Array;
  /** Number of indices, the draw count of one tile. */
  readonly indexCount: number;
}

/**
 * Builds the grid of one DEM tile: `quads x quads` cells, plus one skirt per edge that hangs below the tile edge.
 * Vertices are shared by every tile; the shader places them with the tile's origin, size and DEM UV.
 *
 * @param quads - Quads per side, at least 1.
 * @returns The vertices and the indices.
 * @throws {RangeError} When `quads` is not a positive integer.
 */
export function buildTerrainMesh(quads: number): TerrainMesh {
  if (!Number.isInteger(quads) || quads < 1) {
    throw new RangeError(`grid quads must be a positive integer, got ${quads}`);
  }
  const side = quads + 1;
  const gridVertices = side * side;
  const vertices = new Float32Array((gridVertices + 4 * side) * 3);
  const indices: number[] = [];

  for (let row = 0; row < side; row += 1) {
    for (let column = 0; column < side; column += 1) {
      const index = row * side + column;
      vertices[index * 3] = column / quads;
      vertices[index * 3 + 1] = row / quads;
      vertices[index * 3 + 2] = 0;
    }
  }
  for (let row = 0; row < quads; row += 1) {
    for (let column = 0; column < quads; column += 1) {
      const a = row * side + column;
      const b = a + 1;
      const c = a + side;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  // Skirt edges in order: north (row 0), east (last column), south (last row), west (column 0). Each skirt vertex
  // duplicates a grid edge vertex with the skirt flag set; the shader lowers it by SKIRT_DEPTH_YARDS.
  const edges: number[][] = [
    Array.from({ length: side }, (_, i) => i),
    Array.from({ length: side }, (_, i) => i * side + quads),
    Array.from({ length: side }, (_, i) => quads * side + i),
    Array.from({ length: side }, (_, i) => i * side),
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
      indices.push(a, aSkirt, b, b, aSkirt, bSkirt);
    }
    skirtBase += side;
  }

  return { vertices, indices: Uint32Array.from(indices), indexCount: indices.length };
}

/**
 * Unit vector pointing from the ground to the sun. Azimuth counts clockwise from north; north is world `-y` (y points
 * south), east is world `+x`. Used for the Lambert term of the terrain shading.
 *
 * @param azimuthDeg - Azimuth in degrees, clockwise from north.
 * @param elevationDeg - Elevation above the horizon in degrees, between 0 and 90.
 * @returns The vector `[x, y, z]` with `z` up.
 * @throws {RangeError} When an angle is not finite.
 */
export function sunDirection(azimuthDeg: number, elevationDeg: number): readonly [number, number, number] {
  if (!Number.isFinite(azimuthDeg) || !Number.isFinite(elevationDeg)) {
    throw new RangeError('sun angles must be finite');
  }
  const azimuth = (azimuthDeg * Math.PI) / 180;
  const elevation = (elevationDeg * Math.PI) / 180;
  const horizontal = Math.cos(elevation);
  return [Math.sin(azimuth) * horizontal, -Math.cos(azimuth) * horizontal, Math.sin(elevation)];
}
