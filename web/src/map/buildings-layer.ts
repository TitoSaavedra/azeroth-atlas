import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import { log } from "../log";
import {
  BUILDINGS_MIN_ZOOM,
  buildingsIndexUrl,
  buildingsTileUrl,
  parseBuildingsIndex,
  parseWmbHeader,
  visibleBuildingTiles,
  WMB_VERTEX_STRIDE,
  type BuildingsIndexEntry,
  type ParsedWmb,
} from "./buildings-format";
import { lngLatToCell, WORLD_EXTENT_YARDS, type WorldDescriptor } from "./world-geometry";

/** Default maximum number of per-ADT building GPU buffers kept in the LRU cache. */
const DEFAULT_MAX_GPU_BUFFERS = 1024;

/** Maximum number of `.wmb` tile fetches allowed in flight concurrently. */
const MAX_CONCURRENT_FETCHES = 6;

const VERTEX_SOURCE = `#version 300 es
in vec3 a_pos;
in vec3 a_normal;
in vec3 a_color;

uniform mat4 u_matrix;
uniform float u_exaggeration;
uniform float u_worldExtentYards;

out vec3 v_normal;
out vec3 v_color;

void main() {
  vec4 worldPos = vec4(
    a_pos.x,
    a_pos.y,
    (a_pos.z * u_exaggeration) / u_worldExtentYards,
    1.0
  );
  gl_Position = u_matrix * worldPos;
  v_normal = a_normal;
  v_color = a_color;
}`;

const FRAGMENT_SOURCE = `#version 300 es
precision highp float;

in vec3 v_normal;
in vec3 v_color;

out vec4 fragColor;

// Directional sunlight from NW (315 deg azimuth in wow:world where +x = East, +y = South, +z = Up).
const vec3 SUN_DIR = normalize(vec3(-0.70710678, -0.70710678, 0.85));
const vec3 SUN_COLOR = vec3(0.58, 0.55, 0.48);
const vec3 SKY_AMBIENT = vec3(0.55, 0.53, 0.50);
const vec3 GROUND_AMBIENT = vec3(0.32, 0.34, 0.40);

void main() {
  float nLen = length(v_normal);
  vec3 n = nLen > 1e-4 ? v_normal / nLen : vec3(0.0, 0.0, 1.0);
  float ndotl = max(dot(n, SUN_DIR), 0.0);
  float hemi = clamp(n.z * 0.5 + 0.5, 0.0, 1.0);
  vec3 ambient = mix(GROUND_AMBIENT, SKY_AMBIENT, hemi);
  vec3 litColor = clamp(v_color * (ambient + SUN_COLOR * ndotl), 0.0, 1.0);
  fragColor = vec4(litColor, 1.0);
}`;

/**
 * Configuration options for {@link createBuildingsLayer}.
 */
export interface BuildingsLayerOptions {
  /** World descriptor providing `sizeAdt` and cache-busting `importedAtMs`. */
  readonly world: WorldDescriptor;
  /** Vertical exaggeration factor matching MapLibre terrain (`setTerrain`). Defaults to `1`. */
  readonly exaggeration?: number;
  /** Whether 2.5D terrain mode is initially active. Defaults to `false`. */
  readonly active?: boolean;
  /** Initial visibility of the buildings toggle. Defaults to `true`. */
  readonly visible?: boolean;
  /** Maximum cached GPU buffers before LRU eviction. Defaults to `1024`. */
  readonly maxGpuBuffers?: number;
}

/**
 * MapLibre custom 3D buildings layer and imperative controls exposed to `world-map.ts`.
 */
export interface BuildingsLayerHandle {
  /** MapLibre `CustomLayerInterface` (`renderingMode: "3d"`). */
  readonly layer: CustomLayerInterface;
  /**
   * Toggle building visibility from the UI without destroying cached GPU buffers.
   *
   * @param visible - True to render 3D buildings when terrain is active; false to hide them.
   */
  setVisible(visible: boolean): void;
  /**
   * Update the vertical exaggeration multiplier to stay flush with terrain elevation.
   *
   * @param exaggeration - Terrain vertical exaggeration factor.
   */
  setExaggeration(exaggeration: number): void;
  /**
   * Activate or pause 3D buildings rendering and streaming based on 2.5D terrain mode.
   *
   * @param active - True when 2.5D terrain is active; false in flat 2D mode.
   */
  setActive(active: boolean): void;
  /**
   * Abort pending fetches and delete all allocated WebGL resources. Safe to call more than once.
   */
  remove(): void;
}

interface BuildingsUniforms {
  readonly matrix: WebGLUniformLocation | null;
  readonly exaggeration: WebGLUniformLocation | null;
  readonly worldExtentYards: WebGLUniformLocation | null;
}

interface BuildingsAttribs {
  readonly pos: number;
  readonly normal: number;
  readonly color: number;
}

