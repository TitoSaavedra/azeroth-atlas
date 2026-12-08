import type { CustomLayerInterface, CustomRenderMethodInput, Map as MapLibreMap } from "maplibre-gl";
import { log } from "../log";
import { fetchWmbViaWorker } from "./asset-worker-pool";
import {
  BUILDINGS_LOD0_MAX_ZOOM,
  BUILDINGS_MIN_ZOOM,
  buildingsIndexUrl,
  buildingsTileUrl,
  buildingTextureUrl,
  parseBuildingsIndex,
  parseWmbHeader,
  popNearestBuildingTile,
  selectNearestBuildingTiles,
  visibleBuildingTiles,
  WMB_VERTEX_STRIDE,
  type BuildingsIndexEntry,
  type BuildingsLod0Entry,
  type ParsedWmb,
  type WmbBatch,
} from "./buildings-format";
import {
  classifyBuildingsChunk,
  type BuildingsDebugSnapshot,
  type ChunkDebugItem,
} from "./chunk-debug";
import {
  admitUpload,
  drainUploadQueue,
  mippedRgbaBytes,
  type GpuUploadBudget,
} from "./gpu-upload-budget";
import { lngLatToCell, WORLD_EXTENT_YARDS, type CellRect, type WorldDescriptor } from "./world-geometry";

/** Default maximum number of per-ADT building GPU buffers kept in cache (`Infinity` disables LRU eviction). */
const DEFAULT_MAX_GPU_BUFFERS = Number.POSITIVE_INFINITY;

/** Maximum number of `.wmb` tile fetches kept in flight concurrently during background preloading. */
const PRELOAD_CONCURRENCY = 8;
/** Maximum number of `.wmb` tiles uploaded to WebGL buffers in a single render frame. */
const MAX_UPLOADS_PER_FRAME = 1;
/** Maximum number of visible viewport tiles requested/drawn at once. */
const MAX_VIEWPORT_TILES = 16;

/** Maximum number of building texture fetches/decodes kept in flight concurrently. */
const TEXTURE_FETCH_CONCURRENCY = 4;

/**
 * Most decoded building textures that may wait for their GPU upload. Fetches pause while the queue is full, so decoded
 * images do not pile up in memory when the upload allowance is slow.
 */
const MAX_DECODED_TEXTURES_WAITING = 32;

/** Minimum interval in milliseconds between intermediate `onLoadProgress` notifications. */
const PROGRESS_THROTTLE_MS = 50;

/** Shared empty key set used when LRU eviction is disabled. */
const EMPTY_KEY_SET: ReadonlySet<string> = new Set<string>();

const VERTEX_SOURCE = `#version 300 es
in vec3 a_pos;
in vec2 a_uv;
in vec3 a_normal;
in vec3 a_color;

uniform mat4 u_matrix;
uniform float u_exaggeration;
uniform float u_worldExtentYards;

out vec2 v_uv;
out vec3 v_normal;
out vec3 v_color;
out vec2 v_worldYards;

void main() {
  vec4 worldPos = vec4(
    a_pos.x,
    a_pos.y,
    (a_pos.z * u_exaggeration) / u_worldExtentYards,
    1.0
  );
  gl_Position = u_matrix * worldPos;
  v_uv = a_uv;
  v_normal = a_normal;
  v_color = a_color;
  v_worldYards = a_pos.xy * u_worldExtentYards;
}`;

const FRAGMENT_SOURCE = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec3 v_normal;
in vec3 v_color;
in vec2 v_worldYards;

uniform sampler2D u_tex;
uniform int u_hasTex;
uniform float u_time;

out vec4 fragColor;

// Directional sunlight from NW (315 deg azimuth in wow:world where +x = East, +y = South, +z = Up).
const vec3 SUN_DIR = normalize(vec3(-0.70710678, -0.70710678, 0.85));
const vec3 SUN_COLOR = vec3(0.58, 0.55, 0.48);
const vec3 SKY_AMBIENT = vec3(0.55, 0.53, 0.50);
const vec3 GROUND_AMBIENT = vec3(0.32, 0.34, 0.40);
const mat2 OCTAVE_ROT = mat2(0.80, -0.60, 0.60, 0.80);

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float sum = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 4; i++) {
    sum += amplitude * valueNoise(p);
    p = OCTAVE_ROT * p * 2.02 + vec2(17.1, 31.7);
    amplitude *= 0.5;
  }
  return sum / 0.9375;
}

vec3 shadeLava(vec2 worldYards) {
  vec2 p = worldYards * 0.14;
  vec2 warp = vec2(
    fbm(p * 0.8 + vec2(u_time * 0.10, -u_time * 0.07)),
    fbm(p * 0.8 + vec2(-u_time * 0.08, u_time * 0.09) + 3.4)
  );
  float flow = fbm(p * 1.3 + warp * 1.4 + vec2(u_time * 0.08, u_time * 0.05));
  float ridgeA = sin(p.x * 2.2 + p.y * 1.4 + warp.x * 4.5 + u_time * 0.75);
  float ridgeB = sin(p.x * -1.7 + p.y * 2.5 + warp.y * 4.2 - u_time * 0.60);
  float fissure = 1.0 - abs(fbm(p * 2.1 - warp * 1.1 + vec2(-u_time * 0.06, u_time * 0.07)) * 2.0 - 1.0);
  float combined = clamp(fissure * 0.55 + flow * 0.30 + (ridgeA + ridgeB) * 0.075 + 0.12, 0.0, 1.0);
  float pulse = 0.88 + 0.12 * sin(u_time * 1.2 + flow * 4.8);
  float veins = smoothstep(0.38, 0.76, combined);
  float cores = smoothstep(0.68, 0.94, combined);

  vec3 crust = vec3(0.42, 0.08, 0.02);
  vec3 orange = vec3(0.95, 0.38, 0.08);
  vec3 hotCore = vec3(1.0, 0.85, 0.35);
  vec3 colour = mix(crust, orange, veins * pulse);
  colour = mix(colour, hotCore, cores * pulse);
  return clamp(colour, 0.0, 1.0);
}

