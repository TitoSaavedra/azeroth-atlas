import type { CustomLayerInterface, CustomRenderMethodInput, CustomTerrainRenderInput } from "maplibre-gl";
import { log } from "../log";
import { COAST_FIELD_SIZE, computeCoastDistanceField } from "./coast-distance";
import { animationTimeSeconds, frameIntervalMs, shouldRenderFrame, WATER_DEFAULT_FPS } from "./water-timing";
import { MAELSTROM_CENTER_ADT, MAELSTROM_RADIUS_ADT } from "./world-geometry";

/**
 * The animated sea under the world tiles: one WebGL custom layer with a procedural water shader. It is the only module
 * with the shader. Its timing rules live in `water-timing.ts`.
 *
 * The layer draws a full-viewport quad in clip space, so the sea covers the whole view at every zoom, pan and rotation,
 * and goes on past the edge of the world. The fragment shader maps each pixel back to the Mercator plane with the inverse
 * of the map's projection, so the pattern stays anchored to world coordinates and does not swim when the map moves.
 *
 * When a `coastMaskUrl` (typically the z0 world tile) is supplied, its alpha channel is turned into a 2D coastal
 * distance field (`coast-distance.ts`) and uploaded as an `R8` texture (`u_coast_dist`) to drive bathymetry (shallows
 * -> shelf -> mid-ocean -> abyss) and animated shoreline surf/foam.
 *
 * When a `liquidMaskUrl` (typically `/tiles/world/liquids.png`) is supplied, its RGBA pixels are uploaded verbatim as
 * a second `RGBA8` texture (`u_liquid_type`, sampled with `NEAREST` filtering) encoding discrete liquid categories in
 * the red channel (`0` = ocean, `42` = lake, `85` = river, `128` = swamp/muddy, `170` = lava/magma, `212` = fel/slime,
 * `255` = tar) and the normalised downhill river flow vector in `(G, B)` (centred at `128, 128` for zero flow).
 *
 * Units, checked against the installed MapLibre 6.18 typings (`CustomRenderMethodInput` in `maplibre-gl.d.ts`): the
 * `defaultProjectionData.mainMatrix` projects spherical Mercator coordinates, where `[0, 0]` is the top-left corner of
 * the world and `[1, 1]` the bottom-right, to clip space. The shader samples noise in world-cell units
 * (`mercator * sizeAdt`), so the pattern is the same at every zoom and has no seams between tiles.
 */

/**
 * GLSL ES 3.00 vertex shader: passes the clip-space corners of the viewport quad to the fragment stage.
 *
 * The corners are already in normalised device coordinates, so no matrix is needed here.
 */
const VERTEX_SOURCE = `#version 300 es
in vec2 a_clip;
out vec2 v_ndc;
void main() {
    v_ndc = a_clip;
    gl_Position = vec4(a_clip, 0.0, 1.0);
}`;

/**
 * GLSL ES 3.00 fragment shader: rebuilds the Mercator point under each pixel, samples `u_liquid_type` (RGB) to dispatch
 * the matching procedural liquid effect across 7 categories (ocean bathymetry + shore surf + Maelstrom, still lake with
 * gentle breeze ripples, directional river flowing along `(G, B)`, swamp, lava/magma, fel/slime and tar), using rotated
 * domain-warped FBM anchored to world cells.
 */
