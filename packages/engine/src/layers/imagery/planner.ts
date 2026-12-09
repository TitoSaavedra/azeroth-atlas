/**
 * Imagery planner (pure). Decides which world imagery tiles are drawn, which ancestor stands in while a child loads,
 * the UV rectangle of every drawn tile (overzoom included), and the slot residency of the texture array.
 *
 * Implements map-renderer T1 (quadtree over the pyramid, parent fallback, overzoom at most two levels, a finer tile
 * replaces a coarser one only when ready) and F6 (a resource used by the current frame is never evicted). Time is a
 * parameter; nothing here touches the GPU, the DOM or a global clock.
 */
import type { TileId } from '../../core/tiles.js';
import { VramLru } from '../../resources/vram-lru.js';
import type { SelectedTile } from '../../tiles/quadtree.js';
import { parentTileId, tileKey } from '../../tiles/tile-id.js';

/** Seconds a newly uploaded tile takes to fade in over its fallback (design section 4: fade 250 ms). */
export const IMAGERY_FADE_SECONDS = 0.25;

/** Seconds before a failed tile may be requested again. */
export const IMAGERY_RETRY_SECONDS = 5;

/** Ancestors searched for a stand-in tile while a child loads. */
export const DEFAULT_MAX_FALLBACK_LEVELS = 3;

/** Most texture-array layers a pool may hold (the WebGPU default `maxTextureArrayLayers`). */
export const MAX_ATLAS_LAYERS = 256;

/** Edge length of one imagery tile in texels (`IMAGERY_TILE_PX`). */
export const IMAGERY_TILE_TEXELS = 512;

/**
 * Lifecycle of one imagery tile in the residency table.
 *
 * - `queued`: requested, the decode has not returned yet.
 * - `uploading`: decoded, a slot is reserved, the write waits for the upload budget.
 * - `ready`: written into its slot; may be sampled.
 * - `failed`: the decode failed; retried after {@link IMAGERY_RETRY_SECONDS}.
 * - `missing`: the server has no file for this tile (204). Terminal until the layer is re-initialised.
 */
export type ImageryTileState = 'queued' | 'uploading' | 'ready' | 'failed' | 'missing';

/** Mutable slot index shared between the residency table and the LRU payload. */
export interface SlotRef {
  /** Array layer of the texture pool holding the tile. `-1` while no slot is reserved. */
  index: number;
}

/** One tile of the residency table. */
export interface ImageryRecord {
  /** Canonical `z/x/y` key. */
  readonly key: string;
  /** The tile. */
  readonly id: TileId;
  /** Current state. */
  state: ImageryTileState;
  /** Slot reserved for the tile once it is uploading. */
  readonly slot: SlotRef;
  /** Engine time at which the tile became ready, in seconds. */
  readyAtSeconds: number;
  /** Engine time after which a failed tile may be requested again, in seconds. */
  retryAtSeconds: number;
}

/** Byte layout of one slot (one tile of one mip level) for a texture format. */
export interface SlotLayout {
  /** Bytes of one row of blocks (or texels for uncompressed formats). */
  readonly bytesPerRow: number;
  /** Rows of blocks (or texels) in the tile. */
  readonly blockRows: number;
  /** Bytes of one full tile. */
  readonly slotBytes: number;
}

/**
 * Returns the byte layout of one 512 x 512 tile in a texture format.
 *
 * @param format - Texture format name, for example `rgba8unorm` or `bc7-rgba-unorm`.
 * @returns The layout of one tile.
 * @throws {RangeError} When the format is not one the imagery pool supports.
 */
export function slotLayoutFor(format: string): SlotLayout {
  switch (format) {
    case 'rgba8unorm':
      return {
        bytesPerRow: IMAGERY_TILE_TEXELS * 4,
        blockRows: IMAGERY_TILE_TEXELS,
        slotBytes: IMAGERY_TILE_TEXELS * IMAGERY_TILE_TEXELS * 4,
      };
    case 'bc7-rgba-unorm':
    case 'astc-4x4-unorm':
    case 'etc2-rgba8unorm': {
      const blocksPerRow = IMAGERY_TILE_TEXELS / 4;
      const blockRows = IMAGERY_TILE_TEXELS / 4;
      return { bytesPerRow: blocksPerRow * 16, blockRows, slotBytes: blocksPerRow * blockRows * 16 };
    }
    default:
      throw new RangeError(`imagery pool does not support texture format ${format}`);
  }
}

