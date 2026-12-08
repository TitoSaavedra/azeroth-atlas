import { describe, expect, it } from "vitest";
import {
  CHUNK_DEBUG_COLORS,
  CHUNK_DEBUG_PAGE_STATES,
  CHUNK_DEBUG_STATES,
  chunkBoundsRing,
  classifyBuildingsChunk,
  classifyFoliagePage,
  classifyFoliageTile,
  countStates,
  summarizeChunkDebug,
  toChunkDebugFeatures,
  worstPageState,
  type BuildingsChunkFlags,
  type ChunkDebugItem,
} from "../src/map/chunk-debug";
import { cellEdgeToLat, cellEdgeToLng, cellToLngLat } from "../src/map/world-geometry";

const NOT_STARTED: BuildingsChunkFlags = {
  onGpu: false,
  drawnLastFrame: false,
  pendingUpload: false,
  inFlight: false,
  failed: false,
  settledEmpty: false,
};

describe("buildings chunk state", () => {
  it("reports queued for a chunk nothing has started", () => {
    expect(classifyBuildingsChunk(NOT_STARTED)).toBe("queued");
  });

  it("follows the lifecycle: fetching, then uploading, then ready", () => {
    expect(classifyBuildingsChunk({ ...NOT_STARTED, inFlight: true })).toBe("fetching");
    expect(classifyBuildingsChunk({ ...NOT_STARTED, inFlight: true, pendingUpload: true })).toBe("uploading");
    expect(classifyBuildingsChunk({ ...NOT_STARTED, onGpu: true })).toBe("ready");
  });

  it("reports visible only when the GPU mesh was drawn last frame", () => {
    expect(classifyBuildingsChunk({ ...NOT_STARTED, onGpu: true, drawnLastFrame: true })).toBe("visible");
    expect(classifyBuildingsChunk({ ...NOT_STARTED, onGpu: true, drawnLastFrame: false })).toBe("ready");
  });

  it("reports error for a failed download and ready for an empty settled chunk", () => {
    expect(classifyBuildingsChunk({ ...NOT_STARTED, failed: true, settledEmpty: true })).toBe("error");
    expect(classifyBuildingsChunk({ ...NOT_STARTED, settledEmpty: true })).toBe("ready");
  });
});

describe("foliage page state", () => {
  it("maps each lifecycle marker", () => {
    const base = { status: "idle", evicted: false, queued: false, downloading: false, uploading: false } as const;
    expect(classifyFoliagePage(base)).toBe("idle");
    expect(classifyFoliagePage({ ...base, evicted: true })).toBe("evicted");
    expect(classifyFoliagePage({ ...base, status: "loading", queued: true })).toBe("queued");
    expect(classifyFoliagePage({ ...base, status: "loading", downloading: true })).toBe("fetching");
    expect(classifyFoliagePage({ ...base, status: "loading", downloading: true, uploading: true })).toBe("uploading");
    expect(classifyFoliagePage({ ...base, status: "loading" })).toBe("fetching");
    expect(classifyFoliagePage({ ...base, status: "ready", evicted: true })).toBe("ready");
    expect(classifyFoliagePage({ ...base, status: "error" })).toBe("error");
  });
});

describe("worst page state", () => {
  it("returns the least advanced state of the pages", () => {
    expect(worstPageState(["ready", "uploading", "fetching"])).toBe("fetching");
    expect(worstPageState(["ready", "evicted", "queued"])).toBe("evicted");
    expect(worstPageState(["ready", "error", "evicted"])).toBe("error");
    expect(worstPageState(["ready", "ready"])).toBe("ready");
  });

  it("counts an idle page as queued, since it is requested as soon as the tile is drawn", () => {
    expect(worstPageState(["ready", "idle"])).toBe("queued");
  });

  it("is ready for a tile without any draw group", () => {
    expect(worstPageState([])).toBe("ready");
  });
});

describe("foliage tile state", () => {
  it("is queued while the tile is parsed but waits for its GPU upload", () => {
    const parsedNotUploaded = { loaded: false, failed: false, fetched: true, drawnLastFrame: false, pageStates: [] };
    expect(classifyFoliageTile(parsedNotUploaded)).toBe("queued");
    expect(classifyFoliageTile({ ...parsedNotUploaded, fetched: false })).toBe("fetching");
    expect(classifyFoliageTile({ ...parsedNotUploaded, failed: true })).toBe("error");
  });

  it("is fetching while the tile is not loaded, and error when its download failed", () => {
    const notLoaded = { loaded: false, failed: false, drawnLastFrame: false, pageStates: [] };
    expect(classifyFoliageTile(notLoaded)).toBe("fetching");
    expect(classifyFoliageTile({ ...notLoaded, failed: true })).toBe("error");
  });

  it("is ready, not queued, when its trees are too small to need the pages that are idle", () => {
    const idle = { loaded: true, failed: false, drawnLastFrame: false, pageStates: ["idle" as const] };
    expect(classifyFoliageTile(idle)).toBe("queued");
    expect(classifyFoliageTile({ ...idle, pagesWanted: true })).toBe("queued");
    expect(classifyFoliageTile({ ...idle, pagesWanted: false })).toBe("ready");
    const evicted = { loaded: true, failed: false, drawnLastFrame: false, pageStates: ["evicted" as const] };
    expect(classifyFoliageTile({ ...evicted, pagesWanted: false })).toBe("ready");
  });

  it("still shows a page that is loading for a tile whose pages are not wanted", () => {
    const loading = { loaded: true, failed: false, drawnLastFrame: false, pageStates: ["fetching" as const] };
    expect(classifyFoliageTile({ ...loading, pagesWanted: false })).toBe("fetching");
  });

  it("takes the worst page state of a loaded tile", () => {
    expect(classifyFoliageTile({ loaded: true, failed: false, drawnLastFrame: true, pageStates: ["queued", "ready"] })).toBe(
      "queued",
    );
    expect(classifyFoliageTile({ loaded: true, failed: false, drawnLastFrame: false, pageStates: ["evicted"] })).toBe(
      "evicted",
    );
  });

  it("is visible only when all its pages are ready and it was drawn last frame", () => {
    expect(classifyFoliageTile({ loaded: true, failed: false, drawnLastFrame: true, pageStates: ["ready", "ready"] })).toBe(
      "visible",
    );
    expect(classifyFoliageTile({ loaded: true, failed: false, drawnLastFrame: false, pageStates: ["ready"] })).toBe(
      "ready",
    );
    expect(classifyFoliageTile({ loaded: true, failed: false, drawnLastFrame: true, pageStates: [] })).toBe("visible");
  });
});