const FRAGMENT_SOURCE = `#version 300 es
precision highp float;
in vec2 v_ndc;
uniform mat3 u_inverse;
uniform float u_size;
uniform float u_time;
uniform float u_detail;
uniform vec2 u_maelstrom_center;
uniform float u_maelstrom_radius;
uniform sampler2D u_coast_dist;
uniform sampler2D u_liquid_type;
out vec4 fragColor;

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

vec2 decodeRiverDir(vec2 gb) {
    vec2 rawFlow = gb * 2.0 - 1.0;
    float flowLen = length(rawFlow);
    return flowLen > 0.05 ? rawFlow / flowLen : vec2(0.0, 1.0);
}

vec3 evalLiquid(float cat, vec2 riverDir, vec2 v_world, vec2 worldUv, float coastDist, vec2 rel, float dist, float nr) {
    vec3 colour;

    if (cat < 0.08) {
        // Ocean (0): official LiquidType.db2 ID 1250 bathymetry, breaking beach surf and The Maelstrom.
        // Gently drag base ocean coordinates toward the vortex within its radius.
        vec2 swirlWarp = vec2(0.0);
        if (nr < 1.0 && dist > 1e-5) {
            vec2 dir = rel / dist;
            vec2 tangent = vec2(-dir.y, dir.x);
            float drag = smoothstep(1.0, 0.12, nr);
            swirlWarp = (tangent * 1.4 - dir * 0.8) * drag;
        }

        vec2 w = v_world + swirlWarp;

        // Domain-warped FBM for continuous, grid-free ocean currents and swells.
        vec2 warp = vec2(
            fbm(w * 0.35 + vec2(u_time * 0.04, -u_time * 0.03)),
            fbm(w * 0.35 + vec2(-u_time * 0.03, u_time * 0.04) + 5.2)
        );
        float swell = fbm(w * 0.55 + warp * 1.15 + vec2(u_time * 0.06, u_time * 0.02));
        float detail = fbm(w * 2.4 - warp * 0.6 + vec2(-u_time * 0.08, u_time * 0.05));

        // Natural, subtle bathymetry without harsh coastal halos.
        float depth = clamp(coastDist + (swell - 0.5) * 0.10, 0.0, 1.0);

        // Official WoW Forever LiquidType.db2 ID 1250 (Ocean) bathymetry palette:
        // #48AAB0 shallows -> #336D7C shelf -> deep ocean (never black).
        vec3 shallows = vec3(0.282, 0.667, 0.690);
        vec3 shelf = vec3(0.200, 0.427, 0.486);
        vec3 abyss = vec3(0.10, 0.27, 0.35);

        colour = mix(shallows, shelf, smoothstep(0.0, 0.22, depth));
        colour = mix(colour, abyss, smoothstep(0.18, 0.78, depth));

        // Gentle swell modulation and subtle organic crest highlights under diffuse light.
        colour *= 0.90 + 0.16 * swell + 0.06 * detail;
        colour += vec3(0.60, 0.80, 0.88) * (smoothstep(0.68, 0.92, detail) * 0.045 * u_detail);

        // Soft rolling waves and organically broken shoreline foam (#B3DBC6) breaking toward every beach.
        if (coastDist > 0.001 && coastDist < 0.085) {
            float landMask = smoothstep(0.001, 0.006, coastDist);
            float waveZone = smoothstep(0.085, 0.012, coastDist) * landMask;
            float waveNoise = fbm(v_world * 3.4 + vec2(u_time * 0.14, -u_time * 0.11));
            float surfPhase = coastDist * 120.0 + u_time * 1.45 + waveNoise * 3.2;
            float surfWave = smoothstep(0.32, 0.92, sin(surfPhase) * 0.5 + 0.5) * waveZone;
            float shoreFoam = smoothstep(0.040, 0.004, coastDist)
                * smoothstep(0.38, 0.76, fbm(v_world * 4.4 - vec2(u_time * 0.18, u_time * 0.13)))
                * landMask;
            float outerRipple = smoothstep(0.085, 0.022, coastDist)
                * smoothstep(0.54, 0.84, fbm(v_world * 2.4 + vec2(-u_time * 0.16, u_time * 0.10)))
                * landMask;
            float foamAlpha = clamp(
                surfWave * 0.38 + shoreFoam * 0.58 + outerRipple * 0.24,
                0.0,
                0.78
            ) * mix(0.22, 1.0, u_detail);
            colour = mix(colour, vec3(0.702, 0.859, 0.776), foamAlpha);
        }

        // Majestic, slow-spinning Maelstrom blended naturally with the Mare Magnum using rotated FBM.
        if (nr < 1.0) {
            float mask = smoothstep(1.0, 0.14, nr);
            float angle = dist > 1e-5 ? atan(rel.y, rel.x) : 0.0;
            float twist = 5.4 * pow(max(0.0, 1.0 - nr), 1.35);
            // Constant angular speed so the spiral never over-winds into concentric rings over time.
            float spin = u_time * 0.14;
            float swirlAngle = angle + twist - spin;

            // Sample FBM in periodic polar space to avoid an atan branch-cut seam.
            vec2 swirlDir = vec2(cos(swirlAngle), sin(swirlAngle));
            float radialFlow = fbm(
                swirlDir * (1.2 + nr * 2.2) + vec2(nr * 4.2 + u_time * 0.18, -u_time * 0.10)
            );
            float armDetail = fbm(
                swirlDir * (2.6 + nr * 1.8) - vec2(nr * 2.5 - u_time * 0.12, u_time * 0.14)
            );
            float spiralMask = smoothstep(
                0.38,
                0.82,
                radialFlow * 0.65 + armDetail * 0.35 + sin(swirlAngle * 4.0 + radialFlow * 2.6) * 0.18
            );

            float vortexGlow = smoothstep(0.98, 0.20, nr) * smoothstep(0.04, 0.20, nr);
            colour = mix(colour, vec3(0.26, 0.62, 0.66), vortexGlow * 0.62 * mix(0.55, 1.0, u_detail) * mask);

            float foamBand = smoothstep(0.92, 0.22, nr) * smoothstep(0.06, 0.18, nr);
            colour = mix(colour, vec3(0.75, 0.89, 0.86), spiralMask * foamBand * mask * 0.52 * mix(0.30, 1.0, u_detail));

            float eye = smoothstep(0.26, 0.03, nr);
            colour = mix(colour, vec3(0.03, 0.11, 0.17), eye);
        }
    } else if (cat < 0.25) {
        // Still inland lake (42): LiquidType.db2 ID 1240 (#5FB7D4 -> #71B2DC -> #9BBFEC) with gentle in-place breeze.
        vec2 breezeShift = vec2(sin(u_time * 0.25) * 0.08, cos(u_time * 0.21) * 0.08);
        vec2 lakeWarp = vec2(
            fbm(v_world * 2.8 + breezeShift),
            fbm(v_world * 2.8 - breezeShift * 0.85 + 4.3)
        );
        float calmField = fbm(v_world * 4.5 + lakeWarp * 0.85 + breezeShift * 1.2);
        float fineRipple = fbm(v_world * 11.0 - lakeWarp * 0.5 + breezeShift * 1.6);
        float glint = smoothstep(0.68, 0.93, fineRipple) * (0.75 + 0.25 * sin(u_time * 0.9 + calmField * 6.28318));

        vec3 lakeDeep = vec3(0.373, 0.718, 0.831);
        vec3 lakeMid = vec3(0.443, 0.698, 0.863);
        vec3 lakeLight = vec3(0.608, 0.749, 0.925);

        colour = mix(lakeDeep, lakeMid, smoothstep(0.25, 0.68, calmField));
        colour = mix(colour, lakeLight, smoothstep(0.55, 0.88, fineRipple) * 0.55);
        colour += vec3(0.85, 0.94, 1.0) * (glint * 0.14 * u_detail);
    } else if (cat < 0.42) {
        // River (85): freshwater (#5FB7D4 -> #9BBFEC) flowing downhill along +riverDir with current threads and foam.
        vec2 flow = riverDir * (u_time * 0.65);
        vec2 flowPerp = vec2(-riverDir.y, riverDir.x);
        vec2 riverBasis = vec2(dot(v_world, riverDir), dot(v_world, flowPerp));
        vec2 riverWarp = vec2(
            fbm(v_world * 8.0 - flow * 0.6),
            fbm(v_world * 8.0 - flow * 0.45 + 3.7)
        );
        float current = fbm(v_world * 12.0 + riverWarp * 1.15 - flow);
        float threads = fbm(
            riverBasis * vec2(7.0, 22.0) + riverWarp * 0.75 - vec2(u_time * 0.65 * 7.0, 0.0)
        );
        float foamStreaks = fbm(
            riverBasis * vec2(10.0, 32.0) + riverWarp * 0.60 - vec2(u_time * 0.65 * 10.5, 0.0)
        );

        vec3 riverDeep = vec3(0.373, 0.718, 0.831);
        vec3 riverBright = vec3(0.608, 0.749, 0.925);
        colour = mix(riverDeep, riverBright, smoothstep(0.28, 0.78, current * 0.65 + threads * 0.35));
        colour += vec3(0.84, 0.94, 0.98) * (smoothstep(0.64, 0.90, foamStreaks) * 0.36 * u_detail);
    } else if (cat < 0.58) {
        // Swamp / muddy water (128): slow murky flow with LiquidType.db2 palette (#5A6638 -> #8A995C -> #A68B55).
        vec2 swampWarp = vec2(
            fbm(v_world * 0.45 + vec2(u_time * 0.025, -u_time * 0.02)),
            fbm(v_world * 0.45 + vec2(-u_time * 0.02, u_time * 0.025) + 4.7)
        );
        float swampFlow = fbm(v_world * 0.85 + swampWarp * 0.95 + vec2(u_time * 0.03, u_time * 0.015));
        float silt = fbm(v_world * 2.1 - swampWarp * 0.5 + vec2(-u_time * 0.035, u_time * 0.02));
        vec3 swampDeep = vec3(0.353, 0.400, 0.220);
        vec3 swampGreen = vec3(0.541, 0.600, 0.361);
        vec3 swampMud = vec3(0.651, 0.545, 0.333);
        colour = mix(swampDeep, swampGreen, smoothstep(0.28, 0.68, swampFlow));
        colour = mix(colour, swampMud, smoothstep(0.52, 0.84, silt) * 0.65);
        colour += vec3(0.75, 0.80, 0.55) * (smoothstep(0.74, 0.95, silt) * 0.04 * u_detail);
    } else if (cat < 0.75) {
        // Lava / magma (170): viscous flow with slow domain warping and thermal pulse.
        vec2 lavaWarp = vec2(
            fbm(v_world * 0.65 + vec2(u_time * 0.08, -u_time * 0.05)),
            fbm(v_world * 0.65 + vec2(-u_time * 0.06, u_time * 0.08) + 3.4)
        );
        float magmaField = fbm(v_world * 1.15 + lavaWarp * 1.35 + vec2(u_time * 0.05, u_time * 0.03));
        float fissure = 1.0 - abs(fbm(v_world * 1.85 - lavaWarp * 1.1 + vec2(-u_time * 0.04, u_time * 0.06)) * 2.0 - 1.0);
        float pulse = 0.88 + 0.12 * sin(u_time * 1.1 + magmaField * 4.5);
        float veins = smoothstep(0.45, 0.82, fissure * 0.65 + magmaField * 0.45);
        float cores = smoothstep(0.72, 0.96, fissure * 0.75 + magmaField * 0.35);
        vec3 basalt = vec3(0.20, 0.05, 0.02);
        vec3 redOrange = vec3(0.95, 0.25, 0.02);
        vec3 goldCore = vec3(1.0, 0.78, 0.22);
        colour = mix(basalt, redOrange, veins * pulse);
        colour = mix(colour, goldCore, cores * pulse);
    } else if (cat < 0.92) {
        // Fel / bright green slime (212): toxic flow with soft luminescent bubbling.
        vec2 felWarp = vec2(
            fbm(v_world * 0.70 + vec2(u_time * 0.07, u_time * 0.04)),
            fbm(v_world * 0.70 + vec2(-u_time * 0.05, u_time * 0.07) + 6.1)
        );
        float felFlow = fbm(v_world * 1.30 + felWarp * 1.20 + vec2(-u_time * 0.06, u_time * 0.05));
        float bubbleNoise = fbm(v_world * 3.40 + felWarp * 0.80 + vec2(u_time * 0.11, -u_time * 0.09));
        float bubblePulse = 0.85 + 0.15 * sin(u_time * 1.4 + bubbleNoise * 6.28318);
        float felGlow = smoothstep(0.35, 0.78, felFlow);
        float bubbles = smoothstep(0.66, 0.90, bubbleNoise) * bubblePulse;
        vec3 felDark = vec3(0.04, 0.22, 0.06);
        vec3 felNeon = vec3(0.15, 0.82, 0.0);
        vec3 felBright = vec3(0.45, 1.0, 0.28);
        colour = mix(felDark, felNeon, felGlow);
        colour = mix(colour, felBright, bubbles * 0.85);
    } else {
        // Tar / pitch (~1.0): thick, very slow viscous flow (#0D0F16) with dark blue-grey folds and faint glints.
        vec2 tarWarp = vec2(
            fbm(v_world * 0.40 + vec2(u_time * 0.015, -u_time * 0.012)),
            fbm(v_world * 0.40 + vec2(-u_time * 0.012, u_time * 0.015) + 2.9)
        );
        float tarFold = fbm(v_world * 1.05 + tarWarp * 1.05 + vec2(u_time * 0.018, u_time * 0.01));
        float tarGlintNoise = fbm(v_world * 2.80 - tarWarp * 0.60 + vec2(-u_time * 0.03, u_time * 0.025));
        float tarGlint = smoothstep(0.74, 0.94, tarGlintNoise) * (0.65 + 0.35 * sin(u_time * 0.7 + tarFold * 5.0));
        vec3 tarBase = vec3(0.05, 0.06, 0.09);
        vec3 tarFoldCol = vec3(0.13, 0.16, 0.22);
        colour = mix(tarBase, tarFoldCol, smoothstep(0.32, 0.74, tarFold));
        colour += vec3(0.20, 0.24, 0.32) * (tarGlint * 0.25);
    }

    return colour;
}

void main() {
    // Homogeneous Mercator point of this pixel on the z = 0 plane, then its world-cell position.
    vec3 plane = u_inverse * vec3(v_ndc, 1.0);
    vec2 v_world = (plane.xy / plane.z) * u_size;

    vec2 worldUv = clamp(v_world / u_size, 0.0, 1.0);
    float coastDist = texture(u_coast_dist, worldUv).r;

    vec2 rel = v_world - u_maelstrom_center;
    float dist = length(rel);
    float nr = u_maelstrom_radius > 0.0 ? dist / u_maelstrom_radius : 2.0;

    // Organic jitter (±0.35 chunk) breaks straight chunk-grid edges at river/ocean mouths
    // while keeping a single evalLiquid call so ANGLE/D3D11 compiles fast and stays at 45 FPS.
    const float LQ_TEX_SIZE = 2048.0;
    vec2 lqJitter = (vec2(fbm(v_world * 1.6), fbm(v_world * 1.6 + 7.3)) - 0.5) * (0.7 / LQ_TEX_SIZE);
    vec2 lqUv = clamp(worldUv + lqJitter, 0.0, 1.0);
    vec3 lqSample = texture(u_liquid_type, lqUv).rgb;
    vec3 colour = evalLiquid(lqSample.r, decodeRiverDir(lqSample.gb), v_world, worldUv, coastDist, rel, dist, nr);

    fragColor = vec4(colour, 1.0);
}`;

