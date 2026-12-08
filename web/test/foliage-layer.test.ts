import { createGpuUploadBudget } from "../src/map/gpu-upload-budget";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import type { FoliageSpeciesData, FoliageTileData } from "../src/map/foliage-format";
import { BLUE_NOISE_SIZE, decodeBlueNoise64 } from "../src/map/blue-noise";
import {
  WMSH_FLAG_ATLAS_CELL_UV,
  WMSH_MAGIC,
  WMSH_VERSION,
  WMSH_HEADER_SIZE,
  WMSH_VERTEX_SIZE,
} from "../src/map/foliage-mesh-format";
import {
  TREE_INSTANCE_BYTES,
  WTI_GROUP_BYTES,
  WTI_HEADER_BYTES,
  WTI_MAGIC,
  WTI_SPECIES_BYTES,
  WTI_VERSION,
} from "../src/map/foliage-format";
import {
  cameraPosition,
  createFoliageLayer,
  DEFAULT_FOLIAGE_SETTINGS,
  FOLIAGE_FAR_FADE_END_PX,
  FOLIAGE_FAR_FADE_START_PX,
  FOLIAGE_LOD_HYSTERESIS_PX,
  FOLIAGE_NEAR_MESH_ENTER_PX,
  FRAME_UPLOAD_BUDGET_MS,
  normalizeFoliageSettings,
  PAGE_QUEUE_STALE_FRAMES,
  TILE_RELEASE_AFTER_FRAMES,
  SHADOW_LOD_FADE_END_PX,
  SHADOW_LOD_FADE_START_PX,
  tileMayShowTrees,
  tileTreeReach,
  updateLodHysteresisState,
  type FoliageLoadProgress,
  type LodHysteresisState,
} from "../src/map/foliage-layer";
import { resetKtx2PoolForTests } from "../src/map/ktx2";
import { cellEdgeToLat, cellEdgeToLng, WORLD_EXTENT_YARDS, type WorldDescriptor } from "../src/map/world-geometry";

function makeWtiBuffer(tileWx: number, tileWy: number, instanceCount = 2): ArrayBuffer {
  const speciesCount = 1;
  const groupCount = 1;
  const speciesOffset = WTI_HEADER_BYTES;
  const instanceOffset = speciesOffset + speciesCount * WTI_SPECIES_BYTES;
  const groupOffset = instanceOffset + instanceCount * TREE_INSTANCE_BYTES;
  const totalBytes = groupOffset + groupCount * WTI_GROUP_BYTES;

  const buffer = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < 4; i += 1) {
    bytes[i] = WTI_MAGIC.charCodeAt(i) & 0xff;
  }
  const view = new DataView(buffer);
  view.setUint16(4, WTI_VERSION, true);
  view.setUint16(6, WTI_HEADER_BYTES, true);
  view.setInt16(8, tileWx, true);
  view.setInt16(10, tileWy, true);
  view.setUint16(12, speciesCount, true);
  view.setUint16(14, groupCount, true);
  view.setUint32(16, instanceCount, true);
  view.setUint32(20, speciesOffset, true);
  view.setUint32(24, instanceOffset, true);
  view.setUint32(28, groupOffset, true);
  view.setFloat64(32, 1000, true);
  view.setFloat64(40, 1000, true);
  view.setFloat64(48, 0, true);

  // Species table entry 0
  view.setUint32(speciesOffset, 0x12345678, true);
  view.setUint16(speciesOffset + 4, 0, true);
  view.setUint16(speciesOffset + 6, 0, true);
  view.setUint32(speciesOffset + 8, 0, true);
  view.setUint8(speciesOffset + 12, 8);
  view.setUint8(speciesOffset + 13, 7);
  view.setUint16(speciesOffset + 14, 0, true);

  // Tree instances
  for (let i = 0; i < instanceCount; i += 1) {
    const off = instanceOffset + i * TREE_INSTANCE_BYTES;
    view.setFloat32(off, i * 10, true);
    view.setFloat32(off + 4, i * 5, true);
    view.setFloat32(off + 8, 0, true);
    view.setUint16(off + 12, 0, true);
    view.setUint16(off + 14, 0, true);
    view.setFloat32(off + 16, 1.0, true);
    view.setUint16(off + 20, i + 1, true);
    view.setUint8(off + 22, 0);
    view.setInt8(off + 23, i === 0 ? 1 : -1);
  }

  // Draw group 0
  view.setUint16(groupOffset, 0, true);
  view.setUint32(groupOffset + 2, 0, true);
  view.setUint32(groupOffset + 6, instanceCount, true);

  return buffer;
}

function makeSimpleWmeshBuffer(atlasGrid = 1): ArrayBuffer {
  const vertexCount = 3;
  const indexCount = 3;
  const buffer = new ArrayBuffer(WMSH_HEADER_SIZE + vertexCount * WMSH_VERTEX_SIZE + indexCount * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < 4; i += 1) {
    view.setUint8(i, WMSH_MAGIC.charCodeAt(i));
  }
  view.setUint16(4, WMSH_VERSION, true);
  view.setUint16(6, atlasGrid >= 2 ? WMSH_FLAG_ATLAS_CELL_UV : 0, true);
  view.setUint32(8, vertexCount, true);
  view.setUint32(12, indexCount, true);
  view.setFloat32(16, 7.0, true);
  view.setFloat32(20, 7.0, true);
  view.setFloat32(24, 14.0, true);
  view.setUint32(28, atlasGrid >= 2 ? atlasGrid : 0, true);
  const idxOffset = WMSH_HEADER_SIZE + vertexCount * WMSH_VERTEX_SIZE;
  view.setUint16(idxOffset, 0, true);
  view.setUint16(idxOffset + 2, 1, true);
  view.setUint16(idxOffset + 4, 2, true);
  return buffer;
}

interface MockGlStats {
  createdBuffers: number;
  deletedBuffers: number;
  createdVaos: number;
  deletedVaos: number;
  createdTextures: number;
  deletedTextures: number;
  createdPrograms: number;
  deletedPrograms: number;
  drawCalls: number;
  instancesDrawn: number;
  elementDrawCalls: number;
  elementInstancesDrawn: number;
  boundTextures2d: number;
  dynamicBufferDataCalls: number;
  bufferSubDataCalls: number;
  pixelStoreCalls: Array<{ pname: number; param: number | boolean }>;
  texWrapParams: Array<{ pname: number; param: number }>;
  uniform1fCalls: Array<{ name: string; value: number }>;
  uniform2fCalls: Array<{ name: string; x: number; y: number }>;
  enableCalls: number[];
  disableCalls: number[];
  depthFuncCalls: number[];
  depthMaskCalls: boolean[];
  shaderSources: string[];
}

function createMockGl(): { gl: WebGL2RenderingContext; stats: MockGlStats } {
  const stats: MockGlStats = {
    createdBuffers: 0,
    deletedBuffers: 0,
    createdVaos: 0,
    deletedVaos: 0,
    createdTextures: 0,
    deletedTextures: 0,
    createdPrograms: 0,
    deletedPrograms: 0,
    drawCalls: 0,
    instancesDrawn: 0,
    elementDrawCalls: 0,
    elementInstancesDrawn: 0,
    boundTextures2d: 0,
    dynamicBufferDataCalls: 0,
    bufferSubDataCalls: 0,
    pixelStoreCalls: [],
    texWrapParams: [],
    uniform1fCalls: [],
    uniform2fCalls: [],
    enableCalls: [],
    disableCalls: [],
    depthFuncCalls: [],
    depthMaskCalls: [],
    shaderSources: [],
  };
  const gl = {
    drawingBufferWidth: 1280,
    drawingBufferHeight: 720,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    BYTE: 0x1400,
    UNSIGNED_BYTE: 0x1401,
    UNSIGNED_SHORT: 0x1403,
    UNSIGNED_INT: 0x1405,
    DEPTH_TEST: 0x0b71,
    LEQUAL: 0x0203,
    BLEND: 0x0be2,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    CULL_FACE: 0x0b44,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE2: 0x84c2,
    TEXTURE3: 0x84c3,
    TEXTURE_2D: 0x0de1,
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_MAX_LEVEL: 0x813d,
    CLAMP_TO_EDGE: 0x812f,
    REPEAT: 0x2901,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    LINEAR_MIPMAP_LINEAR: 0x2703,
    UNPACK_ALIGNMENT: 0x0cf5,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    R8: 0x8229,
    RED: 0x1903,
    RGBA8: 0x8058,
    RGBA: 0x1908,
    TRIANGLE_STRIP: 0x0005,
    TRIANGLES: 0x0004,
    getExtension: (name: string) => (name === "EXT_texture_compression_bptc" ? {} : null),
    getParameter: (pname: number) => (pname === 0x0cf5 ? 4 : null),
    pixelStorei: (pname: number, param: number | boolean) => {
      stats.pixelStoreCalls.push({ pname, param });
    },
    createShader: () => ({}),
    shaderSource: (_shader: unknown, source: string) => {
      stats.shaderSources.push(source);
    },
    compileShader: () => undefined,
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => undefined,
    createProgram: () => {
      stats.createdPrograms += 1;
      return {};
    },
    attachShader: () => undefined,
    linkProgram: () => undefined,
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: () => {
      stats.deletedPrograms += 1;
    },
    getUniformLocation: (_prog: unknown, name: string) => ({ name }),
    createVertexArray: () => {
      stats.createdVaos += 1;
      return {};
    },
    deleteVertexArray: () => {
      stats.deletedVaos += 1;
    },
    createBuffer: () => {
      stats.createdBuffers += 1;
      return {};
    },
    deleteBuffer: () => {
      stats.deletedBuffers += 1;
    },
    createTexture: () => {
      stats.createdTextures += 1;
      return {};
    },
    deleteTexture: () => {
      stats.deletedTextures += 1;
    },
    bindTexture: (target: number, texture: unknown) => {
      if (target === 0x0de1 && texture !== null) {
        stats.boundTextures2d += 1;
      }
    },
    texImage2D: () => undefined,
    texSubImage2D: () => undefined,
    texImage3D: () => undefined,
    compressedTexImage3D: () => undefined,
    texParameteri: (_target: number, pname: number, param: number) => {
      if (pname === 0x2802 || pname === 0x2803) {
        stats.texWrapParams.push({ pname, param });
      }
    },
    generateMipmap: () => undefined,
    bindVertexArray: () => undefined,
    bindBuffer: () => undefined,
    bufferData: (_target: number, _dataOrSize: unknown, usage: number) => {
      if (usage === 0x88e8) {
        stats.dynamicBufferDataCalls += 1;
      }
    },
    bufferSubData: () => {
      stats.bufferSubDataCalls += 1;
    },
    enableVertexAttribArray: () => undefined,
    vertexAttribPointer: () => undefined,
    vertexAttribDivisor: () => undefined,
    enable: (cap: number) => {
      stats.enableCalls.push(cap);
    },
    disable: (cap: number) => {
      stats.disableCalls.push(cap);
    },
    blendFunc: () => undefined,
    depthFunc: (func: number) => {
      stats.depthFuncCalls.push(func);
    },
    depthMask: (flag: boolean) => {
      stats.depthMaskCalls.push(flag);
    },
    useProgram: () => undefined,
    uniformMatrix4fv: () => undefined,
    uniform1f: (loc: { name?: string } | null, value: number) => {
      if (loc?.name) {
        stats.uniform1fCalls.push({ name: loc.name, value });
      }
    },
    uniform1i: () => undefined,
    uniform2f: (loc: { name?: string } | null, x: number, y: number) => {
      if (loc?.name) {
        stats.uniform2fCalls.push({ name: loc.name, x, y });
      }
    },
    uniform3f: () => undefined,
    activeTexture: () => undefined,
    drawArraysInstanced: (_mode: number, _first: number, _count: number, instanceCount: number) => {
      stats.drawCalls += 1;
      stats.instancesDrawn += instanceCount;
    },
    drawElementsInstanced: (_mode: number, _count: number, _type: number, _offset: number, instanceCount: number) => {
      stats.elementDrawCalls += 1;
      stats.elementInstancesDrawn += instanceCount;
    },
  } as unknown as WebGL2RenderingContext;
  return { gl, stats };
}

