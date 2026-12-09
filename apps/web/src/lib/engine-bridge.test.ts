import { describe, expect, it, vi } from "vitest";
import type {
  Engine,
  EngineStats,
  GridLayer,
  ImageryLayer,
  Layer,
  LoadingChunksLayer,
  TerrainLayer,
} from "@wowmap/engine";
import {
  DEFAULT_IMAGERY_TILE_FORMAT,
  DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
  EngineBridge,
  EngineBridgeError,
  errorCode,
  registerPhaseALayers,
  toCameraPose,
  toUiStats,
  type PhaseALayerFactories,
} from "./engine-bridge";

/**
 * Create a minimal fake {@link Layer} with the given id.
 *
 * @param id - Unique layer id.
 * @returns A stub layer object.
 */
function stubLayer(id: string): Layer {
  return {
    id,
    init: () => Promise.resolve(),
    update: () => ({ needsFrame: false, activeAnimation: false }),
    encode: () => undefined,
    dispose: () => undefined,
  };
}

/**
 * Create a fake {@link Engine} and fake Phase A layer factories to inspect registration and visibility wiring.
 *
 * @returns Spies for engine methods and layer factories.
 */
function createFakeRegistrationRig(): {
  readonly engine: Engine;
  readonly addedLayers: Layer[];
  readonly setLayerVisible: ReturnType<typeof vi.fn>;
  readonly factories: PhaseALayerFactories;
  readonly createImageryLayer: ReturnType<typeof vi.fn>;
  readonly createTerrainLayer: ReturnType<typeof vi.fn>;
  readonly createGridLayer: ReturnType<typeof vi.fn>;
  readonly createLoadingChunksLayer: ReturnType<typeof vi.fn>;
  readonly imageryAtlas: ImageryLayer["atlas"];
  readonly imageryChunks: ImageryLayer["chunks"];
  readonly terrainChunks: TerrainLayer["chunks"];
} {
  const addedLayers: Layer[] = [];
  const setLayerVisible = vi.fn();
  const imageryAtlas: ImageryLayer["atlas"] = {
    textureId: "imagery/atlas",
    resolve: () => null,
  };
  const imageryChunks: ImageryLayer["chunks"] = {
    revision: 0,
    snapshot: () => [],
  };
  const terrainChunks: TerrainLayer["chunks"] = {
    revision: 0,
    snapshot: () => [],
  };

  const imageryLayer: ImageryLayer = { ...stubLayer("imagery"), atlas: imageryAtlas, chunks: imageryChunks };
  const terrainLayer: TerrainLayer = { ...stubLayer("terrain"), chunks: terrainChunks };
  const gridLayer: GridLayer = stubLayer("grid");
  const loadingChunksLayer: LoadingChunksLayer = stubLayer("loading-chunks");

  const createImageryLayer = vi.fn(() => imageryLayer);
  const createTerrainLayer = vi.fn(() => terrainLayer);
  const createGridLayer = vi.fn(() => gridLayer);
  const createLoadingChunksLayer = vi.fn(() => loadingChunksLayer);

  const engine = {
    addLayer: vi.fn((layer: Layer) => {
      addedLayers.push(layer);
    }),
    setLayerVisible,
  } as unknown as Engine;

  const factories: PhaseALayerFactories = {
    createImageryLayer,
    createTerrainLayer,
    createGridLayer,
    createLoadingChunksLayer,
  };

  return {
    engine,
    addedLayers,
    setLayerVisible,
    factories,
    createImageryLayer,
    createTerrainLayer,
    createGridLayer,
    createLoadingChunksLayer,
    imageryAtlas,
    imageryChunks,
    terrainChunks,
  };
}

describe("EngineBridge Phase A layer wiring", () => {
  it("registers imagery, terrain, grid, and loading-chunks in dependency order with defaults", () => {
    const rig = createFakeRegistrationRig();

    registerPhaseALayers(rig.engine, rig.factories, { baseUrl: "", version: 1700000000000 });

    expect(rig.addedLayers.map((layer) => layer.id)).toEqual(["imagery", "terrain", "grid", "loading-chunks"]);
    expect(rig.createImageryLayer).toHaveBeenCalledWith({
      tileFormat: DEFAULT_IMAGERY_TILE_FORMAT,
      assetVersion: 1700000000000,
    });
    expect(rig.createTerrainLayer).toHaveBeenCalledWith({
      assetVersion: 1700000000000,
      imagery: rig.imageryAtlas,
      heightRangeYards: DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
    });
    expect(rig.createGridLayer).toHaveBeenCalledTimes(1);
    expect(rig.createLoadingChunksLayer).toHaveBeenCalledWith({
      sources: [rig.imageryChunks, rig.terrainChunks],
    });
    expect(rig.setLayerVisible).not.toHaveBeenCalled();
  });

  it("forwards custom tile format, terrain height bounds, and initial layer visibility", () => {
    const rig = createFakeRegistrationRig();

    registerPhaseALayers(
      rig.engine,
      rig.factories,
      {
        baseUrl: "https://tiles.local",
        version: 99,
        tileFormat: "ktx2",
        terrainHeightRangeYards: { min: -200, max: 900 },
      },
      { grid: false, loadingChunks: true, terrain: true, imagery: true },
    );

    expect(rig.createImageryLayer).toHaveBeenCalledWith({
      tileFormat: "ktx2",
      assetVersion: 99,
    });
    expect(rig.createTerrainLayer).toHaveBeenCalledWith({
      assetVersion: 99,
      imagery: rig.imageryAtlas,
      heightRangeYards: { min: -200, max: 900 },
    });
    expect(rig.setLayerVisible).toHaveBeenCalledWith("imagery", true);
    expect(rig.setLayerVisible).toHaveBeenCalledWith("terrain", true);
    expect(rig.setLayerVisible).toHaveBeenCalledWith("grid", false);
    expect(rig.setLayerVisible).toHaveBeenCalledWith("loading-chunks", true);
  });

  it("maps engine stats and view goals cleanly", () => {
    const stats = {
      frameTime: { avgMs: 8, p5Ms: 6, maxMs: 12, fps: 120 },
      uploadQueueLength: {
        imagery: 3,
        dem: 2,
        "building-texture": 0,
        "foliage-page": 0,
        "instance-buffer": 1,
        "near-mesh": 0,
        "glyph-atlas": 0,
        "icon-atlas": 0,
        "id-buffer": 0,
      },
    } as unknown as EngineStats;

    expect(toUiStats(stats)).toEqual({ fps: 120, pendingUploads: 6 });
    expect(toCameraPose({ centre: [100, 200], zoom: 5 })).toEqual({ centerX: 100, centerY: 200, zoom: 5 });
    expect(toCameraPose({ bearingDeg: 45 })).toEqual({ bearingDeg: 45 });
  });

  it("rejects with webgpu-unavailable when navigator.gpu is absent", async () => {
    const bridge = EngineBridge.prepare();
    await expect(bridge.device).rejects.toBeInstanceOf(EngineBridgeError);
    await expect(bridge.device).rejects.toMatchObject({ code: "webgpu-unavailable" });
    expect(errorCode(new EngineBridgeError("device-lost", "lost"))).toBe("device-lost");
    expect(errorCode(new Error("boom"))).toBe("unknown");
    bridge.dispose();
  });
});