/**
 * What the water needs from the map: a way to ask for a repaint. MapLibre's `Map` satisfies it.
 */
export interface RepaintTarget {
  /**
   * Ask MapLibre to draw the next frame, which calls the layer's `render`.
   */
  triggerRepaint(): void;
  /**
   * Return the current map zoom level, when available, to throttle zoomed-out animation.
   */
  getZoom?(): number;
}

/**
 * The water layer and the loop that drives it.
 */
export interface WaterLayerHandle {
  /** The MapLibre custom layer, to add below the tiles. */
  readonly layer: CustomLayerInterface;
  /**
   * Start animating: repaint at the capped frame rate, pausing while the tab is hidden.
   *
   * With reduced motion, draw one static frame and stop.
   *
   * @param target - The map to repaint.
   */
  start(target: RepaintTarget): void;
  /**
   * Stop the loop and remove the page listeners. Safe to call more than once.
   */
  stop(): void;
  /**
   * Pause or resume terrain tile cache invalidation while the map is actively zooming.
   *
   * @param zooming - True while a zoom gesture or animation is in progress; false once zooming finishes.
   */
  setZooming(zooming: boolean): void;
  /**
   * Calm or restore the liquid detail (surf, shore foam, lake glints and river foam streaks).
   *
   * @param calm - True for the clean map style; false for the full realistic animation.
   */
  setCalm(calm: boolean): void;
}