function createMockMap(zoomRef: { value: number }, sizeAdt = 128): MapLibreMap {
  return {
    getZoom: () => zoomRef.value,
    getBounds: () => ({
      getWest: () => cellEdgeToLng(0, sizeAdt),
      getEast: () => cellEdgeToLng(sizeAdt, sizeAdt),
      getNorth: () => cellEdgeToLat(0, sizeAdt),
      getSouth: () => cellEdgeToLat(sizeAdt, sizeAdt),
    }),
    triggerRepaint: () => undefined,
  } as unknown as MapLibreMap;
}

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/**
 * Build the render input of a frame with an identity world-to-clip matrix, for tests that drive the layer directly.
 *
 * @returns Render arguments accepted by the layer's `render` method.
 */
function makeRenderArgs(): never {
  return {
    shaderData: { vertexShaderPrelude: "", define: "" },
    defaultProjectionData: { mainMatrix: IDENTITY_MAT4 as never } as never,
    projectionMatrix: IDENTITY_MAT4 as never,
  } as never;
}

const WORLD: WorldDescriptor = {
  sizeAdt: 128,
  minZoom: 0,
  maxZoom: 8,
  tileSize: 256,
  importedAtMs: 1764840000000,
};

afterEach(() => {
  resetKtx2PoolForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("decodeBlueNoise64", () => {
  it("returns 4096 cached bytes with uniform distribution across 0..255", () => {
    const first = decodeBlueNoise64();
    const second = decodeBlueNoise64();
    expect(first).toBe(second);
    expect(first).toBeInstanceOf(Uint8Array);
    expect(first.length).toBe(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE);

    const histogram = new Uint32Array(256);
    for (const value of first) {
      histogram[value] = (histogram[value] ?? 0) + 1;
    }
    for (let value = 0; value < 256; value += 1) {
      expect(histogram[value]).toBe(16);
    }
  });
});

describe("updateLodHysteresisState", () => {
  it("handles initial state, zooming in, zooming out, and deadzone", () => {
    const initial: LodHysteresisState = { lastZoom: null, direction: 0, offsetPx: 0 };

    const first = updateLodHysteresisState(initial, 10.0);
    expect(first).toEqual({ lastZoom: 10.0, direction: 0, offsetPx: 0 });

    const jitter = updateLodHysteresisState(first, 10.005);
    expect(jitter).toBe(first);

    const zoomingIn = updateLodHysteresisState(jitter, 10.25);
    expect(zoomingIn).toEqual({
      lastZoom: 10.25,
      direction: 1,
      offsetPx: -FOLIAGE_LOD_HYSTERESIS_PX * 0.5,
    });

    const stillInDeadzone = updateLodHysteresisState(zoomingIn, 10.245);
    expect(stillInDeadzone).toBe(zoomingIn);

    const zoomingOut = updateLodHysteresisState(stillInDeadzone, 10.1);
    expect(zoomingOut).toEqual({
      lastZoom: 10.1,
      direction: -1,
      offsetPx: FOLIAGE_LOD_HYSTERESIS_PX * 0.5,
    });
  });
});

describe("createFoliageLayer", () => {
  it("reports initial stats, loads pages/tiles, updates draw stats, and cleans up onRemove", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 2;
          }
          getLayers(): number {
            return 64;
          }
          getImageLevelInfo(level: number): { origWidth: number; origHeight: number } {
            const size = level === 0 ? 128 : 64;
            return { origWidth: size, origHeight: size };
          }
          getImageTranscodedSizeInBytes(level: number): number {
            return level === 0 ? 1024 : 256;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    const wtiBuffer = makeWtiBuffer(8, 4, 3);
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [{ index: 0, layers: 64, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [{ wx: 8, wy: 4, file: "8_4.wti", instances: 3, bytes: wtiBuffer.byteLength }],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("8_4.wti")) {
          return new Response(wtiBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    const progressEvents: FoliageLoadProgress[] = [];
    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 7 };
    const map = createMockMap(zoomRef, WORLD.sizeAdt);
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      onLoadProgress: (progress) => progressEvents.push(progress),
    });

    expect(handle.getStats()).toEqual({
      pagesTotal: 0,
      pagesReady: 0,
      pagesLoading: 0,
      pagesError: 0,
      pagesResident: 0,
      pagesQueued: 0,
      pagesEvicted: 0,
      vramBytes: 0,
      transcodeMs: 0,
      meshesReady: 0,
      meshesLoading: 0,
      meshesError: 0,
      meshVramBytes: 0,
      tilesTotal: 0,
      tilesLoaded: 0,
      tilesVisible: 0,
      instancesTotal: 0,
      instancesDrawn: 0,
      drawCalls: 0,
      meshInstancesDrawn: 0,
      meshDrawCalls: 0,
      shadowDrawCalls: 0,
      lodFadeEndPx: FOLIAGE_FAR_FADE_END_PX,
      lodFadeStartPx: FOLIAGE_FAR_FADE_START_PX,
      lodHysteresisPx: FOLIAGE_LOD_HYSTERESIS_PX,
      active: true,
    });

    handle.layer.onAdd?.(map, gl);
    expect(handle.layer.renderingMode).toBe("3d");
    expect(glStats.createdPrograms).toBe(3); // impostor + shadow + near mesh
    expect(glStats.createdTextures).toBe(2); // blue-noise + meshReadyLut
    const fragmentShaders = glStats.shaderSources.filter((src) => src.includes("out vec4 fragColor;"));
    expect(fragmentShaders.length).toBe(3);
    for (const frag of fragmentShaders) {
      expect(frag).not.toContain("1.0 / 2.2");
    }
    const impostorFrag = fragmentShaders.find((src) => src.includes("gl_FragDepth"));
    expect(impostorFrag).toContain("gl_DepthRange.near");
    expect(impostorFrag).toContain("gl_DepthRange.diff");
    expect(impostorFrag).toContain("gl_DepthRange.far");

    // The tile is parsed and waits for its first upload, which happens on a render: no page is requested before that.
    await vi.waitFor(() => {
      expect(handle.getStats().pagesTotal).toBe(1);
      expect(handle.getDebugChunks().tiles.map((tile) => tile.state)).toEqual(["queued"]);
    });
    expect(handle.getStats().tilesLoaded).toBe(0);
    // Pages stay idle until a visible tile at zoom >= FOLIAGE_MIN_ZOOM actually needs them.
    expect(handle.getStats().pagesReady).toBe(0);
    expect(handle.getStats().pagesLoading).toBe(0);
    expect(handle.getStats().pagesError).toBe(0);

    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: IDENTITY_MAT4 as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    // Below FOLIAGE_MIN_ZOOM: early exit resets draw metrics to 0 and keeps pages idle.
    handle.layer.render(gl, renderArgs);
    expect(glStats.drawCalls).toBe(0);
    expect(handle.getStats().pagesReady).toBe(0);
    expect(handle.getStats().drawCalls).toBe(0);
    expect(handle.getStats().shadowDrawCalls).toBe(0);
    expect(handle.getStats().tilesVisible).toBe(1);
    expect(handle.getStats().instancesDrawn).toBe(0);

    // At zoom >= 8: first render requests the needed page on demand, then draws once ready.
    zoomRef.value = 10;
    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(1);
    });

    glStats.enableCalls.length = 0;
    glStats.disableCalls.length = 0;
    glStats.depthFuncCalls.length = 0;
    glStats.depthMaskCalls.length = 0;
    handle.layer.render(gl, renderArgs);
    expect(glStats.drawCalls).toBe(2); // shadows enabled by default -> shadow + color pass
    expect(glStats.instancesDrawn).toBe(6);
    // Explicit depth state is configured even with shadowsEnabled: false.
    expect(glStats.enableCalls).toContain(gl.DEPTH_TEST);
    expect(glStats.depthFuncCalls).toContain(gl.LEQUAL);
    expect(glStats.depthMaskCalls).toContain(true);
    expect(glStats.disableCalls).toContain(gl.BLEND);

    const readyStats = handle.getStats();
    expect(readyStats.pagesTotal).toBe(1);
    expect(readyStats.pagesReady).toBe(1);
    expect(readyStats.pagesLoading).toBe(0);
    expect(readyStats.pagesError).toBe(0);
    expect(readyStats.vramBytes).toBe((1024 + 256) * 64 * 2);
    expect(readyStats.transcodeMs).toBeGreaterThanOrEqual(0);
    expect(readyStats.meshesReady).toBe(0);
    expect(readyStats.tilesTotal).toBe(1);
    expect(readyStats.tilesLoaded).toBe(1);
    expect(readyStats.tilesVisible).toBe(1);
    expect(readyStats.instancesTotal).toBe(3);
    expect(readyStats.instancesDrawn).toBe(3);
    expect(readyStats.drawCalls).toBe(1);
    expect(readyStats.shadowDrawCalls).toBe(1);
    expect(readyStats.meshDrawCalls).toBe(0);

    // Enabling shadows via setSettings runs the contact shadow pass.
    handle.setSettings({ shadowsEnabled: true });
    handle.layer.render(gl, renderArgs);
    expect(handle.getStats().shadowDrawCalls).toBe(1);
    expect(handle.getStats().drawCalls).toBe(1);

    // When hidden, render() exits early and resets frame draw metrics to 0.
    handle.setVisible(false);
    handle.layer.render(gl, renderArgs);
    expect(handle.getStats().drawCalls).toBe(0);
    expect(handle.getStats().shadowDrawCalls).toBe(0);
    expect(handle.getStats().tilesVisible).toBe(0);
    expect(handle.getStats().instancesDrawn).toBe(0);

    handle.layer.onRemove?.(map, gl);
    expect(glStats.deletedBuffers).toBe(glStats.createdBuffers);
    expect(glStats.deletedVaos).toBe(glStats.createdVaos);
    expect(glStats.deletedTextures).toBe(glStats.createdTextures);
    expect(glStats.deletedPrograms).toBe(glStats.createdPrograms);
    expect(progressEvents.length).toBeGreaterThan(0);
  });

  it("streams near-camera 3D meshes when index hasMeshes is true and cleans them up onRemove", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 64;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 128, origHeight: 128 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 512;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    let bitmapClosed = false;
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        width: 256,
        height: 256,
        close: () => {
          bitmapClosed = true;
        },
      })),
    );

    const wtiBuffer = makeWtiBuffer(8, 4, 2);
    const wmeshBuffer = makeSimpleWmeshBuffer();
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      hasMeshes: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [{ index: 0, layers: 64, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [{ wx: 8, wy: 4, file: "8_4.wti", instances: 2, bytes: wtiBuffer.byteLength }],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("8_4.wti")) {
          return new Response(wtiBuffer.slice(0), { status: 200 });
        }
        if (url.includes("species/0.wmesh")) {
          return new Response(wmeshBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 10 };
    const map = createMockMap(zoomRef, WORLD.sizeAdt);
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      initialSettings: { shadowsEnabled: true },
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      const s = handle.getStats();
      expect(s.pagesTotal).toBe(1);
      expect(s.tilesLoaded).toBe(1);
    });

    // Matrix scaling Z into screen Y so 14-yard trees project well above FOLIAGE_NEAR_MESH_ENTER_PX (112 px).
    const nearMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 2000, 1, 0, 0, 0, 0, 1]);
    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: nearMatrix as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      const s = handle.getStats();
      expect(s.pagesReady).toBe(1);
      expect(s.meshesReady).toBe(1);
    });

    handle.layer.render(gl, renderArgs);
    const stats = handle.getStats();
    expect(bitmapClosed).toBe(true);
    expect(stats.meshesReady).toBe(1);
    expect(stats.meshVramBytes).toBeGreaterThan(0);
    expect(stats.meshDrawCalls).toBe(1);
    expect(stats.meshInstancesDrawn).toBe(2);
    expect(stats.shadowDrawCalls).toBe(1);
    expect(glStats.elementDrawCalls).toBe(1);
    expect(glStats.elementInstancesDrawn).toBe(2);
    expect(glStats.dynamicBufferDataCalls).toBe(1);
    expect(glStats.bufferSubDataCalls).toBe(1);
    expect(glStats.uniform2fCalls).toContainEqual({
      name: "u_lodRange",
      x: SHADOW_LOD_FADE_END_PX,
      y: SHADOW_LOD_FADE_START_PX,
    });

    // Steady-state frame: reuses entry.instanceVbo via bufferSubData without calling bufferData again.
    handle.layer.render(gl, renderArgs);
    expect(glStats.dynamicBufferDataCalls).toBe(1);
    expect(glStats.bufferSubDataCalls).toBe(2);

    handle.layer.onRemove?.(map, gl);
    expect(glStats.deletedBuffers).toBe(glStats.createdBuffers);
    expect(glStats.deletedVaos).toBe(glStats.createdVaos);
    expect(glStats.deletedTextures).toBe(glStats.createdTextures);
    expect(glStats.deletedPrograms).toBe(glStats.createdPrograms);
  });

  it("loads only KTX2 pages referenced by visible tiles on demand", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 64;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 128, origHeight: 128 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 512;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    const wtiBuffer = makeWtiBuffer(8, 4, 2);
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [
        { index: 0, layers: 64, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" },
        { index: 1, layers: 64, albedo: "pages/1_albedo.ktx2", surface: "pages/1_surface.ktx2" },
      ],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [{ wx: 8, wy: 4, file: "8_4.wti", instances: 2, bytes: wtiBuffer.byteLength }],
    };

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("8_4.wti")) {
          return new Response(wtiBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    const { gl } = createMockGl();
    const zoomRef = { value: 10 };
    const map = createMockMap(zoomRef, WORLD.sizeAdt);
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      initialSettings: { shadowsEnabled: true },
    });

    handle.layer.onAdd?.(map, gl);
    // The tile is parsed and queued for its first upload; the page is only requested by the render that draws it.
    await vi.waitFor(() => {
      expect(handle.getDebugChunks().tiles.map((tile) => tile.state)).toEqual(["queued"]);
    });
    expect(fetchedUrls.some((url) => url.includes("pages/"))).toBe(false);
    expect(handle.getStats().pagesTotal).toBe(2);
    expect(handle.getStats().pagesReady).toBe(0);
    expect(handle.getStats().pagesLoading).toBe(0);

    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: IDENTITY_MAT4 as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(1);
    });

    expect(fetchedUrls.some((url) => url.includes("pages/0_"))).toBe(true);
    expect(fetchedUrls.some((url) => url.includes("pages/1_"))).toBe(false);
    expect(handle.getStats().pagesTotal).toBe(2);
    expect(handle.getStats().pagesLoading).toBe(0);
    expect(handle.getStats().pagesError).toBe(0);

    handle.layer.onRemove?.(map, gl);
  });

  it("projects horizontal span in top-down view (pitch = 0) and prioritizes closer tiles", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 64;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 128, origHeight: 128 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 512;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        width: 256,
        height: 256,
        close: () => undefined,
      })),
    );

    const farWti = makeWtiBuffer(2, 2, 1);
    const nearWti = makeWtiBuffer(64, 64, 1);
    const wmeshBuffer = makeSimpleWmeshBuffer();
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      hasMeshes: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [{ index: 0, layers: 64, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [
        { wx: 2, wy: 2, file: "2_2.wti", instances: 1, bytes: farWti.byteLength },
        { wx: 64, wy: 64, file: "64_64.wti", instances: 1, bytes: nearWti.byteLength },
      ],
    };

    const wtiOrder: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("2_2.wti")) {
          wtiOrder.push("2_2.wti");
          return new Response(farWti.slice(0), { status: 200 });
        }
        if (url.includes("64_64.wti")) {
          wtiOrder.push("64_64.wti");
          return new Response(nearWti.slice(0), { status: 200 });
        }
        if (url.includes("species/0.wmesh")) {
          return new Response(wmeshBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 10 };
    const map = createMockMap(zoomRef, WORLD.sizeAdt);
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      initialSettings: { shadowsEnabled: true },
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(2);
    });
    // Center of visibleCellRect(0..128) is (64, 64), so 64_64.wti is requested before 2_2.wti.
    expect(wtiOrder).toEqual(["64_64.wti", "2_2.wti"]);

    // Top-down matrix (pitch = 0: Z row contributes 0 to clip.xy, X scales by 2000 into screen X, centered on (1000, 1000)).
    const centerOffset = -2000 * (1000 / WORLD_EXTENT_YARDS);
    const topDownMatrix = new Float32Array([2000, 0, 0, 0, 0, 2000, 0, 0, 0, 0, 1, 0, centerOffset, centerOffset, 0, 1]);
    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: topDownMatrix as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(1);
      expect(handle.getStats().meshesReady).toBe(1);
    });

    expect(glStats.pixelStoreCalls).toContainEqual({ pname: gl.UNPACK_FLIP_Y_WEBGL, param: 0 });
    expect(glStats.pixelStoreCalls).toContainEqual({ pname: gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, param: 0 });
    expect(glStats.texWrapParams).toContainEqual({ pname: gl.TEXTURE_WRAP_S, param: gl.REPEAT });
    expect(glStats.texWrapParams).toContainEqual({ pname: gl.TEXTURE_WRAP_T, param: gl.REPEAT });

    handle.layer.render(gl, renderArgs);
    const stats = handle.getStats();
    expect(stats.meshInstancesDrawn).toBe(2);
    expect(stats.meshDrawCalls).toBe(1);
    expect(glStats.uniform1fCalls).toContainEqual({ name: "u_atlasGrid", value: 1 });

    handle.layer.onRemove?.(map, gl);
  });

  it("uploads tiled near-mesh atlases (atlasGrid >= 2) with CLAMP_TO_EDGE and passes u_atlasGrid", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 64;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 128, origHeight: 128 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 512;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        width: 512,
        height: 512,
        close: () => undefined,
      })),
    );

    const nearWti = makeWtiBuffer(64, 64, 1);
    const wmeshBuffer = makeSimpleWmeshBuffer(2);
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      hasMeshes: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [{ index: 0, layers: 64, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [{ wx: 64, wy: 64, file: "64_64.wti", instances: 1, bytes: nearWti.byteLength }],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("64_64.wti")) {
          return new Response(nearWti.slice(0), { status: 200 });
        }
        if (url.includes("species/0.wmesh")) {
          return new Response(wmeshBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 10 };
    const map = createMockMap(zoomRef, WORLD.sizeAdt);
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      initialSettings: { shadowsEnabled: true },
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(1);
    });

    const centerOffset = -2000 * (1000 / WORLD_EXTENT_YARDS);
    const topDownMatrix = new Float32Array([2000, 0, 0, 0, 0, 2000, 0, 0, 0, 0, 1, 0, centerOffset, centerOffset, 0, 1]);
    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: topDownMatrix as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(1);
      expect(handle.getStats().meshesReady).toBe(1);
    });

    const wrapCallsAfterUpload = glStats.texWrapParams.slice(-2);
    expect(wrapCallsAfterUpload).toEqual([
      { pname: gl.TEXTURE_WRAP_S, param: gl.CLAMP_TO_EDGE },
      { pname: gl.TEXTURE_WRAP_T, param: gl.CLAMP_TO_EDGE },
    ]);

    handle.layer.render(gl, renderArgs);
    expect(glStats.uniform1fCalls).toContainEqual({ name: "u_atlasGrid", value: 2 });

    handle.layer.onRemove?.(map, gl);
  });

  it("normalizes viewport to CSS pixels via devicePixelRatio and frustum-culls offscreen near meshes", async () => {
    vi.stubGlobal("window", {
      devicePixelRatio: 2,
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 64;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 128, origHeight: 128 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 512;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    const wtiBuffer = makeWtiBuffer(8, 4, 1);
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      hasMeshes: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [{ index: 0, layers: 64, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [{ wx: 8, wy: 4, file: "8_4.wti", instances: 1, bytes: wtiBuffer.byteLength }],
    };

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("8_4.wti")) {
          return new Response(wtiBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 10 };
    const map = createMockMap(zoomRef, WORLD.sizeAdt);
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      initialSettings: { shadowsEnabled: true },
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(1);
    });

    // Off-screen matrix: pushes (1000, 1000) to NDC x = 2.0 (> 1.25) while projecting > 112 px vertically.
    const offscreenMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 4000, 1, 0, 2, 0, 0, 1]);
    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: offscreenMatrix as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(1);
    });

    // Drawing buffer 1280x720 with dpr = 2 normalizes u_viewport to 640x360 CSS px.
    expect(glStats.uniform2fCalls).toContainEqual({ name: "u_viewport", x: 640, y: 360 });
    expect(FOLIAGE_NEAR_MESH_ENTER_PX).toBe(112.0);
    // Off-screen tree was frustum-culled in CPU loop before requesting species/0.wmesh.
    expect(fetchedUrls.some((url) => url.includes("species/0.wmesh"))).toBe(false);

    handle.layer.onRemove?.(map, gl);
  });

  it("applies smooth zoom fade, 280ms page fade-in, and live foliage settings", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 64;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 128, origHeight: 128 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 512;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    const wtiBuffer = makeWtiBuffer(8, 4, 2);
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      hasMeshes: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [{ index: 0, layers: 64, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [{ wx: 8, wy: 4, file: "8_4.wti", instances: 2, bytes: wtiBuffer.byteLength }],
    };

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("8_4.wti")) {
          return new Response(wtiBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 6.75 };
    let repaints = 0;
    const map = {
      ...createMockMap(zoomRef, WORLD.sizeAdt),
      triggerRepaint: () => {
        repaints += 1;
      },
    } as unknown as MapLibreMap;

    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(1);
    });

    const nearMatrix = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 2000, 1, 0, 0, 0, 0, 1]);
    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: nearMatrix as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    // Disable near meshes and tweak sliders before rendering.
    handle.setSettings({
      nearMeshesEnabled: false,
      minZoom: 7.0,
      farFadeEndPx: 4,
      parallax: 0.5,
      alphaClamp: 0.65,
    });

    // At zoom 6.75 (between minZoom - 0.5 = 6.5 and minZoom + 0.5 = 7.5), zoomFade = 0.25 and page is requested.
    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(1);
    });

    const repaintsBeforeFadeFrame = repaints;
    glStats.uniform1fCalls.length = 0;
    glStats.uniform2fCalls.length = 0;
    handle.layer.render(gl, renderArgs);

    expect(glStats.uniform1fCalls).toContainEqual({ name: "u_zoomFade", value: 0.25 });
    expect(glStats.uniform1fCalls).toContainEqual({ name: "u_nearEnabled", value: 0 });
    expect(glStats.uniform1fCalls).toContainEqual({ name: "u_parallax", value: 0.5 });
    expect(glStats.uniform1fCalls).toContainEqual({ name: "u_alphaClamp", value: 0.65 });
    expect(glStats.uniform2fCalls).toContainEqual({ name: "u_lodRange", x: 4, y: 8 });
    expect(handle.getStats().lodFadeEndPx).toBe(4);
    expect(handle.getStats().lodFadeStartPx).toBe(8);
    // Near meshes were disabled so zero .wmesh fetches occurred.
    expect(fetchedUrls.some((url) => url.includes(".wmesh"))).toBe(false);
    // Newly ready page (< 280 ms) emits u_pageFade < 1.0 and schedules a repaint.
    const pageFadeCall = glStats.uniform1fCalls.find((c) => c.name === "u_pageFade");
    expect(pageFadeCall).toBeDefined();
    expect(pageFadeCall!.value).toBeGreaterThanOrEqual(0);
    expect(pageFadeCall!.value).toBeLessThanOrEqual(1);
    if (pageFadeCall!.value < 1) {
      expect(repaints).toBeGreaterThan(repaintsBeforeFadeFrame);
    }

    // Below minZoom - 0.5 (= 6.5): exits early with 0 draw calls.
    zoomRef.value = 6.4;
    handle.layer.render(gl, renderArgs);
    expect(handle.getStats().drawCalls).toBe(0);

    handle.layer.onRemove?.(map, gl);
  });

  it("uploads KTX2 pages incrementally across frames when texStorage3D and compressedTexSubImage3D exist", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 128;
          }
          getHeight(): number {
            return 128;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 512;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 128, origHeight: 128 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 4096;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0xff);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    const wtiBuffer = makeWtiBuffer(8, 4, 2);
    const indexPayload = {
      version: 1,
      partial: false,
      atlasBaked: true,
      viewsPerSide: 8,
      tileSize: 128,
      layersPerSpecies: 64,
      maxLayers: 2048,
      importedAtMs: WORLD.importedAtMs,
      pages: [{ index: 0, layers: 512, albedo: "pages/0_albedo.ktx2", surface: "pages/0_surface.ktx2" }],
      species: [
        {
          index: 0,
          hash: 0x12345678,
          fdid: 189927,
          path: "world/tree.m2",
          page: 0,
          layerBase: 0,
          viewsPerSide: 8,
          tileSize: 128,
          triangles: 53,
          extentYards: 12,
          heightYards: 14,
          halfExtentYards: 7,
          centerZYards: 7,
        },
      ],
      tiles: [{ wx: 8, wy: 4, file: "8_4.wti", instances: 2, bytes: wtiBuffer.byteLength }],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/tiles/foliage/index.json")) {
          return new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("8_4.wti")) {
          return new Response(wtiBuffer.slice(0), { status: 200 });
        }
        return new Response(new ArrayBuffer(64), { status: 200 });
      }),
    );

    // Every GPU upload call costs 5 ms of fake time, which is more than the 4 ms frame budget: one step per frame.
    let fakeNow = 0;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    const { gl } = createMockGl();
    let subUploads = 0;
    (gl as unknown as Record<string, unknown>).texStorage3D = () => undefined;
    (gl as unknown as Record<string, unknown>).compressedTexSubImage3D = () => {
      subUploads += 1;
      fakeNow += 5;
    };

    let repaints = 0;
    const zoomRef = { value: 10 };
    const map = {
      ...createMockMap(zoomRef, WORLD.sizeAdt),
      triggerRepaint: () => {
        repaints += 1;
      },
    } as unknown as MapLibreMap;

    // The map replenishes the GPU upload allowance after every painted frame; each render call below is one frame.
    const gpuUploadBudget = createGpuUploadBudget();
    const handle = createFoliageLayer({
      gpuUploadBudget,
      world: WORLD,
      initialActive: true,
      initialVisible: true,
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(1);
    });
    repaints = 0;

    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: IDENTITY_MAT4 as never } as never,
      projectionMatrix: IDENTITY_MAT4 as never,
    } as never;

    gpuUploadBudget.beginFrame();
    handle.layer.render(gl, renderArgs);
    await vi.waitFor(() => {
      expect(repaints).toBeGreaterThan(0);
    });
    expect(handle.getStats().pagesReady).toBe(0);

    // A 512-layer level of 4 KiB layers is 2 MiB: 256 layers (1 MiB) per step, so 2 steps for albedo and 2 for
    // surface, one per render call.
    for (let step = 0; step < 3; step += 1) {
      gpuUploadBudget.beginFrame();
    handle.layer.render(gl, renderArgs);
      expect(handle.getStats().pagesReady).toBe(0);
    }
    gpuUploadBudget.beginFrame();
    handle.layer.render(gl, renderArgs);
    expect(handle.getStats().pagesReady).toBe(1);
    expect(subUploads).toBe(4);
    // The page is ready after this frame's budget is spent, so its draw group gets its vertex array next frame.
    gpuUploadBudget.beginFrame();
    handle.layer.render(gl, renderArgs);
    expect(handle.getStats().drawCalls).toBe(1);

    handle.layer.onRemove?.(map, gl);
  });
});

