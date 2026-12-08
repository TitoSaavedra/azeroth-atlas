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
  classifyFoliagePage,
  classifyFoliageTile,
  type ChunkDebugItem,
  type ChunkDebugPage,
  type ChunkDebugPageState,
  type FoliageDebugSnapshot,
} from "./chunk-debug";
import {
  foliageIndexUrl,
  foliagePageUrl,
  foliageSpeciesAtlasUrl,
  foliageSpeciesMeshUrl,
  foliageTileUrl,
  parseFoliageIndex,
  parseWtiTile,
  type FoliageIndexData,
  type FoliagePageData,
  type FoliageSpeciesData,
  type FoliageTileData,
} from "./foliage-format";
import { parseWmesh, WMSH_VERTEX_SIZE } from "./foliage-mesh-format";
import {
  createKtx2ArrayUploader,
  detectKtx2Target,
  transcodeKtx2ArrayAsync,
  type Ktx2ArrayUploader,
  type Ktx2Target,
} from "./ktx2";
import { lngLatToCell, WORLD_EXTENT_YARDS, type WorldDescriptor } from "./world-geometry";

/** Default minimum zoom at which foliage begins fading in. */
const FOLIAGE_MIN_ZOOM = 7.0;

/** Duration of the smooth dithered fade-in when a newly transcoded KTX2 page becomes ready. */
const PAGE_FADE_DURATION_MS = 280.0;

/** Pixel height below which impostors are completely collapsed and discarded. */
export const FOLIAGE_FAR_FADE_END_PX = 2.0;

/** Pixel height at which far impostors reach full opacity before fading out. */
export const FOLIAGE_FAR_FADE_START_PX = 6.0;

/** Total pixel-height hysteresis band applied across zoom direction reversals. */
export const FOLIAGE_LOD_HYSTERESIS_PX = 1.0;

/** CSS pixel height threshold at which near 3D meshes enter. */
export const FOLIAGE_NEAR_MESH_ENTER_PX = 112.0;

/** CSS pixel height threshold at which near 3D meshes exit back to impostors. */
export const FOLIAGE_NEAR_MESH_EXIT_PX = 96.0;

/** CSS pixel height below which contact shadows are completely collapsed and discarded. */
export const SHADOW_LOD_FADE_END_PX = 14.0;

/** CSS pixel height at which contact shadows reach full opacity. */
export const SHADOW_LOD_FADE_START_PX = 24.0;

/** Minimum zoom delta required before updating the LOD hysteresis direction. */
const LOD_ZOOM_DEADZONE = 0.01;

/** Maximum number of `.wti` tile fetches kept in flight. */
const FETCH_CONCURRENCY = 4;

/** Maximum number of atlas KTX2 page fetch/transcode pairs kept in flight. */
const PAGE_FETCH_CONCURRENCY = 2;

/**
 * Frames a queued, in-flight or uploading atlas page may go unreferenced by any visible tile before its work is
 * cancelled and the page returns to the idle state.
 */
export const PAGE_QUEUE_STALE_FRAMES = 30;

/** Default budget, in MiB, for VRAM held by ready atlas pages. */
const DEFAULT_PAGE_VRAM_BUDGET_MB = 512;

/** Smallest accepted page VRAM budget, in MiB. */
const PAGE_VRAM_BUDGET_MIN_MB = 128;

/** Largest accepted page VRAM budget, in MiB. */
const PAGE_VRAM_BUDGET_MAX_MB = 4096;

/** Bytes per mebibyte. */
const MIB = 1024 * 1024;

/** Maximum number of near-camera 3D species meshes kept resident in GPU memory. */
const MAX_NEAR_MESHES = 96;

/** Maximum concurrent species `.wmesh` / `.webp` fetch pairs. */
const MESH_FETCH_CONCURRENCY = 4;

/** Size of the 1D `R8` LUT indicating which species have ready near-camera 3D meshes. */
const MAX_SPECIES_LUT = 1024;

/** Alpha cutoff used by the bake. */
const ALPHA_CLAMP = 0.5;

/** Parallax strength applied to the baked depth channel. */
const PARALLAX = 1.0;

/** Live-configurable rendering settings for the foliage layer. */
export interface FoliageRenderSettings {
  readonly nearMeshesEnabled: boolean;
  readonly shadowsEnabled: boolean;
  readonly minZoom: number;
  readonly nearMeshEnterPx: number;
  readonly farFadeEndPx: number;
  readonly parallax: number;
  readonly alphaClamp: number;
  /**
   * Maximum VRAM, in MiB, held by ready atlas pages. Pages not referenced by the current frame are evicted
   * least-recently-used first while the total exceeds it. Clamped to 128-4096.
   */
  readonly pageVramBudgetMb: number;
}

/** Default foliage rendering settings used on first load and when resetting options. */
export const DEFAULT_FOLIAGE_SETTINGS: FoliageRenderSettings = {
  nearMeshesEnabled: true,
  shadowsEnabled: true,
  minZoom: FOLIAGE_MIN_ZOOM,
  nearMeshEnterPx: FOLIAGE_NEAR_MESH_ENTER_PX,
  farFadeEndPx: FOLIAGE_FAR_FADE_END_PX,
  parallax: PARALLAX,
  alphaClamp: ALPHA_CLAMP,
  pageVramBudgetMb: DEFAULT_PAGE_VRAM_BUDGET_MB,
};

/**
 * Clamp a numeric setting to `[min, max]`, falling back to `fallback` when non-finite.
 *
 * @param value - Candidate number.
 * @param min - Minimum allowed value.
 * @param max - Maximum allowed value.
 * @param fallback - Default value when `value` is missing or non-finite.
 * @returns Clamped finite number.
 */
