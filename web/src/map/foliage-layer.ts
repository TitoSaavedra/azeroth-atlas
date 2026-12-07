/**
 * MapLibre custom layer that draws the baked octahedral foliage impostors.
 *
 * One `.wti` tile becomes a set of instanced billboards, grouped by atlas page. Every instance stores its position
 * relative to the tile centre (yards), yaw, scale and species framing, so the shader can pick one octahedral view,
 * blend the three nearest views, apply parallax from the baked depth channel and write a correct `gl_FragDepth`.
 *
 * The atlas pages are UASTC KTX2 `TEXTURE_2D_ARRAY`s transcoded to BC7/ASTC with the Basis Universal wasm module.
 */

import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import { log } from "../log";
import { createBlueNoiseTexture } from "./blue-noise";
import {
  foliageIndexUrl,
  foliagePageUrl,
  foliageTileUrl,
  parseFoliageIndex,
  parseWtiTile,
  type FoliageIndexData,
  type FoliagePageData,
  type FoliageSpeciesData,
  type FoliageTileData,
} from "./foliage-format";
import {
  detectKtx2Target,
  loadBasisTranscoder,
  transcodeKtx2Array,
  uploadKtx2Array,
  type BasisModule,
  type Ktx2Target,
} from "./ktx2";
import { lngLatToCell, WORLD_EXTENT_YARDS, type WorldDescriptor } from "./world-geometry";

/** Minimum zoom at which foliage is drawn (trees are invisible on continent views). */
const FOLIAGE_MIN_ZOOM = 8;

/** Pixel height below which impostors are completely collapsed and discarded. */
export const FOLIAGE_FAR_FADE_END_PX = 2.0;

/** Pixel height at which far impostors reach full opacity before fading out. */
export const FOLIAGE_FAR_FADE_START_PX = 6.0;

/** Total pixel-height hysteresis band applied across zoom direction reversals. */
export const FOLIAGE_LOD_HYSTERESIS_PX = 1.0;

/** Pixel height threshold at which near 3D meshes enter (reserved for Milestone 4). */
export const FOLIAGE_NEAR_MESH_ENTER_PX = 64.0;

/** Pixel height threshold at which near 3D meshes exit back to impostors (reserved for Milestone 4). */
export const FOLIAGE_NEAR_MESH_EXIT_PX = 56.0;

/** Minimum zoom delta required before updating the LOD hysteresis direction. */
const LOD_ZOOM_DEADZONE = 0.01;

/** Maximum number of `.wti` and page fetches kept in flight. */
const FETCH_CONCURRENCY = 6;

/** Alpha cutoff used by the bake. */
const ALPHA_CLAMP = 0.5;

/** Parallax strength applied to the baked depth channel. */
const PARALLAX = 1.0;

/** Floats per instance: rtc(3), yaw, scale, halfExtent, centerZ, layerBase, views, seed, height, lodBias. */
const INSTANCE_FLOATS = 12;

/** Bytes per instance. */
const INSTANCE_STRIDE = INSTANCE_FLOATS * 4;

/** Hysteresis state tracking zoom direction to prevent LOD flickering near thresholds. */
export interface LodHysteresisState {
  readonly lastZoom: number | null;
  readonly direction: -1 | 0 | 1;
  readonly offsetPx: number;
}

/**
 * Update the LOD hysteresis state from the current camera zoom.
 *
 * Uses a {@link LOD_ZOOM_DEADZONE} zoom-delta deadzone so tiny camera jitter does not flip the bias direction.
 *
 * @param prev - Previous hysteresis state.
 * @param zoom - Current MapLibre zoom level.
 * @returns Updated hysteresis state with direction and pixel offset.
 */
export function updateLodHysteresisState(prev: LodHysteresisState, zoom: number): LodHysteresisState {
  if (prev.lastZoom === null) {
    return { lastZoom: zoom, direction: 0, offsetPx: 0 };
  }
  const delta = zoom - prev.lastZoom;
  if (Math.abs(delta) < LOD_ZOOM_DEADZONE) {
    return prev;
  }
  if (delta > 0) {
    return { lastZoom: zoom, direction: 1, offsetPx: -FOLIAGE_LOD_HYSTERESIS_PX * 0.5 };
  }
  return { lastZoom: zoom, direction: -1, offsetPx: FOLIAGE_LOD_HYSTERESIS_PX * 0.5 };
}

const VERTEX_SOURCE = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec3 a_rtc;
layout(location = 2) in float a_yaw;
layout(location = 3) in float a_scale;
layout(location = 4) in float a_half;
layout(location = 5) in float a_centerZ;
layout(location = 6) in float a_layerBase;
layout(location = 7) in float a_views;
layout(location = 8) in float a_seed;
layout(location = 9) in float a_height;
layout(location = 10) in float a_lodBias;

uniform mat4 u_matrix;
uniform vec3 u_tileCenter;
uniform vec3 u_camera;
uniform float u_extentYards;
uniform float u_exaggeration;
uniform vec2 u_viewport;
uniform vec2 u_lodRange;
uniform float u_lodHysteresis;

out vec2 v_uv;
out vec2 v_cell;
out vec2 v_frac;
out vec3 v_center;
out vec3 v_right;
out vec3 v_up;
out vec3 v_forward;
out float v_half;
out float v_scale;
out float v_layerBase;
out float v_views;
out float v_seed;
out float v_yaw;
out float v_lodFade;

