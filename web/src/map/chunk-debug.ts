/**
 * Pure data model of the "Show loading chunks" debug overlay: chunk states, their colours, the classification rules
 * shared by the buildings and foliage layers, and the conversion of snapshots to GeoJSON and counters.
 *
 * Nothing here touches MapLibre or WebGL, so the rules are covered by unit tests. The layers produce snapshots with
 * their `getDebugChunks()` methods, and {@link chunk-debug-overlay.ts} draws them.
 *
 * @remarks Bounds are world-grid cell rectangles ({@link CellRect}, ADT units): `north` and `west` are the inclusive
 * top-left edge and `south` and `east` the exclusive bottom-right edge, the same convention as the rest of the map.
 */
import type { CellRect } from "./world-geometry";
import { cellToLngLat, type LngLat } from "./world-geometry";

/** Which layer a chunk belongs to. Buildings are 4x4 ADT chunks (or per-ADT tiles); foliage is one `.wti` per ADT. */
export type ChunkDebugKind = "buildings" | "foliage";

/**
 * State of a chunk or foliage tile, from the least to the most advanced work.
 *
 * - `queued`: wanted in the viewport but not started (waiting for a free slot, or for its pages to be requested);
 * - `fetching`: download or decode in progress (the spec's "loading" for foliage tiles);
 * - `uploading`: decoded and waiting for, or in, the time-sliced GPU upload;
 * - `ready`: on the GPU but not drawn in the last frame;
 * - `visible`: on the GPU and drawn in the last frame;
 * - `error`: the fetch or decode failed;
 * - `evicted`: an atlas page dropped to honour the VRAM budget (foliage only).
 */
export type ChunkDebugState = "queued" | "fetching" | "uploading" | "ready" | "visible" | "error" | "evicted";

/** Every {@link ChunkDebugState}, in display order. */
export const CHUNK_DEBUG_STATES: readonly ChunkDebugState[] = [
  "queued",
  "fetching",
  "uploading",
  "ready",
  "visible",
  "error",
  "evicted",
];

/**
 * State of a foliage atlas page. `idle` is a page nothing has asked for yet (or one that was dropped without eviction).
 */
export type ChunkDebugPageState = ChunkDebugState | "idle";

/** Every {@link ChunkDebugPageState}, in display order. */
export const CHUNK_DEBUG_PAGE_STATES: readonly ChunkDebugPageState[] = [...CHUNK_DEBUG_STATES, "idle"];

/** One spatial chunk or foliage tile in a snapshot. */
export interface ChunkDebugItem {
  /** Layer the item belongs to. */
  readonly kind: ChunkDebugKind;
  /** Stable identifier: the chunk's `file` for buildings, `wx_wy` for foliage tiles. */
  readonly id: string;
  /** Footprint in world-grid cells (ADT units). */
  readonly bounds: CellRect;
  /** Current state. */
  readonly state: ChunkDebugState;
}

/** One foliage atlas page in a snapshot. Pages are not spatial, so they carry no bounds. */
export interface ChunkDebugPage {
  /** Atlas page index from `foliage/index.json`. */
  readonly index: number;
  /** Current state. */
  readonly state: ChunkDebugPageState;
}

/** Snapshot of the buildings layer, produced by `getDebugChunks()` on its handle. */
export interface BuildingsDebugSnapshot {
  /** Chunks inside the viewport (empty at continent-level zoom, where no per-chunk work exists). */
  readonly chunks: readonly ChunkDebugItem[];
  /** `.wmb` downloads plus building texture downloads in flight. */
  readonly requestsInFlight: number;
}

/** Snapshot of the foliage layer, produced by `getDebugChunks()` on its handle. */
export interface FoliageDebugSnapshot {
  /** Tiles inside the viewport, one per ADT that has a `.wti` tile. */
  readonly tiles: readonly ChunkDebugItem[];
  /** Every atlas page listed by the index. */
  readonly pages: readonly ChunkDebugPage[];
  /** VRAM held by resident atlas pages, in bytes. */
  readonly vramBytes: number;
  /** Configured atlas page VRAM budget, in bytes. */
  readonly vramBudgetBytes: number;
  /** Tile, atlas page and near-mesh downloads in flight. */
  readonly requestsInFlight: number;
}