vec3 shadeSlime(vec2 worldYards, float ndotl) {
  vec2 p = worldYards * 0.18;
  vec2 warp = vec2(
    fbm(p * 0.9 + vec2(u_time * 0.09, u_time * 0.05)),
    fbm(p * 0.9 + vec2(-u_time * 0.07, u_time * 0.08) + 6.1)
  );
  float slimeFlow = fbm(p * 1.4 + warp * 1.2 + vec2(-u_time * 0.07, u_time * 0.06));
  float bubbleNoise = fbm(p * 3.2 + warp * 0.8 + vec2(u_time * 0.14, -u_time * 0.11));
  float ripple = 0.5 + 0.5 * sin(p.x * 2.1 - p.y * 1.8 + warp.x * 3.5 + u_time * 1.1);
  float bubblePulse = 0.85 + 0.15 * sin(u_time * 1.5 + bubbleNoise * 6.28318);
  float glowMask = smoothstep(0.30, 0.78, slimeFlow * 0.75 + ripple * 0.25);
  float bubbles = smoothstep(0.64, 0.88, bubbleNoise) * bubblePulse;

  vec3 slimeDark = vec3(0.24, 0.56, 0.18);
  vec3 slimeBright = vec3(0.52, 0.88, 0.30);
  vec3 colour = mix(slimeDark, slimeBright, clamp(glowMask * 0.68 + bubbles * 0.65, 0.0, 1.0));
  return clamp(colour * (0.86 + 0.14 * ndotl), 0.0, 1.0);
}

vec3 shadeCityWater(vec2 worldYards, vec3 n, vec3 lighting) {
  vec2 p = worldYards * 0.22;
  vec2 breezeShift = vec2(sin(u_time * 0.28) * 0.12, cos(u_time * 0.23) * 0.12);
  vec2 warp = vec2(
    fbm(p * 0.6 + breezeShift),
    fbm(p * 0.6 - breezeShift * 0.85 + 4.3)
  );
  float wave1 = sin(p.x * 2.6 + p.y * 1.5 + warp.x * 3.2 + u_time * 1.35);
  float wave2 = sin(p.x * -1.8 + p.y * 2.4 + warp.y * 3.0 - u_time * 1.05);
  float crossRipple = (wave1 + wave2) * 0.25 + 0.5;
  float calmField = fbm(p * 1.1 + warp * 0.9 + breezeShift);
  float fineRipple = fbm(p * 2.6 - warp * 0.5 + breezeShift * 1.5);

  // Match water-layer.ts palette: ocean shallows (#48AAB0) -> lake mid (#71B2DC) -> caustic sky (#9BBFEC).
  vec3 canalDeep = mix(vec3(0.282, 0.667, 0.690), vec3(0.373, 0.718, 0.831), 0.55);
  vec3 canalMid = vec3(0.443, 0.698, 0.863);
  vec3 canalCaustic = vec3(0.608, 0.749, 0.925);

  vec3 colour = mix(canalDeep, canalMid, smoothstep(0.25, 0.72, calmField * 0.65 + crossRipple * 0.35));
  float caustic = smoothstep(0.56, 0.86, fineRipple * 0.6 + crossRipple * 0.4);
  colour = mix(colour, canalCaustic, caustic * 0.48);

  vec3 viewDir = vec3(0.0, 0.0, 1.0);
  vec3 halfVec = normalize(SUN_DIR + viewDir);
  vec3 rippleN = normalize(n + vec3((wave1 - wave2) * 0.14, (wave1 + wave2) * 0.14, 0.0));
  float spec = pow(max(dot(rippleN, halfVec), 0.0), 28.0);
  float glintNoise = smoothstep(0.62, 0.90, fineRipple) * (0.75 + 0.25 * sin(u_time * 1.1 + calmField * 6.28318));

  vec3 litWater = colour * mix(vec3(1.0), lighting, 0.45);
  litWater += vec3(0.85, 0.94, 1.0) * (glintNoise * 0.14 + spec * 0.28);
  return clamp(litWater, 0.0, 1.0);
}

