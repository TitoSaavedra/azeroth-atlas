import type { CustomLayerInterface, CustomRenderMethodInput } from "maplibre-gl";
import { log } from "../log";
import { animationTimeSeconds, frameIntervalMs, shouldRenderFrame, WATER_DEFAULT_FPS } from "./water-timing";

/**
 * The animated sea under the world tiles: one WebGL custom layer with a procedural water shader. It is the only module
 * with the shader. Its timing rules live in `water-timing.ts`.
 *
 * The layer draws a full-viewport quad in clip space, so the sea covers the whole view at every zoom, pan and rotation,
 * and goes on past the edge of the world. The fragment shader maps each pixel back to the Mercator plane with the inverse
 * of the map's projection, so the pattern stays anchored to world coordinates and does not swim when the map moves.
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
 * GLSL ES 3.00 fragment shader: rebuilds the Mercator point under each pixel, then draws layered scrolling value noise
 * for the body of the water and thin moving ridges as caustic highlights. Cheap: three octaves of two noise fields, no
 * texture reads.
 */
const FRAGMENT_SOURCE = `#version 300 es
precision highp float;
in vec2 v_ndc;
uniform mat3 u_inverse;
uniform float u_size;
uniform float u_time;
out vec4 fragColor;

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

float flowNoise(vec2 p, float t) {
    float sum = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 3; i++) {
        sum += amplitude * valueNoise(p);
        p = p * 2.03 + vec2(t * 0.3, -t * 0.2);
        amplitude *= 0.5;
    }
    return sum;
}

void main() {
    // Homogeneous Mercator point of this pixel on the z = 0 plane, then its world-cell position.
    vec3 plane = u_inverse * vec3(v_ndc, 1.0);
    vec2 v_world = (plane.xy / plane.z) * u_size;
    vec2 p = v_world * 0.9;
    float n1 = flowNoise(p + vec2(0.0, u_time * 0.05), u_time);
    float n2 = flowNoise(p * 1.7 - vec2(u_time * 0.04, 0.0), u_time * 1.3);
    float flow = n1 * 0.6 + n2 * 0.4;
    vec3 deep = vec3(0.05, 0.20, 0.26);
    vec3 shallow = vec3(0.10, 0.34, 0.39);
    vec3 colour = mix(deep, shallow, flow);
    float ridge = pow(1.0 - abs(sin((n1 + n2) * 12.0 + u_time * 0.8)), 14.0);
    colour += ridge * 0.10;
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
}

/**
 * Options of the water layer.
 */
export interface WaterLayerOptions {
  /** Side of the world in ADTs (cells). */
  readonly sizeAdt: number;
  /** True when the user asked for less motion: one static frame, no loop. */
  readonly reducedMotion: boolean;
  /** Frame rate cap, clamped to 30 to 60 by the timing rules. */
  readonly fps?: number;
  /** Clock in milliseconds, injected for tests. Defaults to `performance.now`. */
  readonly now?: () => number;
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
  let uniforms: WaterUniforms | null = null;
  const inverse = new Float32Array(9);
  let time = 0;
  let target: RepaintTarget | null = null;
  let frame: number | null = null;
  let lastRender: number | null = null;

  const layer: CustomLayerInterface = {
    id: "water",
    type: "custom",
    renderingMode: "2d",
    /**
     * Compile the program, and record the viewport quad and its attribute in a vertex array object once, so `render`
     * only has to bind that object. Looks up the uniform locations. Leaves the vertex array and array buffer unbound.
     *
     * @param _map - The map (unused).
     * @param gl - The WebGL2 context of the map.
     * @throws Error when the shaders fail to compile or the program or vertex array cannot be created.
     */
    onAdd(_map, gl) {
      const webgl = gl as WebGL2RenderingContext;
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
      uniforms = {
        inverse: webgl.getUniformLocation(program, "u_inverse"),
        size: webgl.getUniformLocation(program, "u_size"),
        time: webgl.getUniformLocation(program, "u_time"),
      };
    },
    /**
     * Draw the viewport quad with the current shader time. Binds only the layer's own vertex array and program, and
     * unbinds the vertex array afterwards, so MapLibre's attribute state is never touched. Blend and depth state are set
     * by MapLibre before this call and are not changed here.
     *
     * The projection is read from `defaultProjectionData.mainMatrix`, which maps Mercator units (0 to 1 over the world)
     * to clip space. Its inverse on the z = 0 plane turns each pixel into a Mercator point.
     *
     * @param gl - The WebGL2 context of the map.
     * @param args - The projection data of the frame.
     */
    render(gl, args: CustomRenderMethodInput) {
      if (program === null || vao === null || uniforms === null) {
        return;
      }
      if (!invertPlaneMatrix(args.defaultProjectionData.mainMatrix, inverse)) {
        log.warn("water skipped: the projection has no inverse on the map plane");
        return;
      }
      const webgl = gl as WebGL2RenderingContext;
      webgl.bindVertexArray(vao);
      webgl.useProgram(program);
      webgl.uniformMatrix3fv(uniforms.inverse, false, inverse);
      webgl.uniform1f(uniforms.size, options.sizeAdt);
      webgl.uniform1f(uniforms.time, time);
      webgl.drawArrays(webgl.TRIANGLE_STRIP, 0, 4);
      webgl.bindVertexArray(null);
    },
    /**
     * Delete the GL objects of the layer when MapLibre removes it.
     *
     * @param _map - The map (unused).
     * @param gl - The WebGL2 context of the map.
     */
    onRemove(_map, gl) {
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
      program = null;
      vao = null;
      buffer = null;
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
    if (shouldRenderFrame(stamp, lastRender, interval)) {
      lastRender = stamp;
      time = animationTimeSeconds(stamp, origin, false);
      target.triggerRepaint();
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
      target = next;
      if (options.reducedMotion) {
        time = animationTimeSeconds(now(), origin, true);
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
      target = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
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
