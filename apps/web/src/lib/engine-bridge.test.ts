import { describe, expect, it, vi } from "vitest";
import type {
  BuildingsLayer,
  Engine,
  EngineStats,
  GridLayer,
  IconsLayer,
  ImageryLayer,
  LabelsLayer,
  Layer,
  LoadingChunksLayer,
  TerrainLayer,
  WaterLayer,
} from "@wowmap/engine";
import {
  DEFAULT_IMAGERY_TILE_FORMAT,
  DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
  EngineBridge,
  EngineBridgeError,
  errorCode,
  registerLayers,
  registerPhaseALayers,
  toCameraPose,
  toCounterAttributes,
  toUiStats,
  type EngineLayerFactories,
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
      heightRangeYards: DEFAULT_TERRAIN_HEIGHT_RANGE_YARDS,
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
      heightRangeYards: { min: -200, max: 900 },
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
        walkability: 0,
      },
      counters: { "route.legs": 9 },
    } as unknown as EngineStats;

    expect(toUiStats(stats)).toEqual({ fps: 120, pendingUploads: 6, counters: { "route.legs": 9 } });
    expect(toCameraPose({ centre: [100, 200], zoom: 5 })).toEqual({ centerX: 100, centerY: 200, zoom: 5 });
    expect(toCameraPose({ bearingDeg: 45 })).toEqual({ bearingDeg: 45 });
  });

  it("maps counters to data attributes with the dotted name verbatim", () => {
    expect(toCounterAttributes({ "route.legs": 9 })).toEqual({ "data-route.legs": "9" });
    expect(toCounterAttributes({})).toEqual({});
    expect(toCounterAttributes({ "walkability.cells": 0, "route.length": 12.5 })).toEqual({
      "data-walkability.cells": "0",
      "data-route.length": "12.5",
    });
  });

  it("rejects with webgpu-unavailable when navigator.gpu is absent", async () => {
    const bridge = EngineBridge.prepare();
    await expect(bridge.device).rejects.toBeInstanceOf(EngineBridgeError);
    await expect(bridge.device).rejects.toMatchObject({ code: "webgpu-unavailable" });
    expect(errorCode(new EngineBridgeError("device-lost", "lost"))).toBe("device-lost");
    expect(errorCode(new Error("boom"))).toBe("unknown");
    await expect(bridge.pick(10, 20)).resolves.toBeNull();
    expect(bridge.resolvePickedPinId(1)).toBeNull();
    bridge.dispose();
  });

  it("registers all Milestone 1 layers including water, buildings, icons, and labels", () => {
    const rig = createFakeRegistrationRig();
    const waterLayer: WaterLayer = { ...stubLayer("water"), setAnimated: vi.fn() };
    const buildingsLayer: BuildingsLayer = { ...stubLayer("buildings"), indexLoaded: false };
    const iconsLayer: IconsLayer = {
      ...stubLayer("icons"),
      setPins: vi.fn(),
      setHoveredPin: vi.fn(),
      setSelectedPin: vi.fn(),
      pinIdForFeature: vi.fn((id: number) => (id === 42 ? "services:0:100" : null)),
    };
    const labelsLayer: LabelsLayer = { ...stubLayer("labels"), setLabels: vi.fn() };

    const createWaterLayer = vi.fn(() => waterLayer);
    const createBuildingsLayer = vi.fn(() => buildingsLayer);
    const createIconsLayer = vi.fn(() => iconsLayer);
    const createLabelsLayer = vi.fn(() => labelsLayer);

    const factories: EngineLayerFactories = {
      ...rig.factories,
      createWaterLayer,
      createBuildingsLayer,
      createIconsLayer,
      createLabelsLayer,
    };

    const handles = registerLayers(
      rig.engine,
      factories,
      { baseUrl: "", version: 42 },
      { water: true, waterAnimated: false, buildings: true, icons: true, labels: false, grid: false },
    );

    expect(rig.addedLayers.map((layer) => layer.id)).toEqual([
      "water",
      "imagery",
      "terrain",
      "buildings",
      "icons",
      "labels",
      "grid",
      "loading-chunks",
    ]);
    expect(createWaterLayer).toHaveBeenCalledWith({ assetVersion: 42, animated: false });
    expect(createBuildingsLayer).toHaveBeenCalledWith({ assetVersion: 42 });
    expect(createIconsLayer).toHaveBeenCalledWith({ assetVersion: 42 });
    expect(createLabelsLayer).toHaveBeenCalledWith({ assetVersion: 42 });
    expect(rig.setLayerVisible).toHaveBeenCalledWith("water", true);
    expect(rig.setLayerVisible).toHaveBeenCalledWith("buildings", true);
    expect(rig.setLayerVisible).toHaveBeenCalledWith("icons", true);
    expect(rig.setLayerVisible).toHaveBeenCalledWith("labels", false);
    expect(rig.setLayerVisible).toHaveBeenCalledWith("grid", false);
    expect(handles.water).toBe(waterLayer);
    expect(handles.icons).toBe(iconsLayer);
    expect(handles.labels).toBe(labelsLayer);
    expect(handles.icons.pinIdForFeature(42)).toBe("services:0:100");
  });
});
