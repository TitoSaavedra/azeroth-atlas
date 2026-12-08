import { createGpuUploadBudget } from "../src/map/gpu-upload-budget";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Map as MapLibreMap } from "maplibre-gl";
import {
  WMB_BATCH_BYTES,
  WMB_BATCH_FLAG_FOLIAGE,
  WMB_HEADER_BYTES,
  WMB_MAGIC,
  WMB_TEXTURE_FDID_MASK,
  WMB_VERTEX_STRIDE,
  WMB_VERSION,
} from "../src/map/buildings-format";
import { createBuildingsLayer, type BuildingsLoadProgress } from "../src/map/buildings-layer";
import { cellEdgeToLat, cellEdgeToLng, type WorldDescriptor } from "../src/map/world-geometry";

function makeWmbBuffer(
  vertexCount = 3,
  batches: ReadonlyArray<{ textureFdid: number; isFoliage?: boolean; firstVertex: number; vertexCount: number }> =
    vertexCount > 0 ? [{ textureFdid: 0, firstVertex: 0, vertexCount }] : [],
): ArrayBuffer {
  const batchTableBytes = batches.length * WMB_BATCH_BYTES;
  const vertexOffset = WMB_HEADER_BYTES + batchTableBytes;
  const buffer = new ArrayBuffer(vertexOffset + vertexCount * WMB_VERTEX_STRIDE);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < 4; i += 1) {
    bytes[i] = WMB_MAGIC.charCodeAt(i) & 0xff;
  }
  const view = new DataView(buffer);
  view.setUint32(4, WMB_VERSION, true);
  view.setUint32(8, vertexCount, true);
  view.setUint32(12, batches.length, true);
  for (const [i, batch] of batches.entries()) {
    const offset = WMB_HEADER_BYTES + i * WMB_BATCH_BYTES;
    const rawTextureFdid = batch.isFoliage
      ? ((batch.textureFdid & WMB_TEXTURE_FDID_MASK) | WMB_BATCH_FLAG_FOLIAGE) >>> 0
      : batch.textureFdid >>> 0;
    view.setUint32(offset, rawTextureFdid, true);
    view.setUint32(offset + 4, batch.firstVertex, true);
    view.setUint32(offset + 8, batch.vertexCount, true);
  }
  return buffer;
}

interface MockGlStats {
  createdBuffers: number;
  deletedBuffers: number;
  createdVaos: number;
  deletedVaos: number;
  drawCalls: number;
}

function createMockGl(): { gl: WebGL2RenderingContext; stats: MockGlStats } {
  const stats: MockGlStats = {
    createdBuffers: 0,
    deletedBuffers: 0,
    createdVaos: 0,
    deletedVaos: 0,
    drawCalls: 0,
  };
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    BYTE: 0x1400,
    UNSIGNED_BYTE: 0x1401,
    DEPTH_TEST: 0x0b71,
    LEQUAL: 0x0203,
    BLEND: 0x0be2,
    CULL_FACE: 0x0b44,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TRIANGLES: 0x0004,
    createShader: () => ({}),
    shaderSource: () => undefined,
    compileShader: () => undefined,
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: () => undefined,
    createProgram: () => ({}),
    attachShader: () => undefined,
    linkProgram: () => undefined,
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: () => undefined,
    getUniformLocation: (_prog: unknown, name: string) => ({ name }),
    getAttribLocation: (_prog: unknown, name: string) =>
      name === "a_pos" ? 0 : name === "a_uv" ? 1 : name === "a_normal" ? 2 : 3,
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
    bindVertexArray: () => undefined,
    bindBuffer: () => undefined,
    bufferData: () => undefined,
    enableVertexAttribArray: () => undefined,
    vertexAttribPointer: () => undefined,
    enable: () => undefined,
    disable: () => undefined,
    depthFunc: () => undefined,
    depthMask: () => undefined,
    useProgram: () => undefined,
    uniformMatrix4fv: () => undefined,
    uniform1f: () => undefined,
    uniform1i: () => undefined,
    activeTexture: () => undefined,
    bindTexture: () => undefined,
    drawArrays: () => {
      stats.drawCalls += 1;
    },
    deleteTexture: () => undefined,
  } as unknown as WebGL2RenderingContext;
  return { gl, stats };
}