vec2 octUV(vec3 d) {
  d.z = max(d.z, 0.001);
  d = normalize(d);
  vec3 o = d / (abs(d.x) + abs(d.y) + d.z);
  return vec2(0.5 * (o.x + o.y + 1.0), 0.5 * (o.y - o.x + 1.0));
}

void cardBasis(vec3 f, out vec3 r, out vec3 u) {
  r = cross(vec3(0.0, 0.0, 1.0), f);
  if (length(r) < 1e-5) {
    r = vec3(1.0, 0.0, 0.0);
  }
  r = normalize(r);
  u = normalize(cross(f, r));
}

void main() {
  vec3 base = vec3(u_tileCenter.xy + a_rtc.xy, a_rtc.z);
  vec3 topYards = base + vec3(0.0, 0.0, a_height * a_scale);
  vec4 clipBase = u_matrix * vec4(base.xy / u_extentYards, base.z * u_exaggeration / u_extentYards, 1.0);
  vec4 clipTop = u_matrix * vec4(topYards.xy / u_extentYards, topYards.z * u_exaggeration / u_extentYards, 1.0);
  float pixelHeight = (clipBase.w <= 0.0 || clipTop.w <= 0.0)
    ? (u_lodRange.y + 1.0)
    : abs(clipTop.y / clipTop.w - clipBase.y / clipBase.w) * 0.5 * u_viewport.y;
  float effectivePx = pixelHeight + a_lodBias - u_lodHysteresis;
  if (effectivePx <= u_lodRange.x) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_lodFade = 0.0;
    return;
  }
  v_lodFade = clamp((effectivePx - u_lodRange.x) / max(u_lodRange.y - u_lodRange.x, 0.001), 0.0, 1.0);

  vec3 cameraDir = normalize(u_camera - base);

  float c = cos(a_yaw);
  float s = sin(a_yaw);
  // World -> model: a tree rotated by yaw sees the camera from the inverse direction.
  vec3 dirModel = vec3(cameraDir.x * c + cameraDir.y * s, -cameraDir.x * s + cameraDir.y * c, cameraDir.z);
  vec3 rightModel;
  vec3 upModel;
  cardBasis(dirModel, rightModel, upModel);
  // Model -> world.
  v_right = vec3(rightModel.x * c - rightModel.y * s, rightModel.x * s + rightModel.y * c, rightModel.z);
  v_up = vec3(upModel.x * c - upModel.y * s, upModel.x * s + upModel.y * c, upModel.z);
  v_forward = cameraDir;

  vec2 g = clamp(octUV(dirModel), 0.0, 1.0) * (a_views - 1.0);
  v_cell = min(floor(g), vec2(a_views - 2.0));
  v_frac = clamp(g - v_cell, 0.0, 1.0);

  v_center = base + vec3(0.0, 0.0, a_centerZ * a_scale);
  vec3 worldYards = v_center
    + v_right * (a_corner.x * 2.0 * a_half * a_scale)
    + v_up * (a_corner.y * 2.0 * a_half * a_scale);

  v_uv = a_corner + 0.5;
  v_half = a_half;
  v_scale = a_scale;
  v_layerBase = a_layerBase;
  v_views = a_views;
  v_seed = a_seed;
  v_yaw = a_yaw;

  vec3 world = vec3(
    worldYards.xy / u_extentYards,
    worldYards.z * u_exaggeration / u_extentYards
  );
  gl_Position = u_matrix * vec4(world, 1.0);
}`;

const FRAGMENT_SOURCE = `#version 300 es
precision highp float;
precision highp sampler2DArray;

in vec2 v_uv;
in vec2 v_cell;
in vec2 v_frac;
in vec3 v_center;
in vec3 v_right;
in vec3 v_up;
in vec3 v_forward;
in float v_half;
in float v_scale;
in float v_layerBase;
in float v_views;
in float v_seed;
in float v_yaw;
in float v_lodFade;

uniform sampler2DArray u_albedo;
uniform sampler2DArray u_surface;
uniform sampler2D u_blueNoise;
uniform mat4 u_matrix;
uniform float u_extentYards;
uniform float u_exaggeration;
uniform float u_alphaClamp;
uniform float u_parallax;

out vec4 fragColor;

const vec3 SUN_DIR = normalize(vec3(-0.70710678, -0.70710678, 0.85));
const vec3 SUN_COLOR = vec3(0.58, 0.55, 0.48);
const vec3 SKY_AMBIENT = vec3(0.55, 0.53, 0.50);
const vec3 GROUND_AMBIENT = vec3(0.32, 0.34, 0.40);

vec2 octUV(vec3 d) {
  d.z = max(d.z, 0.001);
  d = normalize(d);
  vec3 o = d / (abs(d.x) + abs(d.y) + d.z);
  return vec2(0.5 * (o.x + o.y + 1.0), 0.5 * (o.y - o.x + 1.0));
}

void cardBasis(vec3 f, out vec3 r, out vec3 u) {
  r = cross(vec3(0.0, 0.0, 1.0), f);
  if (length(r) < 1e-5) {
    r = vec3(1.0, 0.0, 0.0);
  }
  r = normalize(r);
  u = normalize(cross(f, r));
}