function clampRange(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * Merge and validate partial foliage settings against the current configuration.
 *
 * @param base - Current settings.
 * @param partial - Partial overrides to apply.
 * @returns Normalized {@link FoliageRenderSettings}.
 */
export function normalizeFoliageSettings(
  base: FoliageRenderSettings,
  partial?: Partial<FoliageRenderSettings>,
): FoliageRenderSettings {
  if (partial === undefined) {
    return base;
  }
  return {
    nearMeshesEnabled:
      typeof partial.nearMeshesEnabled === "boolean" ? partial.nearMeshesEnabled : base.nearMeshesEnabled,
    shadowsEnabled:
      typeof partial.shadowsEnabled === "boolean" ? partial.shadowsEnabled : base.shadowsEnabled,
    minZoom: clampRange(partial.minZoom, 2.0, 9.5, base.minZoom),
    nearMeshEnterPx: clampRange(partial.nearMeshEnterPx, 48.0, 260.0, base.nearMeshEnterPx),
    farFadeEndPx: clampRange(partial.farFadeEndPx, 1.0, 12.0, base.farFadeEndPx),
    parallax: clampRange(partial.parallax, 0.0, 1.5, base.parallax),
    alphaClamp: clampRange(partial.alphaClamp, 0.25, 0.75, base.alphaClamp),
    pageVramBudgetMb: clampRange(
      partial.pageVramBudgetMb,
      PAGE_VRAM_BUDGET_MIN_MB,
      PAGE_VRAM_BUDGET_MAX_MB,
      base.pageVramBudgetMb,
    ),
  };
}

/** Floats per tile instance: rtc(3), yaw, scale, halfExtent, centerZ, layerBase, views, seed, height, lodBias, speciesId. */
const INSTANCE_FLOATS = 13;

/** Bytes per tile instance. */
const INSTANCE_STRIDE = INSTANCE_FLOATS * 4;

/** Floats per CPU-projected near-mesh instance: base(3), yaw, scale, height, lodBias. */
const NEAR_INSTANCE_FLOATS = 7;

/** Bytes per CPU-projected near-mesh instance. */
const NEAR_INSTANCE_STRIDE = NEAR_INSTANCE_FLOATS * 4;

/** Floats stored on CPU per tile instance: base(3), yaw, scale, height, lodBias, speciesId. */
const CPU_INSTANCE_FLOATS = 8;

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
layout(location = 11) in float a_speciesId;

uniform mat4 u_matrix;
uniform vec3 u_tileCenter;
uniform vec3 u_camera;
uniform float u_extentYards;
uniform float u_exaggeration;
uniform vec2 u_viewport;
uniform vec2 u_lodRange;
uniform float u_lodHysteresis;
uniform vec2 u_nearRange;
uniform sampler2D u_meshReadyTex;
uniform float u_zoomFade;
uniform float u_pageFade;
uniform float u_nearEnabled;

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
out float v_nearFade;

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
  vec4 clipBase = u_matrix * vec4(base.xy / u_extentYards, base.z * u_exaggeration / u_extentYards, 1.0);
  if (clipBase.w > 0.0) {
    vec2 ndcCheck = clipBase.xy / clipBase.w;
    if (abs(ndcCheck.x) > 1.35 || abs(ndcCheck.y) > 1.35) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      v_lodFade = 0.0;
      v_nearFade = 0.0;
      return;
    }
  }
  float span = a_height * a_scale;
  vec3 topYards = base + vec3(0.0, 0.0, span);
  vec3 sideYards = base + vec3(span, 0.0, 0.0);
  vec4 clipTop = u_matrix * vec4(topYards.xy / u_extentYards, topYards.z * u_exaggeration / u_extentYards, 1.0);
  vec4 clipSide = u_matrix * vec4(sideYards.xy / u_extentYards, sideYards.z * u_exaggeration / u_extentYards, 1.0);
  float pixelSize;
  if (clipBase.w <= 0.0 || clipTop.w <= 0.0 || clipSide.w <= 0.0) {
    pixelSize = u_lodRange.y + 1.0;
  } else {
    vec2 ndcBase = clipBase.xy / clipBase.w;
    vec2 ndcTop = clipTop.xy / clipTop.w;
    vec2 ndcSide = clipSide.xy / clipSide.w;
    float vertPx = length((ndcTop - ndcBase) * 0.5 * u_viewport);
    float horizPx = length((ndcSide - ndcBase) * 0.5 * u_viewport);
    pixelSize = max(vertPx, horizPx);
  }
  float effectivePx = pixelSize + a_lodBias - u_lodHysteresis;
  if (effectivePx <= u_lodRange.x) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_lodFade = 0.0;
    v_nearFade = 0.0;
    return;
  }
  v_lodFade = clamp((effectivePx - u_lodRange.x) / max(u_lodRange.y - u_lodRange.x, 0.001), 0.0, 1.0)
    * u_zoomFade
    * u_pageFade;
  if (v_lodFade <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_nearFade = 0.0;
    return;
  }

  float meshReady = u_nearEnabled > 0.5
    ? texelFetch(u_meshReadyTex, ivec2(clamp(int(a_speciesId + 0.5), 0, 1023), 0), 0).r
    : 0.0;
  if (meshReady > 0.5) {
    v_nearFade = clamp((effectivePx - u_nearRange.x) / max(u_nearRange.y - u_nearRange.x, 0.001), 0.0, 1.0);
    if (v_nearFade >= 1.0) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      v_lodFade = 0.0;
      return;
    }
  } else {
    v_nearFade = 0.0;
  }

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
in float v_nearFade;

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
  if (v_nearFade > 0.0) {
    float bnNear = texelFetch(u_blueNoise, ivec2(gl_FragCoord.xy + vec2(11.0, 29.0)) & 63, 0).r;
    if (v_nearFade >= bnNear) {
      discard;
    }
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

  ivec2 cell0 = a;
  ivec2 cell1 = b;
  ivec2 cell2 = c;
  float w0 = weights.x;
  float w1 = weights.y;
  float w2 = weights.z;
  if (w1 > w0 && w1 >= w2) {
    cell0 = b;
    w0 = weights.y;
    cell1 = a;
    w1 = weights.x;
  } else if (w2 > w0 && w2 > w1) {
    cell0 = c;
    w0 = weights.z;
    cell2 = a;
    w2 = weights.x;
  }

  vec4 albedo0;
  vec3 normal0;
  float depth0;
  float ao0;
  sampleView(cell0, uv, albedo0, normal0, depth0, ao0);
  if (albedo0.a < 0.03) {
    discard;
  }

  vec3 colorSum = albedo0.rgb * w0;
  float alphaSum = albedo0.a * w0;
  vec3 normalSum = normal0 * w0;
  float depthSum = depth0 * w0;
  float aoSum = ao0 * w0;
  float weightSum = w0;

  if (w1 > 0.04) {
    vec4 albedo1;
    vec3 normal1;
    float depth1;
    float ao1;
    sampleView(cell1, uv, albedo1, normal1, depth1, ao1);
    colorSum += albedo1.rgb * w1;
    alphaSum += albedo1.a * w1;
    normalSum += normal1 * w1;
    depthSum += depth1 * w1;
    aoSum += ao1 * w1;
    weightSum += w1;
  }

  if (w2 > 0.04) {
    vec4 albedo2;
    vec3 normal2;
    float depth2;
    float ao2;
    sampleView(cell2, uv, albedo2, normal2, depth2, ao2);
    colorSum += albedo2.rgb * w2;
    alphaSum += albedo2.a * w2;
    normalSum += normal2 * w2;
    depthSum += depth2 * w2;
    aoSum += ao2 * w2;
    weightSum += w2;
  }

  float invWeight = 1.0 / weightSum;
  vec3 color = colorSum * invWeight;
  float alpha = alphaSum * invWeight;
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
  vec3 normal = normalize(normalSum);
  // The sampled normals are in model space; rotate them into the world by the instance yaw.
  float cy = cos(v_yaw);
  float sy = sin(v_yaw);
  normal = vec3(normal.x * cy - normal.y * sy, normal.x * sy + normal.y * cy, normal.z);
  normal = normalize(normal);
  float depth = depthSum * invWeight;
  float ao = aoSum * invWeight;

  // Push the fragment along the view direction to its baked depth so depth testing matches the silhouette.
  vec3 worldYards = v_center + v_forward * ((depth - 0.5) * 2.0 * v_half * v_scale);
  vec3 world = vec3(worldYards.xy / u_extentYards, worldYards.z * u_exaggeration / u_extentYards);
  vec4 clip = u_matrix * vec4(world, 1.0);
  float ndcZ = clip.z / clip.w;
  gl_FragDepth = clamp(
    gl_DepthRange.near + (ndcZ * 0.5 + 0.5) * gl_DepthRange.diff,
    gl_DepthRange.near,
    gl_DepthRange.far
  );

  float ndotl = max(dot(normal, SUN_DIR), 0.0);
  float hemi = clamp(normal.z * 0.5 + 0.5, 0.0, 1.0);
  vec3 ambient = mix(GROUND_AMBIENT, SKY_AMBIENT, hemi);
  float occlusion = mix(0.75, 1.0, ao);
  float direct = mix(0.85, 1.0, ao);
  vec3 lit = color * (ambient * occlusion + SUN_COLOR * ndotl * direct);
  lit += color * vec3(0.22, 0.28, 0.12) * pow(clamp(dot(-normal, SUN_DIR), 0.0, 1.0), 2.0) * 0.25;
  fragColor = vec4(clamp(lit, 0.0, 1.0), 1.0);
}`;

const SHADOW_VERTEX_SOURCE = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec3 a_rtc;
layout(location = 3) in float a_scale;
layout(location = 4) in float a_half;
layout(location = 9) in float a_height;
layout(location = 10) in float a_lodBias;

uniform mat4 u_matrix;
uniform vec3 u_tileCenter;
uniform float u_extentYards;
uniform float u_exaggeration;
uniform vec2 u_viewport;
uniform vec2 u_lodRange;
uniform float u_lodHysteresis;
uniform float u_zoomFade;
uniform float u_pageFade;

out vec2 v_uv;
out float v_lodFade;

void main() {
  vec3 base = vec3(u_tileCenter.xy + a_rtc.xy, a_rtc.z);
  vec4 clipBase = u_matrix * vec4(base.xy / u_extentYards, base.z * u_exaggeration / u_extentYards, 1.0);
  if (clipBase.w > 0.0) {
    vec2 ndcCheck = clipBase.xy / clipBase.w;
    if (abs(ndcCheck.x) > 1.35 || abs(ndcCheck.y) > 1.35) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      v_lodFade = 0.0;
      return;
    }
  }
  float span = a_height * a_scale;
  vec3 topYards = base + vec3(0.0, 0.0, span);
  vec3 sideYards = base + vec3(span, 0.0, 0.0);
  vec4 clipTop = u_matrix * vec4(topYards.xy / u_extentYards, topYards.z * u_exaggeration / u_extentYards, 1.0);
  vec4 clipSide = u_matrix * vec4(sideYards.xy / u_extentYards, sideYards.z * u_exaggeration / u_extentYards, 1.0);
  float pixelSize;
  if (clipBase.w <= 0.0 || clipTop.w <= 0.0 || clipSide.w <= 0.0) {
    pixelSize = u_lodRange.y + 1.0;
  } else {
    vec2 ndcBase = clipBase.xy / clipBase.w;
    vec2 ndcTop = clipTop.xy / clipTop.w;
    vec2 ndcSide = clipSide.xy / clipSide.w;
    float vertPx = length((ndcTop - ndcBase) * 0.5 * u_viewport);
    float horizPx = length((ndcSide - ndcBase) * 0.5 * u_viewport);
    pixelSize = max(vertPx, horizPx);
  }
  float effectivePx = pixelSize + a_lodBias - u_lodHysteresis;
  if (effectivePx <= u_lodRange.x) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    v_lodFade = 0.0;
    return;
  }
  v_lodFade = clamp((effectivePx - u_lodRange.x) / max(u_lodRange.y - u_lodRange.x, 0.001), 0.0, 1.0)
    * u_zoomFade
    * u_pageFade;
  v_uv = a_corner * 2.0;

  float radius = a_half * a_scale * 0.9;
  vec3 worldYards = base + vec3(v_uv.x * radius, v_uv.y * radius, 0.14);
  vec3 world = vec3(worldYards.xy / u_extentYards, worldYards.z * u_exaggeration / u_extentYards);
  gl_Position = u_matrix * vec4(world, 1.0);
}`;

const SHADOW_FRAGMENT_SOURCE = `#version 300 es
precision highp float;

in vec2 v_uv;
in float v_lodFade;

out vec4 fragColor;

void main() {
  float r2 = dot(v_uv, v_uv);
  if (r2 >= 1.0) {
    discard;
  }
  float a = smoothstep(1.0, 0.0, r2) * 0.34 * v_lodFade;
  fragColor = vec4(0.05, 0.07, 0.05, a);
}`;

const MESH_VERTEX_SOURCE = `#version 300 es
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in vec3 a_normal;
layout(location = 3) in float a_ao;
layout(location = 4) in vec4 a_color;

layout(location = 5) in vec3 a_instPos;
layout(location = 6) in float a_instYaw;
layout(location = 7) in float a_instScale;
layout(location = 8) in float a_instHeight;
layout(location = 9) in float a_instLodBias;

uniform mat4 u_matrix;
uniform float u_extentYards;
uniform float u_exaggeration;
uniform vec2 u_viewport;
uniform vec2 u_lodRange;
uniform float u_lodHysteresis;
uniform vec2 u_nearRange;
uniform float u_atlasGrid;

out vec2 v_uv;
out vec3 v_normal;
out float v_ao;
out vec4 v_color;
out float v_nearFade;
flat out vec2 v_cell;

void main() {
  float span = a_instHeight * a_instScale;
  vec3 topYards = a_instPos + vec3(0.0, 0.0, span);
  vec3 sideYards = a_instPos + vec3(span, 0.0, 0.0);
  vec4 clipBase = u_matrix * vec4(a_instPos.xy / u_extentYards, a_instPos.z * u_exaggeration / u_extentYards, 1.0);
  vec4 clipTop = u_matrix * vec4(topYards.xy / u_extentYards, topYards.z * u_exaggeration / u_extentYards, 1.0);
  vec4 clipSide = u_matrix * vec4(sideYards.xy / u_extentYards, sideYards.z * u_exaggeration / u_extentYards, 1.0);
  float pixelSize;
  if (clipBase.w <= 0.0 || clipTop.w <= 0.0 || clipSide.w <= 0.0) {
    pixelSize = u_lodRange.y + 1.0;
  } else {
    vec2 ndcBase = clipBase.xy / clipBase.w;
    vec2 ndcTop = clipTop.xy / clipTop.w;
    vec2 ndcSide = clipSide.xy / clipSide.w;
    float vertPx = length((ndcTop - ndcBase) * 0.5 * u_viewport);
    float horizPx = length((ndcSide - ndcBase) * 0.5 * u_viewport);
    pixelSize = max(vertPx, horizPx);
  }
  float effectivePx = pixelSize + a_instLodBias - u_lodHysteresis;
  v_nearFade = clamp((effectivePx - u_nearRange.x) / max(u_nearRange.y - u_nearRange.x, 0.001), 0.0, 1.0);
  if (v_nearFade <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }

  float c = cos(a_instYaw);
  float s = sin(a_instYaw);
  vec3 scaled = a_pos * a_instScale;
  vec3 rotatedPos = vec3(scaled.x * c - scaled.y * s, scaled.x * s + scaled.y * c, scaled.z);
  vec3 worldYards = a_instPos + rotatedPos;
  v_normal = normalize(vec3(a_normal.x * c - a_normal.y * s, a_normal.x * s + a_normal.y * c, a_normal.z));
  v_uv = a_uv;
  v_ao = a_ao;
  v_color = a_color;
  if (u_atlasGrid > 1.5) {
    float cellIdx = floor(a_color.a * 255.0 + 0.5);
    v_cell = vec2(mod(cellIdx, u_atlasGrid), floor(cellIdx / u_atlasGrid));
  } else {
    v_cell = vec2(0.0);
  }

  vec3 world = vec3(worldYards.xy / u_extentYards, worldYards.z * u_exaggeration / u_extentYards);
  gl_Position = u_matrix * vec4(world, 1.0);
}`;

const MESH_FRAGMENT_SOURCE = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec3 v_normal;
in float v_ao;
in vec4 v_color;
in float v_nearFade;
flat in vec2 v_cell;

uniform sampler2D u_atlas;
uniform sampler2D u_blueNoise;
uniform float u_alphaClamp;
uniform float u_atlasGrid;

out vec4 fragColor;

const vec3 SUN_DIR = normalize(vec3(-0.70710678, -0.70710678, 0.85));
const vec3 SUN_COLOR = vec3(0.58, 0.55, 0.48);
const vec3 SKY_AMBIENT = vec3(0.55, 0.53, 0.50);
const vec3 GROUND_AMBIENT = vec3(0.32, 0.34, 0.40);