/** Bytes per mebibyte, for readable VRAM assertions. */
const MIB_BYTES = 1024 * 1024;

/**
 * Transcoded size of one texture in the budget tests. A page holds albedo and surface (66 MiB), so two pages
 * exceed the 128 MiB minimum budget.
 */
const BUDGET_TEXTURE_BYTES = 33 * MIB_BYTES;

/** Horizontal camera distance, in yards, of the tile that draws each atlas page in the queue-order test. */
const QUEUE_TEST_DISTANCES_YARDS = [500, 40, 900, 120];

/** Render arguments that use the identity matrix as the main projection. */
const IDENTITY_RENDER_ARGS = {
  shaderData: { vertexShaderPrelude: "", define: "" },
  defaultProjectionData: { mainMatrix: IDENTITY_MAT4 as never } as never,
  projectionMatrix: IDENTITY_MAT4 as never,
} as never;

/**
 * Build a `.wti` tile with one instance whose single draw group draws from `page`.
 *
 * @param tileWx - Tile cell X.
 * @param tileWy - Tile cell Y.
 * @param page - Atlas page the draw group uses.
 * @param centerX - Tile centre X in yards.
 * @param centerY - Tile centre Y in yards.
 * @returns Encoded `.wti` bytes.
 */
function makeWtiTileForPage(
  tileWx: number,
  tileWy: number,
  page: number,
  centerX: number,
  centerY: number,
): ArrayBuffer {
  const buffer = makeWtiBuffer(tileWx, tileWy, 1);
  const view = new DataView(buffer);
  view.setFloat64(32, centerX, true);
  view.setFloat64(40, centerY, true);
  view.setUint16(WTI_HEADER_BYTES + WTI_SPECIES_BYTES + TREE_INSTANCE_BYTES, page, true);
  return buffer;
}