/**
 * Options of the water layer.
 */
export interface WaterLayerOptions {
  /** Side of the world in ADTs (cells). */
  readonly sizeAdt: number;
  /** True when the user asked for less motion: one static frame, no loop. */
  readonly reducedMotion: boolean;
  /** Initial calm state: true reduces surf, foam and glints for the clean map style. Defaults to `false`. */
  readonly calm?: boolean;
  /** Frame rate cap, clamped to 30 to 60 by the timing rules. */
  readonly fps?: number;
  /** Clock in milliseconds, injected for tests. Defaults to `performance.now`. */
  readonly now?: () => number;
  /** World-cell `[x, y]` centre of The Maelstrom. Defaults to {@link MAELSTROM_CENTER_ADT}. */
  readonly maelstromCenter?: readonly [number, number];
  /** Radius of influence of The Maelstrom in ADT cells. Defaults to {@link MAELSTROM_RADIUS_ADT}. */
  readonly maelstromRadius?: number;
  /** Same-origin URL of the z0 world tile used to compute the coastal bathymetry distance field. */
  readonly coastMaskUrl?: string;
  /** Same-origin URL of the RGB world liquid-category and river-flow mask (`liquids.png`). */
  readonly liquidMaskUrl?: string;
}

/**
 * Uniform locations of the water program, looked up once when the layer is added.
 */
interface WaterUniforms {
  /** The inverse of the z = 0 projection, as a 3x3 matrix. */
  readonly inverse: WebGLUniformLocation | null;
  /** Side of the world in cells. */
  readonly size: WebGLUniformLocation | null;
  /** Shader time in seconds. */
  readonly time: WebGLUniformLocation | null;
  /** Liquid detail multiplier (`0` = clean style, `1` = realistic). */
  readonly detail: WebGLUniformLocation | null;
  /** World-cell `[x, y]` centre of The Maelstrom. */
  readonly maelstromCenter: WebGLUniformLocation | null;
  /** Radius of The Maelstrom in ADT cells. */
  readonly maelstromRadius: WebGLUniformLocation | null;
  /** R8 coastal distance-field sampler (`0` = land, `1` = deep abyss). */
  readonly coastDist: WebGLUniformLocation | null;
  /** RGBA8 discrete liquid category (`R`: 7 categories) and river flow vector (`G, B`) sampler. */
  readonly liquidType: WebGLUniformLocation | null;
}