/** Counts per {@link ChunkDebugState}, zero-filled. */
export type ChunkStateCounts = Record<ChunkDebugState, number>;

/** Counts per {@link ChunkDebugPageState}, zero-filled. */
export type PageStateCounts = Record<ChunkDebugPageState, number>;

/** What the counter panel shows. */
export interface ChunkDebugCounts {
  /** Building chunk counts by state. */
  readonly buildings: ChunkStateCounts;
  /** Foliage tile counts by state (with the worst page state rule applied, see {@link classifyFoliageTile}). */
  readonly foliageTiles: ChunkStateCounts;
  /** Foliage atlas page counts by state. */
  readonly foliagePages: PageStateCounts;
  /** Resident atlas page VRAM, in bytes. */
  readonly vramBytes: number;
  /** Atlas page VRAM budget, in bytes. */
  readonly vramBudgetBytes: number;
  /** Downloads in flight across both layers. */
  readonly requestsInFlight: number;
}

/** Fill and outline colour of each state. Dashed outlines are drawn for `evicted` only. */
export const CHUNK_DEBUG_COLORS: Readonly<Record<ChunkDebugState, string>> = {
  queued: "#9e9e9e",
  fetching: "#ffb300",
  uploading: "#2979ff",
  ready: "#43a047",
  visible: "#69f0ae",
  error: "#e53935",
  evicted: "#ab47bc",
};

/** Rank of each page state for the worst-state rule: lower ranks are worse and win. */
const WORST_RANK: Readonly<Record<ChunkDebugPageState, number>> = {
  error: 0,
  evicted: 1,
  queued: 2,
  idle: 2,
  fetching: 3,
  uploading: 4,
  ready: 5,
  visible: 5,
};

/**
 * Flags a building chunk is classified from. They mirror the buildings layer's own bookkeeping.
 */
export interface BuildingsChunkFlags {
  /** The chunk has a GPU mesh. */
  readonly onGpu: boolean;
  /** The GPU mesh was drawn in the last rendered frame. */
  readonly drawnLastFrame: boolean;
  /** The chunk is decoded and waiting for, or in, its GPU upload. */
  readonly pendingUpload: boolean;
  /** The chunk's download is in flight. */
  readonly inFlight: boolean;
  /** The download or decode failed. */
  readonly failed: boolean;
  /** The chunk settled without geometry (an empty chunk). */
  readonly settledEmpty: boolean;
}

/**
 * Classify a building chunk. The order is the lifecycle: GPU first, then upload, download, failure, and finally
 * queued (wanted but not started).
 *
 * @param flags - What the buildings layer knows about the chunk.
 * @returns The chunk state; `visible` only when the chunk is on the GPU and was drawn last frame.
 */
export function classifyBuildingsChunk(flags: BuildingsChunkFlags): ChunkDebugState {
  if (flags.onGpu) {
    return flags.drawnLastFrame ? "visible" : "ready";
  }
  if (flags.pendingUpload) {
    return "uploading";
  }
  if (flags.inFlight) {
    return "fetching";
  }
  if (flags.failed) {
    return "error";
  }
  if (flags.settledEmpty) {
    return "ready";
  }
  return "queued";
}

/**
 * Flags an atlas page is classified from. They mirror the foliage layer's own bookkeeping.
 */
export interface FoliagePageFlags {
  /** Page status: `idle`, `loading` (queued, downloading or uploading), `ready` or `error`. */
  readonly status: "idle" | "loading" | "ready" | "error";
  /** The page was dropped by the VRAM budget and not requested since. */
  readonly evicted: boolean;
  /** The page waits in the download queue. */
  readonly queued: boolean;
  /** The page is being downloaded or transcoded. */
  readonly downloading: boolean;
  /** The page waits for, or is in, its time-sliced GPU upload. */
  readonly uploading: boolean;
}