function createMockMap(centerCell: [number, number], sizeAdt = 128): MapLibreMap {
  const centerLng = cellEdgeToLng(centerCell[0], sizeAdt);
  const centerLat = cellEdgeToLat(centerCell[1], sizeAdt);
  return {
    getZoom: () => 8,
    getCenter: () => ({ lng: centerLng, lat: centerLat }),
    getBounds: () => ({
      getWest: () => cellEdgeToLng(0, sizeAdt),
      getEast: () => cellEdgeToLng(sizeAdt, sizeAdt),
      getNorth: () => cellEdgeToLat(0, sizeAdt),
      getSouth: () => cellEdgeToLat(sizeAdt, sizeAdt),
    }),
    triggerRepaint: () => undefined,
  } as unknown as MapLibreMap;
}

const WORLD: WorldDescriptor = {
  sizeAdt: 128,
  minZoom: 0,
  maxZoom: 8,
  tileSize: 256,
  importedAtMs: 1764840000000,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createBuildingsLayer preloading", () => {
  it("preloads all tiles nearest-first with concurrency 8, emits progress, renders all without eviction, and cleans up", async () => {
    const tiles = Array.from({ length: 130 }, (_, idx) => ({
      wx: idx % 16,
      wy: Math.floor(idx / 16),
      file: `${idx % 16}_${Math.floor(idx / 16)}.wmb`,
      triangles: 1,
      bytes: 112,
    }));
    const wmbBytes = makeWmbBuffer(3);
    const fetchedTiles: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/tiles/3d/index.json")) {
          return new Response(JSON.stringify({ version: 1, tiles }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        fetchedTiles.push(url.split("?")[0]?.replace("/tiles/3d/", "") ?? url);
        await Promise.resolve();
        inFlight -= 1;
        return new Response(wmbBytes.slice(0), { status: 200 });
      }),
    );

    const progressEvents: BuildingsLoadProgress[] = [];
    const { gl, stats } = createMockGl();
    const map = createMockMap([8.5, 4.5], WORLD.sizeAdt);
    const handle = createBuildingsLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      active: true,
      visible: true,
      onLoadProgress: (p) => progressEvents.push(p),
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      expect(progressEvents.some((p) => p.done)).toBe(true);
    });

    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never;
    handle.layer.render?.(gl, renderArgs);
    await vi.waitFor(() => {
      expect(fetchedTiles.length).toBeGreaterThan(0);
      expect(progressEvents.at(-1)?.done).toBe(true);
    });

    expect(fetchedTiles.length).toBeLessThan(130);
    expect(fetchedTiles).toContain("8_4.wmb");
    expect(maxInFlight).toBeLessThanOrEqual(8);

    await vi.waitFor(
      () => {
        handle.layer.render?.(gl, renderArgs);
        expect(stats.createdBuffers).toBe(fetchedTiles.length);
      },
      { timeout: 5000 },
    );
    expect(stats.deletedBuffers).toBe(0);
    stats.drawCalls = 0;
    handle.layer.render(gl, {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never);
    expect(stats.drawCalls).toBe(fetchedTiles.length);

    handle.remove();
    expect(stats.deletedBuffers).toBe(fetchedTiles.length);
    expect(stats.deletedVaos).toBe(fetchedTiles.length);
  });

  it("emits done: true immediately when index.json returns 404", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));

    const progressEvents: BuildingsLoadProgress[] = [];
    const { gl } = createMockGl();
    const map = createMockMap([64, 64], WORLD.sizeAdt);
    const handle = createBuildingsLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      onLoadProgress: (p) => progressEvents.push(p),
    });

    handle.layer.onAdd?.(map, gl);
    await vi.waitFor(() => {
      expect(progressEvents).toHaveLength(1);
    });

    expect(progressEvents[0]).toEqual({
      loaded: 0,
      total: 0,
      bytesLoaded: 0,
      done: true,
    });
    handle.remove();
  });

  it("skips foliage batches and avoids fetching their textures when treesVisible is false, then renders them once enabled", async () => {
    const tiles = [{ wx: 8, wy: 4, file: "8_4.wmb", triangles: 2, bytes: 208 }];
    const wmbBytes = makeWmbBuffer(6, [
      { textureFdid: 0, isFoliage: false, firstVertex: 0, vertexCount: 3 },
      { textureFdid: 777001, isFoliage: true, firstVertex: 3, vertexCount: 3 },
    ]);
    const fetchedUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/tiles/3d/index.json")) {
          return new Response(JSON.stringify({ version: 1, tiles }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/tiles/3d/tex/")) {
          return new Response(null, { status: 404 });
        }
        return new Response(wmbBytes.slice(0), { status: 200 });
      }),
    );

    const { gl, stats } = createMockGl();
    const map = createMockMap([8.5, 4.5], WORLD.sizeAdt);
    const handle = createBuildingsLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      active: true,
      visible: true,
      treesVisible: false,
    });

    handle.layer.onAdd?.(map, gl);
    const renderArgsForLoad = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never;
    await vi.waitFor(() => {
      handle.layer.render?.(gl, renderArgsForLoad);
      expect(stats.createdBuffers).toBe(1);
    });

    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never;

    stats.drawCalls = 0;
    handle.layer.render(gl, renderArgs);
    expect(stats.drawCalls).toBe(1);
    expect(fetchedUrls.some((url) => url.includes("/tiles/3d/tex/777001.webp"))).toBe(false);

    handle.setTreesVisible(true);
    handle.layer.render(gl, renderArgs);
    expect(stats.drawCalls).toBe(3);
    await vi.waitFor(() => {
      expect(fetchedUrls.some((url) => url.includes("/tiles/3d/tex/777001.webp"))).toBe(true);
    });

    handle.remove();
  });

  it("flat shading skips texture fetches while still drawing every batch, then resumes them on demand", async () => {
    const tiles = [{ wx: 8, wy: 4, file: "8_4.wmb", triangles: 1, bytes: 208 }];
    const wmbBytes = makeWmbBuffer(3, [{ textureFdid: 777002, firstVertex: 0, vertexCount: 3 }]);
    const fetchedUrls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url.includes("/tiles/3d/index.json")) {
          return new Response(JSON.stringify({ version: 1, tiles }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/tiles/3d/tex/")) {
          return new Response(null, { status: 404 });
        }
        return new Response(wmbBytes.slice(0), { status: 200 });
      }),
    );

    const { gl, stats } = createMockGl();
    const map = createMockMap([8.5, 4.5], WORLD.sizeAdt);
    const handle = createBuildingsLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      active: true,
      visible: true,
      flatShading: true,
    });

    handle.layer.onAdd?.(map, gl);
    const renderArgsForLoad = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never;
    await vi.waitFor(() => {
      handle.layer.render?.(gl, renderArgsForLoad);
      expect(stats.createdBuffers).toBe(1);
    });

    const renderArgs = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never;

    stats.drawCalls = 0;
    handle.layer.render(gl, renderArgs);
    expect(stats.drawCalls).toBe(1);
    expect(fetchedUrls.some((url) => url.includes("/tiles/3d/tex/777002.webp"))).toBe(false);

    handle.setFlatShading(false);
    handle.layer.render(gl, renderArgs);
    expect(stats.drawCalls).toBe(2);
    await vi.waitFor(() => {
      expect(fetchedUrls.some((url) => url.includes("/tiles/3d/tex/777002.webp"))).toBe(true);
    });

    handle.remove();
  });

  it("caps concurrent building texture fetches to 4", async () => {
    const tiles = [{ wx: 8, wy: 4, file: "8_4.wmb", triangles: 10, bytes: 208 }];
    const batches = Array.from({ length: 10 }, (_, idx) => ({
      textureFdid: 880000 + idx,
      firstVertex: idx * 3,
      vertexCount: 3,
    }));
    const wmbBytes = makeWmbBuffer(30, batches);
    let texInFlight = 0;
    let maxTexInFlight = 0;
    let texRequests = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/tiles/3d/index.json")) {
          return new Response(JSON.stringify({ version: 1, tiles }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/tiles/3d/tex/")) {
          texRequests += 1;
          texInFlight += 1;
          maxTexInFlight = Math.max(maxTexInFlight, texInFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          texInFlight -= 1;
          return new Response(null, { status: 404 });
        }
        return new Response(wmbBytes.slice(0), { status: 200 });
      }),
    );

    const { gl, stats } = createMockGl();
    const map = createMockMap([8.5, 4.5], WORLD.sizeAdt);
    const handle = createBuildingsLayer({
      gpuUploadBudget: createGpuUploadBudget(),
      world: WORLD,
      active: true,
      visible: true,
    });

    handle.layer.onAdd?.(map, gl);
    const renderArgsForLoad = {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never;
    await vi.waitFor(() => {
      handle.layer.render?.(gl, renderArgsForLoad);
      expect(stats.createdBuffers).toBe(1);
    });

    handle.layer.render(gl, {
      shaderData: { vertexShaderPrelude: "", define: "" },
      defaultProjectionData: { mainMatrix: new Float32Array(16) as never } as never,
    } as never);

    await vi.waitFor(() => {
      expect(texRequests).toBe(10);
    });
    expect(maxTexInFlight).toBeLessThanOrEqual(4);
    expect(maxTexInFlight).toBeGreaterThan(1);

    handle.remove();
  });
});