/**
 * Stub `window.BASIS` with a one-layer KTX2 double whose transcoded layers are `bytesPerLayer` bytes long.
 *
 * @param bytesPerLayer - Transcoded size of each atlas layer, in bytes.
 */
function stubBasisTranscoder(bytesPerLayer: number): void {
  vi.stubGlobal("window", {
    BASIS: async () => ({
      initializeBasis: () => undefined,
      KTX2File: class {
        isValid(): boolean {
          return true;
        }
        getWidth(): number {
          return 128;
        }
        getHeight(): number {
          return 128;
        }
        getLevels(): number {
          return 1;
        }
        getLayers(): number {
          return 1;
        }
        getImageLevelInfo(): { origWidth: number; origHeight: number } {
          return { origWidth: 128, origHeight: 128 };
        }
        getImageTranscodedSizeInBytes(): number {
          return bytesPerLayer;
        }
        startTranscoding(): boolean {
          return true;
        }
        transcodeImage(dest: Uint8Array): boolean {
          dest.fill(0xff);
          return true;
        }
        close(): void {}
        delete(): void {}
      },
    }),
  });
}

/**
 * Build a foliage index with one species, `pageCount` atlas pages and the given tiles.
 *
 * @param pageCount - Number of atlas pages.
 * @param tiles - Tile file names, cell coordinates and byte sizes.
 * @returns Index JSON payload.
 */