/**
 * Create the animated water layer for a world of `sizeAdt` cells.
 *
 * @param options - Size, motion preference, frame cap and clock.
 * @returns The layer to add to the map, and the loop that animates it.
 */
export function createWaterLayer(options: WaterLayerOptions): WaterLayerHandle {
  const now = options.now ?? (() => performance.now());
  const interval = frameIntervalMs(options.fps ?? WATER_DEFAULT_FPS);
  const origin = now();
  let program: WebGLProgram | null = null;
  let vao: WebGLVertexArrayObject | null = null;
  let buffer: WebGLBuffer | null = null;
  let coastTexture: WebGLTexture | null = null;
  let coastField: Uint8Array | null = null;
  let coastDirty = false;
  let liquidTexture: WebGLTexture | null = null;
  let liquidMaskData: Uint8Array | null = null;
  let liquidMaskWidth = 0;
  let liquidMaskHeight = 0;
  let liquidDirty = false;
  let removed = false;
  let uniforms: WaterUniforms | null = null;
  const inverse = new Float32Array(9);
  const tileInverse = new Float32Array(9);
  let time = 0;
  let target: RepaintTarget | null = null;
  let frame: number | null = null;
  let lastRender: number | null = null;
  let zooming = false;
  let calm = options.calm ?? false;

  function bumpTerrainRevision(): void {
    layer.terrainTileRevision = (layer.terrainTileRevision ?? 0) + 1;
  }

  function isReady(): boolean {
    return (
      !removed &&
      program !== null &&
      vao !== null &&
      uniforms !== null &&
      coastTexture !== null &&
      liquidTexture !== null
    );
  }

  function drawWaterPass(webgl: WebGL2RenderingContext, matrix: Float32Array): void {
    if (!program || !vao || !uniforms || !coastTexture || !liquidTexture) {
      return;
    }
    const maelstromCenter = options.maelstromCenter ?? MAELSTROM_CENTER_ADT;
    const maelstromRadius = options.maelstromRadius ?? MAELSTROM_RADIUS_ADT;

    webgl.activeTexture(webgl.TEXTURE0);
    webgl.bindTexture(webgl.TEXTURE_2D, coastTexture);
    if (coastDirty && coastField !== null) {
      webgl.pixelStorei(webgl.UNPACK_ALIGNMENT, 1);
      webgl.texImage2D(
        webgl.TEXTURE_2D,
        0,
        webgl.R8,
        COAST_FIELD_SIZE,
        COAST_FIELD_SIZE,
        0,
        webgl.RED,
        webgl.UNSIGNED_BYTE,
        coastField,
      );
      coastDirty = false;
    }

    webgl.activeTexture(webgl.TEXTURE1);
    webgl.bindTexture(webgl.TEXTURE_2D, liquidTexture);
    if (liquidDirty && liquidMaskData !== null) {
      webgl.pixelStorei(webgl.UNPACK_ALIGNMENT, 1);
      webgl.texImage2D(
        webgl.TEXTURE_2D,
        0,
        webgl.RGBA8,
        liquidMaskWidth,
        liquidMaskHeight,
        0,
        webgl.RGBA,
        webgl.UNSIGNED_BYTE,
        liquidMaskData,
      );
      liquidDirty = false;
    }

    webgl.bindVertexArray(vao);
    webgl.useProgram(program);
    webgl.uniformMatrix3fv(uniforms.inverse, false, matrix);
    webgl.uniform1f(uniforms.size, options.sizeAdt);
    webgl.uniform1f(uniforms.time, time);
    webgl.uniform1f(uniforms.detail, calm ? 0.0 : 1.0);
    webgl.uniform2f(uniforms.maelstromCenter, maelstromCenter[0], maelstromCenter[1]);
    webgl.uniform1f(uniforms.maelstromRadius, maelstromRadius);
    webgl.uniform1i(uniforms.coastDist, 0);
    webgl.uniform1i(uniforms.liquidType, 1);
    webgl.drawArrays(webgl.TRIANGLE_STRIP, 0, 4);
    webgl.bindVertexArray(null);
    webgl.activeTexture(webgl.TEXTURE1);
    webgl.bindTexture(webgl.TEXTURE_2D, null);
    webgl.activeTexture(webgl.TEXTURE0);
    webgl.bindTexture(webgl.TEXTURE_2D, null);
  }

  /**
   * Load the z0 world tile image on the same origin, compute the 256x256 coastal distance field on an offscreen
   * canvas, and mark it ready for upload to the R8 texture on the next render.
   *
   * @param url - Same-origin URL of the z0 world tile.
   */
  function loadCoastMask(url: string): void {
    if (typeof Image === "undefined" || typeof document === "undefined") {
      return;
    }
    const startedAt = now();
    const image = new Image();
    image.onload = () => {
      if (removed) {
        return;
      }
      try {
        const canvas = document.createElement("canvas");
        canvas.width = COAST_FIELD_SIZE;
        canvas.height = COAST_FIELD_SIZE;
        const ctx = canvas.getContext("2d");
        if (ctx === null) {
          log.warn("coast distance skipped: 2d canvas context unavailable", { url });
          return;
        }
        ctx.clearRect(0, 0, COAST_FIELD_SIZE, COAST_FIELD_SIZE);
        ctx.drawImage(image, 0, 0, COAST_FIELD_SIZE, COAST_FIELD_SIZE);
        const imageData = ctx.getImageData(0, 0, COAST_FIELD_SIZE, COAST_FIELD_SIZE);
        coastField = computeCoastDistanceField(imageData.data, COAST_FIELD_SIZE, COAST_FIELD_SIZE);
        coastDirty = true;
        bumpTerrainRevision();
        log.info("coast distance field ready", {
          url,
          size: COAST_FIELD_SIZE,
          durationMs: Math.round(now() - startedAt),
        });
        target?.triggerRepaint();
      } catch (err) {
        log.warn("coast distance computation failed; keeping deep-ocean fallback", { url, err });
      }
    };
    image.onerror = () => {
      log.warn("coast mask image failed to load; using deep-ocean fallback", { url });
    };
    image.src = url;
  }

  /**
   * Load the world liquid-category and river-flow mask image on the same origin, read its RGBA pixel buffer at native
   * dimensions on an offscreen canvas, and mark it ready for upload to the `RGBA8` texture on the next render.
   *
   * @param url - Same-origin URL of `liquids.png`.
   */
  function loadLiquidMask(url: string): void {
    if (typeof Image === "undefined" || typeof document === "undefined") {
      return;
    }
    const startedAt = now();
    const image = new Image();
    image.onload = () => {
      if (removed) {
        return;
      }
      try {
        const width = image.naturalWidth;
        const height = image.naturalHeight;
        if (width <= 0 || height <= 0) {
          log.warn("liquid mask skipped: empty image dimensions", { url, width, height });
          return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (ctx === null) {
          log.warn("liquid mask skipped: 2d canvas context unavailable", { url });
          return;
        }
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(image, 0, 0, width, height);
        const imageData = ctx.getImageData(0, 0, width, height);
        liquidMaskData = new Uint8Array(
          imageData.data.buffer,
          imageData.data.byteOffset,
          imageData.data.byteLength,
        );
        liquidMaskWidth = width;
        liquidMaskHeight = height;
        liquidDirty = true;
        bumpTerrainRevision();
        log.info("liquid mask ready", {
          url,
          width,
          height,
          durationMs: Math.round(now() - startedAt),
        });
        target?.triggerRepaint();
      } catch (err) {
        log.warn("liquid mask processing failed; keeping ocean fallback", { url, err });
      }
    };
    image.onerror = () => {
      log.warn("liquid mask image failed to load; using ocean fallback", { url });
    };
    image.src = url;
  }

  if (options.coastMaskUrl) {
    loadCoastMask(options.coastMaskUrl);
  }
  if (options.liquidMaskUrl) {
    loadLiquidMask(options.liquidMaskUrl);
  }

  const layer: CustomLayerInterface = {
    id: "water",
    type: "custom",
    renderingMode: "2d",
    terrainTileRevision: 0,
    /**
     * Compile the program, create the 1x1 deep-ocean fallback coast R8 texture and the 1x1 ocean fallback liquid RGBA8
     * texture (`NEAREST` filtered, neutral flow `[0, 128, 128, 255]`), and record the viewport quad and its attribute
     * in a vertex array object once, so `render` only has to bind that object. Looks up the uniform locations. Leaves
     * the vertex array, array buffer and textures unbound.
     *
     * @param _map - The map (unused).
     * @param gl - The WebGL2 context of the map.
     * @throws Error when the shaders fail to compile or the program, vertex array or textures cannot be created.
     */
    onAdd(_map, gl) {
      const webgl = gl as WebGL2RenderingContext;
      removed = false;
      program = linkProgram(webgl);
      vao = webgl.createVertexArray();
      if (vao === null) {
        throw new Error("could not create the water vertex array");
      }
      buffer = webgl.createBuffer();
      webgl.bindVertexArray(vao);
      webgl.bindBuffer(webgl.ARRAY_BUFFER, buffer);
      // Four corners of the viewport in clip space, as a strip covering the whole canvas.
      webgl.bufferData(webgl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), webgl.STATIC_DRAW);
      const attribute = webgl.getAttribLocation(program, "a_clip");
      webgl.enableVertexAttribArray(attribute);
      webgl.vertexAttribPointer(attribute, 2, webgl.FLOAT, false, 0, 0);
      webgl.bindVertexArray(null);
      webgl.bindBuffer(webgl.ARRAY_BUFFER, null);

      coastTexture = webgl.createTexture();
      if (coastTexture === null) {
        throw new Error("could not create the coast distance texture");
      }
      webgl.bindTexture(webgl.TEXTURE_2D, coastTexture);
      webgl.pixelStorei(webgl.UNPACK_ALIGNMENT, 1);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_MIN_FILTER, webgl.LINEAR);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_MAG_FILTER, webgl.LINEAR);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_WRAP_S, webgl.CLAMP_TO_EDGE);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_WRAP_T, webgl.CLAMP_TO_EDGE);
      // Initialise as 1x1 deep ocean (255) until the z0 coast mask finishes loading.
      webgl.texImage2D(
        webgl.TEXTURE_2D,
        0,
        webgl.R8,
        1,
        1,
        0,
        webgl.RED,
        webgl.UNSIGNED_BYTE,
        new Uint8Array([255]),
      );

      liquidTexture = webgl.createTexture();
      if (liquidTexture === null) {
        throw new Error("could not create the liquid type texture");
      }
      webgl.bindTexture(webgl.TEXTURE_2D, liquidTexture);
      webgl.pixelStorei(webgl.UNPACK_ALIGNMENT, 1);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_MIN_FILTER, webgl.NEAREST);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_MAG_FILTER, webgl.NEAREST);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_WRAP_S, webgl.CLAMP_TO_EDGE);
      webgl.texParameteri(webgl.TEXTURE_2D, webgl.TEXTURE_WRAP_T, webgl.CLAMP_TO_EDGE);
      // Initialise as 1x1 ocean (R=0) with zero flow (G=128, B=128) until the world liquid mask finishes loading.
      webgl.texImage2D(
        webgl.TEXTURE_2D,
        0,
        webgl.RGBA8,
        1,
        1,
        0,
        webgl.RGBA,
        webgl.UNSIGNED_BYTE,
        new Uint8Array([0, 128, 128, 255]),
      );
      webgl.bindTexture(webgl.TEXTURE_2D, null);

      uniforms = {
        inverse: webgl.getUniformLocation(program, "u_inverse"),
        size: webgl.getUniformLocation(program, "u_size"),
        time: webgl.getUniformLocation(program, "u_time"),
        detail: webgl.getUniformLocation(program, "u_detail"),
        maelstromCenter: webgl.getUniformLocation(program, "u_maelstrom_center"),
        maelstromRadius: webgl.getUniformLocation(program, "u_maelstrom_radius"),
        coastDist: webgl.getUniformLocation(program, "u_coast_dist"),
        liquidType: webgl.getUniformLocation(program, "u_liquid_type"),
      };
    },
    /**
     * Draw the viewport quad with the current shader time, coastal distance texture (`TEXTURE0`) and liquid category
     * texture (`TEXTURE1`). Binds only the layer's own vertex array, program and textures, and unbinds them afterwards,
     * so MapLibre's GL state is never touched. Blend and depth state are set by MapLibre before this call and are not
     * changed here.
     *
     * The projection is read from `defaultProjectionData.mainMatrix`, which maps Mercator units (0 to 1 over the world)
     * to clip space. Its inverse on the z = 0 plane turns each pixel into a Mercator point.
     *
     * @param gl - The WebGL2 context of the map.
     * @param args - The projection data of the frame.
     */
    render(gl, args: CustomRenderMethodInput) {
      if (!isReady()) {
        return;
      }
      if (!invertPlaneMatrix(args.defaultProjectionData.mainMatrix, inverse)) {
        log.warn("water skipped: the projection has no inverse on the map plane");
        return;
      }
      drawWaterPass(gl, inverse);
    },
    /**
     * Draw one terrain tile's slice of the animated water directly into MapLibre's terrain RTT framebuffer when
     * `setTerrain` is active, draping ocean, surf, Maelstrom, and inland liquids onto the 3D elevation mesh.
     *
     * @param gl - The WebGL2 context of the map.
     * @param renderOptions - Terrain tile descriptor containing canonical `{ z, x, y }` bounds.
     */
    renderToTerrainTile(gl, renderOptions: CustomTerrainRenderInput) {
      if (!isReady()) {
        return;
      }
      const { z, x, y } = renderOptions.tileID.canonical;
      terrainTileInverseMatrix(z, x, y, tileInverse);
      drawWaterPass(gl, tileInverse);
    },
    /**
     * Delete the GL objects of the layer when MapLibre removes it and ignore any pending mask loads.
     *
     * @param _map - The map (unused).
     * @param gl - The WebGL2 context of the map.
     */
    onRemove(_map, gl) {
      removed = true;
      const webgl = gl as WebGL2RenderingContext;
      if (program !== null) {
        webgl.deleteProgram(program);
      }
      if (vao !== null) {
        webgl.deleteVertexArray(vao);
      }
      if (buffer !== null) {
        webgl.deleteBuffer(buffer);
      }
      if (coastTexture !== null) {
        webgl.deleteTexture(coastTexture);
      }
      if (liquidTexture !== null) {
        webgl.deleteTexture(liquidTexture);
      }
      program = null;
      vao = null;
      buffer = null;
      coastTexture = null;
      coastField = null;
      coastDirty = false;
      liquidTexture = null;
      liquidMaskData = null;
      liquidMaskWidth = 0;
      liquidMaskHeight = 0;
      liquidDirty = false;
      uniforms = null;
    },
  };

  /**
   * Draw a frame when the cap allows it, then ask for the next animation frame.
   *
   * @param stamp - The time `requestAnimationFrame` passed, in milliseconds.
   */
  function tick(stamp: number): void {
    frame = null;
    if (target === null) {
      return;
    }
    const effectiveInterval = Math.max(interval, 50);
    if (shouldRenderFrame(stamp, lastRender, effectiveInterval)) {
      lastRender = stamp;
      if ((target.getZoom?.() ?? 10) >= 6.5) {
        time = animationTimeSeconds(stamp, origin, false);
        if (!zooming) {
          bumpTerrainRevision();
        }
        target.triggerRepaint();
      }
    }
    frame = requestAnimationFrame(tick);
  }

  /**
   * Pause the loop when the tab is hidden, and resume it when the tab is shown again.
   */
  function onVisibilityChange(): void {
    if (document.hidden) {
      pause();
    } else if (target !== null) {
      resume();
    }
  }

  /**
   * Cancel the pending animation frame, if any.
   */
  function pause(): void {
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
  }

  /**
   * Ask for the next animation frame, unless one is already pending or there is no target.
   */
  function resume(): void {
    if (frame === null && target !== null) {
      frame = requestAnimationFrame(tick);
    }
  }

  return {
    layer,
    /**
     * Start the loop on the given map.
     *
     * @param next - The map to repaint.
     */
    start(next: RepaintTarget): void {
      if (target === next && frame !== null) {
        return;
      }
      target = next;
      if (options.reducedMotion) {
        time = animationTimeSeconds(now(), origin, true);
        bumpTerrainRevision();
        next.triggerRepaint();
        return;
      }
      document.addEventListener("visibilitychange", onVisibilityChange);
      resume();
      log.info("water animation started", { fps: Math.round(1000 / interval) });
    },
    /**
     * Stop the loop and remove the visibility listener.
     */
    stop(): void {
      pause();
      zooming = false;
      target = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
    },
    /**
     * Pause or resume terrain tile cache invalidation while the map is actively zooming.
     *
     * @param active - True while a zoom gesture or animation is in progress; false once zooming finishes.
     */
    setZooming(active: boolean): void {
      if (zooming === active) {
        return;
      }
      zooming = active;
      if (!active) {
        bumpTerrainRevision();
        target?.triggerRepaint();
      }
    },
    /**
     * Calm or restore the liquid detail (surf, shore foam, lake glints and river foam streaks).
     *
     * @param next - True for the clean map style; false for the full realistic animation.
     */
    setCalm(next: boolean): void {
      if (calm === next) {
        return;
      }
      calm = next;
      bumpTerrainRevision();
      target?.triggerRepaint();
    },
  };
}

