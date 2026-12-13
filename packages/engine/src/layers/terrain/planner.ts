/**
 * Terrain planner (pure). Decides which DEM tiles are drawn and with which stand-in, keeps the residency of the DEM
 * texture array, and builds the shared displaced grid with its skirts (map-renderer T2 to T4, F6).
 *
 * This module is pure: no GPU, DOM or clock globals. Time is a parameter.
 */
import type { TileId } from "../../core/tiles.js";
import { VramLru } from "../../resources/vram-lru.js";
import type { SelectedTile } from "../../tiles/quadtree.js";
import { DEM_TILE_TEXELS, type TerrainLodIndex } from "../../tiles/terrain-grid.js";
import { tileKey } from "../../tiles/tile-id.js";

// The grid code lives in the pure `tiles/terrain-grid.ts` so the displayed-surface mirror can use it; every name that
// used to be defined here stays importable from this module.
export {
  DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
  DEM_TILE_TEXELS,
  FLAT_PITCH_EPSILON_DEG,
  GRID_QUADS,
  SKIRT_DEPTH_YARDS,
  TERRAIN_EXAGGERATION,
  TERRAIN_LOD_QUADS,
  buildTerrainLodPack,
  buildTerrainMesh,
  effectiveTerrainHeightRange,
  type TerrainHeightBounds,
  type TerrainLodIndex,
  type TerrainLodPack,
  type TerrainLodSlice,
  type TerrainMesh,
} from "../../tiles/terrain-grid.js";

/** Projected tile screen size threshold in pixels above which LOD 0 (`32x32`) is selected. */
export const TERRAIN_LOD_NEAR_PX = 512;

/** Projected tile screen size threshold in pixels above which LOD 1 (`16x16`) is selected. */
export const TERRAIN_LOD_MID_PX = 256;

/** Seconds before a failed DEM tile may be requested again. */
export const TERRAIN_RETRY_SECONDS = 5;

/** Bytes of one DEM tile in RGBA8. */
export const DEM_SLOT_BYTES = DEM_TILE_TEXELS * DEM_TILE_TEXELS * 4;

/** Ancestors searched for a DEM stand-in. */
export const DEFAULT_TERRAIN_FALLBACK_LEVELS = 3;

/** Lifecycle of one DEM tile. Same meaning as the imagery states, without fades. */
export type TerrainTileState = "queued" | "uploading" | "ready" | "failed" | "missing";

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
 * Maximum zoom level whose tiles are pinned as overview fallbacks for a pool of `slotCount` layers.
 * Pools with fewer than 4 slots disable overview pinning (`-1`) so small test pools stay unconstrained.
 *
 * @param slotCount - Number of layers in the DEM texture array.
 * @returns `-1` when `slotCount < 4`, `0` when `slotCount < 64`, or `1` when `slotCount >= 64`.
 */
export function overviewPinMaxZoom(slotCount: number): number {
  if (slotCount < 4) {
    return -1;
  }
  if (slotCount < 64) {
    return 0;
  }
  return 1;
}

/**
 * Residency table of the DEM texture array: states, slot reservation and the LRU that evicts slots (F6).
 */
export class TerrainResidency {
  /** Number of layers in the DEM texture array. */
  readonly slotCount: number;
  /** Maximum zoom level whose tracked records are treated as pinned overview tiles (`-1` disables pinning). */
  readonly pinMaxZoom: number;
  /** Records by key. */
  private readonly records = new Map<string, TerrainRecord>();
  /** LRU over the slots. The payload is the slot reference. */
  private readonly lru: VramLru<string, TerrainSlotRef>;
  /** Slots that hold no tile. */
  private readonly freeSlots: number[];
  /** Keys currently in the `uploading` state for O(1) iteration and cancellation. */
  private readonly uploading = new Set<string>();
  /** Keys touched or reserved during the current frame (subset of keys currently in the LRU). */
  private readonly touchedKeys = new Set<string>();
  /** Tracked records with `id.z <= pinMaxZoom` for O(1) overview pinning iteration. */
  private readonly overviewRecords = new Map<string, TerrainRecord>();
  /** Counter of record changes. */
  private changes = 0;
  /** Number of records currently in state `queued` or `uploading`. */
  private pending = 0;
  /** Number of records currently in state `failed`. */
  private failed = 0;

  /**
   * Creates an empty table.
   *
   * @param slotCount - Layers of the DEM texture array.
   * @throws {RangeError} When `slotCount` is not a positive integer.
   */
  constructor(slotCount: number) {
    if (!Number.isInteger(slotCount) || slotCount < 1) {
      throw new RangeError(`DEM slot count must be a positive integer, got ${String(slotCount)}`);
    }
    this.slotCount = slotCount;
    this.pinMaxZoom = overviewPinMaxZoom(slotCount);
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
    this.touchedKeys.clear();
  }