/**
 * Number of texture-array layers a pool gets from a VRAM budget: as many whole tiles as fit, at most the layer limit,
 * and at least one.
 *
 * @param budgetBytes - VRAM budget of the pool in bytes.
 * @param slotBytes - Bytes of one tile.
 * @param maxLayers - Layer limit of the device.
 * @returns The slot count, between 1 and `min(maxLayers, MAX_ATLAS_LAYERS)`.
 * @throws {RangeError} When a size is not positive and finite.
 */
export function slotCountFor(budgetBytes: number, slotBytes: number, maxLayers: number): number {
  if (!(budgetBytes > 0) || !(slotBytes > 0) || !(maxLayers > 0)) {
    throw new RangeError('budget, slot size and layer limit must be positive');
  }
  const cap = Math.min(maxLayers, MAX_ATLAS_LAYERS);
  return Math.max(1, Math.min(cap, Math.floor(budgetBytes / slotBytes)));
}

/**
 * UV rectangle of a target tile inside an ancestor (or the same tile). The target footprint is
 * `[offset, offset + scale]` of the source in both axes. Exact for integer tile indices.
 *
 * @param target - The tile whose footprint is drawn.
 * @param source - The tile that holds the texels; an ancestor of `target` or `target` itself.
 * @returns The UV offset and scale of the target inside the source.
 * @throws {RangeError} When `source` is deeper than `target`.
 */
export function uvWithin(target: TileId, source: TileId): { readonly offset: readonly [number, number]; readonly scale: number } {
  const levels = target.z - source.z;
  if (levels < 0) {
    throw new RangeError(`source ${source.z}/${source.x}/${source.y} is deeper than target ${target.z}/${target.x}/${target.y}`);
  }
  const count = 2 ** levels;
  return {
    offset: [(target.x - source.x * count) / count, (target.y - source.y * count) / count],
    scale: 1 / count,
  };
}

/**
 * Ancestors of a tile, nearest first, at most `levels` of them.
 *
 * @param id - The tile.
 * @param levels - How many ancestors to return.
 * @returns The parent, grandparent and so on; shorter when the root is reached.
 */