vec3 frameDir(ivec2 cell) {
  vec2 uv = vec2(cell) / max(v_views - 1.0, 1.0);
  float x = uv.x - uv.y;
  float y = -1.0 + uv.x + uv.y;
  float z = 1.0 - abs(x) - abs(y);
  return normalize(vec3(x, y, max(z, 0.0)));
}

float layerOf(ivec2 cell) {
  return v_layerBase + float(cell.y) * v_views + float(cell.x);
}

void sampleView(
  ivec2 cell,
  vec2 uv,
  out vec4 albedo,
  out vec3 normal,
  out float depth,
  out float ao
) {
  float layer = layerOf(cell);
  depth = texture(u_surface, vec3(uv, layer)).b;
  vec2 shifted = clamp(uv + (uv - 0.5) * (0.5 - depth) * u_parallax, 0.0, 1.0);
  albedo = texture(u_albedo, vec3(shifted, layer));
  vec4 surface = texture(u_surface, vec3(shifted, layer));
  ao = surface.a;
  vec2 enc = surface.rg * 2.0 - 1.0;
  float nz = sqrt(max(0.0, 1.0 - dot(enc, enc)));
  vec3 f = frameDir(cell);
  vec3 r;
  vec3 u;
  cardBasis(f, r, u);
  normal = normalize(r * enc.x + u * enc.y + f * nz);
}