/**
 * Classify an atlas page.
 *
 * @param flags - What the foliage layer knows about the page.
 * @returns The page state. A `loading` page with no other marker is reported as `fetching`: it is between the queue and
 * the download for a frame.
 */
export function classifyFoliagePage(flags: FoliagePageFlags): ChunkDebugPageState {
  if (flags.status === "ready") {
    return "ready";
  }
  if (flags.status === "error") {
    return "error";
  }
  if (flags.status === "loading") {
    if (flags.uploading) {
      return "uploading";
    }
    if (flags.downloading) {
      return "fetching";
    }
    if (flags.queued) {
      return "queued";
    }
    return "fetching";
  }
  return flags.evicted ? "evicted" : "idle";
}

/**
 * The worst (least advanced) state among a tile's atlas pages. `idle` counts as `queued`, because a referenced idle
 * page is requested as soon as the tile is drawn.
 *
 * @param states - States of the pages the tile's draw groups reference.
 * @returns The worst state, or `ready` when the list is empty (a tile without groups needs no pages).
 */
export function worstPageState(states: readonly ChunkDebugPageState[]): ChunkDebugState {
  let worst: ChunkDebugPageState = "ready";
  for (const state of states) {
    if (WORST_RANK[state] < WORST_RANK[worst]) {
      worst = state;
    }
  }
  return worst === "idle" ? "queued" : worst === "visible" ? "ready" : worst;
}

/**
 * Flags a foliage tile is classified from.
 */
export interface FoliageTileFlags {
  /** The `.wti` tile is parsed and on the GPU. */
  readonly loaded: boolean;
  /** The `.wti` download or parse failed. */
  readonly failed: boolean;
  /**
   * The `.wti` is downloaded and parsed, but has no GPU resources (not uploaded yet, or released while out of view).
   * Optional: when omitted, a tile that is not loaded is `fetching`.
   */
  readonly fetched?: boolean;
  /** The tile was drawn in the last rendered frame. */
  readonly drawnLastFrame: boolean;
  /**
   * False when the tile's trees are too small on screen to need their atlas pages, so idle pages are not waiting for
   * anything. Optional: when omitted, pages are treated as wanted.
   */
  readonly pagesWanted?: boolean;
  /** States of the atlas pages the tile's draw groups reference (empty when not loaded). */
  readonly pageStates: readonly ChunkDebugPageState[];
}

/**
 * Classify a foliage tile. A tile that is not on the GPU is `error` when its download failed, `queued` when it is
 * parsed and waiting for its upload, and `fetching` otherwise. A tile on the GPU takes the worst state of its pages, and
 * becomes `visible` when every page is ready and the tile was drawn last frame. A tile whose pages are not wanted
 * (its trees are too small on screen) counts its idle and evicted pages as ready, so it is not shown as queued.
 *
 * @param flags - What the foliage layer knows about the tile.
 * @returns The tile state.
 */
export function classifyFoliageTile(flags: FoliageTileFlags): ChunkDebugState {
  if (!flags.loaded) {
    if (flags.failed) {
      return "error";
    }
    return flags.fetched === true ? "queued" : "fetching";
  }
  const pageStates =
    flags.pagesWanted === false
      ? flags.pageStates.map((state): ChunkDebugPageState => (state === "idle" || state === "evicted" ? "ready" : state))
      : flags.pageStates;
  const worst = worstPageState(pageStates);
  if (worst === "ready" && flags.drawnLastFrame) {
    return "visible";
  }
  return worst;
}

/**
 * Count items by state, starting from zero for every state.
 *
 * @param states - States to count.
 * @param all - Every state of the vocabulary, so the result has all keys.
 * @returns Counts keyed by state.
 */