function makeFoliageIndexPayload(
  pageCount: number,
  tiles: ReadonlyArray<{ file: string; wx: number; wy: number; bytes: number }>,
): unknown {
  return {
    version: 1,
    partial: false,
    atlasBaked: true,
    viewsPerSide: 8,
    tileSize: 128,
    layersPerSpecies: 64,
    maxLayers: 2048,
    importedAtMs: WORLD.importedAtMs,
    pages: Array.from({ length: pageCount }, (_unused, index) => ({
      index,
      layers: 64,
      albedo: `pages/${index}_albedo.ktx2`,
      surface: `pages/${index}_surface.ktx2`,
    })),
    species: [
      {
        index: 0,
        hash: 0x12345678,
        fdid: 189927,
        path: "world/tree.m2",
        page: 0,
        layerBase: 0,
        viewsPerSide: 8,
        tileSize: 128,
        triangles: 53,
        extentYards: 12,
        heightYards: 14,
        halfExtentYards: 7,
        centerZYards: 7,
      },
    ],
    tiles: tiles.map((tile) => ({ wx: tile.wx, wy: tile.wy, file: tile.file, instances: 1, bytes: tile.bytes })),
  };
}

/** Test double controlling atlas page downloads installed by {@link stubFetchWithPages}. */
interface PageFetchHarness {
  /** Atlas page indices in the order their downloads started, without duplicates. */
  startedPages(): number[];
  /** Number of page download requests aborted through their signal. */
  abortedCount(): number;
  /** Number of albedo downloads started for one atlas page. */
  albedoStarts(pageIndex: number): number;
  /** Resolve the held downloads (albedo and surface) of one atlas page. */
  release(pageIndex: number): void;
}

/**
 * Replace `fetch` with a double that serves the index and tiles immediately and serves atlas pages either at once
 * or only when released by the test. Held downloads reject with `AbortError` when their signal aborts.
 *
 * @param indexPayload - Index JSON to serve.
 * @param tileFiles - Tile bytes keyed by a substring of their URL (the file name).
 * @param holdPages - When true, atlas page downloads wait for {@link PageFetchHarness.release}.
 * @returns Harness that observes and controls the page downloads.
 */
function stubFetchWithPages(
  indexPayload: unknown,
  tileFiles: Readonly<Record<string, ArrayBuffer>>,
  holdPages: boolean,
): PageFetchHarness {
  const pageUrls: string[] = [];
  const held: Array<{ url: string; resolve: () => void }> = [];
  let aborted = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/tiles/foliage/index.json")) {
        return Promise.resolve(
          new Response(JSON.stringify(indexPayload), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      const tileFile = Object.keys(tileFiles).find((file) => url.includes(file));
      if (tileFile !== undefined) {
        return Promise.resolve(new Response(tileFiles[tileFile]!.slice(0), { status: 200 }));
      }
      pageUrls.push(url);
      if (!holdPages) {
        return Promise.resolve(new Response(new ArrayBuffer(64), { status: 200 }));
      }
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted += 1;
          reject(new DOMException("download aborted", "AbortError"));
        });
        held.push({ url, resolve: () => resolve(new Response(new ArrayBuffer(64), { status: 200 })) });
      });
    }),
  );
  const pageOf = (url: string): number => Number(/pages\/(\d+)_/.exec(url)?.[1]);
  return {
    startedPages: () => [...new Set(pageUrls.map(pageOf))],
    abortedCount: () => aborted,
    albedoStarts: (pageIndex) => pageUrls.filter((url) => url.includes(`pages/${pageIndex}_albedo`)).length,
    release: (pageIndex) => {
      for (const entry of held) {
        if (pageOf(entry.url) === pageIndex) {
          entry.resolve();
        }
      }
    },
  };
}

/**
 * Create a map double whose visible cell range can change between frames.
 *
 * @param zoomRef - Mutable zoom value read by the layer.
 * @param range - Mutable visible cell range (inclusive edges), read on every bounds query.
 * @returns Map double.
 */
function createMapWithCellRange(zoomRef: { value: number }, range: { minCell: number; maxCell: number }): MapLibreMap {
  return {
    getZoom: () => zoomRef.value,
    getBounds: () => ({
      getWest: () => cellEdgeToLng(range.minCell, WORLD.sizeAdt),
      getEast: () => cellEdgeToLng(range.maxCell, WORLD.sizeAdt),
      getNorth: () => cellEdgeToLat(0, WORLD.sizeAdt),
      getSouth: () => cellEdgeToLat(WORLD.sizeAdt, WORLD.sizeAdt),
    }),
    triggerRepaint: () => undefined,
  } as unknown as MapLibreMap;
}