void main() {
  float bnFade = texelFetch(u_blueNoise, ivec2(gl_FragCoord.xy + vec2(v_seed * 17.0, v_seed * 31.0)) & 63, 0).r;
  if (v_lodFade < 1.0 && v_lodFade < bnFade) {
    discard;
  }

  ivec2 cell = ivec2(v_cell);
  vec2 f = clamp(v_frac, 0.0, 1.0);
  // The baker stores rows top-down (canopy first); WebGL samples the first row at v = 0.
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);

  ivec2 a = cell;
  ivec2 b;
  ivec2 c;
  vec3 weights;
  if (f.x < f.y) {
    b = cell + ivec2(1, 1);
    c = cell + ivec2(0, 1);
    weights = vec3(1.0 - f.y, f.x, f.y - f.x);
  } else {
    b = cell + ivec2(1, 0);
    c = cell + ivec2(1, 1);
    weights = vec3(1.0 - f.x, f.x - f.y, f.y);
  }

  vec4 albedoA;
  vec4 albedoB;
  vec4 albedoC;
  vec3 normalA;
  vec3 normalB;
  vec3 normalC;
  float depthA;
  float depthB;
  float depthC;
  float aoA;
  float aoB;
  float aoC;
  sampleView(a, uv, albedoA, normalA, depthA, aoA);
  sampleView(b, uv, albedoB, normalB, depthB, aoB);
  sampleView(c, uv, albedoC, normalC, depthC, aoC);

  vec3 color = albedoA.rgb * weights.x + albedoB.rgb * weights.y + albedoC.rgb * weights.z;
  float alpha = albedoA.a * weights.x + albedoB.a * weights.y + albedoC.a * weights.z;
  // Screen-door dither around the cutoff so silhouettes do not end on a hard stair step.
  float bnAlpha = texelFetch(
    u_blueNoise,
    ivec2(gl_FragCoord.xy + vec2(v_seed * 37.0 + 19.0, v_seed * 53.0 + 41.0)) & 63,
    0
  ).r;
  float threshold = u_alphaClamp + (bnAlpha - 0.5) * 0.12;
  if (alpha < threshold) {
    discard;
  }
  vec3 normal = normalize(normalA * weights.x + normalB * weights.y + normalC * weights.z);
  // The sampled normals are in model space; rotate them into the world by the instance yaw.
  float cy = cos(v_yaw);
  float sy = sin(v_yaw);
  normal = vec3(normal.x * cy - normal.y * sy, normal.x * sy + normal.y * cy, normal.z);
  normal = normalize(normal);
  float depth = depthA * weights.x + depthB * weights.y + depthC * weights.z;
  float ao = aoA * weights.x + aoB * weights.y + aoC * weights.z;

  // Push the fragment along the view direction to its baked depth so depth testing matches the silhouette.
  vec3 worldYards = v_center + v_forward * ((depth - 0.5) * 2.0 * v_half * v_scale);
  vec3 world = vec3(worldYards.xy / u_extentYards, worldYards.z * u_exaggeration / u_extentYards);
  vec4 clip = u_matrix * vec4(world, 1.0);
  gl_FragDepth = clamp(clip.z / clip.w * 0.5 + 0.5, 0.0, 1.0);

  float ndotl = max(dot(normal, SUN_DIR), 0.0);
  vec3 ambient = mix(GROUND_AMBIENT, SKY_AMBIENT, normal.z * 0.5 + 0.5);
  float occlusion = mix(0.35, 1.0, ao);
  float direct = mix(0.70, 1.0, ao);
  vec3 lit = color * (ambient * occlusion + SUN_COLOR * ndotl * direct);
  lit += vec3(0.12, 0.20, 0.08) * pow(clamp(dot(-normal, SUN_DIR), 0.0, 1.0), 2.0) * 0.18;
  fragColor = vec4(pow(clamp(lit, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`;

/** One atlas page with its GPU textures once decoded. */
interface PageResources {
  readonly info: FoliagePageData;
  albedo: WebGLTexture | null;
  surface: WebGLTexture | null;
  status: "loading" | "ready" | "error";
}

/** One instanced draw group of a tile (one page). */
interface GpuGroup {
  readonly page: number;
  readonly first: number;
  readonly count: number;
  readonly vao: WebGLVertexArrayObject;
  readonly instances: WebGLBuffer;
}

/** One `.wti` tile uploaded to the GPU. */
interface GpuTile {
  readonly wx: number;
  readonly wy: number;
  readonly centerYards: readonly [number, number];
  readonly groups: readonly GpuGroup[];
}

/** Shader uniform locations. */
interface FoliageUniforms {
  readonly matrix: WebGLUniformLocation | null;
  readonly tileCenter: WebGLUniformLocation | null;
  readonly camera: WebGLUniformLocation | null;
  readonly extentYards: WebGLUniformLocation | null;
  readonly exaggeration: WebGLUniformLocation | null;
  readonly viewport: WebGLUniformLocation | null;
  readonly lodRange: WebGLUniformLocation | null;
  readonly lodHysteresis: WebGLUniformLocation | null;
  readonly albedo: WebGLUniformLocation | null;
  readonly surface: WebGLUniformLocation | null;
  readonly blueNoise: WebGLUniformLocation | null;
  readonly alphaClamp: WebGLUniformLocation | null;
  readonly parallax: WebGLUniformLocation | null;
}

/** Load-progress payload emitted while tiles and pages arrive. */
export interface FoliageLoadProgress {
  readonly loaded: number;
  readonly total: number;
  readonly bytes: number;
  readonly done: boolean;
}

/** Runtime statistics snapshot exposed by {@link FoliageLayerHandle.getStats}. */
export interface FoliageLayerStats {
  readonly pagesTotal: number;
  readonly pagesReady: number;
  readonly pagesLoading: number;
  readonly pagesError: number;
  readonly vramBytes: number;
  readonly transcodeMs: number;
  readonly tilesTotal: number;
  readonly tilesLoaded: number;
  readonly tilesVisible: number;
  readonly instancesTotal: number;
  readonly instancesDrawn: number;
  readonly drawCalls: number;
  readonly lodFadeEndPx: number;
  readonly lodFadeStartPx: number;
  readonly lodHysteresisPx: number;
  readonly active: boolean;
}

/** Options for {@link createFoliageLayer}. */
export interface FoliageLayerOptions {
  readonly world: WorldDescriptor;
  readonly initialVisible?: boolean;
  readonly initialActive?: boolean;
  readonly exaggeration?: number;
  readonly reducedMotion?: boolean;
  readonly onLoadProgress?: (progress: FoliageLoadProgress) => void;
}

/** Handle returned by {@link createFoliageLayer}. */
export interface FoliageLayerHandle {
  readonly layer: CustomLayerInterface;
  setVisible(visible: boolean): void;
  setActive(active: boolean): void;
  setExaggeration(value: number): void;
  /**
   * Read the current foliage layer VRAM, transcode, tile, instance, and LOD statistics.
   *
   * @returns Snapshot of runtime foliage metrics.
   */
  getStats(): FoliageLayerStats;
  remove(): void;
}

/**
 * Create the foliage custom layer.
 *
 * @param options - World descriptor, initial visibility and optional progress callback.
 * @returns A handle with the MapLibre layer and its toggles.
 */
export function createFoliageLayer(options: FoliageLayerOptions): FoliageLayerHandle {
  let visible = options.initialVisible ?? true;
  let active = options.initialActive ?? false;
  let exaggeration = options.exaggeration ?? 1;
  let removed = false;

  let mapRef: MapLibreMap | null = null;
  let glRef: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let uniforms: FoliageUniforms | null = null;
  let quadBuffer: WebGLBuffer | null = null;
  let blueNoiseTex: WebGLTexture | null = null;

  let index: FoliageIndexData | null = null;
  const speciesByIndex = new Map<number, FoliageSpeciesData>();
  const pages = new Map<number, PageResources>();
  const tiles: GpuTile[] = [];
  let target: Ktx2Target | null = null;
  let assetWorld: { importedAtMs?: number | null } = options.world;
  let basisPromise: Promise<BasisModule> | null = null;

  let tilesSettled = 0;
  let tilesTotal = 0;
  let bytesLoaded = 0;
  let vramBytes = 0;
  let transcodeMs = 0;
  let instancesTotal = 0;
  let tilesVisible = 0;
  let instancesDrawn = 0;
  let drawCalls = 0;
  let lodHysteresis: LodHysteresisState = { lastZoom: null, direction: 0, offsetPx: 0 };
  let lastProgressMs = Number.NEGATIVE_INFINITY;

  const abortController = new AbortController();

  function requestRepaint(): void {
    if (!removed) {
      mapRef?.triggerRepaint();
    }
  }

  function emitProgress(force: boolean, done: boolean): void {
    if (removed || options.onLoadProgress === undefined) {
      return;
    }
    const now = performance.now();
    if (!force && now - lastProgressMs < 50) {
      return;
    }
    lastProgressMs = now;
    options.onLoadProgress({
      loaded: tilesSettled,
      total: tilesTotal,
      bytes: bytesLoaded,
      done,
    });
  }

  /**
   * Fetch one atlas page and upload it once the transcoder is ready.
   *
   * @param info - Page entry from the index.
   */
  async function loadPage(info: FoliagePageData): Promise<void> {
    if (pages.has(info.index) || glRef === null || basisPromise === null || target === null) {
      return;
    }
    const entry: PageResources = { info, albedo: null, surface: null, status: "loading" };
    pages.set(info.index, entry);
    try {
      const gl = glRef;
      const [albedoBuffer, surfaceBuffer] = await Promise.all([
        fetchBytes(foliagePageUrl(assetWorld, info.albedo)),
        fetchBytes(foliagePageUrl(assetWorld, info.surface)),
      ]);
      const module = await basisPromise;
      const albedo = transcodeKtx2Array(albedoBuffer, module, target);
      const surface = transcodeKtx2Array(surfaceBuffer, module, target);
      if (removed || glRef === null) {
        return;
      }
      entry.albedo = uploadKtx2Array(gl, albedo);
      entry.surface = uploadKtx2Array(gl, surface);
      entry.status = "ready";
      bytesLoaded += albedoBuffer.byteLength + surfaceBuffer.byteLength;
      vramBytes += albedo.vramBytes + surface.vramBytes;
      transcodeMs += albedo.transcodeMs + surface.transcodeMs;
      log.info("foliage page ready", {
        page: info.index,
        layers: albedo.layers,
        levels: albedo.levels.length,
      });
      requestRepaint();
      emitProgress(true, false);
    } catch (error: unknown) {
      entry.status = "error";
      log.warn("foliage page failed", { page: info.index, error });
    }
  }

  /**
   * Build the GPU buffers of one tile and append it to the draw list.
   *
   * @param tile - Decoded `.wti` tile.
   * @param byteLength - Size of the downloaded tile, for progress.
   */
  function uploadTile(tile: FoliageTileData, byteLength: number): void {
    const gl = glRef;
    if (gl === null || removed) {
      return;
    }
    const tileSpecies = new Map<number, { page: number; layerBase: number; views: number }>();
    for (const entry of tile.species) {
      tileSpecies.set(entry.globalSpecies, {
        page: entry.page,
        layerBase: entry.layerBase,
        views: entry.viewsPerSide,
      });
    }

    const groups: GpuGroup[] = [];
    // Walk the tile draw groups as stored by the baker; they already are page-contiguous ranges.
    for (const group of tile.groups) {
      const instances = new Float32Array(group.instanceCount * INSTANCE_FLOATS);
      let written = 0;
      for (let index = 0; index < group.instanceCount; index += 1) {
        const instance = tile.instances[group.firstInstance + index];
        if (instance === undefined) {
          continue;
        }
        const species = speciesByIndex.get(instance.species);
        const fallback = tileSpecies.get(instance.species);
        const half = species?.halfExtentYards ?? (species !== undefined ? species.extentYards * 0.55 : 4);
        const centerZ = species?.centerZYards ?? (species !== undefined ? species.extentYards * 0.5 : half);
        const heightYards =
          species !== undefined && species.heightYards !== undefined && species.heightYards > 0
            ? species.heightYards
            : 2 * half;
        const offset = written * INSTANCE_FLOATS;
        instances[offset] = instance.rtcX;
        instances[offset + 1] = instance.rtcY;
        instances[offset + 2] = instance.rtcZ;
        instances[offset + 3] = (instance.yaw / 65536) * Math.PI * 2;
        instances[offset + 4] = instance.scale;
        instances[offset + 5] = half;
        instances[offset + 6] = centerZ;
        instances[offset + 7] = species?.layerBase ?? fallback?.layerBase ?? 0;
        instances[offset + 8] = species?.viewsPerSide ?? fallback?.views ?? 8;
        instances[offset + 9] = instance.seed;
        instances[offset + 10] = heightYards;
        instances[offset + 11] = instance.lodBias;
        written += 1;
      }
      if (written === 0) {
        continue;
      }
      const buffer = gl.createBuffer();
      const vao = gl.createVertexArray();
      if (buffer === null || vao === null || quadBuffer === null) {
        throw new Error("could not allocate foliage instance buffers");
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, instances.subarray(0, written * INSTANCE_FLOATS), gl.STATIC_DRAW);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
      gl.vertexAttribDivisor(0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      bindInstanceAttribute(gl, 1, 3, 0);
      bindInstanceAttribute(gl, 2, 1, 12);
      bindInstanceAttribute(gl, 3, 1, 16);
      bindInstanceAttribute(gl, 4, 1, 20);
      bindInstanceAttribute(gl, 5, 1, 24);
      bindInstanceAttribute(gl, 6, 1, 28);
      bindInstanceAttribute(gl, 7, 1, 32);
      bindInstanceAttribute(gl, 8, 1, 36);
      bindInstanceAttribute(gl, 9, 1, 40);
      bindInstanceAttribute(gl, 10, 1, 44);
      gl.bindVertexArray(null);
      instancesTotal += written;
      groups.push({ page: group.page, first: group.firstInstance, count: written, vao, instances: buffer });
    }
    tiles.push({
      wx: tile.tileWx,
      wy: tile.tileWy,
      centerYards: [tile.center[0], tile.center[1]],
      groups,
    });
    tilesSettled += 1;
    bytesLoaded += byteLength;
    emitProgress(false, tilesSettled >= tilesTotal && tilesTotal > 0);
  }

  /**
   * Download and parse one `.wti` tile.
   *
   * @param file - Tile file name from the index.
   */
  async function loadTile(file: string): Promise<void> {
    try {
      const buffer = await fetchBytes(foliageTileUrl(assetWorld, file));
      if (removed) {
        return;
      }
      uploadTile(parseWtiTile(buffer), buffer.byteLength);
    } catch (error: unknown) {
      tilesSettled += 1;
      log.warn("foliage tile failed", { file, error });
      emitProgress(false, tilesSettled >= tilesTotal);
    }
  }

  /** Fetch the index, every tile and the atlas pages once the layer is added. */
  async function loadAll(): Promise<void> {
    if (glRef === null) {
      return;
    }
    target = detectKtx2Target(glRef);
    basisPromise = loadBasisTranscoder();
    try {
      const indexBuffer = await fetchBytes(foliageIndexUrl(options.world), "json");
      const parsed = parseFoliageIndex(JSON.parse(new TextDecoder().decode(indexBuffer)) as unknown);
      index = parsed;
      // The foliage index carries its own bake timestamp; use it so a rebound atlas is never served stale.
      assetWorld = { importedAtMs: parsed.importedAtMs };
      for (const species of parsed.species) {
        speciesByIndex.set(species.index, species);
      }
      tilesTotal = parsed.tiles.length;
      log.info("foliage index ready", {
        species: parsed.species.length,
        tiles: parsed.tiles.length,
        pages: parsed.pages.length,
      });
      for (const page of parsed.pages) {
        void loadPage(page);
      }
      await runPool(parsed.tiles.map((tile) => tile.file), FETCH_CONCURRENCY, loadTile);
      emitProgress(true, true);
    } catch (error: unknown) {
      log.warn("foliage index failed", { error });
    }
  }

  return {
    layer: {
      id: "foliage",
      type: "custom",
      renderingMode: "2d",

      onAdd(map, gl) {
        removed = false;
        mapRef = map;
        glRef = gl as WebGL2RenderingContext;
        program = linkFoliageProgram(glRef);
        uniforms = {
          matrix: glRef.getUniformLocation(program, "u_matrix"),
          tileCenter: glRef.getUniformLocation(program, "u_tileCenter"),
          camera: glRef.getUniformLocation(program, "u_camera"),
          extentYards: glRef.getUniformLocation(program, "u_extentYards"),
          exaggeration: glRef.getUniformLocation(program, "u_exaggeration"),
          viewport: glRef.getUniformLocation(program, "u_viewport"),
          lodRange: glRef.getUniformLocation(program, "u_lodRange"),
          lodHysteresis: glRef.getUniformLocation(program, "u_lodHysteresis"),
          albedo: glRef.getUniformLocation(program, "u_albedo"),
          surface: glRef.getUniformLocation(program, "u_surface"),
          blueNoise: glRef.getUniformLocation(program, "u_blueNoise"),
          alphaClamp: glRef.getUniformLocation(program, "u_alphaClamp"),
          parallax: glRef.getUniformLocation(program, "u_parallax"),
        };
        quadBuffer = glRef.createBuffer();
        glRef.bindBuffer(glRef.ARRAY_BUFFER, quadBuffer);
        glRef.bufferData(
          glRef.ARRAY_BUFFER,
          new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]),
          glRef.STATIC_DRAW,
        );
        blueNoiseTex = createBlueNoiseTexture(glRef);
        void loadAll();
      },

      render(gl, args: CustomRenderMethodInput) {
        if (
          removed ||
          !active ||
          !visible ||
          program === null ||
          uniforms === null ||
          blueNoiseTex === null ||
          mapRef === null ||
          index === null ||
          tiles.length === 0
        ) {
          tilesVisible = 0;
          instancesDrawn = 0;
          drawCalls = 0;
          return;
        }
        const zoom = mapRef.getZoom();
        if (zoom < FOLIAGE_MIN_ZOOM) {
          tilesVisible = 0;
          instancesDrawn = 0;
          drawCalls = 0;
          return;
        }

        const camera = cameraPosition(args.defaultProjectionData.mainMatrix, args.projectionMatrix);
        const cameraYards: [number, number, number] = [
          camera[0] * WORLD_EXTENT_YARDS,
          camera[1] * WORLD_EXTENT_YARDS,
          camera[2] * WORLD_EXTENT_YARDS,
        ];

        const visibleCells = visibleCellRect(mapRef, options.world);
        const drawable = tiles.filter(
          (tile) =>
            tile.wx >= visibleCells[0] &&
            tile.wx <= visibleCells[2] &&
            tile.wy >= visibleCells[1] &&
            tile.wy <= visibleCells[3],
        );
        if (drawable.length === 0) {
          tilesVisible = 0;
          instancesDrawn = 0;
          drawCalls = 0;
          return;
        }

        lodHysteresis = updateLodHysteresisState(lodHysteresis, zoom);

        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.disable(gl.CULL_FACE);
        gl.useProgram(program);
        gl.uniformMatrix4fv(uniforms.matrix, false, args.defaultProjectionData.mainMatrix);
        gl.uniform3f(uniforms.camera, cameraYards[0], cameraYards[1], cameraYards[2]);
        gl.uniform1f(uniforms.extentYards, WORLD_EXTENT_YARDS);
        gl.uniform1f(uniforms.exaggeration, exaggeration);
        gl.uniform2f(uniforms.viewport, Math.max(1, gl.drawingBufferWidth || 0), Math.max(1, gl.drawingBufferHeight || 0));
        gl.uniform2f(uniforms.lodRange, FOLIAGE_FAR_FADE_END_PX, FOLIAGE_FAR_FADE_START_PX);
        gl.uniform1f(uniforms.lodHysteresis, lodHysteresis.offsetPx);
        gl.uniform1f(uniforms.alphaClamp, ALPHA_CLAMP);
        gl.uniform1f(uniforms.parallax, PARALLAX);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(uniforms.albedo, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.uniform1i(uniforms.surface, 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, blueNoiseTex);
        gl.uniform1i(uniforms.blueNoise, 2);

        let frameInstancesDrawn = 0;
        let frameDrawCalls = 0;
        for (const tile of drawable) {
          gl.uniform3f(uniforms.tileCenter, tile.centerYards[0], tile.centerYards[1], 0);
          for (const group of tile.groups) {
            const page = pages.get(group.page);
            if (page === undefined || page.status !== "ready" || page.albedo === null || page.surface === null) {
              continue;
            }
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D_ARRAY, page.albedo);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D_ARRAY, page.surface);
            gl.bindVertexArray(group.vao);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, group.count);
            frameInstancesDrawn += group.count;
            frameDrawCalls += 1;
          }
        }
        tilesVisible = drawable.length;
        instancesDrawn = frameInstancesDrawn;
        drawCalls = frameDrawCalls;

        gl.bindVertexArray(null);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
        gl.useProgram(null);
      },

      onRemove(_map, gl) {
        removed = true;
        abortController.abort();
        const context = gl as WebGL2RenderingContext;
        for (const tile of tiles) {
          for (const group of tile.groups) {
            context.deleteVertexArray(group.vao);
            context.deleteBuffer(group.instances);
          }
        }
        tiles.length = 0;
        for (const page of pages.values()) {
          if (page.albedo !== null) {
            context.deleteTexture(page.albedo);
          }
          if (page.surface !== null) {
            context.deleteTexture(page.surface);
          }
        }
        pages.clear();
        if (blueNoiseTex !== null) {
          context.deleteTexture(blueNoiseTex);
        }
        if (quadBuffer !== null) {
          context.deleteBuffer(quadBuffer);
        }
        if (program !== null) {
          context.deleteProgram(program);
        }
        blueNoiseTex = null;
        quadBuffer = null;
        program = null;
        uniforms = null;
        index = null;
        speciesByIndex.clear();
        tilesSettled = 0;
        tilesTotal = 0;
        bytesLoaded = 0;
        vramBytes = 0;
        transcodeMs = 0;
        instancesTotal = 0;
        tilesVisible = 0;
        instancesDrawn = 0;
        drawCalls = 0;
        lodHysteresis = { lastZoom: null, direction: 0, offsetPx: 0 };
      },
    },

    setVisible(value: boolean): void {
      visible = value;
      requestRepaint();
    },

    setActive(value: boolean): void {
      active = value;
      requestRepaint();
    },

    setExaggeration(value: number): void {
      exaggeration = value;
      requestRepaint();
    },

    getStats(): FoliageLayerStats {
      let pagesReady = 0;
      let pagesLoading = 0;
      let pagesError = 0;
      for (const page of pages.values()) {
        if (page.status === "ready") {
          pagesReady += 1;
        } else if (page.status === "loading") {
          pagesLoading += 1;
        } else {
          pagesError += 1;
        }
      }
      return {
        pagesTotal: index?.pages.length ?? pages.size,
        pagesReady,
        pagesLoading,
        pagesError,
        vramBytes,
        transcodeMs,
        tilesTotal,
        tilesLoaded: tiles.length,
        tilesVisible,
        instancesTotal,
        instancesDrawn,
        drawCalls,
        lodFadeEndPx: FOLIAGE_FAR_FADE_END_PX,
        lodFadeStartPx: FOLIAGE_FAR_FADE_START_PX,
        lodHysteresisPx: FOLIAGE_LOD_HYSTERESIS_PX,
        active,
      };
    },

    remove(): void {
      removed = true;
      abortController.abort();
    },
  };
}

/**
 * Bind one per-instance float attribute with divisor 1.
 *
 * @param gl - WebGL2 context.
 * @param location - Attribute location.
 * @param size - Components per attribute.
 * @param offset - Byte offset inside the instance struct.
 */
function bindInstanceAttribute(gl: WebGL2RenderingContext, location: number, size: number, offset: number): void {
  gl.enableVertexAttribArray(location);
  gl.vertexAttribPointer(location, size, gl.FLOAT, false, INSTANCE_STRIDE, offset);
  gl.vertexAttribDivisor(location, 1);
}

/**
 * Compile and link the foliage shader pair.
 *
 * @param gl - WebGL2 context.
 * @returns The linked program.
 * @throws Error when a shader fails to compile or link.
 */
function linkFoliageProgram(gl: WebGL2RenderingContext): WebGLProgram {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
  const program = gl.createProgram();
  if (program === null) {
    throw new Error("could not allocate the foliage shader program");
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program) ?? "unknown link error";
    gl.deleteProgram(program);
    throw new Error(`foliage shader link failed: ${message}`);
  }
  return program;
}

/**
 * Compile one shader stage.
 *
 * @param gl - WebGL2 context.
 * @param type - `VERTEX_SHADER` or `FRAGMENT_SHADER`.
 * @param source - GLSL source.
 * @returns The compiled shader.
 * @throws Error when compilation fails.
 */
function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) {
    throw new Error("could not allocate a foliage shader");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader) ?? "unknown compile error";
    gl.deleteShader(shader);
    throw new Error(`foliage shader compile failed: ${message}`);
  }
  return shader;
}

/**
 * Download a URL and return its bytes.
 *
 * @param url - Absolute or site-root-relative URL.
 * @param mode - `"bytes"` for binary assets, `"json"` for the index (still returned as bytes).
 * @returns The response body.
 * @throws Error when the response is not OK.
 */
async function fetchBytes(url: string, mode: "bytes" | "json" = "bytes"): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${mode} fetch failed: ${response.status} ${url}`);
  }
  return response.arrayBuffer();
}