export function countStates<S extends string>(states: Iterable<S>, all: readonly S[]): Record<S, number> {
  const counts = {} as Record<S, number>;
  for (const state of all) {
    counts[state] = 0;
  }
  for (const state of states) {
    counts[state] += 1;
  }
  return counts;
}

/**
 * Build the counter panel data from the two layer snapshots.
 *
 * @param buildings - Buildings snapshot, or `null` when the layer is not ready.
 * @param foliage - Foliage snapshot, or `null` when the layer is not ready.
 * @returns Zero-filled counts and the VRAM figures.
 */
export function summarizeChunkDebug(
  buildings: BuildingsDebugSnapshot | null,
  foliage: FoliageDebugSnapshot | null,
): ChunkDebugCounts {
  return {
    buildings: countStates(
      (buildings?.chunks ?? []).map((item) => item.state),
      CHUNK_DEBUG_STATES,
    ),
    foliageTiles: countStates(
      (foliage?.tiles ?? []).map((item) => item.state),
      CHUNK_DEBUG_STATES,
    ),
    foliagePages: countStates(
      (foliage?.pages ?? []).map((page) => page.state),
      CHUNK_DEBUG_PAGE_STATES,
    ),
    vramBytes: foliage?.vramBytes ?? 0,
    vramBudgetBytes: foliage?.vramBudgetBytes ?? 0,
    requestsInFlight: (buildings?.requestsInFlight ?? 0) + (foliage?.requestsInFlight ?? 0),
  };
}

/** Properties carried by each GeoJSON feature of the overlay source. */
export type ChunkDebugFeatureProperties = {
  readonly kind: ChunkDebugKind;
  readonly id: string;
  readonly state: ChunkDebugState;
  readonly color: string;
};

/** A GeoJSON polygon feature of the overlay source. */
export type ChunkDebugFeature = {
  readonly type: "Feature";
  readonly properties: ChunkDebugFeatureProperties;
  readonly geometry: {
    readonly type: "Polygon";
    readonly coordinates: LngLat[][];
  };
};

/** The GeoJSON collection the overlay source is set to. */
export type ChunkDebugFeatureCollection = {
  readonly type: "FeatureCollection";
  features: ChunkDebugFeature[];
};

/**
 * The closed outline of a cell rectangle in lng/lat, counter-clockwise from the north-west corner.
 *
 * @param bounds - Footprint in world-grid cells.
 * @param sizeAdt - Side of the world in cells, for the cell-to-lng/lat conversion.
 * @returns Five positions (the first repeated last) in `[lng, lat]` degrees.
 */
export function chunkBoundsRing(bounds: CellRect, sizeAdt: number): LngLat[] {
  const nw = cellToLngLat(bounds.west, bounds.north, sizeAdt);
  const ne = cellToLngLat(bounds.east, bounds.north, sizeAdt);
  const se = cellToLngLat(bounds.east, bounds.south, sizeAdt);
  const sw = cellToLngLat(bounds.west, bounds.south, sizeAdt);
  return [nw, sw, se, ne, nw];
}

/**
 * Convert chunk snapshots to the GeoJSON collection drawn by the overlay source. Each feature carries its state and the
 * colour of that state, so the style can read it with a `get` expression.
 *
 * @param items - Chunks and tiles to draw.
 * @param sizeAdt - Side of the world in cells.
 * @returns A `FeatureCollection` of polygons, one per item, in the same order.
 */
export function toChunkDebugFeatures(
  items: readonly ChunkDebugItem[],
  sizeAdt: number,
): ChunkDebugFeatureCollection {
  return {
    type: "FeatureCollection",
    features: items.map((item) => ({
      type: "Feature",
      properties: {
        kind: item.kind,
        id: item.id,
        state: item.state,
        color: CHUNK_DEBUG_COLORS[item.state],
      },
      geometry: {
        type: "Polygon",
        coordinates: [chunkBoundsRing(item.bounds, sizeAdt)],
      },
    })),
  };
}