void main() {
  if (v_nearFade < 1.0) {
    float bnNear = texelFetch(u_blueNoise, ivec2(gl_FragCoord.xy + vec2(11.0, 29.0)) & 63, 0).r;
    if (v_nearFade < bnNear) {
      discard;
    }
  }
  vec4 texel;
  if (u_atlasGrid > 1.5) {
    vec2 halfTexel = 0.5 / vec2(textureSize(u_atlas, 0));
    vec2 inset = halfTexel * u_atlasGrid;
    vec2 localUv = mix(inset, vec2(1.0) - inset, fract(v_uv));
    vec2 atlasUv = (v_cell + localUv) / u_atlasGrid;
    texel = textureGrad(u_atlas, atlasUv, dFdx(v_uv) / u_atlasGrid, dFdy(v_uv) / u_atlasGrid);
  } else {
    texel = texture(u_atlas, v_uv);
  }
  float bnAlpha = texelFetch(u_blueNoise, ivec2(gl_FragCoord.xy + vec2(19.0, 41.0)) & 63, 0).r;
  float threshold = u_alphaClamp + (bnAlpha - 0.5) * 0.12;
  if (texel.a < threshold) {
    discard;
  }

  vec3 normal = normalize(gl_FrontFacing ? v_normal : -v_normal);
  vec3 color = texel.rgb * v_color.rgb;
  float ndotl = max(dot(normal, SUN_DIR), 0.0);
  float hemi = clamp(normal.z * 0.5 + 0.5, 0.0, 1.0);
  vec3 ambient = mix(GROUND_AMBIENT, SKY_AMBIENT, hemi);
  float occlusion = mix(0.75, 1.0, v_ao);
  float direct = mix(0.85, 1.0, v_ao);
  vec3 lit = color * (ambient * occlusion + SUN_COLOR * ndotl * direct);
  lit += color * vec3(0.22, 0.28, 0.12) * pow(clamp(dot(-normal, SUN_DIR), 0.0, 1.0), 2.0) * 0.25;
  fragColor = vec4(clamp(lit, 0.0, 1.0), 1.0);
}`;

/** One atlas page with its GPU textures once decoded. */
interface PageResources {
  readonly info: FoliagePageData;
  albedo: WebGLTexture | null;
  surface: WebGLTexture | null;
  /** VRAM held by {@link albedo} and {@link surface} while the page is ready, in bytes. */
  vramBytes: number;
  readyAtMs: number | null;
  status: "idle" | "loading" | "ready" | "error";
  /** True when the page was dropped by the VRAM budget and has not been requested again since. */
  evicted: boolean;
  /** Frame counter value of the most recent render that referenced this page. */
  lastUsedFrame: number;
  /**
   * Smallest horizontal distance, in yards, from the camera to a tile referencing this page in
   * {@link lastUsedFrame}.
   */
  priorityYards: number;
}

/** Pending time-sliced KTX2 upload for one atlas page. */
interface PendingPageUpload {
  readonly pageIndex: number;
  readonly albedo: Ktx2ArrayUploader;
  readonly surface: Ktx2ArrayUploader;
  readonly pageBytes: number;
  readonly vramBytes: number;
  readonly transcodeMs: number;
  readonly layers: number;
  readonly levels: number;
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
  readonly cpuInstances: Float32Array;
  /** Value of the page frame counter when this tile last drew at least one group (for the debug overlay). */
  lastDrawnFrame: number;
}

/** Near-camera 3D mesh entry in the LRU cache. */
interface NearMeshEntry {
  status: "idle" | "loading" | "ready" | "error";
  vao: WebGLVertexArrayObject | null;
  vbo: WebGLBuffer | null;
  ibo: WebGLBuffer | null;
  instanceVbo: WebGLBuffer | null;
  instanceCapacity: number;
  atlasTex: WebGLTexture | null;
  indexCount: number;
  indexType: number;
  atlasGrid: number;
  vramBytes: number;
}

/** Shader uniform locations for the impostor pass. */
interface FoliageUniforms {
  readonly matrix: WebGLUniformLocation | null;
  readonly tileCenter: WebGLUniformLocation | null;
  readonly camera: WebGLUniformLocation | null;
  readonly extentYards: WebGLUniformLocation | null;
  readonly exaggeration: WebGLUniformLocation | null;
  readonly viewport: WebGLUniformLocation | null;
  readonly lodRange: WebGLUniformLocation | null;
  readonly lodHysteresis: WebGLUniformLocation | null;
  readonly nearRange: WebGLUniformLocation | null;
  readonly meshReadyTex: WebGLUniformLocation | null;
  readonly zoomFade: WebGLUniformLocation | null;
  readonly pageFade: WebGLUniformLocation | null;
  readonly nearEnabled: WebGLUniformLocation | null;
  readonly albedo: WebGLUniformLocation | null;
  readonly surface: WebGLUniformLocation | null;
  readonly blueNoise: WebGLUniformLocation | null;
  readonly alphaClamp: WebGLUniformLocation | null;
  readonly parallax: WebGLUniformLocation | null;
}

/** Shader uniform locations for the contact-shadow pass. */
interface ShadowUniforms {
  readonly matrix: WebGLUniformLocation | null;
  readonly tileCenter: WebGLUniformLocation | null;
  readonly extentYards: WebGLUniformLocation | null;
  readonly exaggeration: WebGLUniformLocation | null;
  readonly viewport: WebGLUniformLocation | null;
  readonly lodRange: WebGLUniformLocation | null;
  readonly lodHysteresis: WebGLUniformLocation | null;
  readonly zoomFade: WebGLUniformLocation | null;
  readonly pageFade: WebGLUniformLocation | null;
}

/** Shader uniform locations for the near-camera 3D mesh pass. */
interface NearMeshUniforms {
  readonly matrix: WebGLUniformLocation | null;
  readonly extentYards: WebGLUniformLocation | null;
  readonly exaggeration: WebGLUniformLocation | null;
  readonly viewport: WebGLUniformLocation | null;
  readonly lodRange: WebGLUniformLocation | null;
  readonly lodHysteresis: WebGLUniformLocation | null;
  readonly nearRange: WebGLUniformLocation | null;
  readonly atlas: WebGLUniformLocation | null;
  readonly blueNoise: WebGLUniformLocation | null;
  readonly alphaClamp: WebGLUniformLocation | null;
  readonly atlasGrid: WebGLUniformLocation | null;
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
  /** Atlas pages currently holding GPU textures (same set as `pagesReady`). */
  readonly pagesResident: number;
  /** Atlas pages waiting in the download queue, not yet in flight. */
  readonly pagesQueued: number;
  /** Cumulative count of ready atlas pages evicted to honour the VRAM budget since the layer was added. */
  readonly pagesEvicted: number;
  readonly vramBytes: number;
  readonly transcodeMs: number;
  readonly meshesReady: number;
  readonly meshesLoading: number;
  readonly meshesError: number;
  readonly meshVramBytes: number;
  readonly tilesTotal: number;
  readonly tilesLoaded: number;
  readonly tilesVisible: number;
  readonly instancesTotal: number;
  readonly instancesDrawn: number;
  readonly drawCalls: number;
  readonly meshInstancesDrawn: number;
  readonly meshDrawCalls: number;
  readonly shadowDrawCalls: number;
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
  readonly initialSettings?: Partial<FoliageRenderSettings>;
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
   * Update one or more live foliage rendering settings and schedule a repaint.
   *
   * @param partial - Partial settings fields to merge and clamp.
   */
  setSettings(partial: Partial<FoliageRenderSettings>): void;
  /**
   * Read the current foliage layer VRAM, transcode, tile, instance, and LOD statistics.
   *
   * @returns Snapshot of runtime foliage metrics.
   */
  getStats(): FoliageLayerStats;
  /**
   * Read a snapshot of the tiles in the viewport and of every atlas page, for the "Show loading chunks" overlay.
   * Read-only: it allocates only when called, so nothing runs per frame while the overlay is off.
   *
   * @returns Viewport tiles with their bounds in world cells (one ADT each) and states, all atlas pages with their
   * states, the page VRAM against its budget, and the downloads in flight. Empty tile list before the index is read.
   */
  getDebugChunks(): FoliageDebugSnapshot;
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
  let settings: FoliageRenderSettings = normalizeFoliageSettings(
    DEFAULT_FOLIAGE_SETTINGS,
    options.initialSettings,
  );
  let removed = false;
  /** Last camera centre (world units) recovered from a valid matrix; reused when a frame's matrix is degenerate. */
  let lastCameraWorld: [number, number, number] = [0, 0, 0];
  /** True while consecutive frames fail to recover the camera, so the warning is logged once per failure streak. */
  let cameraFallbackActive = false;

  let mapRef: MapLibreMap | null = null;
  let glRef: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let uniforms: FoliageUniforms | null = null;
  let shadowProgram: WebGLProgram | null = null;
  let shadowUniforms: ShadowUniforms | null = null;
  let meshProgram: WebGLProgram | null = null;
  let meshUniforms: NearMeshUniforms | null = null;
  let quadBuffer: WebGLBuffer | null = null;
  let blueNoiseTex: WebGLTexture | null = null;
  let meshReadyTex: WebGLTexture | null = null;

  let index: FoliageIndexData | null = null;
  const speciesByIndex = new Map<number, FoliageSpeciesData>();
  const pages = new Map<number, PageResources>();
  const pageQueue: number[] = [];
  const pageUploadQueue: PendingPageUpload[] = [];
  /** Abort controllers of atlas page downloads and transcodes currently in flight, keyed by page index. */
  const pageLoads = new Map<number, AbortController>();
  let pageInFlight = 0;
  /** Monotonic counter advanced once per render; drives page staleness, LRU order and eviction. */
  let pageFrame = 0;
  let pagesEvicted = 0;
  /** True while resident pages exceed the VRAM budget and the warning for this streak has been logged. */
  let pageBudgetWarned = false;
  const tiles: GpuTile[] = [];
  const nearMeshes = new Map<number, NearMeshEntry>();
  const meshQueue: number[] = [];
  let meshInFlight = 0;
  /** `.wti` tile downloads in flight (for the debug overlay's request count). */
  let tileFetchesInFlight = 0;
  /** Files of `.wti` tiles whose download or parse failed. */
  const failedTileFiles = new Set<string>();
  const meshReadyLut = new Uint8Array(MAX_SPECIES_LUT);
  let meshReadyDirty = false;
  let nearBatchBuffer = new Float32Array(256 * NEAR_INSTANCE_FLOATS);
  let target: Ktx2Target | null = null;
  let assetWorld: { importedAtMs?: number | null } = options.world;

  let tilesSettled = 0;
  let tilesTotal = 0;
  let bytesLoaded = 0;
  let vramBytes = 0;
  let transcodeMs = 0;
  let meshVramBytes = 0;
  let instancesTotal = 0;
  let tilesVisible = 0;
  let instancesDrawn = 0;
  let drawCalls = 0;
  let meshInstancesDrawn = 0;
  let meshDrawCalls = 0;
  let shadowDrawCalls = 0;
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

  function releaseNearMeshEntry(gl: WebGL2RenderingContext, speciesId: number, entry: NearMeshEntry): void {
    if (entry.vao !== null) {
      gl.deleteVertexArray(entry.vao);
    }
    if (entry.vbo !== null) {
      gl.deleteBuffer(entry.vbo);
    }
    if (entry.ibo !== null) {
      gl.deleteBuffer(entry.ibo);
    }
    if (entry.instanceVbo !== null) {
      gl.deleteBuffer(entry.instanceVbo);
    }
    if (entry.atlasTex !== null) {
      gl.deleteTexture(entry.atlasTex);
    }
    meshVramBytes = Math.max(0, meshVramBytes - entry.vramBytes);
    entry.vao = null;
    entry.vbo = null;
    entry.ibo = null;
    entry.instanceVbo = null;
    entry.instanceCapacity = 0;
    entry.atlasTex = null;
    entry.vramBytes = 0;
    if (speciesId >= 0 && speciesId < MAX_SPECIES_LUT && meshReadyLut[speciesId] !== 0) {
      meshReadyLut[speciesId] = 0;
      meshReadyDirty = true;
    }
  }

  function evictLruNearMeshes(gl: WebGL2RenderingContext): void {
    let readyCount = 0;
    for (const entry of nearMeshes.values()) {
      if (entry.status === "ready") {
        readyCount += 1;
      }
    }
    if (readyCount <= MAX_NEAR_MESHES) {
      return;
    }
    for (const [candidateId, candidate] of nearMeshes) {
      if (readyCount <= MAX_NEAR_MESHES) {
        break;
      }
      if (candidate.status !== "ready") {
        continue;
      }
      nearMeshes.delete(candidateId);
      releaseNearMeshEntry(gl, candidateId, candidate);
      readyCount -= 1;
    }
  }

  function touchNearMesh(speciesId: number): NearMeshEntry | undefined {
    const entry = nearMeshes.get(speciesId);
    if (entry !== undefined) {
      nearMeshes.delete(speciesId);
      nearMeshes.set(speciesId, entry);
    }
    return entry;
  }

  async function fetchAndUploadSpeciesMesh(speciesId: number): Promise<void> {
    const entry = nearMeshes.get(speciesId);
    if (entry === undefined || entry.status !== "loading" || removed || glRef === null) {
      return;
    }
    const gl = glRef;
    try {
      const [meshBuffer, atlasBuffer] = await Promise.all([
        fetchBytes(foliageSpeciesMeshUrl("/tiles/foliage", speciesId, assetWorld.importedAtMs)),
        fetchBytes(foliageSpeciesAtlasUrl("/tiles/foliage", speciesId, assetWorld.importedAtMs)),
      ]);
      if (removed || glRef === null) {
        return;
      }
      const parsed = parseWmesh(meshBuffer);
      const bitmap = await decodeWebpBitmap(atlasBuffer);
      try {
        if (removed || glRef === null) {
          return;
        }
        const vao = gl.createVertexArray();
        const vbo = gl.createBuffer();
        const ibo = gl.createBuffer();
        const instanceVbo = gl.createBuffer();
        const atlasTex = gl.createTexture();
        if (vao === null || vbo === null || ibo === null || instanceVbo === null || atlasTex === null) {
          throw new Error(`could not allocate GPU resources for foliage mesh ${speciesId}`);
        }

        gl.bindVertexArray(vao);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, parsed.vertices, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(0);
        gl.vertexAttribPointer(0, 3, gl.FLOAT, false, WMSH_VERTEX_SIZE, 0);
        gl.vertexAttribDivisor(0, 0);
        gl.enableVertexAttribArray(1);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, WMSH_VERTEX_SIZE, 12);
        gl.vertexAttribDivisor(1, 0);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 3, gl.BYTE, true, WMSH_VERTEX_SIZE, 20);
        gl.vertexAttribDivisor(2, 0);
        gl.enableVertexAttribArray(3);
        gl.vertexAttribPointer(3, 1, gl.UNSIGNED_BYTE, true, WMSH_VERTEX_SIZE, 23);
        gl.vertexAttribDivisor(3, 0);
        gl.enableVertexAttribArray(4);
        gl.vertexAttribPointer(4, 4, gl.UNSIGNED_BYTE, true, WMSH_VERTEX_SIZE, 24);
        gl.vertexAttribDivisor(4, 0);

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, parsed.indices, gl.STATIC_DRAW);

        gl.bindBuffer(gl.ARRAY_BUFFER, instanceVbo);
        gl.enableVertexAttribArray(5);
        gl.vertexAttribPointer(5, 3, gl.FLOAT, false, NEAR_INSTANCE_STRIDE, 0);
        gl.vertexAttribDivisor(5, 1);
        gl.enableVertexAttribArray(6);
        gl.vertexAttribPointer(6, 1, gl.FLOAT, false, NEAR_INSTANCE_STRIDE, 12);
        gl.vertexAttribDivisor(6, 1);
        gl.enableVertexAttribArray(7);
        gl.vertexAttribPointer(7, 1, gl.FLOAT, false, NEAR_INSTANCE_STRIDE, 16);
        gl.vertexAttribDivisor(7, 1);
        gl.enableVertexAttribArray(8);
        gl.vertexAttribPointer(8, 1, gl.FLOAT, false, NEAR_INSTANCE_STRIDE, 20);
        gl.vertexAttribDivisor(8, 1);
        gl.enableVertexAttribArray(9);
        gl.vertexAttribPointer(9, 1, gl.FLOAT, false, NEAR_INSTANCE_STRIDE, 24);
        gl.vertexAttribDivisor(9, 1);
        gl.bindVertexArray(null);

        gl.bindTexture(gl.TEXTURE_2D, atlasTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap as TexImageSource);
        const wrapMode = parsed.atlasGrid >= 2 ? gl.CLAMP_TO_EDGE : gl.REPEAT;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapMode);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapMode);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.bindTexture(gl.TEXTURE_2D, null);

        const texWidth = Math.max(1, bitmap.width);
        const texHeight = Math.max(1, bitmap.height);
        const entryBytes =
          parsed.vertices.byteLength + parsed.indices.byteLength + Math.round(texWidth * texHeight * 4 * 1.33);

        entry.vao = vao;
        entry.vbo = vbo;
        entry.ibo = ibo;
        entry.instanceVbo = instanceVbo;
        entry.instanceCapacity = 0;
        entry.atlasTex = atlasTex;
        entry.indexCount = parsed.indexCount;
        entry.indexType = parsed.indexIsU32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
        entry.atlasGrid = parsed.atlasGrid;
        entry.vramBytes = entryBytes;
        entry.status = "ready";
        meshVramBytes += entryBytes;
        if (speciesId >= 0 && speciesId < MAX_SPECIES_LUT) {
          meshReadyLut[speciesId] = 255;
          meshReadyDirty = true;
        }
        touchNearMesh(speciesId);
        evictLruNearMeshes(gl);
        requestRepaint();
      } finally {
        bitmap.close();
      }
    } catch (error: unknown) {
      entry.status = "error";
      log.warn("foliage near mesh failed", { speciesId, error });
    }
  }

  function pumpMeshQueue(): void {
    if (removed || glRef === null) {
      return;
    }
    while (meshInFlight < MESH_FETCH_CONCURRENCY && meshQueue.length > 0) {
      const nextSpecies = meshQueue.shift();
      if (nextSpecies === undefined) {
        continue;
      }
      meshInFlight += 1;
      void fetchAndUploadSpeciesMesh(nextSpecies).finally(() => {
        meshInFlight = Math.max(0, meshInFlight - 1);
        pumpMeshQueue();
      });
    }
  }

  function requestSpeciesMesh(speciesId: number): void {
    if (!index?.hasMeshes || removed || speciesId < 0 || speciesId >= MAX_SPECIES_LUT) {
      return;
    }
    if (touchNearMesh(speciesId) !== undefined) {
      return;
    }
    nearMeshes.set(speciesId, {
      status: "loading",
      vao: null,
      vbo: null,
      ibo: null,
      instanceVbo: null,
      instanceCapacity: 0,
      atlasTex: null,
      indexCount: 0,
      indexType: 0,
      atlasGrid: 1,
      vramBytes: 0,
    });
    meshQueue.push(speciesId);
    pumpMeshQueue();
  }

  /**
   * Compute the smooth 280 ms fade-in alpha factor for a newly ready atlas page.
   *
   * @param page - Atlas page entry.
   * @param nowMs - Current `performance.now()` timestamp.
   * @returns Value in `[0, 1]`.
   */
  function computePageFade(page: PageResources, nowMs: number): number {
    if (page.readyAtMs === null) {
      return 1.0;
    }
    return Math.min(1.0, Math.max(0.0, (nowMs - page.readyAtMs) / PAGE_FADE_DURATION_MS));
  }

  /**
   * Whether an atlas page has gone unreferenced for long enough that its pending work should be cancelled.
   *
   * @param page - Atlas page entry.
   * @returns True when the page was last referenced at least {@link PAGE_QUEUE_STALE_FRAMES} frames ago.
   */
  function isPageStale(page: PageResources): boolean {
    return pageFrame - page.lastUsedFrame >= PAGE_QUEUE_STALE_FRAMES;
  }

  /**
   * Record that a visible tile references an atlas page in the current frame, keeping the nearest tile distance.
   *
   * @param pageIndex - Atlas page index referenced by a visible draw group.
   * @param distanceYards - Horizontal distance from the camera to the referencing tile centre, in yards.
   * @returns The page entry, or `undefined` when the page index is unknown.
   */
  function touchPage(pageIndex: number, distanceYards: number): PageResources | undefined {
    const entry = pages.get(pageIndex);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.lastUsedFrame !== pageFrame) {
      entry.lastUsedFrame = pageFrame;
      entry.priorityYards = distanceYards;
    } else if (distanceYards < entry.priorityYards) {
      entry.priorityYards = distanceYards;
    }
    return entry;
  }

  /**
   * Abort every in-flight atlas page download and transcode and forget their controllers.
   */
  function abortPageLoads(): void {
    for (const controller of pageLoads.values()) {
      controller.abort();
    }
    pageLoads.clear();
  }

  /**
   * Begin a new page usage frame. Called once per render before any tile is examined, so that stale work is
   * pruned even when nothing is drawn.
   */
  function beginPageFrame(): void {
    pageFrame += 1;
    pumpPageQueue();
  }

  /**
   * Cancel atlas page work that no visible tile has referenced for {@link PAGE_QUEUE_STALE_FRAMES} frames.
   *
   * Queued pages return to `"idle"` and leave the queue, in-flight downloads are aborted and return to `"idle"`,
   * and pages waiting for GPU upload are discarded together with their uploaders. Emits one debug log per batch.
   */
  function prunePageWork(): void {
    let prunedQueued = 0;
    for (let position = pageQueue.length - 1; position >= 0; position -= 1) {
      const pageIndex = pageQueue[position]!;
      const entry = pages.get(pageIndex);
      if (entry === undefined || isPageStale(entry)) {
        pageQueue.splice(position, 1);
        if (entry !== undefined) {
          entry.status = "idle";
        }
        prunedQueued += 1;
      }
    }

    let prunedLoads = 0;
    for (const [pageIndex, controller] of pageLoads) {
      const entry = pages.get(pageIndex);
      if (entry === undefined || isPageStale(entry)) {
        pageLoads.delete(pageIndex);
        controller.abort();
        if (entry !== undefined) {
          entry.status = "idle";
        }
        prunedLoads += 1;
      }
    }

    let prunedUploads = 0;
    for (let position = pageUploadQueue.length - 1; position >= 0; position -= 1) {
      const pending = pageUploadQueue[position]!;
      const entry = pages.get(pending.pageIndex);
      if (entry === undefined || isPageStale(entry)) {
        pageUploadQueue.splice(position, 1);
        if (glRef !== null) {
          releasePendingUpload(glRef, pending);
        }
        if (entry !== undefined) {
          entry.status = "idle";
        }
        prunedUploads += 1;
      }
    }

    const pruned = prunedQueued + prunedLoads + prunedUploads;
    if (pruned > 0) {
      log.debug("foliage pages pruned", {
        queued: prunedQueued,
        inFlight: prunedLoads,
        uploads: prunedUploads,
        frame: pageFrame,
      });
    }
  }

  /**
   * Remove and return the queued atlas page whose nearest referencing tile is closest to the camera.
   *
   * @returns The page index, or `undefined` when the queue is empty.
   */
  function takeNearestQueuedPage(): number | undefined {
    let bestPosition = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let position = 0; position < pageQueue.length; position += 1) {
      const distance = pages.get(pageQueue[position]!)?.priorityYards ?? Number.POSITIVE_INFINITY;
      if (bestPosition < 0 || distance < bestDistance) {
        bestPosition = position;
        bestDistance = distance;
      }
    }
    if (bestPosition < 0) {
      return undefined;
    }
    const [nextPage] = pageQueue.splice(bestPosition, 1);
    return nextPage;
  }

  /**
   * Prune stale atlas page work, then start the nearest queued downloads, up to {@link PAGE_FETCH_CONCURRENCY}.
   */
  function pumpPageQueue(): void {
    if (removed || glRef === null) {
      return;
    }
    prunePageWork();
    while (pageInFlight < PAGE_FETCH_CONCURRENCY && pageQueue.length > 0) {
      const nextPage = takeNearestQueuedPage();
      if (nextPage === undefined) {
        break;
      }
      pageInFlight += 1;
      void loadPage(nextPage);
    }
  }

  /**
   * Evict one ready atlas page: delete its textures, return it to `"idle"` and log the freed VRAM.
   *
   * @param gl - WebGL2 context that owns the page textures.
   * @param page - Ready page to evict.
   */
  function evictPage(gl: WebGL2RenderingContext, page: PageResources): void {
    if (page.albedo !== null) {
      gl.deleteTexture(page.albedo);
    }
    if (page.surface !== null) {
      gl.deleteTexture(page.surface);
    }
    const freedBytes = page.vramBytes;
    vramBytes = Math.max(0, vramBytes - freedBytes);
    page.albedo = null;
    page.surface = null;
    page.vramBytes = 0;
    page.readyAtMs = null;
    page.status = "idle";
    page.evicted = true;
    pagesEvicted += 1;
    log.info("foliage page evicted", {
      page: page.info.index,
      freedMb: Math.round((freedBytes / MIB) * 10) / 10,
      lastUsedFrame: page.lastUsedFrame,
      frame: pageFrame,
    });
  }

  /**
   * Find the least-recently-used ready page that was not referenced in the current frame.
   *
   * @returns The eviction candidate, or `undefined` when every ready page is in use.
   */
  function findEvictionCandidate(): PageResources | undefined {
    let candidate: PageResources | undefined;
    for (const page of pages.values()) {
      if (page.status !== "ready" || page.lastUsedFrame === pageFrame) {
        continue;
      }
      if (candidate === undefined || page.lastUsedFrame < candidate.lastUsedFrame) {
        candidate = page;
      }
    }
    return candidate;
  }

  /**
   * Evict least-recently-used ready pages until resident page VRAM fits the configured budget.
   *
   * Pages referenced in the current frame are never evicted. When only such pages remain above the budget the layer
   * stays over budget and logs a single warning for the streak.
   *
   * @param gl - WebGL2 context that owns the page textures.
   */
  function enforcePageVramBudget(gl: WebGL2RenderingContext): void {
    const budgetBytes = settings.pageVramBudgetMb * MIB;
    while (vramBytes > budgetBytes) {
      const victim = findEvictionCandidate();
      if (victim === undefined) {
        break;
      }
      evictPage(gl, victim);
    }
    if (vramBytes <= budgetBytes) {
      pageBudgetWarned = false;
      return;
    }
    if (!pageBudgetWarned) {
      pageBudgetWarned = true;
      log.warn("foliage page VRAM over budget; every resident page is in use this frame", {
        vramMb: Math.round((vramBytes / MIB) * 10) / 10,
        budgetMb: settings.pageVramBudgetMb,
        frame: pageFrame,
      });
    }
  }

  /**
   * Enqueue an `"idle"` atlas page for on-demand download and transcode.
   *
   * @param pageIndex - Atlas page index referenced by a visible draw group.
   */
  function requestPage(pageIndex: number): void {
    if (removed || glRef === null) {
      return;
    }
    const entry = pages.get(pageIndex);
    if (entry === undefined || entry.status !== "idle") {
      return;
    }
    entry.status = "loading";
    entry.evicted = false;
    pageQueue.push(pageIndex);
    pumpPageQueue();
  }

  /**
   * Finalize an atlas page once both its albedo and surface textures have completed uploading.
   *
   * @param pending - Completed page upload entry.
   */
  function finalizePageUpload(pending: PendingPageUpload): void {
    if (removed) {
      return;
    }
    const entry = pages.get(pending.pageIndex);
    if (entry === undefined || entry.status !== "loading" || glRef === null) {
      if (glRef !== null) {
        releasePendingUpload(glRef, pending);
      }
      return;
    }
    entry.albedo = pending.albedo.handle;
    entry.surface = pending.surface.handle;
    entry.vramBytes = pending.vramBytes;
    entry.readyAtMs = performance.now();
    entry.status = "ready";
    bytesLoaded += pending.pageBytes;
    vramBytes += pending.vramBytes;
    transcodeMs += pending.transcodeMs;
    log.info("foliage page ready", {
      page: entry.info.index,
      layers: pending.layers,
      levels: pending.levels,
    });
    enforcePageVramBudget(glRef);
    emitProgress(true, tilesSettled >= tilesTotal && tilesTotal > 0);
  }

  /**
   * Advance at most one time-sliced KTX2 texture upload step per frame and schedule a repaint while pending.
   */
  function advancePageUploadQueue(): void {
    if (removed || pageUploadQueue.length === 0) {
      return;
    }
    const head = pageUploadQueue[0]!;
    if (!head.albedo.done) {
      head.albedo.step();
    } else if (!head.surface.done) {
      head.surface.step();
    }
    if (head.albedo.done && head.surface.done) {
      pageUploadQueue.shift();
      finalizePageUpload(head);
    }
    if (pageUploadQueue.length > 0) {
      requestRepaint();
    }
  }

  /**
   * Fetch one atlas page, transcode it with Basis Universal, and enqueue it for time-sliced WebGL upload.
   *
   * The download is cancellable: when the page goes stale (see {@link prunePageWork}) or the layer is removed, the
   * controller aborts, the page returns to `"idle"` without an error, and any uploader already created is released.
   *
   * @param pageIndex - Index of the queued page in {@link pages}.
   */
  async function loadPage(pageIndex: number): Promise<void> {
    const entry = pages.get(pageIndex);
    const controller = new AbortController();
    const { signal } = controller;
    pageLoads.set(pageIndex, controller);
    try {
      if (
        entry === undefined ||
        entry.status !== "loading" ||
        removed ||
        glRef === null ||
        target === null
      ) {
        return;
      }
      const gl = glRef;
      const currentTarget = target;
      const [albedoBuffer, surfaceBuffer] = await Promise.all([
        fetchBytes(foliagePageUrl(assetWorld, entry.info.albedo), "bytes", signal),
        fetchBytes(foliagePageUrl(assetWorld, entry.info.surface), "bytes", signal),
      ]);
      if (removed || glRef === null || signal.aborted) {
        return;
      }
      const pageBytes = albedoBuffer.byteLength + surfaceBuffer.byteLength;
      const [albedo, surface] = await Promise.all([
        transcodeKtx2ArrayAsync(albedoBuffer, currentTarget),
        transcodeKtx2ArrayAsync(surfaceBuffer, currentTarget),
      ]);
      if (removed || glRef === null || signal.aborted) {
        // Transcoded data is plain JS memory; no GPU object exists yet, so dropping it is enough.
        return;
      }
      const albedoUploader = createKtx2ArrayUploader(gl, albedo);
      let surfaceUploader: Ktx2ArrayUploader;
      try {
        surfaceUploader = createKtx2ArrayUploader(gl, surface);
      } catch (uploadError: unknown) {
        releaseKtx2Uploader(gl, albedoUploader);
        throw uploadError;
      }
      const pending: PendingPageUpload = {
        pageIndex,
        albedo: albedoUploader,
        surface: surfaceUploader,
        pageBytes,
        vramBytes: albedo.vramBytes + surface.vramBytes,
        transcodeMs: albedo.transcodeMs + surface.transcodeMs,
        layers: albedo.layers,
        levels: albedo.levels.length,
      };
      if (signal.aborted) {
        releasePendingUpload(gl, pending);
        return;
      }
      if (albedoUploader.done && surfaceUploader.done) {
        finalizePageUpload(pending);
      } else {
        pageUploadQueue.push(pending);
      }
    } catch (error: unknown) {
      if (signal.aborted) {
        log.debug("foliage page load aborted", { page: pageIndex, frame: pageFrame });
      } else {
        if (entry !== undefined) {
          entry.status = "error";
        }
        log.warn("foliage page failed", { page: pageIndex, error });
      }
    } finally {
      if (pageLoads.get(pageIndex) === controller) {
        pageLoads.delete(pageIndex);
      }
      pageInFlight = Math.max(0, pageInFlight - 1);
      pumpPageQueue();
      requestRepaint();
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
    const cpuList: number[] = [];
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
        const spanYards = Math.max(heightYards, 2 * half);
        const yawRad = (instance.yaw / 65536) * Math.PI * 2;
        const offset = written * INSTANCE_FLOATS;
        instances[offset] = instance.rtcX;
        instances[offset + 1] = instance.rtcY;
        instances[offset + 2] = instance.rtcZ;
        instances[offset + 3] = yawRad;
        instances[offset + 4] = instance.scale;
        instances[offset + 5] = half;
        instances[offset + 6] = centerZ;
        instances[offset + 7] = species?.layerBase ?? fallback?.layerBase ?? 0;
        instances[offset + 8] = species?.viewsPerSide ?? fallback?.views ?? 8;
        instances[offset + 9] = instance.seed;
        instances[offset + 10] = spanYards;
        instances[offset + 11] = instance.lodBias;
        instances[offset + 12] = instance.species;
        cpuList.push(
          tile.center[0] + instance.rtcX,
          tile.center[1] + instance.rtcY,
          instance.rtcZ,
          yawRad,
          instance.scale,
          spanYards,
          instance.lodBias,
          instance.species,
        );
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
      bindInstanceAttribute(gl, 11, 1, 48);
      gl.bindVertexArray(null);
      instancesTotal += written;
      groups.push({ page: group.page, first: group.firstInstance, count: written, vao, instances: buffer });
    }
    tiles.push({
      wx: tile.tileWx,
      wy: tile.tileWy,
      centerYards: [tile.center[0], tile.center[1]],
      groups,
      cpuInstances: new Float32Array(cpuList),
      lastDrawnFrame: -1,
    });
    tilesSettled += 1;
    bytesLoaded += byteLength;
    emitProgress(false, tilesSettled >= tilesTotal && tilesTotal > 0);
    if (active && visible) {
      requestRepaint();
    }
  }

  /**
   * Download and parse one `.wti` tile.
   *
   * @param file - Tile file name from the index.
   */
  async function loadTile(file: string): Promise<void> {
    tileFetchesInFlight += 1;
    try {
      const buffer = await fetchBytes(foliageTileUrl(assetWorld, file));
      if (removed) {
        return;
      }
      uploadTile(parseWtiTile(buffer), buffer.byteLength);
    } catch (error: unknown) {
      failedTileFiles.add(file);
      tilesSettled += 1;
      log.warn("foliage tile failed", { file, error });
      emitProgress(false, tilesSettled >= tilesTotal);
    } finally {
      tileFetchesInFlight = Math.max(0, tileFetchesInFlight - 1);
    }
  }

  /** Fetch the index, every tile and the atlas pages once the layer is added. */
  async function loadAll(): Promise<void> {
    if (glRef === null) {
      return;
    }
    target = detectKtx2Target(glRef);
    try {
      const indexBuffer = await fetchBytes(foliageIndexUrl(options.world), "json");
      if (removed) {
        return;
      }
      const parsed = parseFoliageIndex(JSON.parse(new TextDecoder().decode(indexBuffer)) as unknown);
      index = parsed;
      // The foliage index carries its own bake timestamp; use it so a rebound atlas is never served stale.
      assetWorld = { importedAtMs: parsed.importedAtMs };
      for (const species of parsed.species) {
        speciesByIndex.set(species.index, species);
      }
      for (const page of parsed.pages) {
        pages.set(page.index, {
          info: page,
          albedo: null,
          surface: null,
          vramBytes: 0,
          readyAtMs: null,
          status: "idle",
          evicted: false,
          lastUsedFrame: -1,
          priorityYards: Number.POSITIVE_INFINITY,
        });
      }
      tilesTotal = parsed.tiles.length;
      log.info("foliage index ready", {
        species: parsed.species.length,
        tiles: parsed.tiles.length,
        pages: parsed.pages.length,
      });
      let orderedTiles = parsed.tiles;
      if (mapRef !== null) {
        const [minWx, minWy, maxWx, maxWy] = visibleCellRect(mapRef, options.world);
        const centerWx = (minWx + maxWx) * 0.5;
        const centerWy = (minWy + maxWy) * 0.5;
        orderedTiles = [...parsed.tiles].sort((a, b) => {
          const da = (a.wx - centerWx) ** 2 + (a.wy - centerWy) ** 2;
          const db = (b.wx - centerWx) ** 2 + (b.wy - centerWy) ** 2;
          return da - db;
        });
      }
      await runPool(
        orderedTiles.map((tile) => tile.file),
        FETCH_CONCURRENCY,
        loadTile,
      );
      emitProgress(true, true);
    } catch (error: unknown) {
      log.warn("foliage index failed", { error });
    }
  }

  return {
    layer: {
      id: "foliage",
      type: "custom",
      renderingMode: "3d",

      onAdd(map, gl) {
        removed = false;
        mapRef = map;
        glRef = gl as WebGL2RenderingContext;
        program = linkShaderProgram(glRef, VERTEX_SOURCE, FRAGMENT_SOURCE, "foliage");
        uniforms = {
          matrix: glRef.getUniformLocation(program, "u_matrix"),
          tileCenter: glRef.getUniformLocation(program, "u_tileCenter"),
          camera: glRef.getUniformLocation(program, "u_camera"),
          extentYards: glRef.getUniformLocation(program, "u_extentYards"),
          exaggeration: glRef.getUniformLocation(program, "u_exaggeration"),
          viewport: glRef.getUniformLocation(program, "u_viewport"),
          lodRange: glRef.getUniformLocation(program, "u_lodRange"),
          lodHysteresis: glRef.getUniformLocation(program, "u_lodHysteresis"),
          nearRange: glRef.getUniformLocation(program, "u_nearRange"),
          meshReadyTex: glRef.getUniformLocation(program, "u_meshReadyTex"),
          zoomFade: glRef.getUniformLocation(program, "u_zoomFade"),
          pageFade: glRef.getUniformLocation(program, "u_pageFade"),
          nearEnabled: glRef.getUniformLocation(program, "u_nearEnabled"),
          albedo: glRef.getUniformLocation(program, "u_albedo"),
          surface: glRef.getUniformLocation(program, "u_surface"),
          blueNoise: glRef.getUniformLocation(program, "u_blueNoise"),
          alphaClamp: glRef.getUniformLocation(program, "u_alphaClamp"),
          parallax: glRef.getUniformLocation(program, "u_parallax"),
        };
        shadowProgram = linkShaderProgram(glRef, SHADOW_VERTEX_SOURCE, SHADOW_FRAGMENT_SOURCE, "foliage-shadow");
        shadowUniforms = {
          matrix: glRef.getUniformLocation(shadowProgram, "u_matrix"),
          tileCenter: glRef.getUniformLocation(shadowProgram, "u_tileCenter"),
          extentYards: glRef.getUniformLocation(shadowProgram, "u_extentYards"),
          exaggeration: glRef.getUniformLocation(shadowProgram, "u_exaggeration"),
          viewport: glRef.getUniformLocation(shadowProgram, "u_viewport"),
          lodRange: glRef.getUniformLocation(shadowProgram, "u_lodRange"),
          lodHysteresis: glRef.getUniformLocation(shadowProgram, "u_lodHysteresis"),
          zoomFade: glRef.getUniformLocation(shadowProgram, "u_zoomFade"),
          pageFade: glRef.getUniformLocation(shadowProgram, "u_pageFade"),
        };
        meshProgram = linkShaderProgram(glRef, MESH_VERTEX_SOURCE, MESH_FRAGMENT_SOURCE, "foliage-mesh");
        meshUniforms = {
          matrix: glRef.getUniformLocation(meshProgram, "u_matrix"),
          extentYards: glRef.getUniformLocation(meshProgram, "u_extentYards"),
          exaggeration: glRef.getUniformLocation(meshProgram, "u_exaggeration"),
          viewport: glRef.getUniformLocation(meshProgram, "u_viewport"),
          lodRange: glRef.getUniformLocation(meshProgram, "u_lodRange"),
          lodHysteresis: glRef.getUniformLocation(meshProgram, "u_lodHysteresis"),
          nearRange: glRef.getUniformLocation(meshProgram, "u_nearRange"),
          atlas: glRef.getUniformLocation(meshProgram, "u_atlas"),
          blueNoise: glRef.getUniformLocation(meshProgram, "u_blueNoise"),
          alphaClamp: glRef.getUniformLocation(meshProgram, "u_alphaClamp"),
          atlasGrid: glRef.getUniformLocation(meshProgram, "u_atlasGrid"),
        };
        quadBuffer = glRef.createBuffer();
        glRef.bindBuffer(glRef.ARRAY_BUFFER, quadBuffer);
        glRef.bufferData(
          glRef.ARRAY_BUFFER,
          new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]),
          glRef.STATIC_DRAW,
        );
        blueNoiseTex = createBlueNoiseTexture(glRef);
        meshReadyLut.fill(0);
        meshReadyDirty = false;
        meshReadyTex = createMeshReadyTexture(glRef, meshReadyLut);
        if (map.getZoom() >= settings.minZoom - 0.5) {
          void loadAll();
        }
      },

      render(gl, args: CustomRenderMethodInput) {
        if (
          removed ||
          !active ||
          !visible ||
          program === null ||
          uniforms === null ||
          shadowProgram === null ||
          shadowUniforms === null ||
          meshProgram === null ||
          meshUniforms === null ||
          blueNoiseTex === null ||
          meshReadyTex === null ||
          mapRef === null
        ) {
          tilesVisible = 0;
          instancesDrawn = 0;
          drawCalls = 0;
          meshInstancesDrawn = 0;
          meshDrawCalls = 0;
          shadowDrawCalls = 0;
          return;
        }
        beginPageFrame();
        const zoom = mapRef.getZoom();
        const minZoomFadeStart = settings.minZoom - 0.5;
        if (zoom < minZoomFadeStart) {
          tilesVisible = 0;
          instancesDrawn = 0;
          drawCalls = 0;
          meshInstancesDrawn = 0;
          meshDrawCalls = 0;
          shadowDrawCalls = 0;
          return;
        }
        if (index === null) {
          void loadAll();
          tilesVisible = 0;
          instancesDrawn = 0;
          drawCalls = 0;
          meshInstancesDrawn = 0;
          meshDrawCalls = 0;
          shadowDrawCalls = 0;
          return;
        }
        if (tiles.length === 0) {
          tilesVisible = 0;
          instancesDrawn = 0;
          drawCalls = 0;
          meshInstancesDrawn = 0;
          meshDrawCalls = 0;
          shadowDrawCalls = 0;
          return;
        }
        advancePageUploadQueue();
        const zoomFade = Math.min(1.0, Math.max(0.0, (zoom - minZoomFadeStart) / 1.0));
        const nowMs = performance.now();
        const farFadeEndPx = settings.farFadeEndPx;
        const farFadeStartPx = farFadeEndPx + 4.0;
        const nearMeshEnterPx = settings.nearMeshEnterPx;
        const nearMeshExitPx = Math.max(32.0, nearMeshEnterPx - 16.0);
        const prefetchPx = Math.max(24.0, nearMeshExitPx - 20.0);
        let needsPageFadeRepaint = false;

        let camera: [number, number, number];
        try {
          camera = cameraPosition(args.defaultProjectionData.mainMatrix);
          lastCameraWorld = camera;
          cameraFallbackActive = false;
        } catch (error) {
          if (!cameraFallbackActive) {
            log.warn("foliage camera position unavailable, reusing last camera", { error });
          }
          cameraFallbackActive = true;
          camera = lastCameraWorld;
        }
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
          meshInstancesDrawn = 0;
          meshDrawCalls = 0;
          shadowDrawCalls = 0;
          return;
        }

        lodHysteresis = updateLodHysteresisState(lodHysteresis, zoom);
        const dpr = typeof window !== "undefined" && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
        const canvas = gl.canvas as { clientWidth?: number; clientHeight?: number } | undefined;
        const rawViewportW =
          canvas?.clientWidth !== undefined && canvas.clientWidth > 0
            ? canvas.clientWidth
            : (gl.drawingBufferWidth || 0) / dpr;
        const rawViewportH =
          canvas?.clientHeight !== undefined && canvas.clientHeight > 0
            ? canvas.clientHeight
            : (gl.drawingBufferHeight || 0) / dpr;
        const viewportW = Math.max(1, rawViewportW);
        const viewportH = Math.max(1, rawViewportH);
        const mainMatrix = args.defaultProjectionData.mainMatrix;

        // 1) Contact shadows pass (blended radial discs under trees, depth-tested without depth writes).
        let frameShadowDrawCalls = 0;
        if (settings.shadowsEnabled && zoom >= 8.5) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
          gl.depthMask(false);
          gl.enable(gl.DEPTH_TEST);
          gl.depthFunc(gl.LEQUAL);
          gl.disable(gl.CULL_FACE);
          gl.useProgram(shadowProgram);
          gl.uniformMatrix4fv(shadowUniforms.matrix, false, mainMatrix);
          gl.uniform1f(shadowUniforms.extentYards, WORLD_EXTENT_YARDS);
          gl.uniform1f(shadowUniforms.exaggeration, exaggeration);
          gl.uniform2f(shadowUniforms.viewport, viewportW, viewportH);
          gl.uniform2f(shadowUniforms.lodRange, SHADOW_LOD_FADE_END_PX, SHADOW_LOD_FADE_START_PX);
          gl.uniform1f(shadowUniforms.lodHysteresis, lodHysteresis.offsetPx);
          gl.uniform1f(shadowUniforms.zoomFade, zoomFade);

          for (const tile of drawable) {
            gl.uniform3f(shadowUniforms.tileCenter, tile.centerYards[0], tile.centerYards[1], 0);
            const tileDistance = horizontalDistanceYards(tile, cameraYards);
            for (const group of tile.groups) {
              const page = touchPage(group.page, tileDistance);
              if (page === undefined) {
                continue;
              }
              if (page.status === "idle") {
                requestPage(group.page);
                continue;
              }
              if (page.status !== "ready") {
                continue;
              }
              const pageFade = computePageFade(page, nowMs);
              if (pageFade < 1.0) {
                needsPageFadeRepaint = true;
              }
              gl.uniform1f(shadowUniforms.pageFade, pageFade);
              gl.bindVertexArray(group.vao);
              gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, group.count);
              frameShadowDrawCalls += 1;
            }
          }
          gl.depthMask(true);
          gl.disable(gl.BLEND);
        }

        // 2) CPU near-mesh projection & batching (only when near meshes are enabled and species meshes exist).
        const nearBatches = new Map<number, number[]>();
        if (settings.nearMeshesEnabled && index.hasMeshes) {
          const m0 = mainMatrix[0] ?? 0;
          const m1 = mainMatrix[1] ?? 0;
          const m3 = mainMatrix[3] ?? 0;
          const m4 = mainMatrix[4] ?? 0;
          const m5 = mainMatrix[5] ?? 0;
          const m7 = mainMatrix[7] ?? 0;
          const m8 = mainMatrix[8] ?? 0;
          const m9 = mainMatrix[9] ?? 0;
          const m11 = mainMatrix[11] ?? 0;
          const m12 = mainMatrix[12] ?? 0;
          const m13 = mainMatrix[13] ?? 0;
          const m15 = mainMatrix[15] ?? 0;

          for (const tile of drawable) {
            const cpu = tile.cpuInstances;
            for (let off = 0; off < cpu.length; off += CPU_INSTANCE_FLOATS) {
              const baseX = cpu[off]!;
              const baseY = cpu[off + 1]!;
              const baseZ = cpu[off + 2]!;
              const yaw = cpu[off + 3]!;
              const scale = cpu[off + 4]!;
              const span = cpu[off + 5]!;
              const lodBias = cpu[off + 6]!;
              const speciesId = cpu[off + 7]!;

              const spanScaled = span * scale;
              const wx = baseX / WORLD_EXTENT_YARDS;
              const wxSide = (baseX + spanScaled) / WORLD_EXTENT_YARDS;
              const wy = baseY / WORLD_EXTENT_YARDS;
              const zBase = (baseZ * exaggeration) / WORLD_EXTENT_YARDS;
              const zTop = ((baseZ + spanScaled) * exaggeration) / WORLD_EXTENT_YARDS;

              const baseClipX = m0 * wx + m4 * wy + m8 * zBase + m12;
              const baseClipY = m1 * wx + m5 * wy + m9 * zBase + m13;
              const baseClipW = m3 * wx + m7 * wy + m11 * zBase + m15;

              const topClipX = m0 * wx + m4 * wy + m8 * zTop + m12;
              const topClipY = m1 * wx + m5 * wy + m9 * zTop + m13;
              const topClipW = m3 * wx + m7 * wy + m11 * zTop + m15;

              const sideClipX = m0 * wxSide + m4 * wy + m8 * zBase + m12;
              const sideClipY = m1 * wxSide + m5 * wy + m9 * zBase + m13;
              const sideClipW = m3 * wxSide + m7 * wy + m11 * zBase + m15;

              let pixelSize: number;
              if (baseClipW <= 0 || topClipW <= 0 || sideClipW <= 0) {
                pixelSize = farFadeStartPx + 1;
              } else {
                const ndcBaseX = baseClipX / baseClipW;
                const ndcBaseY = baseClipY / baseClipW;
                if (Math.abs(ndcBaseX) > 1.25 || Math.abs(ndcBaseY) > 1.25) {
                  continue;
                }
                const ndcTopX = topClipX / topClipW;
                const ndcTopY = topClipY / topClipW;
                const ndcSideX = sideClipX / sideClipW;
                const ndcSideY = sideClipY / sideClipW;
                const vertPx = Math.hypot((ndcTopX - ndcBaseX) * 0.5 * viewportW, (ndcTopY - ndcBaseY) * 0.5 * viewportH);
                const horizPx = Math.hypot((ndcSideX - ndcBaseX) * 0.5 * viewportW, (ndcSideY - ndcBaseY) * 0.5 * viewportH);
                pixelSize = Math.max(vertPx, horizPx);
              }
              const effectivePx = pixelSize + lodBias - lodHysteresis.offsetPx;
              if (effectivePx < prefetchPx) {
                continue;
              }
              requestSpeciesMesh(speciesId);
              if (effectivePx <= nearMeshExitPx) {
                continue;
              }
              const meshEntry = nearMeshes.get(speciesId);
              if (meshEntry === undefined || meshEntry.status !== "ready") {
                continue;
              }
              let list = nearBatches.get(speciesId);
              if (list === undefined) {
                list = [];
                nearBatches.set(speciesId, list);
              }
              list.push(baseX, baseY, baseZ, yaw, scale, span, lodBias);
            }
          }
        }

        if (meshReadyDirty) {
          uploadMeshReadyLut(gl, meshReadyTex, meshReadyLut);
          meshReadyDirty = false;
        }

        // 3) Impostor pass (collapses or blue-noise cross-fades instances that have a ready near mesh).
        gl.enable(gl.DEPTH_TEST);
        gl.depthFunc(gl.LEQUAL);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
        gl.disable(gl.CULL_FACE);
        gl.useProgram(program);
        gl.uniformMatrix4fv(uniforms.matrix, false, mainMatrix);
        gl.uniform3f(uniforms.camera, cameraYards[0], cameraYards[1], cameraYards[2]);
        gl.uniform1f(uniforms.extentYards, WORLD_EXTENT_YARDS);
        gl.uniform1f(uniforms.exaggeration, exaggeration);
        gl.uniform2f(uniforms.viewport, viewportW, viewportH);
        gl.uniform2f(uniforms.lodRange, farFadeEndPx, farFadeStartPx);
        gl.uniform1f(uniforms.lodHysteresis, lodHysteresis.offsetPx);
        gl.uniform2f(uniforms.nearRange, nearMeshExitPx, nearMeshEnterPx);
        gl.uniform1f(uniforms.zoomFade, zoomFade);
        gl.uniform1f(uniforms.nearEnabled, settings.nearMeshesEnabled ? 1.0 : 0.0);
        gl.uniform1f(uniforms.alphaClamp, settings.alphaClamp);
        gl.uniform1f(uniforms.parallax, settings.parallax);
        gl.activeTexture(gl.TEXTURE0);
        gl.uniform1i(uniforms.albedo, 0);
        gl.activeTexture(gl.TEXTURE1);
        gl.uniform1i(uniforms.surface, 1);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, blueNoiseTex);
        gl.uniform1i(uniforms.blueNoise, 2);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, meshReadyTex);
        gl.uniform1i(uniforms.meshReadyTex, 3);

        let frameInstancesDrawn = 0;
        let frameDrawCalls = 0;
        for (const tile of drawable) {
          gl.uniform3f(uniforms.tileCenter, tile.centerYards[0], tile.centerYards[1], 0);
          const tileDistance = horizontalDistanceYards(tile, cameraYards);
          for (const group of tile.groups) {
            const page = touchPage(group.page, tileDistance);
            if (page === undefined) {
              continue;
            }
            if (page.status === "idle") {
              requestPage(group.page);
              continue;
            }
            if (page.status !== "ready" || page.albedo === null || page.surface === null) {
              continue;
            }
            const pageFade = computePageFade(page, nowMs);
            if (pageFade < 1.0) {
              needsPageFadeRepaint = true;
            }
            gl.uniform1f(uniforms.pageFade, pageFade);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D_ARRAY, page.albedo);
            gl.activeTexture(gl.TEXTURE1);
            gl.bindTexture(gl.TEXTURE_2D_ARRAY, page.surface);
            gl.bindVertexArray(group.vao);
            gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, group.count);
            frameInstancesDrawn += group.count;
            frameDrawCalls += 1;
            tile.lastDrawnFrame = pageFrame;
          }
        }

        // 4) Near-camera 3D mesh pass (complementary blue-noise cross-fade).
        let frameMeshInstancesDrawn = 0;
        let frameMeshDrawCalls = 0;
        if (settings.nearMeshesEnabled && nearBatches.size > 0) {
          gl.enable(gl.DEPTH_TEST);
          gl.depthFunc(gl.LEQUAL);
          gl.depthMask(true);
          gl.disable(gl.BLEND);
          gl.disable(gl.CULL_FACE);
          gl.useProgram(meshProgram);
          gl.uniformMatrix4fv(meshUniforms.matrix, false, mainMatrix);
          gl.uniform1f(meshUniforms.extentYards, WORLD_EXTENT_YARDS);
          gl.uniform1f(meshUniforms.exaggeration, exaggeration);
          gl.uniform2f(meshUniforms.viewport, viewportW, viewportH);
          gl.uniform2f(meshUniforms.lodRange, farFadeEndPx, farFadeStartPx);
          gl.uniform1f(meshUniforms.lodHysteresis, lodHysteresis.offsetPx);
          gl.uniform2f(meshUniforms.nearRange, nearMeshExitPx, nearMeshEnterPx);
          gl.uniform1f(meshUniforms.alphaClamp, settings.alphaClamp);
          gl.activeTexture(gl.TEXTURE0);
          gl.uniform1i(meshUniforms.atlas, 0);
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, blueNoiseTex);
          gl.uniform1i(meshUniforms.blueNoise, 2);

          for (const [speciesId, batch] of nearBatches) {
            const entry = nearMeshes.get(speciesId);
            if (
              entry === undefined ||
              entry.status !== "ready" ||
              entry.vao === null ||
              entry.instanceVbo === null ||
              entry.atlasTex === null
            ) {
              continue;
            }
            const instanceCount = batch.length / NEAR_INSTANCE_FLOATS;
            if (batch.length > nearBatchBuffer.length) {
              nearBatchBuffer = new Float32Array(batch.length);
            }
            nearBatchBuffer.set(batch);
            const slice = nearBatchBuffer.subarray(0, batch.length);
            gl.bindBuffer(gl.ARRAY_BUFFER, entry.instanceVbo);
            if (batch.length > entry.instanceCapacity) {
              const newCapacity = Math.max(batch.length, entry.instanceCapacity * 2, 32 * NEAR_INSTANCE_FLOATS);
              gl.bufferData(gl.ARRAY_BUFFER, newCapacity * 4, gl.DYNAMIC_DRAW);
              gl.bufferSubData(gl.ARRAY_BUFFER, 0, slice);
              entry.instanceCapacity = newCapacity;
            } else {
              gl.bufferSubData(gl.ARRAY_BUFFER, 0, slice);
            }
            gl.uniform1f(meshUniforms.atlasGrid, entry.atlasGrid);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, entry.atlasTex);
            gl.bindVertexArray(entry.vao);
            gl.drawElementsInstanced(gl.TRIANGLES, entry.indexCount, entry.indexType, 0, instanceCount);
            frameMeshInstancesDrawn += instanceCount;
            frameMeshDrawCalls += 1;
          }
        }

        tilesVisible = drawable.length;
        instancesDrawn = frameInstancesDrawn;
        drawCalls = frameDrawCalls;
        meshInstancesDrawn = frameMeshInstancesDrawn;
        meshDrawCalls = frameMeshDrawCalls;
        shadowDrawCalls = frameShadowDrawCalls;

        gl.bindVertexArray(null);
        gl.activeTexture(gl.TEXTURE3);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
        gl.useProgram(null);

        enforcePageVramBudget(gl);

        if (needsPageFadeRepaint) {
          requestRepaint();
        }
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
        abortPageLoads();
        for (const pending of pageUploadQueue) {
          releasePendingUpload(context, pending);
        }
        pageUploadQueue.length = 0;
        for (const page of pages.values()) {
          if (page.albedo !== null) {
            context.deleteTexture(page.albedo);
          }
          if (page.surface !== null) {
            context.deleteTexture(page.surface);
          }
        }
        pages.clear();
        pageQueue.length = 0;
        pageInFlight = 0;
        pageFrame = 0;
        pagesEvicted = 0;
        pageBudgetWarned = false;
        for (const [speciesId, entry] of nearMeshes) {
          releaseNearMeshEntry(context, speciesId, entry);
        }
        nearMeshes.clear();
        meshQueue.length = 0;
        meshInFlight = 0;
        meshReadyLut.fill(0);
        meshReadyDirty = false;
        if (meshReadyTex !== null) {
          context.deleteTexture(meshReadyTex);
        }
        if (blueNoiseTex !== null) {
          context.deleteTexture(blueNoiseTex);
        }
        if (quadBuffer !== null) {
          context.deleteBuffer(quadBuffer);
        }
        if (meshProgram !== null) {
          context.deleteProgram(meshProgram);
        }
        if (shadowProgram !== null) {
          context.deleteProgram(shadowProgram);
        }
        if (program !== null) {
          context.deleteProgram(program);
        }
        meshReadyTex = null;
        blueNoiseTex = null;
        quadBuffer = null;
        meshProgram = null;
        meshUniforms = null;
        shadowProgram = null;
        shadowUniforms = null;
        program = null;
        uniforms = null;
        index = null;
        speciesByIndex.clear();
        tilesSettled = 0;
        tilesTotal = 0;
        bytesLoaded = 0;
        vramBytes = 0;
        transcodeMs = 0;
        meshVramBytes = 0;
        instancesTotal = 0;
        tilesVisible = 0;
        instancesDrawn = 0;
        drawCalls = 0;
        meshInstancesDrawn = 0;
        meshDrawCalls = 0;
        shadowDrawCalls = 0;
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

    setSettings(partial: Partial<FoliageRenderSettings>): void {
      settings = normalizeFoliageSettings(settings, partial);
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
        } else if (page.status === "error") {
          pagesError += 1;
        }
      }
      let meshesReady = 0;
      let meshesLoading = 0;
      let meshesError = 0;
      for (const mesh of nearMeshes.values()) {
        if (mesh.status === "ready") {
          meshesReady += 1;
        } else if (mesh.status === "loading") {
          meshesLoading += 1;
        } else {
          meshesError += 1;
        }
      }
      return {
        pagesTotal: index?.pages.length ?? pages.size,
        pagesReady,
        pagesLoading,
        pagesError,
        pagesResident: pagesReady,
        pagesQueued: pageQueue.length,
        pagesEvicted,
        vramBytes,
        transcodeMs,
        meshesReady,
        meshesLoading,
        meshesError,
        meshVramBytes,
        tilesTotal,
        tilesLoaded: tiles.length,
        tilesVisible,
        instancesTotal,
        instancesDrawn,
        drawCalls,
        meshInstancesDrawn,
        meshDrawCalls,
        shadowDrawCalls,
        lodFadeEndPx: settings.farFadeEndPx,
        lodFadeStartPx: settings.farFadeEndPx + 4.0,
        lodHysteresisPx: FOLIAGE_LOD_HYSTERESIS_PX,
        active,
      };
    },

    /**
     * Snapshot the viewport tiles and every atlas page for the loading-chunks overlay (read-only).
     *
     * @returns The tile and page states, the VRAM against its budget, and the downloads in flight.
     */
    getDebugChunks(): FoliageDebugSnapshot {
      const queuedPages = new Set<number>(pageQueue);
      const uploadingPages = new Set<number>(pageUploadQueue.map((pending) => pending.pageIndex));
      const pageStates = new Map<number, ChunkDebugPageState>();
      const pageList: ChunkDebugPage[] = [];
      for (const page of pages.values()) {
        const state = classifyFoliagePage({
          status: page.status,
          evicted: page.evicted,
          queued: queuedPages.has(page.info.index),
          downloading: pageLoads.has(page.info.index),
          uploading: uploadingPages.has(page.info.index),
        });
        pageStates.set(page.info.index, state);
        pageList.push({ index: page.info.index, state });
      }

      const tileList: ChunkDebugItem[] = [];
      if (index !== null && mapRef !== null) {
        const [minWx, minWy, maxWx, maxWy] = visibleCellRect(mapRef, options.world);
        const loadedTiles = new Map<string, GpuTile>();
        for (const tile of tiles) {
          loadedTiles.set(`${tile.wx}_${tile.wy}`, tile);
        }
        for (const entry of index.tiles) {
          if (!(entry.wx + 1 > minWx && entry.wx < maxWx && entry.wy + 1 > minWy && entry.wy < maxWy)) {
            continue;
          }
          const id = `${entry.wx}_${entry.wy}`;
          const loaded = loadedTiles.get(id);
          tileList.push({
            kind: "foliage",
            id,
            bounds: { west: entry.wx, east: entry.wx + 1, north: entry.wy, south: entry.wy + 1 },
            state: classifyFoliageTile({
              loaded: loaded !== undefined,
              failed: failedTileFiles.has(entry.file),
              drawnLastFrame: loaded !== undefined && loaded.lastDrawnFrame === pageFrame,
              pageStates: loaded === undefined ? [] : loaded.groups.map((group) => pageStates.get(group.page) ?? "idle"),
            }),
          });
        }
      }

      return {
        tiles: tileList,
        pages: pageList,
        vramBytes,
        vramBudgetBytes: settings.pageVramBudgetMb * MIB,
        requestsInFlight: pageInFlight + tileFetchesInFlight + meshInFlight,
      };
    },

    remove(): void {
      removed = true;
      abortController.abort();
      abortPageLoads();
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
 * Compile and link a WebGL2 shader program.
 *
 * @param gl - WebGL2 context.
 * @param vertexSource - GLSL vertex shader source.
 * @param fragmentSource - GLSL fragment shader source.
 * @param label - Human-readable program name for error diagnostics.
 * @returns The linked program.
 * @throws Error when a shader fails to compile or link.
 */
function linkShaderProgram(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
  label: string,
): WebGLProgram {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  if (program === null) {
    throw new Error(`could not allocate the ${label} shader program`);
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program) ?? "unknown link error";
    gl.deleteProgram(program);
    throw new Error(`${label} shader link failed: ${message}`);
  }
  return program;
}

/**
 * Create the 1D `1024×1` `R8` species mesh-readiness LUT texture initialized to `data`.
 *
 * @param gl - WebGL2 context.
 * @param data - Initial 1,024-byte readiness array.
 * @returns The allocated `WebGLTexture`.
 * @throws Error when `gl.createTexture()` returns `null`.
 */
function createMeshReadyTexture(gl: WebGL2RenderingContext, data: Uint8Array): WebGLTexture {
  const texture = gl.createTexture();
  if (texture === null) {
    throw new Error("could not allocate mesh-ready LUT texture");
  }
  const prevUnpack =
    typeof gl.getParameter === "function" ? (gl.getParameter(gl.UNPACK_ALIGNMENT) as unknown) : null;
  try {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, MAX_SPECIES_LUT, 1, 0, gl.RED, gl.UNSIGNED_BYTE, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
  } finally {
    if (typeof prevUnpack === "number") {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevUnpack);
    }
  }
  return texture;
}

/**
 * Re-upload the `1024×1` `R8` species mesh-readiness LUT texture after changes.
 *
 * @param gl - WebGL2 context.
 * @param texture - Target LUT texture.
 * @param data - Updated 1,024-byte readiness array.
 */
function uploadMeshReadyLut(gl: WebGL2RenderingContext, texture: WebGLTexture, data: Uint8Array): void {
  const prevUnpack =
    typeof gl.getParameter === "function" ? (gl.getParameter(gl.UNPACK_ALIGNMENT) as unknown) : null;
  try {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    if (typeof gl.texSubImage2D === "function") {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, MAX_SPECIES_LUT, 1, gl.RED, gl.UNSIGNED_BYTE, data);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, MAX_SPECIES_LUT, 1, 0, gl.RED, gl.UNSIGNED_BYTE, data);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  } finally {
    if (typeof prevUnpack === "number") {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevUnpack);
    }
  }
}

/**
 * Decode a `.webp` species texture buffer into an `ImageBitmap`.
 *
 * @param buffer - Raw WebP bytes.
 * @returns Decoded `ImageBitmap`; the caller owns it and must call `close()`.
 * @throws Error when `createImageBitmap` is unavailable or fails.
 */
async function decodeWebpBitmap(buffer: ArrayBuffer): Promise<ImageBitmap> {
  if (typeof createImageBitmap !== "function") {
    throw new Error("createImageBitmap is unavailable in this environment");
  }
  return createImageBitmap(new Blob([buffer], { type: "image/webp" }));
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
 * Release the GPU resources of one atlas uploader that will not be finalized.
 *
 * A completed uploader hands its texture to the caller, so the texture is deleted here; an unfinished time-sliced
 * uploader frees its own handle through `dispose()`.
 *
 * @param gl - WebGL2 context that allocated the texture.
 * @param uploader - Uploader whose texture must not outlive the discarded page.
 */
function releaseKtx2Uploader(gl: WebGL2RenderingContext, uploader: Ktx2ArrayUploader): void {
  if (uploader.done) {
    gl.deleteTexture(uploader.handle);
  } else {
    uploader.dispose();
  }
}

/**
 * Release both uploaders of a pending atlas page upload that will never be finalized.
 *
 * @param gl - WebGL2 context that allocated the textures.
 * @param pending - Pending upload to discard.
 */
function releasePendingUpload(gl: WebGL2RenderingContext, pending: PendingPageUpload): void {
  releaseKtx2Uploader(gl, pending.albedo);
  releaseKtx2Uploader(gl, pending.surface);
}

/**
 * Horizontal distance from the camera to a tile centre, used to rank atlas pages by how close they are needed.
 *
 * @param tile - Uploaded tile whose centre is in yards.
 * @param cameraYards - Camera position in yards.
 * @returns Distance in the XY plane, in yards.
 */
function horizontalDistanceYards(tile: GpuTile, cameraYards: readonly [number, number, number]): number {
  return Math.hypot(tile.centerYards[0] - cameraYards[0], tile.centerYards[1] - cameraYards[1]);
}

/**
 * Download a URL and return its bytes.
 *
 * @param url - Absolute or site-root-relative URL.
 * @param mode - `"bytes"` for binary assets, `"json"` for the index (still returned as bytes).
 * @param signal - Optional abort signal; aborting cancels the request and rejects the returned promise.
 * @returns The response body.
 * @throws Error when the response is not OK.
 * @throws DOMException with name `"AbortError"` when `signal` aborts before the body is read.
 */
async function fetchBytes(
  url: string,
  mode: "bytes" | "json" = "bytes",
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  const response = await fetch(url, { signal });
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
  const margin = 1;
  return [
    Math.min(wx1, wx2) - margin,
    Math.min(wy1, wy2) - margin,
    Math.max(wx1, wx2) + margin,
    Math.max(wy1, wy2) + margin,
  ];
}

/**
 * Recover the camera centre from MapLibre's world-to-clip matrix, without assuming a rigid view matrix.
 *
 * The camera sits at the world point that the matrix sends to clip `(0, 0, c, 0)`: the view-space origin has `w = 0`
 * after perspective division by `-z`. That point is the homogeneous image of column 2 of the inverse matrix, so the
 * camera is `inverse(M) * (0, 0, 1, 0)` divided by its `w`. This holds for MapLibre's `mainMatrix`, which contains a
 * reflection and a non-uniform scale and therefore cannot be decomposed as `-R^T t`.
 *
 * @param modelViewProjection - Column-major world-to-clip matrix (MapLibre `defaultProjectionData.mainMatrix`).
 * @returns Camera position `[x, y, z]` in the same units as the matrix input (world units when the matrix scales them).
 * @throws Error when the matrix is singular (`invert4`) or when the camera point is at infinity (`w` is ~0 relative to
 * the column's magnitude).
 */
export function cameraPosition(modelViewProjection: ArrayLike<number>): [number, number, number] {
  const inverse = invert4(modelViewProjection);
  const x = inverse[8] ?? 0;
  const y = inverse[9] ?? 0;
  const z = inverse[10] ?? 0;
  const w = inverse[11] ?? 0;
  const magnitude = Math.max(Math.abs(x), Math.abs(y), Math.abs(z), Math.abs(w));
  if (!Number.isFinite(w) || Math.abs(w) <= 1e-12 * magnitude) {
    throw new Error("camera centre is at infinity: w is ~0 in the inverse world-to-clip matrix");
  }
  return [x / w, y / w, z / w];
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