/**
 * Camera position in yards as the layer derives it from a main matrix.
 *
 * @param matrix - Column-major world-to-clip matrix.
 * @returns Camera position in yards; the origin when the layer cannot recover it either.
 */
function cameraYardsFor(matrix: ArrayLike<number>): [number, number, number] {
  let camera: [number, number, number] = [0, 0, 0];
  try {
    camera = cameraPosition(matrix);
  } catch {
    // The layer falls back to its last camera, which starts at the origin.
  }
  return [camera[0] * WORLD_EXTENT_YARDS, camera[1] * WORLD_EXTENT_YARDS, camera[2] * WORLD_EXTENT_YARDS];
}

describe("atlas page scheduling", () => {
  it("starts the queued page whose tile is nearest to the camera first", async () => {
    stubBasisTranscoder(64);
    const cameraYards = cameraYardsFor(IDENTITY_MAT4);
    const tileBuffers: Record<string, ArrayBuffer> = {};
    const indexTiles = QUEUE_TEST_DISTANCES_YARDS.map((distance, page) => {
      const file = `tile-${page}.wti`;
      const buffer = makeWtiTileForPage(8, 4, page, cameraYards[0] + distance, cameraYards[1]);
      tileBuffers[file] = buffer;
      return { file, wx: 8, wy: 4, bytes: buffer.byteLength };
    });
    const harness = stubFetchWithPages(makeFoliageIndexPayload(4, indexTiles), tileBuffers, true);

    const { gl } = createMockGl();
    const zoomRef = { value: 10 };
    const map = createMapWithCellRange(zoomRef, { minCell: 0, maxCell: 20 });
    const handle = createFoliageLayer({ gpuUploadBudget: createGpuUploadBudget(), world: WORLD, initialActive: true, initialVisible: true });
    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(4);
    });

    // Two pages start at once; the other two wait in the queue.
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(handle.getStats().pagesQueued).toBe(2);
    const started = harness.startedPages();
    expect(started).toHaveLength(2);
    const expectedOrder = [0, 1, 2, 3]
      .filter((page) => !started.includes(page))
      .sort((a, b) => QUEUE_TEST_DISTANCES_YARDS[a]! - QUEUE_TEST_DISTANCES_YARDS[b]!);

    // Each finished download frees a slot; the nearest remaining page must be the next one fetched.
    harness.release(started[0]!);
    await vi.waitFor(() => {
      expect(harness.startedPages()).toHaveLength(3);
    });
    harness.release(started[1]!);
    await vi.waitFor(() => {
      expect(harness.startedPages()).toHaveLength(4);
    });
    expect(harness.startedPages().slice(2)).toEqual(expectedOrder);
    expect(handle.getStats().pagesQueued).toBe(0);

    handle.layer.onRemove?.(map, gl);
  });

  it("cancels queued and in-flight pages that stay unreferenced, and aborts them on remove", async () => {
    stubBasisTranscoder(64);
    const cameraYards = cameraYardsFor(IDENTITY_MAT4);
    const tileBuffers: Record<string, ArrayBuffer> = {};
    const indexTiles = QUEUE_TEST_DISTANCES_YARDS.map((distance, page) => {
      const file = `tile-${page}.wti`;
      const buffer = makeWtiTileForPage(8, 4, page, cameraYards[0] + distance, cameraYards[1]);
      tileBuffers[file] = buffer;
      return { file, wx: 8, wy: 4, bytes: buffer.byteLength };
    });
    const harness = stubFetchWithPages(makeFoliageIndexPayload(4, indexTiles), tileBuffers, true);

    const { gl } = createMockGl();
    const zoomRef = { value: 10 };
    const range = { minCell: 0, maxCell: 20 };
    const map = createMapWithCellRange(zoomRef, range);
    const handle = createFoliageLayer({ gpuUploadBudget: createGpuUploadBudget(), world: WORLD, initialActive: true, initialVisible: true });
    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(4);
    });

    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(handle.getStats().pagesQueued).toBe(2);
    const startedBefore = harness.startedPages();

    // Pan away: no tile is visible for PAGE_QUEUE_STALE_FRAMES frames.
    range.minCell = 100;
    range.maxCell = 101;
    for (let frame = 0; frame < PAGE_QUEUE_STALE_FRAMES; frame += 1) {
      handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    }
    const stale = handle.getStats();
    expect(stale.pagesQueued).toBe(0);
    expect(stale.pagesLoading).toBe(0);
    expect(stale.pagesReady).toBe(0);
    expect(stale.pagesError).toBe(0);
    // Albedo and surface downloads of the two in-flight pages were aborted.
    expect(harness.abortedCount()).toBe(4);

    // Settling the cancelled downloads must not start the pages that were queued.
    for (const page of [0, 1, 2, 3]) {
      harness.release(page);
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.startedPages()).toEqual(startedBefore);
    expect(handle.getStats().pagesError).toBe(0);

    // Cancelled pages are idle, so they are requested again once visible.
    range.minCell = 0;
    range.maxCell = 20;
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(handle.getStats().pagesLoading).toBe(4);

    // Removing the layer aborts the downloads that are still in flight.
    const abortedBeforeRemove = harness.abortedCount();
    handle.layer.onRemove?.(map, gl);
    expect(harness.abortedCount() - abortedBeforeRemove).toBe(4);
  });

  it("evicts the LRU page over budget, never one used this frame, and reloads evicted pages", async () => {
    stubBasisTranscoder(BUDGET_TEXTURE_BYTES);
    const tileA = makeWtiTileForPage(8, 4, 0, 1000, 1000);
    const tileB = makeWtiTileForPage(60, 4, 1, 1000, 1000);
    const harness = stubFetchWithPages(
      makeFoliageIndexPayload(2, [
        { file: "tile-a.wti", wx: 8, wy: 4, bytes: tileA.byteLength },
        { file: "tile-b.wti", wx: 60, wy: 4, bytes: tileB.byteLength },
      ]),
      { "tile-a.wti": tileA, "tile-b.wti": tileB },
      false,
    );

    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 10 };
    const range = { minCell: 0, maxCell: 20 };
    const map = createMapWithCellRange(zoomRef, range);
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      initialSettings: { pageVramBudgetMb: 128 },
    });
    handle.layer.onAdd?.(map, gl);
    // Tile B (wx 60) is outside the first view (cells 0..20), so only tile A is uploaded now.
    await vi.waitFor(() => {
      handle.layer.render(gl, makeRenderArgs());
      expect(handle.getStats().tilesLoaded).toBe(1);
    });

    // Frame 1: only page 0 is visible and resident; two pages' textures are still within budget.
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(1);
    });
    expect(handle.getStats().vramBytes).toBe(2 * BUDGET_TEXTURE_BYTES);
    expect(handle.getStats().pagesEvicted).toBe(0);

    // Frame 2: only page 1 is visible. Loading it exceeds the budget, so page 0 (not used this frame) is evicted.
    range.minCell = 50;
    range.maxCell = 70;
    const deletedBeforeEviction = glStats.deletedTextures;
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesEvicted).toBe(1);
    });
    expect(handle.getStats().pagesReady).toBe(1);
    expect(handle.getStats().vramBytes).toBe(2 * BUDGET_TEXTURE_BYTES);
    expect(glStats.deletedTextures - deletedBeforeEviction).toBe(2);

    // Frame 3: page 0 was evicted, so it is requested and loaded again; page 1 is now the least recently used.
    range.minCell = 0;
    range.maxCell = 20;
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesEvicted).toBe(2);
    });
    expect(harness.albedoStarts(0)).toBe(2);
    expect(handle.getStats().pagesReady).toBe(1);
    expect(handle.getStats().vramBytes).toBe(2 * BUDGET_TEXTURE_BYTES);

    // Frame 4: both pages are visible and used this frame, so neither may be evicted despite exceeding the budget.
    range.minCell = 0;
    range.maxCell = 70;
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    await vi.waitFor(() => {
      expect(handle.getStats().pagesReady).toBe(2);
    });
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(handle.getStats().pagesEvicted).toBe(2);
    expect(handle.getStats().vramBytes).toBe(4 * BUDGET_TEXTURE_BYTES);

    handle.layer.onRemove?.(map, gl);
  });
});