describe("counters", () => {
  it("counts every state from zero", () => {
    const counts = countStates(["ready", "ready", "error"], CHUNK_DEBUG_STATES);
    expect(counts).toEqual({ queued: 0, fetching: 0, uploading: 0, ready: 2, visible: 0, error: 1, evicted: 0 });
  });

  it("summarizes both layers, the VRAM figures and the requests in flight", () => {
    const counts = summarizeChunkDebug(
      {
        chunks: [item("buildings", "a.wmb", "visible"), item("buildings", "b.wmb", "queued")],
        requestsInFlight: 3,
      },
      {
        tiles: [item("foliage", "1_2", "fetching")],
        pages: [
          { index: 0, state: "ready" },
          { index: 1, state: "idle" },
          { index: 2, state: "evicted" },
        ],
        vramBytes: 64 * 1024 * 1024,
        vramBudgetBytes: 512 * 1024 * 1024,
        requestsInFlight: 2,
      },
    );

    expect(counts.buildings.visible).toBe(1);
    expect(counts.buildings.queued).toBe(1);
    expect(counts.foliageTiles.fetching).toBe(1);
    expect(counts.foliagePages).toEqual({
      queued: 0,
      fetching: 0,
      uploading: 0,
      ready: 1,
      visible: 0,
      error: 0,
      evicted: 1,
      idle: 1,
    });
    expect(counts.vramBytes).toBe(64 * 1024 * 1024);
    expect(counts.vramBudgetBytes).toBe(512 * 1024 * 1024);
    expect(counts.requestsInFlight).toBe(5);
  });

  it("is all zeros when neither layer is ready", () => {
    const counts = summarizeChunkDebug(null, null);
    expect(Object.values(counts.buildings).every((value) => value === 0)).toBe(true);
    expect(Object.keys(counts.foliagePages)).toEqual([...CHUNK_DEBUG_PAGE_STATES]);
    expect(counts.requestsInFlight).toBe(0);
  });
});

describe("chunk bounds to GeoJSON", () => {
  const SIZE = 128;
  const bounds = { west: 10, east: 14, north: 20, south: 24 };

  it("outlines the rectangle as a closed ring starting at the north-west corner", () => {
    const ring = chunkBoundsRing(bounds, SIZE);
    expect(ring).toHaveLength(5);
    expect(ring[0]).toEqual(cellToLngLat(10, 20, SIZE));
    expect(ring[4]).toEqual(ring[0]);
    expect(ring[1]).toEqual([cellEdgeToLng(10, SIZE), cellEdgeToLat(24, SIZE)]);
    expect(ring[2]).toEqual([cellEdgeToLng(14, SIZE), cellEdgeToLat(24, SIZE)]);
    expect(ring[3]).toEqual([cellEdgeToLng(14, SIZE), cellEdgeToLat(20, SIZE)]);
  });

  it("produces one polygon per item, with its state and the state colour", () => {
    const items: ChunkDebugItem[] = CHUNK_DEBUG_STATES.map((state, index) => ({
      kind: index % 2 === 0 ? "buildings" : "foliage",
      id: `item-${index}`,
      bounds: { west: index, east: index + 1, north: 0, south: 1 },
      state,
    }));

    const collection = toChunkDebugFeatures(items, SIZE);

    expect(collection.type).toBe("FeatureCollection");
    expect(collection.features).toHaveLength(items.length);
    collection.features.forEach((feature, index) => {
      const item = items[index]!;
      expect(feature.type).toBe("Feature");
      expect(feature.geometry.type).toBe("Polygon");
      expect(feature.geometry.coordinates[0]).toHaveLength(5);
      expect(feature.properties).toEqual({
        kind: item.kind,
        id: item.id,
        state: item.state,
        color: CHUNK_DEBUG_COLORS[item.state],
      });
    });
  });

  it("gives every state a distinct colour", () => {
    const colors = CHUNK_DEBUG_STATES.map((state) => CHUNK_DEBUG_COLORS[state]);
    expect(new Set(colors).size).toBe(CHUNK_DEBUG_STATES.length);
  });
});

/**
 * Build a snapshot item for the tests.
 *
 * @param kind - Layer of the item.
 * @param id - Identifier of the item.
 * @param state - State to give the item.
 * @returns A unit square item at the origin.
 */
function item(kind: ChunkDebugItem["kind"], id: string, state: ChunkDebugItem["state"]): ChunkDebugItem {
  return { kind, id, bounds: { west: 0, east: 1, north: 0, south: 1 }, state };
}