  /**
   * Returns whether at least one slot is free or evictable in the current frame.
   *
   * @returns `true` when a new DEM tile can reserve a slot this frame without failing.
   */
  canReserveSlot(): boolean {
    return this.freeSlots.length > 0 || this.touchedKeys.size < this.slotCount;
  }

  /**
   * Returns the keys of all records currently in the `uploading` state.
   *
   * @returns Iterable of canonical tile keys in state `uploading`.
   */
  uploadingKeys(): Iterable<string> {
    return this.uploading.values();
  }

  /**
   * Returns all tracked records at or below {@link pinMaxZoom}.
   *
   * @returns Iterable of tracked overview records.
   */
  pinnedOverviewRecords(): Iterable<TerrainRecord> {
    return this.overviewRecords.values();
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
   * Returns the record of a tile addressed by its canonical `z/x/y` key.
   *
   * @param key - Canonical tile key.
   * @returns The record or `undefined`.
   */
  recordByKey(key: string): TerrainRecord | undefined {
    return this.records.get(key);
  }

  /**
   * Returns the record of a tile addressed by raw coordinates without allocating a {@link TileId}.
   *
   * @param z - Zoom level.
   * @param x - Tile column.
   * @param y - Tile row.
   * @returns The record or `undefined`.
   */
  recordByCoords(z: number, x: number, y: number): TerrainRecord | undefined {
    return this.records.get(`${String(z)}/${String(x)}/${String(y)}`);
  }

  /**
   * Starts tracking a tile as queued.
   *
   * @param id - The tile. Must not be tracked yet.
   * @returns The new record.
   */
  markQueued(id: TileId): TerrainRecord {
    const key = tileKey(id);
    const existing = this.records.get(key);
    if (existing !== undefined) {
      this.adjustCountsForRemoval(existing.state, key);
    }
    const record: TerrainRecord = {
      key,
      id,
      state: "queued",
      slot: { index: -1 },
      retryAtSeconds: Number.NEGATIVE_INFINITY,
    };
    this.records.set(record.key, record);
    if (id.z <= this.pinMaxZoom) {
      this.overviewRecords.set(record.key, record);
    }
    this.pending += 1;
    this.changes += 1;
    return record;
  }

  /**
   * Stops tracking a tile (an aborted request, a tile that found no slot, or a failed write).
   * If the record holds a slot, the slot is returned to the free pool and removed from the LRU.
   *
   * @param key - Canonical tile key. Unknown keys are ignored.
   */
  forget(key: string): void {
    const existing = this.records.get(key);
    if (existing === undefined) {
      return;
    }
    if (existing.slot.index >= 0) {
      this.lru.remove(key);
      this.freeSlots.push(existing.slot.index);
      existing.slot.index = -1;
      this.touchedKeys.delete(key);
    }
    this.records.delete(key);
    this.overviewRecords.delete(key);
    this.adjustCountsForRemoval(existing.state, key);
    this.changes += 1;
  }

  /**
   * Cancels an in-progress `uploading` DEM tile, returning its reserved slot to the free pool and removing its record.
   *
   * @param key - Canonical tile key.
   * @returns `true` when an `uploading` record was found and cancelled; `false` otherwise.
   */
  cancelUploading(key: string): boolean {
    const record = this.records.get(key);
    if (record === undefined || record.state !== "uploading") {
      return false;
    }
    if (record.slot.index >= 0) {
      this.lru.remove(key);
      this.freeSlots.push(record.slot.index);
      record.slot.index = -1;
    }
    this.touchedKeys.delete(key);
    this.records.delete(key);
    this.overviewRecords.delete(key);
    this.adjustCountsForRemoval(record.state, key);
    this.changes += 1;
    return true;
  }

  /**
   * Marks a tile as failed until a retry time.
   *
   * @param record - The record.
   * @param nowSeconds - Engine time in seconds.
   */
  markFailed(record: TerrainRecord, nowSeconds: number): void {
    this.transitionState(record, "failed");
    record.retryAtSeconds = nowSeconds + TERRAIN_RETRY_SECONDS;
    this.changes += 1;
  }

  /**
   * Marks a tile as having no data on the server (a sea tile that was not written).
   *
   * @param record - The record.
   */
  markMissing(record: TerrainRecord): void {
    this.transitionState(record, "missing");
    this.changes += 1;
  }

  /**
   * Drops failed records whose retry time has passed. Skips iteration in O(1) when no tiles are failed.
   *
   * @param nowSeconds - Engine time in seconds.
   */
  expireFailures(nowSeconds: number): void {
    if (this.failed === 0) {
      return;
    }
    for (const [key, record] of this.records) {
      if (record.state === "failed" && nowSeconds >= record.retryAtSeconds) {
        this.records.delete(key);
        this.overviewRecords.delete(key);
        this.failed -= 1;
        this.changes += 1;
        if (this.failed === 0) {
          break;
        }
      }
    }
  }

  /**
   * Reserves a slot for a decoded DEM tile, evicting the least recently used tiles that are not used this frame.
   *
   * @param record - A queued record.
   * @param onEvict - Optional callback invoked for each evicted record right before it is deleted.
   * @returns `true` when the record holds a slot; `false` when every slot is used this frame.
   */
  reserveSlot(record: TerrainRecord, onEvict?: (evicted: TerrainRecord) => void): boolean {
    const result = this.lru.reserve(record.key, DEM_SLOT_BYTES, record.slot);
    if (!result.accepted) {
      return false;
    }
    for (const eviction of result.evicted) {
      this.freeSlots.push(eviction.payload.index);
      eviction.payload.index = -1;
      this.touchedKeys.delete(eviction.key);
      const evictedRecord = this.records.get(eviction.key);
      if (evictedRecord !== undefined) {
        onEvict?.(evictedRecord);
        this.adjustCountsForRemoval(evictedRecord.state, eviction.key);
        this.records.delete(eviction.key);
        this.overviewRecords.delete(eviction.key);
      }
      this.changes += 1;
    }
    const index = this.freeSlots.pop();
    if (index === undefined) {
      this.lru.remove(record.key);
      return false;
    }
    record.slot.index = index;
    this.touchedKeys.add(record.key);
    this.transitionState(record, "uploading");
    this.changes += 1;
    return true;
  }

  /**
   * Gives a reserved slot back, for example when a GPU write fails.
   *
   * @param record - A record that holds a slot.
   */
  releaseSlot(record: TerrainRecord): void {
    if (record.slot.index < 0) {
      return;
    }
    this.lru.remove(record.key);
    this.touchedKeys.delete(record.key);
    this.freeSlots.push(record.slot.index);
    record.slot.index = -1;
    this.changes += 1;
  }

  /**
   * Marks a tile as written and sampleable.
   *
   * @param record - A record in state `uploading`.
   */
  markReady(record: TerrainRecord): void {
    this.transitionState(record, "ready");
    this.changes += 1;
  }

  /**
   * Marks a resident tile as used in the current frame.
   *
   * @param key - Canonical tile key.
   */
  touch(key: string): void {
    if (this.lru.touch(key) !== undefined) {
      this.touchedKeys.add(key);
    }
  }

  /**
   * Counts records that still wait for a decode or an upload in O(1).
   *
   * @returns The number of records in state `queued` or `uploading`.
   */
  pendingCount(): number {
    return this.pending;
  }

  /**
   * Counts records currently in the `failed` state in O(1).
   *
   * @returns The number of failed records.
   */
  failedCount(): number {
    return this.failed;
  }

  /**
   * Lists every record, in insertion order.
   *
   * @returns A new array.
   */
  all(): readonly TerrainRecord[] {
    return [...this.records.values()];
  }

  /**
   * Updates incremental state counters when a record changes lifecycle state.
   *
   * @param record - Record being transitioned.
   * @param nextState - Target lifecycle state.
   */
  private transitionState(record: TerrainRecord, nextState: TerrainTileState): void {
    const prevState = record.state;
    if (prevState === nextState) {
      return;
    }
    this.adjustCountsForRemoval(prevState, record.key);
    record.state = nextState;
    if (nextState === "queued") {
      this.pending += 1;
    } else if (nextState === "uploading") {
      this.pending += 1;
      this.uploading.add(record.key);
    } else if (nextState === "failed") {
      this.failed += 1;
    }
  }

  /**
   * Decrements incremental counters when a record vacates `state`.
   *
   * @param state - State being vacated.
   * @param key - Canonical tile key of the record.
   */
  private adjustCountsForRemoval(state: TerrainTileState, key: string): void {
    if (state === "queued") {
      this.pending -= 1;
    } else if (state === "uploading") {
      this.pending -= 1;
      this.uploading.delete(key);
    } else if (state === "failed") {
      this.failed -= 1;
    }
  }
}

/**
 * Selects a terrain mesh LOD index (`0` = `32x32`, `1` = `16x16`, `2` = `8x8`) from a tile's projected screen size
 * and whether it carries active DEM displacement. Flat tiles always use the coarsest `8x8` LOD.
 *
 * @param screenSizePx - Projected tile edge size in pixels (`errorPx * 512`).
 * @param hasDem - `true` when the tile samples a resident DEM layer; `false` for flat tiles.
 * @returns The selected LOD index.
 */
export function selectTerrainLod(screenSizePx: number, hasDem: boolean): TerrainLodIndex {
  if (!hasDem) {
    return 2;
  }
  if (screenSizePx >= TERRAIN_LOD_NEAR_PX) {
    return 0;
  }
  if (screenSizePx >= TERRAIN_LOD_MID_PX) {
    return 1;
  }
  return 2;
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
  /** Selected mesh LOD index (`0` = `32x32`, `1` = `16x16`, `2` = `8x8`). */
  readonly lod: TerrainLodIndex;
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
  /** Draws, one per selected footprint. Tiles without resident DEM use a flat `8x8` fallback so imagery shows cleanly. */
  readonly draws: readonly TerrainDraw[];
  /** DEM tiles that need a decode. */
  readonly wanted: readonly TerrainWanted[];
}

/**
 * Turns the quadtree selection into terrain draws and DEM requests. A ready DEM tile is drawn; otherwise the nearest
 * ready ancestor stands in. While DEM tiles load or when a footprint has no DEM (sea), a flat `8x8` fallback draw
 * (`layer: -1`) is emitted so 2.5D views display imagery without black holes.
 *
 * @param selection - Selected tiles from the quadtree.
 * @param maxFallbackLevels - Ancestors searched for a stand-in.
 * @param lookup - Returns the record of a DEM tile, if tracked.
 * @param lookupByCoords - Optional allocation-free lookup by raw `(z, x, y)` coordinates.
 * @returns The draws and the wanted tiles.
 */
export function planTerrainDraws(
  selection: readonly SelectedTile[],
  maxFallbackLevels: number,
  lookup: (id: TileId) => TerrainRecord | undefined,
  lookupByCoords?: (z: number, x: number, y: number) => TerrainRecord | undefined,
): TerrainPlan {
  const draws: TerrainDraw[] = [];
  const wanted = new Map<string, TerrainWanted>();
  const getByCoords =
    lookupByCoords ?? ((z: number, x: number, y: number): TerrainRecord | undefined => lookup({ z, x, y }));

  for (const tile of selection) {
    const primary = getByCoords(tile.dataId.z, tile.dataId.x, tile.dataId.y);
    let readyRecord: TerrainRecord | undefined = primary?.state === "ready" ? primary : undefined;
    if (readyRecord === undefined) {
      let az = tile.dataId.z;
      let ax = tile.dataId.x;
      let ay = tile.dataId.y;
      for (let level = 0; level < maxFallbackLevels && az > 0; level += 1) {
        az -= 1;
        ax = Math.floor(ax / 2);
        ay = Math.floor(ay / 2);
        const candidate = getByCoords(az, ax, ay);
        if (candidate?.state === "ready") {
          readyRecord = candidate;
          break;
        }
      }
      if (readyRecord === undefined && maxFallbackLevels > 0) {
        while (az > 0) {
          az -= 1;
          ax = Math.floor(ax / 2);
          ay = Math.floor(ay / 2);
          const candidate = getByCoords(az, ax, ay);
          if (candidate?.state === "ready") {
            readyRecord = candidate;
            break;
          }
        }
      }
    }

    if (readyRecord !== undefined) {
      const uv = uvWithin(tile.id, readyRecord.id);
      const lod = selectTerrainLod(tile.errorPx * DEM_TILE_TEXELS, true);
      draws.push({
        target: tile.id,
        layer: readyRecord.slot.index,
        uvOffset: uv.offset,
        uvScale: uv.scale,
        source: readyRecord.id,
        lod,
      });
    } else {
      draws.push({
        target: tile.id,
        layer: -1,
        uvOffset: [0, 0],
        uvScale: 1,
        source: null,
        lod: 2,
      });
    }

    if (primary === undefined) {
      addWanted(wanted, tile.dataId, tile.distanceYards);
    }
    if (readyRecord === undefined && tile.dataId.z > 0 && maxFallbackLevels > 0) {
      const pz = tile.dataId.z - 1;
      const px = Math.floor(tile.dataId.x / 2);
      const py = Math.floor(tile.dataId.y / 2);
      if (getByCoords(pz, px, py) === undefined) {
        addWanted(wanted, { z: pz, x: px, y: py }, tile.distanceYards * 2);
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
export function uvWithin(
  target: TileId,
  source: TileId,
): { readonly offset: readonly [number, number]; readonly scale: number } {
  const levels = target.z - source.z;
  if (levels < 0) {
    throw new RangeError(
      `source ${String(source.z)}/${String(source.x)}/${String(source.y)} is deeper than target ${String(target.z)}/${String(target.x)}/${String(target.y)}`,
    );
  }
  const count = 2 ** levels;
  return { offset: [(target.x - source.x * count) / count, (target.y - source.y * count) / count], scale: 1 / count };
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
    throw new RangeError("sun angles must be finite");
  }
  const azimuth = (azimuthDeg * Math.PI) / 180;
  const elevation = (elevationDeg * Math.PI) / 180;
  const horizontal = Math.cos(elevation);
  return [Math.sin(azimuth) * horizontal, -Math.cos(azimuth) * horizontal, Math.sin(elevation)];
}