/**
 * Run an async task list with bounded concurrency.
 *
 * @param items - Items to process.
 * @param concurrency - Maximum number of tasks in flight.
 * @param task - Task executed for every item.
 */
async function runPool<T>(items: readonly T[], concurrency: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      if (item !== undefined) {
        await task(item);
      }
    }
  });
  await Promise.all(workers);
}

/**
 * Compute the visible world-cell rectangle (with a small margin) for culling.
 *
 * @param map - MapLibre map.
 * @param world - World descriptor with the ADT grid size.
 * @returns `[minWx, minWy, maxWx, maxWy]`.
 */
function visibleCellRect(map: MapLibreMap, world: WorldDescriptor): [number, number, number, number] {
  const bounds = map.getBounds();
  const [wx1, wy1] = lngLatToCell(bounds.getWest(), bounds.getNorth(), world.sizeAdt);
  const [wx2, wy2] = lngLatToCell(bounds.getEast(), bounds.getSouth(), world.sizeAdt);
  const margin = 2;
  return [
    Math.min(wx1, wx2) - margin,
    Math.min(wy1, wy2) - margin,
    Math.max(wx1, wx2) + margin,
    Math.max(wy1, wy2) + margin,
  ];
}

/**
 * Recover the camera position from MapLibre's matrices.
 *
 * `view = inverse(projection) * modelViewProjection`; the camera is `-R^T t` of the view matrix.
 *
 * @param modelViewProjection - Column-major world-to-clip matrix.
 * @param projection - Column-major view-to-clip matrix.
 * @returns Camera position in world units.
 */