describe("tile upload scheduling", () => {
  /** Instance counts of the three tiles below; each instance is 52 bytes, so the upload size names the tile. */
  const NEAR_INSTANCES = 1;
  const FAR_INSTANCES = 3;
  const OUTSIDE_INSTANCES = 2;
  const INSTANCE_BYTES = 52;

  /**
   * Build a `.wti` tile with a given instance count and centre, for the upload-order tests.
   *
   * @param tileWx - Tile cell X.
   * @param tileWy - Tile cell Y.
   * @param instanceCount - Instances in the tile's single draw group.
   * @param centerX - Tile centre X in yards.
   * @param centerY - Tile centre Y in yards.
   * @returns Encoded `.wti` bytes.
   */
  function makeTileWithCenter(
    tileWx: number,
    tileWy: number,
    instanceCount: number,
    centerX: number,
    centerY: number,
  ): ArrayBuffer {
    const buffer = makeWtiBuffer(tileWx, tileWy, instanceCount);
    const view = new DataView(buffer);
    view.setFloat64(32, centerX, true);
    view.setFloat64(40, centerY, true);
    return buffer;
  }

  it("uploads only the tiles inside the view, nearest to the camera first, one budget item per frame", async () => {
    // Camera sits at the origin: the near tile (50, 50) is closer than the far tile (500, 500).
    const near = makeTileWithCenter(2, 4, NEAR_INSTANCES, 50, 50);
    const far = makeTileWithCenter(8, 4, FAR_INSTANCES, 500, 500);
    const outside = makeTileWithCenter(60, 4, OUTSIDE_INSTANCES, 10, 10);
    stubFetchWithPages(
      makeFoliageIndexPayload(1, [
        { file: "near.wti", wx: 2, wy: 4, bytes: near.byteLength },
        { file: "far.wti", wx: 8, wy: 4, bytes: far.byteLength },
        { file: "outside.wti", wx: 60, wy: 4, bytes: outside.byteLength },
      ]),
      { "near.wti": near, "far.wti": far, "outside.wti": outside },
      true,
    );

    let fakeNow = 0;
    vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 10 };
    const range = { minCell: 0, maxCell: 20 };
    const map = createMapWithCellRange(zoomRef, range);
    let progressDone = false;
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      onLoadProgress: (progress) => {
        progressDone = progress.done;
      },
    });
    handle.layer.onAdd?.(map, gl);

    // Record the size of every instance buffer upload (the quad buffer from onAdd is excluded) and charge 5 ms each.
    const uploadedSizes: number[] = [];
    const baseBufferData = gl.bufferData;
    (gl as unknown as Record<string, unknown>).bufferData = (target: number, data: unknown, usage: number) => {
      if (typeof data !== "number" && (data as ArrayBufferView).byteLength !== 32) {
        uploadedSizes.push((data as ArrayBufferView).byteLength);
      }
      fakeNow += 5;
      baseBufferData(target, data as never, usage);
    };

    await vi.waitFor(() => {
      expect(progressDone).toBe(true);
    });
    expect(handle.getStats().tilesLoaded).toBe(0);

    // Frame 1: the nearest tile in view is uploaded, the 5 ms charge spends the budget.
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(uploadedSizes).toEqual([NEAR_INSTANCES * INSTANCE_BYTES]);
    expect(handle.getStats().tilesLoaded).toBe(1);
    expect(handle.getStats().instancesTotal).toBe(NEAR_INSTANCES);

    // Frame 2: the far tile follows. The tile outside the view (wx 60) is never uploaded.
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(uploadedSizes).toEqual([NEAR_INSTANCES * INSTANCE_BYTES, FAR_INSTANCES * INSTANCE_BYTES]);
    expect(handle.getStats().tilesLoaded).toBe(2);
    expect(handle.getStats().instancesTotal).toBe(NEAR_INSTANCES + FAR_INSTANCES);
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(uploadedSizes).toHaveLength(2);
    expect(handle.getStats().tilesLoaded).toBe(2);

    // Moving the view over the outside tile uploads it.
    range.minCell = 50;
    range.maxCell = 70;
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(uploadedSizes).toHaveLength(3);
    expect(uploadedSizes[2]).toBe(OUTSIDE_INSTANCES * INSTANCE_BYTES);
    expect(glStats.createdVaos).toBe(0); // vertex arrays are created lazily, when a group is drawn

    handle.layer.onRemove?.(map, gl);
    expect(glStats.deletedBuffers).toBe(glStats.createdBuffers);
  });

  it("releases the GPU resources of tiles out of view after the threshold, and uploads them again on return", async () => {
    const near = makeTileWithCenter(2, 4, NEAR_INSTANCES, 50, 50);
    const far = makeTileWithCenter(8, 4, FAR_INSTANCES, 500, 500);
    const outside = makeTileWithCenter(60, 4, OUTSIDE_INSTANCES, 10, 10);
    // A frozen clock keeps the frame budget from splitting the uploads of this test across frames.
    vi.spyOn(performance, "now").mockReturnValue(0);
    stubFetchWithPages(
      makeFoliageIndexPayload(1, [
        { file: "near.wti", wx: 2, wy: 4, bytes: near.byteLength },
        { file: "far.wti", wx: 8, wy: 4, bytes: far.byteLength },
        { file: "outside.wti", wx: 60, wy: 4, bytes: outside.byteLength },
      ]),
      { "near.wti": near, "far.wti": far, "outside.wti": outside },
      true,
    );

    const { gl, stats: glStats } = createMockGl();
    const zoomRef = { value: 10 };
    const range = { minCell: 0, maxCell: 20 };
    const map = createMapWithCellRange(zoomRef, range);
    let progressDone = false;
    const handle = createFoliageLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      initialActive: true,
      initialVisible: true,
      onLoadProgress: (progress) => {
        progressDone = progress.done;
      },
    });
    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      expect(progressDone).toBe(true);
    });

    // Upload the two tiles in view (the budget is not exceeded here, so both go in one frame).
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(handle.getStats().tilesLoaded).toBe(2);
    const deletedBeforeRelease = glStats.deletedBuffers;

    // Move the view away. The two tiles stay resident for TILE_RELEASE_AFTER_FRAMES - 1 frames...
    range.minCell = 50;
    range.maxCell = 70;
    for (let frame = 1; frame < TILE_RELEASE_AFTER_FRAMES; frame += 1) {
      handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    }
    // The outside tile is in view now, so it uploads in the first of these frames: three tiles are resident.
    expect(glStats.deletedBuffers).toBe(deletedBeforeRelease);
    expect(handle.getStats().tilesLoaded).toBe(3);
    // ...then they are released, and only the outside tile, which is in view now, stays on the GPU.
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(glStats.deletedBuffers - deletedBeforeRelease).toBe(2);
    expect(handle.getStats().tilesLoaded).toBe(1);
    expect(handle.getStats().instancesTotal).toBe(OUTSIDE_INSTANCES);
    // The tile is on the GPU, but its atlas page is still downloading (the harness holds it), so it shows as fetching.
    expect(handle.getDebugChunks().tiles.map((tile) => tile.state)).toEqual(["fetching"]);

    // Returning to the first view re-uploads the released tiles from their parsed data.
    const buffersBeforeReturn = glStats.createdBuffers;
    range.minCell = 0;
    range.maxCell = 20;
    handle.layer.render(gl, IDENTITY_RENDER_ARGS);
    expect(handle.getStats().tilesLoaded).toBe(3);
    expect(glStats.createdBuffers - buffersBeforeReturn).toBe(2);
    expect(handle.getStats().instancesTotal).toBe(OUTSIDE_INSTANCES + NEAR_INSTANCES + FAR_INSTANCES);

    handle.layer.onRemove?.(map, gl);
    expect(glStats.deletedBuffers).toBe(glStats.createdBuffers);
  });

  it("reports a parsed tile that is not on the GPU as queued in the debug snapshot", async () => {
    const near = makeTileWithCenter(2, 4, NEAR_INSTANCES, 50, 50);
    stubFetchWithPages(
      makeFoliageIndexPayload(1, [{ file: "near.wti", wx: 2, wy: 4, bytes: near.byteLength }]),
      { "near.wti": near },
      true,
    );
    const { gl } = createMockGl();
    const map = createMapWithCellRange({ value: 10 }, { minCell: 0, maxCell: 20 });
    const handle = createFoliageLayer({ gpuUploadBudget: createGpuUploadBudget(), world: WORLD, initialActive: true, initialVisible: true });
    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      expect(handle.getDebugChunks().tiles.map((tile) => tile.state)).toEqual(["queued"]);
    });
    expect(handle.getStats().tilesLoaded).toBe(0);
  });
});

describe("normalizeFoliageSettings pageVramBudgetMb", () => {
  it("defaults to 1024 MiB and clamps the budget to 128-4096 MiB", () => {
    expect(DEFAULT_FOLIAGE_SETTINGS.pageVramBudgetMb).toBe(1024);
    const clamped = (value: number): number =>
      normalizeFoliageSettings(DEFAULT_FOLIAGE_SETTINGS, { pageVramBudgetMb: value }).pageVramBudgetMb;
    expect(clamped(16)).toBe(128);
    expect(clamped(1024)).toBe(1024);
    expect(clamped(100_000)).toBe(4096);
    expect(clamped(Number.NaN)).toBe(1024);
  });
});

/** Column-major 4x4 matrix as a plain array of 16 float64 values. */
type Mat4 = number[];

/** Map centre used by the camera tests, in world units (fractions of the world). */
const CAMERA_TEST_CENTRE_X = 0.4;
const CAMERA_TEST_CENTRE_Y = 0.6;
/** World size in matrix units (`512 * 2^8`), the scale MapLibre applies before the camera transform. */
const CAMERA_TEST_WORLD_SIZE = 512 * 2 ** 8;
/** Camera distance from the map centre in matrix units. */
const CAMERA_TEST_DISTANCE = 1000;

/**
 * Multiply two column-major 4x4 matrices in float64.
 *
 * @param a - Left matrix.
 * @param b - Right matrix.
 * @returns `a * b`.
 */
function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += (a[k * 4 + row] ?? 0) * (b[column * 4 + k] ?? 0);
      }
      out[column * 4 + row] = sum;
    }
  }
  return out;
}

/**
 * Build a perspective projection matrix (column-major, OpenGL clip conventions).
 *
 * @param fovY - Vertical field of view in radians.
 * @param aspect - Viewport width over height.
 * @param near - Near plane distance.
 * @param far - Far plane distance.
 * @returns The projection matrix.
 */
function perspectiveMatrix(fovY: number, aspect: number, near: number, far: number): Mat4 {
  const f = 1 / Math.tan(fovY / 2);
  return [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) / (near - far), -1,
    0, 0, (2 * far * near) / (near - far), 0,
  ];
}

