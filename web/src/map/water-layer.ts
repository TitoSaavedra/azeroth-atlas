import type { CustomLayerInterface, CustomRenderMethodInput } from "maplibre-gl";
import { log } from "../log";
import { animationTimeSeconds, frameIntervalMs, shouldRenderFrame, WATER_DEFAULT_FPS } from "./water-timing";

/**
 * The animated sea under the world tiles: one WebGL custom layer, a single full-world quad, with a procedural water
 * shader. It is the only module with the shader. Its timing rules live in `water-timing.ts`.
 *
 * The quad is in Web Mercator units (0 to 1 over the world), and the shader samples noise in world-cell units
 * (`mercator * sizeAdt`), so the pattern is the same at every zoom and has no seams between tiles.
 */

/** GLSL ES 3.00 vertex shader: places the world quad with the map's projection matrix. */
const VERTEX_SOURCE = `#version 300 es
uniform mat4 u_matrix;
uniform float u_size;
in vec2 a_mercator;
out vec2 v_world;
void main() {
    v_world = a_mercator * u_size;
    gl_Position = u_matrix * vec4(a_mercator, 0.0, 1.0);
}`;

/**
 * GLSL ES 3.00 fragment shader: layered scrolling value noise for the body of the water, and thin moving ridges as
 * caustic highlights. Cheap: three octaves of two noise fields, no texture reads.
 */
const FRAGMENT_SOURCE = `#version 300 es
precision highp float;
in vec2 v_world;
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
  let buffer: WebGLBuffer | null = null;
  let time = 0;
  let target: RepaintTarget | null = null;
  let frame: number | null = null;
  let lastRender: number | null = null;

  const layer: CustomLayerInterface = {
    id: "water",
    type: "custom",
    renderingMode: "2d",
    /**
     * Compile the program and create the quad buffer, when MapLibre adds the layer.
     *
     * @param _map - The map (unused).
     * @param gl - The WebGL2 context of the map.
     */
    onAdd(_map, gl) {
      const webgl = gl as WebGL2RenderingContext;
      program = linkProgram(webgl);
      buffer = webgl.createBuffer();
      webgl.bindBuffer(webgl.ARRAY_BUFFER, buffer);
      // Four corners of the world square in Mercator units, as a strip.
      webgl.bufferData(webgl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), webgl.STATIC_DRAW);
    },
    /**
     * Draw the world quad with the current shader time.
     *
     * @param gl - The WebGL2 context of the map.
     * @param args - The projection data of the frame; `defaultProjectionData.mainMatrix` maps Mercator units to clip space.
     */
    render(gl, args: CustomRenderMethodInput) {
      if (program === null || buffer === null) {
        return;
      }
      const webgl = gl as WebGL2RenderingContext;
      webgl.useProgram(program);
      webgl.uniformMatrix4fv(webgl.getUniformLocation(program, "u_matrix"), false, args.defaultProjectionData.mainMatrix);
      webgl.uniform1f(webgl.getUniformLocation(program, "u_size"), options.sizeAdt);
      webgl.uniform1f(webgl.getUniformLocation(program, "u_time"), time);
      webgl.bindBuffer(webgl.ARRAY_BUFFER, buffer);
      const attribute = webgl.getAttribLocation(program, "a_mercator");
      webgl.enableVertexAttribArray(attribute);
      webgl.vertexAttribPointer(attribute, 2, webgl.FLOAT, false, 0, 0);
      webgl.drawArrays(webgl.TRIANGLE_STRIP, 0, 4);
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
      if (buffer !== null) {
        webgl.deleteBuffer(buffer);
      }
      program = null;
      buffer = null;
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