export function ancestorChain(id: TileId, levels: number): TileId[] {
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
 * Residency table of the imagery texture array: tile states, slot reservation and the LRU that evicts slots. A slot
 * used by the current frame is never evicted (map-renderer F6).
 */
export class ImageryResidency {
  /** Records by tile key. */
  private readonly records = new Map<string, ImageryRecord>();
  /** LRU over the slots; the payload is the slot reference. The budget is exactly the slot count. */
  private readonly lru: VramLru<string, SlotRef>;
  /** Slots that hold no tile. */
  private readonly freeSlots: number[];
  /** Bumped on every change of a record, so consumers can detect a new state. */
  private changes = 0;

  /**
   * Creates an empty table.
   *
   * @param slotCount - Number of texture-array layers.
   * @param slotBytes - Bytes of one slot, the LRU accounting unit.
   * @throws {RangeError} When `slotCount` is not a positive integer.
   */
  constructor(slotCount: number, slotBytes: number) {
    if (!Number.isInteger(slotCount) || slotCount < 1) {
      throw new RangeError(`slot count must be a positive integer, got ${slotCount}`);
    }
    this.lru = new VramLru<string, SlotRef>(slotCount * slotBytes);
    this.freeSlots = [];
    for (let index = slotCount - 1; index >= 0; index -= 1) {
      this.freeSlots.push(index);
    }
  }

  /**
   * Monotonic counter of record changes. Equal values mean that no tile changed state since the last read.
   *
   * @returns The counter.
   */
  get revision(): number {
    return this.changes;
  }

  /**
   * Starts a frame for the LRU: slots touched from now on are protected until the next frame.
   */
  beginFrame(): void {
    this.lru.beginFrame();
  }

  /**
   * Returns the record of a tile.
   *
   * @param id - The tile.
   * @returns The record, or `undefined` when the tile is not tracked.
   */
  record(id: TileId): ImageryRecord | undefined {
    return this.records.get(tileKey(id));
  }

  /**
   * Starts tracking a tile as queued.
   *
   * @param id - The tile. Must not be tracked yet.
   * @returns The new record.
   */
  markQueued(id: TileId): ImageryRecord {
    const record: ImageryRecord = {
      key: tileKey(id),
      id,
      state: 'queued',
      slot: { index: -1 },
      readyAtSeconds: Number.NEGATIVE_INFINITY,
      retryAtSeconds: Number.NEGATIVE_INFINITY,
    };
    this.records.set(record.key, record);
    this.changes += 1;
    return record;
  }

  /**
   * Stops tracking a tile that never reached a slot (an aborted request).
   *
   * @param key - Canonical tile key.
   * @throws {Error} When the tile holds a slot; a tile with a slot is removed only by eviction.
   */
  forget(key: string): void {
    const record = this.records.get(key);
    if (record === undefined) {
      return;
    }
    if (record.slot.index >= 0) {
      throw new Error(`tile ${key} holds slot ${record.slot.index} and cannot be forgotten`);
    }
    this.records.delete(key);
    this.changes += 1;
  }

  /**
   * Marks a tile as failed until a retry time.
   *
   * @param record - The record.
   * @param nowSeconds - Current engine time in seconds.
   */
  markFailed(record: ImageryRecord, nowSeconds: number): void {
    record.state = 'failed';
    record.retryAtSeconds = nowSeconds + IMAGERY_RETRY_SECONDS;
    this.changes += 1;
  }

  /**
   * Marks a tile as having no data on the server.
   *
   * @param record - The record.
   */
  markMissing(record: ImageryRecord): void {
    record.state = 'missing';
    this.changes += 1;
  }

  /**
   * Drops failed records whose retry time has passed, so they can be requested again.
   *
   * @param nowSeconds - Current engine time in seconds.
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
   * Reserves a slot for a decoded tile. Evicts the least recently used tiles when needed, never a tile used in the
   * current frame. An evicted tile loses its record and may be requested again.
   *
   * @param record - A queued record that is about to upload.
   * @param slotBytes - Bytes of the tile.
   * @returns `true` when the record holds a slot now; `false` when every slot is protected this frame.
   */
  reserveSlot(record: ImageryRecord, slotBytes: number): boolean {
    const result = this.lru.reserve(record.key, slotBytes, record.slot);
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
   * Gives a reserved slot back, for example when the upload could not be queued.
   *
   * @param record - A record that holds a slot.
   */
  releaseSlot(record: ImageryRecord): void {
    if (record.slot.index < 0) {
      return;
    }
    this.lru.remove(record.key);
    this.freeSlots.push(record.slot.index);
    record.slot.index = -1;
    this.changes += 1;
  }

  /**
   * Marks a tile as written and sampleable.
   *
   * @param record - A record in state `uploading`.
   * @param nowSeconds - Engine time of the write, in seconds.
   */
  markReady(record: ImageryRecord, nowSeconds: number): void {
    record.state = 'ready';
    record.readyAtSeconds = nowSeconds;
    this.changes += 1;
  }

  /**
   * Marks a resident tile as used in the current frame, so the LRU keeps it.
   *
   * @param key - Canonical tile key.
   */
  touch(key: string): void {
    this.lru.touch(key);
  }

  /**
   * Counts the records that still wait for a decode or an upload.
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
   * Lists every record, in insertion order. Used by the loading-chunks overlay.
   *
   * @returns A new array of the records.
   */
  all(): readonly ImageryRecord[] {
    return [...this.records.values()];
  }
}

/** One tile the frame draws. */
export interface ImageryDraw {
  /** The logical tile whose footprint is drawn. */
  readonly target: TileId;
  /** The tile whose texels are sampled. */
  readonly source: TileId;
  /** Texture-array layer that holds the source. */
  readonly layer: number;
  /** UV offset of the target inside the source. */
  readonly uvOffset: readonly [number, number];
  /** UV scale of the target inside the source. */
  readonly uvScale: number;
  /** Opacity, `0..1`. A fading tile is drawn over its fallback. */
  readonly alpha: number;
}

/** A tile the planner wants decoded. */
export interface ImageryWanted {
  /** The tile. */
  readonly id: TileId;
  /** Lower values are requested first. The camera distance of the tile, doubled for stand-ins. */
  readonly priority: number;
}

/** Inputs of {@link planImageryDraws}. */
export interface ImageryPlanInput {
  /** Selected tiles, from the quadtree. */
  readonly selection: readonly SelectedTile[];
  /** Ancestors searched for a stand-in. */
  readonly maxFallbackLevels: number;
  /** Returns the record of a tile, if tracked. */
  readonly lookup: (id: TileId) => ImageryRecord | undefined;
  /** Returns the opacity of a ready record at the current time, `0..1`. */
  readonly alphaOf: (record: ImageryRecord) => number;
}

/** Output of {@link planImageryDraws}. */
export interface ImageryPlan {
  /** Draws in order: stand-ins first, so a fading tile lands over them. */
  readonly draws: readonly ImageryDraw[];
  /** Tiles that need a decode. */
  readonly wanted: readonly ImageryWanted[];
}

/**
 * Turns the quadtree selection into draws and requests. For every selected tile the data tile is drawn when ready.
 * While it is not, the nearest ready ancestor stands in; a fading tile is drawn over its ancestor. When nothing is
 * ready and nothing is tracked, the parent is requested so that a stand-in can appear.
 *
 * @param input - Selection, fallback depth, residency lookup and fade function.
 * @returns The draws and the wanted tiles.
 */
export function planImageryDraws(input: ImageryPlanInput): ImageryPlan {
  const draws: ImageryDraw[] = [];
  const wanted = new Map<string, ImageryWanted>();

  for (const tile of input.selection) {
    const primaryRecord = input.lookup(tile.dataId);
    const ancestors = ancestorChain(tile.dataId, input.maxFallbackLevels);
    let standIn: { readonly id: TileId; readonly record: ImageryRecord } | undefined;
    for (const ancestor of ancestors) {
      const record = input.lookup(ancestor);
      if (record?.state === 'ready') {
        standIn = { id: ancestor, record };
        break;
      }
    }

    if (primaryRecord?.state === 'ready') {
      const alpha = input.alphaOf(primaryRecord);
      if (alpha < 1 && standIn !== undefined) {
        draws.push(makeDraw(tile.id, standIn.id, standIn.record, 1));
      }
      draws.push(makeDraw(tile.id, tile.dataId, primaryRecord, alpha));
    } else if (standIn !== undefined) {
      draws.push(makeDraw(tile.id, standIn.id, standIn.record, 1));
    }

    if (primaryRecord === undefined) {
      addWanted(wanted, tile.dataId, tile.distanceYards);
    }
    if (standIn === undefined && primaryRecord?.state !== 'ready') {
      const parent = ancestors[0];
      if (parent !== undefined && input.lookup(parent) === undefined) {
        addWanted(wanted, parent, tile.distanceYards * 2);
      }
    }
  }

  return { draws, wanted: [...wanted.values()] };
}

/**
 * Builds one draw from a target, its source and the source record.
 *
 * @param target - The logical tile.
 * @param source - The tile whose texels are sampled.
 * @param record - The ready record of the source; it holds the layer.
 * @param alpha - Opacity of the draw.
 * @returns The draw.
 */
function makeDraw(target: TileId, source: TileId, record: ImageryRecord, alpha: number): ImageryDraw {
  const uv = uvWithin(target, source);
  return { target, source, layer: record.slot.index, uvOffset: uv.offset, uvScale: uv.scale, alpha };
}

/**
 * Adds a tile to the wanted map, keeping the nearest priority when it is already there.
 *
 * @param wanted - The map keyed by tile key.
 * @param id - The tile.
 * @param priority - Priority of the request.
 */
function addWanted(wanted: Map<string, ImageryWanted>, id: TileId, priority: number): void {
  const key = tileKey(id);
  const existing = wanted.get(key);
  if (existing === undefined || priority < existing.priority) {
    wanted.set(key, { id, priority });
  }
}