/**
 * Invert the restriction of a projection matrix to the z = 0 plane.
 *
 * MapLibre's projection matrix is column-major and maps `[x, y, 0, 1]` to clip space. Only columns 0, 1 and 3 matter on
 * the plane, so the map from homogeneous Mercator `(x, y, 1)` to homogeneous clip `(X, Y, W)` is the 3x3 built from
 * them. Its inverse takes a normalised device point `(X / W, Y / W, 1)` back to `(x, y, 1)` up to a scale, so the
 * caller divides by the third component. This is exact for any perspective, not only for a top-down view.
 *
 * @param main - The 4x4 projection matrix, column-major, as `defaultProjectionData.mainMatrix` gives it.
 * @param out - Receives the inverse as a column-major 3x3 (9 values), ready for `uniformMatrix3fv`.
 * @returns True when `out` holds the inverse. False when the plane map is singular, in which case `out` is untouched.
 */
function invertPlaneMatrix(main: ArrayLike<number>, out: Float32Array): boolean {
  // A missing entry becomes NaN, which the determinant check below rejects.
  const at = (index: number): number => main[index] ?? Number.NaN;
  // Row-major names a<row><column>: rows are x, y and w; columns are the Mercator x, the Mercator y and the constant 1.
  const a00 = at(0);
  const a01 = at(4);
  const a02 = at(12);
  const a10 = at(1);
  const a11 = at(5);
  const a12 = at(13);
  const a20 = at(3);
  const a21 = at(7);
  const a22 = at(15);
  const det = a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
  if (!Number.isFinite(det) || det === 0) {
    return false;
  }
  // Column-major output: the three columns of the inverse, one after another.
  out.set([
    (a11 * a22 - a12 * a21) / det,
    (a12 * a20 - a10 * a22) / det,
    (a10 * a21 - a11 * a20) / det,
    (a02 * a21 - a01 * a22) / det,
    (a00 * a22 - a02 * a20) / det,
    (a01 * a20 - a00 * a21) / det,
    (a01 * a12 - a02 * a11) / det,
    (a02 * a10 - a00 * a12) / det,
    (a00 * a11 - a01 * a10) / det,
  ]);
  return true;
}