interface GpuTileMesh {
  readonly vao: WebGLVertexArrayObject;
  readonly vbo: WebGLBuffer;
  readonly vertexCount: number;
}

/**
 * Compile one GLSL shader stage for the 3D buildings program.
 *
 * @param gl - Active WebGL2 context.
 * @param type - `gl.VERTEX_SHADER` or `gl.FRAGMENT_SHADER`.
 * @param source - GLSL ES 3.00 source string.
 * @returns Compiled shader handle.
 * @throws Error when shader creation or compilation fails.
 */
function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) {
    throw new Error("could not create buildings shader");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? "no log";
    gl.deleteShader(shader);
    throw new Error(`buildings shader failed to compile: ${info}`);
  }
  return shader;
}

/**
 * Compile and link the WebGL2 3D buildings shader program.
 *
 * @param gl - Active WebGL2 context.
 * @returns Linked `WebGLProgram`.
 * @throws Error when compilation or linking fails.
 */
function linkBuildingsProgram(gl: WebGL2RenderingContext): WebGLProgram {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
  const program = gl.createProgram();
  if (program === null) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    throw new Error("could not create buildings program");
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) ?? "no log";
    gl.deleteProgram(program);
    throw new Error(`buildings program failed to link: ${info}`);
  }
  return program;
}

/**
 * Delete a cached tile's VAO and VBO from the WebGL2 context.
 *
 * @param gl - Active WebGL2 context.
 * @param mesh - Cached GPU mesh entry to release.
 */
function deleteGpuMesh(gl: WebGL2RenderingContext, mesh: GpuTileMesh): void {
  gl.deleteVertexArray(mesh.vao);
  gl.deleteBuffer(mesh.vbo);
}

/**
 * Pick the least-recently-used key from `cache`, preferring keys not in `protectedKeys` so currently visible tiles
 * are never evicted mid-frame when capacity is tight.
 *
 * @param cache - Insertion-ordered LRU map of cached GPU tile meshes.
 * @param protectedKeys - Keys currently visible in the frame.
 * @returns The key to evict, or `undefined` if `cache` is empty.
 */
function pickEvictionKey(cache: Map<string, GpuTileMesh>, protectedKeys: ReadonlySet<string>): string | undefined {
  let fallback: string | undefined;
  for (const key of cache.keys()) {
    fallback ??= key;
    if (!protectedKeys.has(key)) {
      return key;
    }
  }
  return fallback;
}

/**
 * Create a native WebGL2 3D custom layer that lazily streams `.wmb` low-poly building tiles in 2.5D mode and renders
 * them directly into MapLibre's terrain depth buffer.
 *
 * @param options - World metadata, initial visibility/active state, exaggeration, and GPU cache budget.
 * @returns Layer handle with MapLibre `CustomLayerInterface` and imperative controls.
 */