void main() {
  float nLen = length(v_normal);
  vec3 n = nLen > 1e-4 ? v_normal / nLen : vec3(0.0, 0.0, 1.0);
  float ndotl = max(dot(n, SUN_DIR), 0.0);
  float hemi = clamp(n.z * 0.5 + 0.5, 0.0, 1.0);
  vec3 ambient = mix(GROUND_AMBIENT, SKY_AMBIENT, hemi);
  vec3 lighting = ambient + SUN_COLOR * ndotl;

  if (u_hasTex == 1) {
    vec4 texel = texture(u_tex, v_uv);
    if (texel.a < 0.35) {
      discard;
    }
    vec3 baseColor = texel.rgb;
    fragColor = vec4(clamp(baseColor * lighting, 0.0, 1.0), 1.0);
    return;
  }

  // Classify untextured MLIQ city liquids by vertex color; neutral loading placeholders keep standard lighting.
  if (v_color.r > 0.7 && v_color.b < 0.25) {
    fragColor = vec4(shadeLava(v_worldYards), 1.0);
  } else if (v_color.g > v_color.r * 1.15 && v_color.g > v_color.b * 1.15) {
    fragColor = vec4(shadeSlime(v_worldYards, ndotl), 1.0);
  } else if (v_color.b > v_color.r * 1.15) {
    fragColor = vec4(shadeCityWater(v_worldYards, n, lighting), 1.0);
  } else {
    fragColor = vec4(clamp(v_color * lighting, 0.0, 1.0), 1.0);
  }
}`;

/**
 * Snapshot of 3D building `.wmb` tile preloading progress emitted via {@link BuildingsLayerOptions.onLoadProgress}.
 */
export interface BuildingsLoadProgress {
  /** Number of `.wmb` tiles settled so far (uploaded to GPU, skipped as empty, or failed). */
  readonly loaded: number;
  /** Total number of `.wmb` tiles listed in `/tiles/3d/index.json`. */
  readonly total: number;
  /** Cumulative `.wmb` payload bytes downloaded so far. */
  readonly bytesLoaded: number;
  /** True once `index.json` has resolved and all queued tiles have settled (or the index is empty/unavailable). */
  readonly done: boolean;
}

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
  /** Initial visibility of foliage/tree batches (`WMB_BATCH_FLAG_FOLIAGE`). Defaults to `true`. */
  readonly treesVisible?: boolean;
  /** When `true`, ignores baked textures and draws flat per-material vertex colours (clean cartographic style). */
  readonly flatShading?: boolean;
  /** Maximum cached GPU buffers before LRU eviction. Defaults to `Infinity` (no eviction). */
  readonly maxGpuBuffers?: number;
  /** When `true`, freezes procedural city liquid animations (`u_time = 0.0`). Defaults to `false`. */
  readonly reducedMotion?: boolean;
  /** Optional callback notified as 3D building `.wmb` tiles preload into GPU memory. */
  readonly onLoadProgress?: (progress: BuildingsLoadProgress) => void;
  /** Per-frame GPU upload allowance shared with the other layers; the map resets it at every frame boundary. */
  readonly gpuUploadBudget: GpuUploadBudget;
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
   * Toggle 3D foliage/tree batch visibility without destroying cached GPU buffers or fetching foliage textures
   * while hidden.
   *
   * @param visible - True to draw foliage batches; false to skip them.
   */
  setTreesVisible(visible: boolean): void;
  /**
   * Toggle flat per-material shading: skips building textures, their fetches and their mipmap uploads.
   *
   * @param flat - True to draw flat vertex colours; false to use the baked textures.
   */
  setFlatShading(flat: boolean): void;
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
   * Read a snapshot of the chunks in the viewport for the "Show loading chunks" overlay. Read-only and allocates only
   * when called. Returns no chunks below {@link BUILDINGS_LOD0_MAX_ZOOM}, where continent silhouettes are drawn
   * instead of per-chunk meshes.
   *
   * @returns Viewport chunks with their bounds in world cells and states, and the downloads in flight.
   */
  getDebugChunks(): BuildingsDebugSnapshot;
  /**
   * Abort pending fetches and delete all allocated WebGL resources. Safe to call more than once.
   */
  remove(): void;
}

interface BuildingsUniforms {
  readonly matrix: WebGLUniformLocation | null;
  readonly exaggeration: WebGLUniformLocation | null;
  readonly worldExtentYards: WebGLUniformLocation | null;
  readonly tex: WebGLUniformLocation | null;
  readonly hasTex: WebGLUniformLocation | null;
  readonly time: WebGLUniformLocation | null;
}

interface BuildingsAttribs {
  readonly pos: number;
  readonly uv: number;
  readonly normal: number;
  readonly color: number;
}

interface GpuTileMesh {
  readonly vao: WebGLVertexArrayObject;
  readonly vbo: WebGLBuffer;
  readonly vertexCount: number;
  readonly batches: readonly WmbBatch[];
  /** Value of {@link renderFrame} when this mesh was last drawn (read by the debug overlay). */
  lastDrawFrame: number;
}

interface TextureCacheEntry {
  status: "loading" | "ready" | "error";
  texture: WebGLTexture | null;
}

/** A building texture decoded off the render path, waiting for its GPU upload. */
interface DecodedTexture {
  /** Texture file data id, the key of {@link TextureCacheEntry}. */
  readonly textureFdid: number;
  /** Decoded pixels, closed once uploaded or dropped. */
  readonly source: ImageBitmap | HTMLImageElement;
  /** Upload size in bytes (mipmapped RGBA, see {@link mippedRgbaBytes}). */
  readonly bytes: number;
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
 * Decode an image blob via `HTMLImageElement` as a fallback when `createImageBitmap` is unavailable.
 *
 * @param blob - Raw WebP image blob fetched from `/tiles/3d/tex/{fdid}.webp`.
 * @returns Loaded `HTMLImageElement` ready for `texImage2D`.
 * @throws Error when the browser fails to decode the image blob.
 */
function loadHtmlImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error("HTMLImageElement failed to decode building texture"));
    };
    img.src = objectUrl;
  });
}

/**
 * Decode an image blob into a GPU-uploadable image source, preferring off-thread `createImageBitmap`.
 *
 * @param blob - Raw WebP image blob fetched from `/tiles/3d/tex/{fdid}.webp`.
 * @returns Decoded `ImageBitmap` or `HTMLImageElement`.
 * @throws Error when both `createImageBitmap` and `HTMLImageElement` decoding fail.
 */
async function decodeTextureImage(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(blob);
    } catch {
      return await loadHtmlImage(blob);
    }
  }
  return await loadHtmlImage(blob);
}

/**
 * Upload a decoded building texture to WebGL2 with `GL_REPEAT` wrapping, top-left UV origin, and linear mipmaps.
 *
 * @param gl - Active WebGL2 rendering context.
 * @param source - Decoded `ImageBitmap` or `HTMLImageElement`.
 * @returns Allocated `WebGLTexture` ready for sampling.
 * @throws Error when `gl.createTexture()` returns `null`.
 */
function uploadWebglTexture(gl: WebGL2RenderingContext, source: ImageBitmap | HTMLImageElement): WebGLTexture {
  const texture = gl.createTexture();
  if (texture === null) {
    throw new Error("could not allocate WebGLTexture for building texture");
  }
  gl.bindTexture(gl.TEXTURE_2D, texture);
  // WoW MOTV coordinates already use top-left (0, 0) origin matching WebP image rows.
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.generateMipmap(gl.TEXTURE_2D);
  gl.bindTexture(gl.TEXTURE_2D, null);
  return texture;
}

/**
 * Pixel size of a decoded building texture.
 *
 * @param source - Decoded `ImageBitmap` or `HTMLImageElement`.
 * @returns Width and height in texels; the natural size for an image element.
 */
function textureSourceSize(source: ImageBitmap | HTMLImageElement): { width: number; height: number } {
  if ("naturalWidth" in source) {
    return { width: source.naturalWidth, height: source.naturalHeight };
  }
  return { width: source.width, height: source.height };
}

/**
 * Release a decoded texture source. An `ImageBitmap` keeps its pixels until it is closed; an image element needs
 * nothing.
 *
 * @param source - Decoded source to release.
 */
function closeTextureSource(source: ImageBitmap | HTMLImageElement): void {
  if ("close" in source && typeof source.close === "function") {
    source.close();
  }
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
 * Create a native WebGL2 3D custom layer that preloads all `.wmb` low-poly building tiles into GPU buffers (nearest
 * to the camera first, without LRU eviction by default) and renders them directly into MapLibre's terrain depth
 * buffer, with procedural animated shading for untextured WMO `MLIQ` city liquids (water, lava, and slime).
 *
 * @param options - World metadata, initial visibility/active state, exaggeration, reduced-motion flag, optional GPU
 * cache budget, and optional preload progress callback.
 * @returns Layer handle with MapLibre `CustomLayerInterface` and imperative controls.
 */
export function createBuildingsLayer(options: BuildingsLayerOptions): BuildingsLayerHandle {
  const maxGpuBuffers =
    options.maxGpuBuffers !== undefined ? Math.max(1, options.maxGpuBuffers) : DEFAULT_MAX_GPU_BUFFERS;
  const finiteCacheLimit = Number.isFinite(maxGpuBuffers);
  const reducedMotion = options.reducedMotion ?? false;
  const startTime = performance.now();
  let active = options.active ?? false;
  let visible = options.visible ?? true;
  let treesVisible = options.treesVisible ?? true;
  let flatShading = options.flatShading ?? false;
  let exaggeration = options.exaggeration ?? 1;
  let removed = false;

  let mapRef: MapLibreMap | null = null;
  let glRef: WebGL2RenderingContext | null = null;
  let program: WebGLProgram | null = null;
  let uniforms: BuildingsUniforms | null = null;
  let attribs: BuildingsAttribs | null = null;

  let indexFetchStarted = false;
  let indexTiles: readonly BuildingsIndexEntry[] | null = null;
  let lod0Entries: readonly BuildingsLod0Entry[] = [];
  let usingChunks = false;
  let totalTiles = 0;
  let settledTiles = 0;
  let bytesLoaded = 0;
  let lastProgressEmitMs = Number.NEGATIVE_INFINITY;
  let preloadStartMs = 0;

  const gpuCache = new Map<string, GpuTileMesh>();
  const textureCache = new Map<number, TextureCacheEntry>();
  const textureQueue: number[] = [];
  let textureInFlight = 0;
  /** Decoded textures waiting for an upload, oldest first; uploads are paced by the frame's GPU upload allowance. */
  const decodedTextures: DecodedTexture[] = [];
  const gpuUploadBudget = options.gpuUploadBudget;
  const pendingUploads = new Map<string, ParsedWmb>();
  const inFlight = new Set<string>();
  const failedTiles = new Set<string>();
  const settledTileKeys = new Set<string>();
  /** Footprint in world cells of each 4x4 chunk, keyed by its `file`, read from the index. */
  const chunkBounds = new Map<string, CellRect>();
  /** Incremented at the start of every render call, so {@link GpuTileMesh.lastDrawFrame} can tell this frame apart. */
  let renderFrame = 0;
  const abortController = new AbortController();

  function requestRepaint(): void {
    if (!removed) {
      mapRef?.triggerRepaint();
    }
  }

  function emitProgress(force: boolean, done: boolean): void {
    if (removed || abortController.signal.aborted || options.onLoadProgress === undefined) {
      return;
    }
    const now = performance.now();
    if (!force && now - lastProgressEmitMs < PROGRESS_THROTTLE_MS) {
      return;
    }
    lastProgressEmitMs = now;
    const activeTotal = settledTiles + inFlight.size;
    options.onLoadProgress({
      loaded: settledTiles,
      total: activeTotal > 0 ? activeTotal : totalTiles,
      bytesLoaded,
      done,
    });
  }

  function markTileSettled(key: string, byteLength: number): void {
    if (settledTileKeys.has(key)) {
      return;
    }
    settledTileKeys.add(key);
    settledTiles += 1;
    bytesLoaded += byteLength;
    const done = inFlight.size <= 1;
    emitProgress(done, done);
  }

  function currentCenterCell(): [number, number] {
    if (mapRef === null) {
      return [options.world.sizeAdt * 0.5, options.world.sizeAdt * 0.5];
    }
    const center = mapRef.getCenter();
    return lngLatToCell(center.lng, center.lat, options.world.sizeAdt);
  }

  function currentVisibleKeys(): ReadonlySet<string> {
    if (!finiteCacheLimit || mapRef === null || indexTiles === null || indexTiles.length === 0) {
      return EMPTY_KEY_SET;
    }
    const bounds = mapRef.getBounds();
    const [wx1, wy1] = lngLatToCell(bounds.getWest(), bounds.getNorth(), options.world.sizeAdt);
    const [wx2, wy2] = lngLatToCell(bounds.getEast(), bounds.getSouth(), options.world.sizeAdt);
    const visibleList = visibleBuildingTiles(
      indexTiles,
      Math.min(wx1, wx2),
      Math.min(wy1, wy2),
      Math.max(wx1, wx2),
      Math.max(wy1, wy2),
    );
    return new Set<string>(visibleList.map((tile) => tile.file));
  }

  function releaseGlResources(gl: WebGL2RenderingContext | null): void {
    if (gl !== null) {
      for (const mesh of gpuCache.values()) {
        deleteGpuMesh(gl, mesh);
      }
      for (const entry of textureCache.values()) {
        if (entry.texture !== null) {
          gl.deleteTexture(entry.texture);
        }
      }
      if (program !== null) {
        gl.deleteProgram(program);
      }
    }
    gpuCache.clear();
    textureCache.clear();
    textureQueue.length = 0;
    textureInFlight = 0;
    for (const decoded of decodedTextures) {
      closeTextureSource(decoded.source);
    }
    decodedTextures.length = 0;
    pendingUploads.clear();
    inFlight.clear();
    settledTileKeys.clear();
    program = null;
    uniforms = null;
    attribs = null;
  }

  async function fetchAndUploadTexture(textureFdid: number): Promise<void> {
    const entry = textureCache.get(textureFdid);
    if (removed || entry === undefined || entry.status !== "loading") {
      return;
    }
    const url = buildingTextureUrl(options.world, textureFdid);
    try {
      const response = await fetch(url, { signal: abortController.signal });
      if (removed) {
        return;
      }
      if (response.status === 204 || !response.ok) {
        entry.status = "error";
        log.warn("building texture fetch failed", { url, textureFdid, status: response.status });
        return;
      }
      const blob = await response.blob();
      if (removed) {
        return;
      }
      const source = await decodeTextureImage(blob);
      if (removed || glRef === null) {
        closeTextureSource(source);
        return;
      }
      // The decoded image waits for its upload, which pumpTextureUploads paces with the frame's GPU upload allowance.
      const { width, height } = textureSourceSize(source);
      decodedTextures.push({ textureFdid, source, bytes: mippedRgbaBytes(width, height) });
      requestRepaint();
    } catch (err: unknown) {
      if (abortController.signal.aborted || removed) {
        return;
      }
      entry.status = "error";
      entry.texture = null;
      log.warn("building texture load failed", { url, textureFdid, err });
    }
  }

  function pumpTextureQueue(): void {
    if (removed || abortController.signal.aborted) {
      return;
    }
    while (
      textureInFlight < TEXTURE_FETCH_CONCURRENCY &&
      textureQueue.length > 0 &&
      decodedTextures.length < MAX_DECODED_TEXTURES_WAITING
    ) {
      const nextFdid = textureQueue.shift();
      if (nextFdid === undefined) {
        continue;
      }
      textureInFlight += 1;
      void fetchAndUploadTexture(nextFdid).finally(() => {
        textureInFlight = Math.max(0, textureInFlight - 1);
        pumpTextureQueue();
      });
    }
  }

  /**
   * Upload the decoded building textures that the frame's GPU upload allowance admits, oldest first. The first texture
   * of a frame always goes through. Textures refused by the allowance stay decoded and the layer asks for another
   * frame; fetches that paused for lack of room restart once the queue has space.
   *
   * @param gl - Active WebGL2 rendering context.
   */
  function pumpTextureUploads(gl: WebGL2RenderingContext): void {
    if (decodedTextures.length === 0) {
      return;
    }
    const waiting = drainUploadQueue(
      decodedTextures,
      gpuUploadBudget,
      (decoded) => decoded.bytes,
      (decoded) => finishTextureUpload(gl, decoded),
    );
    if (waiting) {
      requestRepaint();
    }
    pumpTextureQueue();
  }

  /**
   * Upload one decoded building texture and mark its cache entry ready, or error when the upload throws. The decoded
   * source is closed in every case.
   *
   * @param gl - Active WebGL2 rendering context.
   * @param decoded - Decoded texture taken from the upload queue.
   */
  function finishTextureUpload(gl: WebGL2RenderingContext, decoded: DecodedTexture): void {
    try {
      const entry = textureCache.get(decoded.textureFdid);
      if (removed || entry === undefined || entry.status !== "loading") {
        return;
      }
      entry.texture = uploadWebglTexture(gl, decoded.source);
      entry.status = "ready";
      requestRepaint();
    } catch (err: unknown) {
      if (removed) {
        return;
      }
      const entry = textureCache.get(decoded.textureFdid);
      if (entry !== undefined) {
        entry.status = "error";
        entry.texture = null;
      }
      log.warn("building texture upload failed", { textureFdid: decoded.textureFdid, err });
    } finally {
      closeTextureSource(decoded.source);
    }
  }

  function loadTexture(textureFdid: number): void {
    if (removed || textureFdid <= 0 || textureCache.has(textureFdid)) {
      return;
    }
    textureCache.set(textureFdid, { status: "loading", texture: null });
    textureQueue.push(textureFdid);
    pumpTextureQueue();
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
        totalTiles = 0;
        settledTiles = 0;
        bytesLoaded = 0;
        emitProgress(true, true);
        return;
      }
      if (!response.ok) {
        log.warn("buildings index request failed; 3D buildings disabled", { url, status: response.status });
        indexTiles = [];
        totalTiles = 0;
        settledTiles = 0;
        bytesLoaded = 0;
        emitProgress(true, true);
        return;
      }
      const raw: unknown = await response.json();
      if (removed) {
        return;
      }
      const parsed = parseBuildingsIndex(raw);
      usingChunks = parsed.chunks.length > 0;
      const uniqueTiles: BuildingsIndexEntry[] = [];
      const seenFiles = new Set<string>();
      const sourceEntries: readonly BuildingsIndexEntry[] =
        parsed.chunks.length > 0
          ? parsed.chunks.map((c) => ({
              wx: Math.round((c.wxMin + c.wxMax) * 0.5),
              wy: Math.round((c.wyMin + c.wyMax) * 0.5),
              file: c.file,
              triangles: c.triangles,
              bytes: c.bytes,
            }))
          : parsed.tiles;
      for (const entry of sourceEntries) {
        if (seenFiles.has(entry.file)) {
          continue;
        }
        seenFiles.add(entry.file);
        uniqueTiles.push(entry);
      }
      chunkBounds.clear();
      for (const chunk of parsed.chunks) {
        chunkBounds.set(chunk.file, {
          west: chunk.wxMin,
          east: chunk.wxMax + 1,
          north: chunk.wyMin,
          south: chunk.wyMax + 1,
        });
      }
      indexTiles = uniqueTiles;
      lod0Entries = parsed.lod0;
      totalTiles = uniqueTiles.length;
      settledTiles = 0;
      bytesLoaded = 0;
      settledTileKeys.clear();
      if (uniqueTiles.length === 0) {
        log.info("buildings index is empty; 3D buildings disabled", { url });
        emitProgress(true, true);
        return;
      }
      log.info("buildings index loaded", { url, tiles: uniqueTiles.length });
      emitProgress(true, true);
      if (active && visible) {
        requestRepaint();
      }
    } catch (err: unknown) {
      if (abortController.signal.aborted || removed) {
        return;
      }
      log.warn("buildings index load failed; 3D buildings disabled", { url, err });
      indexTiles = [];
      totalTiles = 0;
      settledTiles = 0;
      bytesLoaded = 0;
      emitProgress(true, true);
    }
  }

  async function runPreloadQueue(tiles: readonly BuildingsIndexEntry[]): Promise<void> {
    preloadStartMs = performance.now();
    const remaining = [...tiles];
    const workerCount = Math.min(PRELOAD_CONCURRENCY, remaining.length);
    const runWorker = async (): Promise<void> => {
      while (!removed && !abortController.signal.aborted && remaining.length > 0) {
        const [centerWx, centerWy] = currentCenterCell();
        const next = popNearestBuildingTile(remaining, centerWx, centerWy);
        if (next === undefined) {
          return;
        }
        await fetchTile(next);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    if (!removed && !abortController.signal.aborted) {
      if (settledTiles < totalTiles) {
        settledTiles = totalTiles;
        emitProgress(true, true);
      }
      log.info("buildings preload completed", {
        tiles: totalTiles,
        settled: settledTiles,
        bytesLoaded,
        failed: failedTiles.size,
        durationMs: Math.round(performance.now() - preloadStartMs),
      });
    }
  }

  async function fetchTile(entry: BuildingsIndexEntry): Promise<void> {
    const key = entry.file;
    if (gpuCache.has(key) || pendingUploads.has(key) || inFlight.has(key) || failedTiles.has(key) || removed) {
      markTileSettled(key, 0);
      return;
    }
    inFlight.add(key);
    const url = buildingsTileUrl(options.world, entry.file);
    let downloadedBytes = 0;
    try {
      const result = await fetchWmbViaWorker(url, abortController.signal);
      if (removed) {
        return;
      }
      if (result === null) {
        failedTiles.add(key);
        return;
      }
      downloadedBytes = result.byteLength;
      pendingUploads.set(key, result.parsed);
      if (active && visible) {
        requestRepaint();
      }
    } catch (err: unknown) {
      if (abortController.signal.aborted || removed) {
        return;
      }
      log.warn("building tile decode failed", { url, wx: entry.wx, wy: entry.wy, err });
      failedTiles.add(key);
    } finally {
      inFlight.delete(key);
      if (!removed && !abortController.signal.aborted) {
        markTileSettled(key, downloadedBytes);
      }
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
    while (finiteCacheLimit && gpuCache.size >= maxGpuBuffers) {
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
    if (attribs.uv >= 0) {
      gl.enableVertexAttribArray(attribs.uv);
      gl.vertexAttribPointer(attribs.uv, 2, gl.FLOAT, false, WMB_VERTEX_STRIDE, 12);
    }
    if (attribs.normal >= 0) {
      gl.enableVertexAttribArray(attribs.normal);
      gl.vertexAttribPointer(attribs.normal, 3, gl.BYTE, true, WMB_VERTEX_STRIDE, 20);
    }
    if (attribs.color >= 0) {
      gl.enableVertexAttribArray(attribs.color);
      gl.vertexAttribPointer(attribs.color, 3, gl.UNSIGNED_BYTE, true, WMB_VERTEX_STRIDE, 24);
    }

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    const mesh: GpuTileMesh = {
      vao,
      vbo,
      vertexCount: parsed.vertexCount,
      batches: parsed.batches,
      lastDrawFrame: -1,
    };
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
        tex: glRef.getUniformLocation(program, "u_tex"),
        hasTex: glRef.getUniformLocation(program, "u_hasTex"),
        time: glRef.getUniformLocation(program, "u_time"),
      };
      attribs = {
        pos: glRef.getAttribLocation(program, "a_pos"),
        uv: glRef.getAttribLocation(program, "a_uv"),
        normal: glRef.getAttribLocation(program, "a_normal"),
        color: glRef.getAttribLocation(program, "a_color"),
      };
      if (map.getZoom() >= BUILDINGS_MIN_ZOOM) {
        void loadIndexOnce();
      }
    },

    /**
     * Render all visible `.wmb` tiles at `zoom >= BUILDINGS_MIN_ZOOM` when 2.5D terrain and buildings are active,
     * drawing every loaded mesh into the shared terrain depth buffer.
     *
     * @param gl - Active WebGL2 rendering context.
     * @param args - MapLibre custom render inputs containing `defaultProjectionData.mainMatrix`.
     */
    render(gl, args: CustomRenderMethodInput) {
      renderFrame += 1;
      if (
        removed ||
        !active ||
        !visible ||
        program === null ||
        uniforms === null ||
        attribs === null ||
        mapRef === null
      ) {
        return;
      }

      if (mapRef.getZoom() < BUILDINGS_MIN_ZOOM) {
        return;
      }

      if (indexTiles === null) {
        void loadIndexOnce();
        return;
      }

      if (indexTiles.length === 0 && lod0Entries.length === 0) {
        return;
      }

      pumpTextureUploads(gl);
      const drawList: GpuTileMesh[] = [];
      let forceFlat = false;

      if (mapRef.getZoom() < BUILDINGS_LOD0_MAX_ZOOM) {
        textureQueue.length = 0;
        forceFlat = true;
        let uploadsThisFrame = 0;
        let hasMoreUploads = false;
        for (const entry of lod0Entries) {
          const cached = gpuCache.get(entry.file);
          if (cached !== undefined) {
            drawList.push(cached);
            continue;
          }
          const pending = pendingUploads.get(entry.file);
          if (pending !== undefined) {
            if (uploadsThisFrame < MAX_UPLOADS_PER_FRAME && admitUpload(gpuUploadBudget, pending.vertexData.byteLength)) {
              pendingUploads.delete(entry.file);
              uploadsThisFrame += 1;
              const uploaded = uploadPendingTile(gl, entry.file, pending, EMPTY_KEY_SET);
              if (uploaded !== null) {
                drawList.push(uploaded);
              }
            } else {
              hasMoreUploads = true;
            }
            continue;
          }
          if (!inFlight.has(entry.file) && !settledTileKeys.has(entry.file)) {
            void fetchTile({ wx: 0, wy: 0, file: entry.file, triangles: 0, bytes: entry.bytes });
          }
        }
        if (hasMoreUploads) {
          requestRepaint();
        }
      } else {
        const bounds = mapRef.getBounds();
        const [wx1, wy1] = lngLatToCell(bounds.getWest(), bounds.getNorth(), options.world.sizeAdt);
        const [wx2, wy2] = lngLatToCell(bounds.getEast(), bounds.getSouth(), options.world.sizeAdt);
        const allVisibleTiles = visibleBuildingTiles(
          indexTiles,
          Math.min(wx1, wx2),
          Math.min(wy1, wy2),
          Math.max(wx1, wx2),
          Math.max(wy1, wy2),
        );
        if (allVisibleTiles.length === 0) {
          return;
        }
        const [centerWx, centerWy] = currentCenterCell();
        const visibleTiles = selectNearestBuildingTiles(
          allVisibleTiles,
          centerWx,
          centerWy,
          usingChunks ? 4 : MAX_VIEWPORT_TILES,
        );

        const visibleKeys = finiteCacheLimit ? new Set<string>(visibleTiles.map((tile) => tile.file)) : EMPTY_KEY_SET;
        const toFetch: BuildingsIndexEntry[] = [];
        let uploadsThisFrame = 0;
        let hasMoreUploads = false;

        for (const tile of visibleTiles) {
          const key = tile.file;
          const cached = gpuCache.get(key);
          if (cached !== undefined) {
            if (finiteCacheLimit) {
              // Refresh insertion order for LRU tracking when a finite cache budget is configured.
              gpuCache.delete(key);
              gpuCache.set(key, cached);
            }
            drawList.push(cached);
            continue;
          }

          const pending = pendingUploads.get(key);
          if (pending !== undefined) {
            if (uploadsThisFrame < MAX_UPLOADS_PER_FRAME && admitUpload(gpuUploadBudget, pending.vertexData.byteLength)) {
              pendingUploads.delete(key);
              uploadsThisFrame += 1;
              const uploaded = uploadPendingTile(gl, key, pending, visibleKeys);
              if (uploaded !== null) {
                drawList.push(uploaded);
              }
            } else {
              hasMoreUploads = true;
            }
            continue;
          }

          if (!inFlight.has(key) && !settledTileKeys.has(key)) {
            toFetch.push(tile);
          }
        }

        if (hasMoreUploads) {
          requestRepaint();
        }

        if (toFetch.length > 0 && inFlight.size < PRELOAD_CONCURRENCY) {
          const [cWx, cWy] = currentCenterCell();
          const freeSlots = PRELOAD_CONCURRENCY - inFlight.size;
          for (let i = 0; i < freeSlots && toFetch.length > 0; i += 1) {
            const next = popNearestBuildingTile(toFetch, cWx, cWy);
            if (next !== undefined) {
              void fetchTile(next);
            }
          }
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
      gl.uniform1f(uniforms.time, reducedMotion ? 0.0 : (performance.now() - startTime) * 0.001);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.uniform1i(uniforms.tex, 0);

      let boundTexture: WebGLTexture | null = null;
      let currentHasTex = -1;

      for (const mesh of drawList) {
        mesh.lastDrawFrame = renderFrame;
        gl.bindVertexArray(mesh.vao);
        for (const batch of mesh.batches) {
          if (batch.vertexCount === 0 || (!treesVisible && batch.isFoliage)) {
            continue;
          }
          let nextHasTex = 0;
          let nextTexture: WebGLTexture | null = null;
          if (!flatShading && batch.textureFdid > 0) {
            const texEntry = textureCache.get(batch.textureFdid);
            if (texEntry === undefined) {
              loadTexture(batch.textureFdid);
            } else if (texEntry.status === "ready" && texEntry.texture !== null) {
              nextHasTex = 1;
              nextTexture = texEntry.texture;
            }
          }
          if (nextTexture !== null && boundTexture !== nextTexture) {
            gl.bindTexture(gl.TEXTURE_2D, nextTexture);
            boundTexture = nextTexture;
          }
          if (currentHasTex !== nextHasTex) {
            gl.uniform1i(uniforms.hasTex, nextHasTex);
            currentHasTex = nextHasTex;
          }
          gl.drawArrays(gl.TRIANGLES, batch.firstVertex, batch.vertexCount);
        }
      }

      gl.bindTexture(gl.TEXTURE_2D, null);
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
     * Toggle 3D foliage/tree batch visibility without destroying cached GPU buffers.
     *
     * @param next - True to draw foliage batches; false to skip them.
     */
    setTreesVisible(next: boolean): void {
      if (treesVisible === next) {
        return;
      }
      treesVisible = next;
      requestRepaint();
    },
    /**
     * Toggle flat per-material shading: skips building textures, their fetches and their mipmap uploads.
     *
     * @param next - True to draw flat vertex colours; false to use the baked textures.
     */
    setFlatShading(next: boolean): void {
      if (flatShading === next) {
        return;
      }
      flatShading = next;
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
     * Read a snapshot of the chunks in the viewport for the "Show loading chunks" overlay. Chunks are the ones the render
     * pass would request (the same viewport filter and nearest-first order), with their state. Read-only.
     *
     * @returns Viewport chunks and the downloads in flight; `chunks` is empty below {@link BUILDINGS_LOD0_MAX_ZOOM}.
     */
    getDebugChunks(): BuildingsDebugSnapshot {
      const requestsInFlight = inFlight.size + textureInFlight;
      if (removed || indexTiles === null || mapRef === null || mapRef.getZoom() < BUILDINGS_LOD0_MAX_ZOOM) {
        return { chunks: [], requestsInFlight };
      }
      const bounds = mapRef.getBounds();
      const [wx1, wy1] = lngLatToCell(bounds.getWest(), bounds.getNorth(), options.world.sizeAdt);
      const [wx2, wy2] = lngLatToCell(bounds.getEast(), bounds.getSouth(), options.world.sizeAdt);
      const viewportTiles = visibleBuildingTiles(
        indexTiles,
        Math.min(wx1, wx2),
        Math.min(wy1, wy2),
        Math.max(wx1, wx2),
        Math.max(wy1, wy2),
      );
      const chunks: ChunkDebugItem[] = viewportTiles.map((entry) => {
        const mesh = gpuCache.get(entry.file);
        const state = classifyBuildingsChunk({
          onGpu: mesh !== undefined,
          drawnLastFrame: mesh !== undefined && mesh.lastDrawFrame === renderFrame,
          pendingUpload: pendingUploads.has(entry.file),
          inFlight: inFlight.has(entry.file),
          failed: failedTiles.has(entry.file),
          settledEmpty: settledTileKeys.has(entry.file),
        });
        return {
          kind: "buildings",
          id: entry.file,
          bounds: chunkBounds.get(entry.file) ?? {
            west: entry.wx,
            east: entry.wx + 1,
            north: entry.wy,
            south: entry.wy + 1,
          },
          state,
        };
      });
      return { chunks, requestsInFlight };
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