/**
 * Build the 3x3 column-major matrix mapping terrain-tile clip coordinates `[-1, 1] x [-1, 1]` (where `(-1, -1)` is
 * the south-west corner and `(1, 1)` is the north-east corner) directly into homogeneous `[0, 1] x [0, 1]` world
 * coordinates for canonical tile `(z, x, y)`.
 *
 * @param z - Tile zoom level.
 * @param x - Tile column (`0 .. 2^z - 1`).
 * @param y - Tile row (`0 .. 2^z - 1`, increasing southward).
 * @param out - Receives the 3x3 column-major matrix (9 values), ready for `uniformMatrix3fv`.
 */
export function terrainTileInverseMatrix(z: number, x: number, y: number, out: Float32Array): void {
  const tileCount = Math.pow(2, z);
  const halfTile = 0.5 / tileCount;
  const centerX = (x + 0.5) / tileCount;
  const centerY = (y + 0.5) / tileCount;
  out.set([halfTile, 0, 0, 0, -halfTile, 0, centerX, centerY, 1]);
}

/**
 * Compile the water shaders and link them into a program.
 *
 * @param gl - The WebGL2 context MapLibre passes to the layer.
 * @returns The linked program.
 * @throws Error when a shader fails to compile or the program fails to link; the message holds the GL info log.
 */
function linkProgram(gl: WebGL2RenderingContext): WebGLProgram {
  const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SOURCE);
  const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SOURCE);
  const program = gl.createProgram();
  if (program === null) {
    throw new Error("could not create the water program");
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`water program failed to link: ${gl.getProgramInfoLog(program) ?? "no log"}`);
  }
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  return program;
}

/**
 * Compile one shader stage.
 *
 * @param gl - The WebGL2 context.
 * @param type - `gl.VERTEX_SHADER` or `gl.FRAGMENT_SHADER`.
 * @param source - The GLSL source.
 * @returns The compiled shader.
 * @throws Error when the shader cannot be created or does not compile; the message holds the GL info log.
 */
function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (shader === null) {
    throw new Error("could not create a water shader");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`water shader failed to compile: ${gl.getShaderInfoLog(shader) ?? "no log"}`);
  }
  return shader;
}