export function createBuildingsLayer(options: BuildingsLayerOptions): BuildingsLayerHandle {
  const maxGpuBuffers = Math.max(1, options.maxGpuBuffers ?? DEFAULT_MAX_GPU_BUFFERS);
  let active = options.active ?? false;
  let visible = options.visible ?? true;
  let exaggeration = options.exaggeration ?? 1;
  let removed = false;

  let mapRef: MapLibreMap | null = null;
  let glRef: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let uniforms: BuildingsUniforms | null = null;
  let attribs: BuildingsAttribs | null = null;

  let indexFetchStarted = false;
  let indexTiles: readonly BuildingsIndexEntry[] | null = null;

  const gpuCache = new Map<string, GpuTileMesh>();
  const pendingUploads = new Map<string, ParsedWmb>();
  const inFlight = new Set<string>();
  const failedTiles = new Set<string>();
  const abortController = new AbortController();

  function requestRepaint(): void {
    if (!removed) {
      mapRef?.triggerRepaint();
    }
  }

  function releaseGlResources(gl: WebGL2RenderingContext | null): void {
    if (gl !== null) {
      for (const mesh of gpuCache.values()) {
        deleteGpuMesh(gl, mesh);
      }
      if (program !== null) {
        gl.deleteProgram(program);
      }
    }
    gpuCache.clear();
    pendingUploads.clear();
    inFlight.clear();
    program = null;
    uniforms = null;
    attribs = null;
  }

  async function loadIndexOnce(): Promise<void> {
    if (indexFetchStarted || removed) {
      return;
    }
    indexFetchStarted = true;
    const url = buildingsIndexUrl(options.world);
    try {
      const response = await fetch(url, { signal: abortController.signal });
      if (removed) {
        return;
      }
      if (response.status === 404) {
        log.info("buildings index not found; 3D buildings disabled", { url, status: 404 });
        indexTiles = [];
        return;
      }
      if (!response.ok) {
        log.warn("buildings index request failed; 3D buildings disabled", { url, status: response.status });
        indexTiles = [];
        return;
      }
      const raw: unknown = await response.json();
      if (removed) {
        return;
      }
      const parsed = parseBuildingsIndex(raw);
      indexTiles = parsed.tiles;
      if (parsed.tiles.length === 0) {
        log.info("buildings index is empty; 3D buildings disabled", { url });
        return;
      }
      log.info("buildings index loaded", { url, tiles: parsed.tiles.length });
      if (active && visible) {
        requestRepaint();
      }
    } catch (err: unknown) {
      if (abortController.signal.aborted || removed) {
        return;
      }
      log.warn("buildings index load failed; 3D buildings disabled", { url, err });
      indexTiles = [];
    }
  }

  async function fetchTile(entry: BuildingsIndexEntry): Promise<void> {
    const key = entry.file;
    if (inFlight.has(key) || failedTiles.has(key) || removed) {
      return;
    }
    inFlight.add(key);
    const url = buildingsTileUrl(options.world, entry.file);
    try {
      const response = await fetch(url, { signal: abortController.signal });
      if (removed) {
        return;
      }
      if (!response.ok) {
        log.warn("building tile fetch failed", { url, status: response.status, wx: entry.wx, wy: entry.wy });
        failedTiles.add(key);
        return;
      }
      const buffer = await response.arrayBuffer();
      if (removed) {
        return;
      }
      const parsed = parseWmbHeader(buffer);
      pendingUploads.set(key, parsed);
      requestRepaint();
    } catch (err: unknown) {
      if (abortController.signal.aborted || removed) {
        return;
      }
      log.warn("building tile decode failed", { url, wx: entry.wx, wy: entry.wy, err });
      failedTiles.add(key);
    } finally {
      inFlight.delete(key);
    }
  }

  function uploadPendingTile(
    gl: WebGL2RenderingContext,
    key: string,
    parsed: ParsedWmb,
    protectedKeys: ReadonlySet<string>,
  ): GpuTileMesh | null {
    if (parsed.vertexCount === 0 || attribs === null) {
      return null;
    }
    while (gpuCache.size >= maxGpuBuffers) {
      const evictKey = pickEvictionKey(gpuCache, protectedKeys);
      if (evictKey === undefined) {
        break;
      }
      const evicted = gpuCache.get(evictKey);
      gpuCache.delete(evictKey);
      if (evicted !== undefined) {
        deleteGpuMesh(gl, evicted);
      }
    }

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (vao === null || vbo === null) {
      if (vao !== null) {
        gl.deleteVertexArray(vao);
      }
      if (vbo !== null) {
        gl.deleteBuffer(vbo);
      }
      log.warn("could not allocate GPU buffers for building tile", { key });
      return null;
    }

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, parsed.vertexData, gl.STATIC_DRAW);

    if (attribs.pos >= 0) {
      gl.enableVertexAttribArray(attribs.pos);
      gl.vertexAttribPointer(attribs.pos, 3, gl.FLOAT, false, WMB_VERTEX_STRIDE, 0);
    }
    if (attribs.normal >= 0) {
      gl.enableVertexAttribArray(attribs.normal);
      gl.vertexAttribPointer(attribs.normal, 3, gl.BYTE, true, WMB_VERTEX_STRIDE, 12);
    }
    if (attribs.color >= 0) {
      gl.enableVertexAttribArray(attribs.color);
      gl.vertexAttribPointer(attribs.color, 3, gl.UNSIGNED_BYTE, true, WMB_VERTEX_STRIDE, 16);
    }

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    const mesh: GpuTileMesh = { vao, vbo, vertexCount: parsed.vertexCount };
    gpuCache.set(key, mesh);
    return mesh;
  }

  const layer: CustomLayerInterface = {
    id: "buildings",
    type: "custom",
    renderingMode: "3d",

    /**
     * Compile the WebGL2 shader program, look up attribute/uniform locations, and trigger the one-time
     * `/tiles/3d/index.json` fetch.
     *
     * @param map - MapLibre map instance.
     * @param gl - Active WebGL2 rendering context.
     * @throws Error when the WebGL2 shaders fail to compile or link.
     */
    onAdd(map, gl) {
      removed = false;
      mapRef = map;
      glRef = gl as WebGL2RenderingContext;
      program = linkBuildingsProgram(glRef);
      uniforms = {
        matrix: glRef.getUniformLocation(program, "u_matrix"),
        exaggeration: glRef.getUniformLocation(program, "u_exaggeration"),
        worldExtentYards: glRef.getUniformLocation(program, "u_worldExtentYards"),
      };
      attribs = {
        pos: glRef.getAttribLocation(program, "a_pos"),
        normal: glRef.getAttribLocation(program, "a_normal"),
        color: glRef.getAttribLocation(program, "a_color"),
      };
      void loadIndexOnce();
    },

    /**
     * Stream visible `.wmb` tiles at `zoom >= BUILDINGS_MIN_ZOOM` when 2.5D terrain and buildings are active, upload
     * completed meshes into the bounded LRU GPU buffer cache, and draw them into the shared terrain depth buffer.
     *
     * @param gl - Active WebGL2 rendering context.
     * @param args - MapLibre custom render inputs containing `defaultProjectionData.mainMatrix`.
     */
    render(gl, args: CustomRenderMethodInput) {
      if (
        removed ||
        !active ||
        !visible ||
        program === null ||
        uniforms === null ||
        attribs === null ||
        mapRef === null ||
        indexTiles === null ||
        indexTiles.length === 0
      ) {
        return;
      }

      if (mapRef.getZoom() < BUILDINGS_MIN_ZOOM) {
        return;
      }

      const bounds = mapRef.getBounds();
      const [wx1, wy1] = lngLatToCell(bounds.getWest(), bounds.getNorth(), options.world.sizeAdt);
      const [wx2, wy2] = lngLatToCell(bounds.getEast(), bounds.getSouth(), options.world.sizeAdt);
      const visibleTiles = visibleBuildingTiles(
        indexTiles,
        Math.min(wx1, wx2),
        Math.min(wy1, wy2),
        Math.max(wx1, wx2),
        Math.max(wy1, wy2),
      );
      if (visibleTiles.length === 0) {
        return;
      }

      const visibleKeys = new Set<string>(visibleTiles.map((tile) => tile.file));
      const drawList: GpuTileMesh[] = [];

      for (const tile of visibleTiles) {
        const key = tile.file;
        const cached = gpuCache.get(key);
        if (cached !== undefined) {
          // Refresh insertion order for LRU tracking.
          gpuCache.delete(key);
          gpuCache.set(key, cached);
          drawList.push(cached);
          continue;
        }

        const pending = pendingUploads.get(key);
        if (pending !== undefined) {
          pendingUploads.delete(key);
          const uploaded = uploadPendingTile(gl, key, pending, visibleKeys);
          if (uploaded !== null) {
            drawList.push(uploaded);
          }
          continue;
        }

        if (!inFlight.has(key) && !failedTiles.has(key) && inFlight.size < MAX_CONCURRENT_FETCHES) {
          void fetchTile(tile);
        }
      }

      if (drawList.length === 0) {
        return;
      }

      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
      // WMO placements can carry mirrored transforms or varied exterior winding; keep double-sided faces visible.
      gl.disable(gl.CULL_FACE);

      gl.useProgram(program);
      gl.uniformMatrix4fv(uniforms.matrix, false, args.defaultProjectionData.mainMatrix);
      gl.uniform1f(uniforms.exaggeration, exaggeration);
      gl.uniform1f(uniforms.worldExtentYards, WORLD_EXTENT_YARDS);

      for (const mesh of drawList) {
        gl.bindVertexArray(mesh.vao);
        gl.drawArrays(gl.TRIANGLES, 0, mesh.vertexCount);
      }

      gl.bindVertexArray(null);
      gl.useProgram(null);
    },

    /**
     * Abort any active network requests and delete all GPU buffers, VAOs, and the shader program on layer removal.
     *
     * @param _map - MapLibre map instance (unused).
     * @param gl - Active WebGL2 rendering context.
     */
    onRemove(_map, gl) {
      removed = true;
      abortController.abort();
      releaseGlResources(gl as WebGL2RenderingContext);
      glRef = null;
      mapRef = null;
    },
  };

  return {
    layer,
    /**
     * Toggle building visibility from the UI without destroying cached GPU buffers.
     *
     * @param next - True to render 3D buildings when terrain is active; false to hide them.
     */
    setVisible(next: boolean): void {
      if (visible === next) {
        return;
      }
      visible = next;
      requestRepaint();
    },
    /**
     * Update the vertical exaggeration multiplier to stay flush with terrain elevation.
     *
     * @param next - Terrain vertical exaggeration factor.
     */
    setExaggeration(next: number): void {
      if (!Number.isFinite(next) || exaggeration === next) {
        return;
      }
      exaggeration = next;
      requestRepaint();
    },
    /**
     * Activate or pause 3D buildings rendering and streaming based on 2.5D terrain mode.
     *
     * @param next - True when 2.5D terrain is active; false in flat 2D mode.
     */
    setActive(next: boolean): void {
      if (active === next) {
        return;
      }
      active = next;
      requestRepaint();
    },
    /**
     * Abort pending fetches and delete all allocated WebGL resources. Safe to call more than once.
     */
    remove(): void {
      if (removed) {
        return;
      }
      removed = true;
      abortController.abort();
      releaseGlResources(glRef);
      glRef = null;
      mapRef = null;
    },
  };
}