/**
 * Build a non-uniform scale matrix.
 *
 * @param sx - Scale on x.
 * @param sy - Scale on y.
 * @param sz - Scale on z.
 * @returns The scale matrix.
 */
function scaleMatrix(sx: number, sy: number, sz: number): Mat4 {
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
}

/**
 * Build a translation matrix.
 *
 * @param tx - Translation on x.
 * @param ty - Translation on y.
 * @param tz - Translation on z.
 * @returns The translation matrix.
 */
function translateMatrix(tx: number, ty: number, tz: number): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1];
}

/**
 * Build a rotation around the x axis.
 *
 * @param angle - Rotation in radians.
 * @returns The rotation matrix.
 */
function rotateXMatrix(angle: number): Mat4 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
}

/**
 * Build a rotation around the z axis.
 *
 * @param angle - Rotation in radians.
 * @returns The rotation matrix.
 */
function rotateZMatrix(angle: number): Mat4 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/**
 * Build a MapLibre-like world-to-clip matrix and the analytic camera position for it.
 *
 * The matrix is `perspective * scale(1,-1,1) * translate(0,0,-D) * rotX(pitch) * rotZ(-bearing) * translate(-x,-y,0) *
 * scale(S,S,S)`. Undoing the rigid part on the view origin gives the camera in matrix units `(x, y, 0) + Rz(bearing) *
 * Rx(-pitch) * (0, 0, D)`; dividing by `S` returns it to world units, which gives the expected value below.
 *
 * @param bearingDeg - Map bearing in degrees.
 * @param pitchDeg - Map pitch in degrees.
 * @returns The matrix and the expected camera position in world units.
 */
function buildCameraScene(
  bearingDeg: number,
  pitchDeg: number,
): { matrix: Mat4; expected: [number, number, number] } {
  const bearing = (bearingDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const S = CAMERA_TEST_WORLD_SIZE;
  const D = CAMERA_TEST_DISTANCE;
  const x = CAMERA_TEST_CENTRE_X * S;
  const y = CAMERA_TEST_CENTRE_Y * S;

  let matrix = perspectiveMatrix(0.6435, 1.5, 1, 10000);
  matrix = mat4Multiply(matrix, scaleMatrix(1, -1, 1));
  matrix = mat4Multiply(matrix, translateMatrix(0, 0, -D));
  matrix = mat4Multiply(matrix, rotateXMatrix(pitch));
  matrix = mat4Multiply(matrix, rotateZMatrix(-bearing));
  matrix = mat4Multiply(matrix, translateMatrix(-x, -y, 0));
  matrix = mat4Multiply(matrix, scaleMatrix(S, S, S));

  const expected: [number, number, number] = [
    CAMERA_TEST_CENTRE_X - (D * Math.sin(pitch) * Math.sin(bearing)) / S,
    CAMERA_TEST_CENTRE_Y + (D * Math.sin(pitch) * Math.cos(bearing)) / S,
    (D * Math.cos(pitch)) / S,
  ];
  return { matrix, expected };
}

describe("cameraPosition", () => {
  it.each([
    { bearing: 0, pitch: 0 },
    { bearing: 90, pitch: 0 },
    { bearing: 0, pitch: 60 },
    { bearing: 90, pitch: 60 },
    { bearing: 37, pitch: 45 },
  ])("recovers the analytic camera at bearing $bearing, pitch $pitch", ({ bearing, pitch }) => {
    const { matrix, expected } = buildCameraScene(bearing, pitch);
    const actual = cameraPosition(matrix);
    for (let i = 0; i < 3; i += 1) {
      const e = expected[i] ?? 0;
      const a = actual[i] ?? Number.NaN;
      expect(Math.abs(a - e)).toBeLessThanOrEqual(1e-6 * Math.max(Math.abs(e), 1e-12));
    }
  });

  it("maps the recovered camera to clip (0, 0, c, 0)", () => {
    const { matrix } = buildCameraScene(90, 60);
    const [cx, cy, cz] = cameraPosition(matrix);
    // The matrix takes world-unit points (it already contains the world-size scale), so the camera is applied as is.
    const point = [cx, cy, cz, 1];
    const clip = [0, 1, 2, 3].map((row) => {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) {
        sum += (matrix[k * 4 + row] ?? 0) * (point[k] ?? 0);
      }
      return sum;
    });
    const clipZ = Math.abs(clip[2] ?? 0);
    expect(clipZ).toBeGreaterThan(0);
    expect(Math.abs(clip[0] ?? 1) / clipZ).toBeLessThan(1e-6);
    expect(Math.abs(clip[1] ?? 1) / clipZ).toBeLessThan(1e-6);
    expect(Math.abs(clip[3] ?? 1) / clipZ).toBeLessThan(1e-6);
  });

  it("rotates the horizontal direction from the map centre to the camera as the bearing changes", () => {
    const directionAt = (bearing: number): [number, number] => {
      const [cx, cy] = cameraPosition(buildCameraScene(bearing, 60).matrix);
      const dx = (cx ?? 0) - CAMERA_TEST_CENTRE_X;
      const dy = (cy ?? 0) - CAMERA_TEST_CENTRE_Y;
      const length = Math.hypot(dx, dy);
      return [dx / length, dy / length];
    };

    // Bearing 0: the camera sits south of the centre (+y in world units). Bearing 90: it sits west (-x).
    const north = directionAt(0);
    const east = directionAt(90);
    expect(north[0]).toBeCloseTo(0, 6);
    expect(north[1]).toBeCloseTo(1, 6);
    expect(east[0]).toBeCloseTo(-1, 6);
    expect(east[1]).toBeCloseTo(0, 6);

    for (const bearing of [0, 30, 90, 135, 210]) {
      const radians = (bearing * Math.PI) / 180;
      const [dx, dy] = directionAt(bearing);
      expect(dx).toBeCloseTo(-Math.sin(radians), 6);
      expect(dy).toBeCloseTo(Math.cos(radians), 6);
    }
  });

  it("throws when the world-to-clip matrix is singular", () => {
    expect(() => cameraPosition(new Array<number>(16).fill(0))).toThrow("camera matrix is singular");
  });

  it("throws when the camera point is at infinity (w ~ 0)", () => {
    // Permutation matrix: M * e1 = e3, so inverse(M) * e3 = e1 and its w component is 0.
    const permutation = [0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1];
    expect(() => cameraPosition(permutation)).toThrow(/camera centre is at infinity/);
  });
});

describe("tileMayShowTrees", () => {
  // A 20 yard tree on a 800 px high canvas with a 34 degree field of view.
  const base = {
    maxSpanYards: 20,
    maxLodBias: 0,
    exaggeration: 1,
    viewportHeightPx: 800,
    fovRad: 0.6,
    thresholdPx: FOLIAGE_FAR_FADE_END_PX,
  };

  it("requests the pages of a near tile whose trees are well above the far fade end", () => {
    expect(tileMayShowTrees({ ...base, distanceYards: 200 })).toBe(true);
  });

  it("does not request the pages of a far tile whose trees project below the far fade end", () => {
    // About 0.9 px per tree at 30 000 yards, below the 2 px far fade end.
    expect(tileMayShowTrees({ ...base, distanceYards: 30000 })).toBe(false);
  });

  it("adds the LOD bias and the exaggeration, so a tile the shader would still draw is requested", () => {
    expect(tileMayShowTrees({ ...base, distanceYards: 30000, maxLodBias: 5 })).toBe(true);
    expect(tileMayShowTrees({ ...base, distanceYards: 30000, exaggeration: 4 })).toBe(true);
  });

  it("requests the pages when the camera parameters are not usable", () => {
    expect(tileMayShowTrees({ ...base, distanceYards: 30000, fovRad: Number.NaN })).toBe(true);
    expect(tileMayShowTrees({ ...base, distanceYards: 30000, fovRad: 0 })).toBe(true);
    expect(tileMayShowTrees({ ...base, distanceYards: 30000, viewportHeightPx: Number.NaN })).toBe(true);
  });

  it("treats a camera on the footprint as the nearest possible distance", () => {
    expect(tileMayShowTrees({ ...base, distanceYards: 0 })).toBe(true);
  });
});

describe("tileTreeReach", () => {
  it("takes the tallest span (species height times instance scale) and the largest LOD bias of a tile", () => {
    const species = new Map<number, FoliageSpeciesData>([
      [1, { heightYards: 30, halfExtentYards: 6 } as unknown as FoliageSpeciesData],
      [2, { extentYards: 10 } as unknown as FoliageSpeciesData],
    ]);
    const tile = {
      instances: [
        { species: 1, scale: 1, lodBias: 0 },
        { species: 1, scale: 2, lodBias: 1.5 },
        { species: 2, scale: 1, lodBias: 3 },
      ],
    } as unknown as FoliageTileData;
    expect(tileTreeReach(tile, species)).toEqual({ maxSpanYards: 60, maxLodBias: 3 });
  });

  it("uses the fallback box for a species the index does not know, and is zero for an empty tile", () => {
    const tile = { instances: [{ species: 9, scale: 1.5, lodBias: 0 }] } as unknown as FoliageTileData;
    expect(tileTreeReach(tile, new Map())).toEqual({ maxSpanYards: 12, maxLodBias: 0 });
    expect(tileTreeReach({ instances: [] } as unknown as FoliageTileData, new Map())).toEqual({
      maxSpanYards: 0,
      maxLodBias: 0,
    });
  });
});