function cameraPosition(
  modelViewProjection: ArrayLike<number>,
  projection: ArrayLike<number>,
): [number, number, number] {
  const inverseProjection = invert4(projection);
  const view = multiply4(inverseProjection, modelViewProjection);
  const tx = view[12] ?? 0;
  const ty = view[13] ?? 0;
  const tz = view[14] ?? 0;
  return [
    -((view[0] ?? 0) * tx + (view[1] ?? 0) * ty + (view[2] ?? 0) * tz),
    -((view[4] ?? 0) * tx + (view[5] ?? 0) * ty + (view[6] ?? 0) * tz),
    -((view[8] ?? 0) * tx + (view[9] ?? 0) * ty + (view[10] ?? 0) * tz),
  ];
}

/**
 * Multiply two column-major 4x4 matrices in float64.
 *
 * @param a - Left matrix.
 * @param b - Right matrix.
 * @returns `a * b`.
 */
function multiply4(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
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
 * Invert a column-major 4x4 matrix.
 *
 * @param m - Matrix to invert.
 * @returns The inverse.
 * @throws Error when the matrix is singular.
 */
function invert4(m: ArrayLike<number>): Float64Array {
  const a00 = m[0] ?? 0;
  const a01 = m[1] ?? 0;
  const a02 = m[2] ?? 0;
  const a03 = m[3] ?? 0;
  const a10 = m[4] ?? 0;
  const a11 = m[5] ?? 0;
  const a12 = m[6] ?? 0;
  const a13 = m[7] ?? 0;
  const a20 = m[8] ?? 0;
  const a21 = m[9] ?? 0;
  const a22 = m[10] ?? 0;
  const a23 = m[11] ?? 0;
  const a30 = m[12] ?? 0;
  const a31 = m[13] ?? 0;
  const a32 = m[14] ?? 0;
  const a33 = m[15] ?? 0;

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  const determinant = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (determinantIsZero(determinant)) {
    throw new Error("camera matrix is singular");
  }
  const scale = 1 / determinant;
  const out = new Float64Array(16);
  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * scale;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * scale;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * scale;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * scale;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * scale;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * scale;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * scale;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * scale;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * scale;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * scale;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * scale;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * scale;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * scale;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * scale;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * scale;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * scale;
  return out;
}

/**
 * Tell whether a determinant is too close to zero to invert.
 *
 * @param value - Determinant.
 * @returns True when the matrix is numerically singular.
 */
function determinantIsZero(value: number): boolean {
  return !Number.isFinite(value) || Math.abs(value) < 1e-12;
}
