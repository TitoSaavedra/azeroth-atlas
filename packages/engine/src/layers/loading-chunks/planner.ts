/**
 * Loading-chunks planner (pure). Turns the tile states of the imagery and terrain layers into the instance data and the
 * colour uniform of the dev overlay that outlines each tile by state.
 *
 * Instances are positioned relative to an origin captured when they are packed. The camera matrix is then computed
 * relative to that same origin, so the overlay never repacks because the camera moved; it repacks only when a source
 * changes.
 */
import type { TileId } from "../../core/tiles.js";
import { tileBoundsYards } from "../../tiles/world-grid.js";

/** Load state of one tile as the overlay shows it. */
export type ChunkState = "queued" | "decoding" | "uploading" | "ready" | "failed";

/** One tile in a chunk source. */
export interface ChunkEntry {
  /** The tile. */
  readonly id: TileId;
  /** Its load state. */
  readonly state: ChunkState;
}

/**
 * A layer's tile states. Imagery and terrain expose this shape through their `chunks` property.
 */
export interface ChunkSource {
  /** Changes whenever a tile changes state. The overlay repacks only when a revision changes. */
  readonly revision: number;
  /**
   * Lists the tiles the source tracks.
   *
   * @returns A new array.
   */
  snapshot(): readonly ChunkEntry[];
}

/** Most tiles the overlay draws in one frame. Extra tiles are dropped and the overflow is reported once. */
export const CHUNK_CAPACITY = 4096;

/** Floats of one instance: the south-west corner relative to the origin (x, y), the edge (size) and the state index. */
export const CHUNK_INSTANCE_FLOATS = 4;

/** Bytes of one instance. */
export const CHUNK_INSTANCE_BYTES = CHUNK_INSTANCE_FLOATS * 4;

/** Floats of the uniform: the view-projection matrix (16) and one RGBA colour per state (5 x 4). */
export const CHUNK_UNIFORM_FLOATS = 16 + 5 * 4;

/** Bytes of the uniform. */
export const CHUNK_UNIFORM_BYTES = CHUNK_UNIFORM_FLOATS * 4;

/** Index of each state in the colour array of the uniform and in the instance data. */
export const CHUNK_STATE_INDEX: Readonly<Record<ChunkState, number>> = {
  queued: 0,
  decoding: 1,
  uploading: 2,
  ready: 3,
  failed: 4,
};

/**
 * Overlay colours by state, as sRGB hex: queued grey, decoding amber, uploading blue, ready green, failed red.
 */
export const CHUNK_PALETTE_HEX: Readonly<Record<ChunkState, number>> = {
  queued: 0x9e9e9e,
  decoding: 0xffb300,
  uploading: 0x2979ff,
  ready: 0x43a047,
  failed: 0xe53935,
};

/**
 * Splits a packed RGB hex colour into floats.
 *
 * @param hex - Colour as `0xRRGGBB`.
 * @returns The red, green and blue channels in `0..1`.
 * @throws {RangeError} When the value is not a 24-bit integer.
 */
export function hexToRgb(hex: number): readonly [number, number, number] {
  if (!Number.isInteger(hex) || hex < 0 || hex > 0xffffff) {
    throw new RangeError(`colour must be a 24-bit RGB integer, got ${String(hex)}`);
  }
  return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255];
}

/** Result of {@link packChunkInstances}. */
export interface ChunkInstances {
  /** Instance floats, {@link CHUNK_INSTANCE_FLOATS} per tile. */
  readonly data: Float32Array;
  /** Tiles packed into `data`. */
  readonly count: number;
  /** Tiles that did not fit into {@link CHUNK_CAPACITY}. */
  readonly dropped: number;
}

/** Precomputed linear RGBA palette floats (5 states x 4 channels) for zero-allocation uniform packing. */
const CHUNK_PALETTE_FLOATS: Float32Array = (() => {
  const palette = new Float32Array(5 * 4);
  const states: readonly ChunkState[] = ["queued", "decoding", "uploading", "ready", "failed"];
  for (const state of states) {
    const [r, g, b] = hexToRgb(CHUNK_PALETTE_HEX[state]);
    const base = CHUNK_STATE_INDEX[state] * 4;
    palette[base] = r;
    palette[base + 1] = g;
    palette[base + 2] = b;
    palette[base + 3] = 1;
  }
  return palette;
})();

/**
 * Packs the tiles of all sources into instances relative to an origin, optionally into a reusable scratch buffer.
 *
 * @param entries - Tiles of every source, in the order the overlay should draw them.
 * @param originX - Origin X in yards that the instances are relative to.
 * @param originY - Origin Y in yards that the instances are relative to.
 * @param out - Optional reusable output buffer of at least `count * CHUNK_INSTANCE_FLOATS` floats.
 * @returns The instance data, the count and how many tiles were dropped.
 * @throws {RangeError} When an origin is not finite or `out` is too small.
 */
export function packChunkInstances(
  entries: readonly ChunkEntry[],
  originX: number,
  originY: number,
  out?: Float32Array,
): ChunkInstances {
  if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
    throw new RangeError("chunk origin must be finite");
  }
  const count = Math.min(entries.length, CHUNK_CAPACITY);
  const requiredFloats = count * CHUNK_INSTANCE_FLOATS;
  if (out !== undefined && out.length < requiredFloats) {
    throw new RangeError(
      `chunk instance buffer needs at least ${String(requiredFloats)} floats, got ${String(out.length)}`,
    );
  }
  const data = out ?? new Float32Array(requiredFloats);
  for (let index = 0; index < count; index += 1) {
    const entry = entries[index];
    if (entry === undefined) {
      continue;
    }
    const bounds = tileBoundsYards(entry.id.z, entry.id.x, entry.id.y);
    const base = index * CHUNK_INSTANCE_FLOATS;
    data[base] = bounds.minX - originX;
    data[base + 1] = bounds.minY - originY;
    data[base + 2] = bounds.maxX - bounds.minX;
    data[base + 3] = CHUNK_STATE_INDEX[entry.state];
  }
  return { data, count, dropped: entries.length - count };
}

/**
 * Packs the colour uniform: the view-projection matrix and the palette, optionally into a reusable scratch buffer.
 *
 * @param viewProjection - The view-projection matrix relative to the packing origin (column-major, sixteen numbers).
 * @param out - Optional reusable output buffer of at least {@link CHUNK_UNIFORM_FLOATS} floats.
 * @returns The uniform block, {@link CHUNK_UNIFORM_FLOATS} floats.
 * @throws {RangeError} When the matrix does not have sixteen entries or `out` is too small.
 */
export function chunkUniform(viewProjection: ArrayLike<number>, out?: Float32Array): Float32Array {
  if (viewProjection.length !== 16) {
    throw new RangeError(`view-projection has 16 entries, got ${String(viewProjection.length)}`);
  }
  if (out !== undefined && out.length < CHUNK_UNIFORM_FLOATS) {
    throw new RangeError(
      `chunk uniform buffer needs at least ${String(CHUNK_UNIFORM_FLOATS)} floats, got ${String(out.length)}`,
    );
  }
  const data = out ?? new Float32Array(CHUNK_UNIFORM_FLOATS);
  data.set(viewProjection, 0);
  data.set(CHUNK_PALETTE_FLOATS, 16);
  return data;
}
