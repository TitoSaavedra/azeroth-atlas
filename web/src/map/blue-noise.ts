/**
 * Tileable 64×64 toroidal void-and-cluster blue-noise texture for screen-door dithering and LOD fading.
 *
 * Stored as raw base64 bytes (4,096 bytes, uniform 0..255 distribution) and uploaded once per WebGL2 context as an
 * `R8` `TEXTURE_2D` with `NEAREST` filtering and `REPEAT` wrapping.
 */

/** Width and height of the square tileable blue-noise texture in texels. */
export const BLUE_NOISE_SIZE = 64;

const BLUE_NOISE_BYTE_LENGTH = BLUE_NOISE_SIZE * BLUE_NOISE_SIZE;

/**
 * 64×64 toroidal void-and-cluster blue-noise matrix (uniformly quantized to 0..255, 16 occurrences per value).
 */
const BLUE_NOISE_64_BASE64 =
  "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";

let cachedBlueNoise: Uint8Array | null = null;

/**
 * Decode and cache the 64×64 blue-noise texture bytes from the embedded base64 payload.
 *
 * Works in both browser (`atob`) and Node/Vitest (`Buffer`) runtimes.
 *
 * @returns Cached 4,096-byte `Uint8Array` with values in `0..255`.
 * @throws Error when the decoded payload length does not equal `BLUE_NOISE_SIZE * BLUE_NOISE_SIZE`.
 */
export function decodeBlueNoise64(): Uint8Array {
  if (cachedBlueNoise !== null) {
    return cachedBlueNoise;
  }

  let bytes: Uint8Array;
  if (typeof globalThis.atob === "function") {
    const binary = globalThis.atob(BLUE_NOISE_64_BASE64);
    bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
  } else {
    const buffer = Buffer.from(BLUE_NOISE_64_BASE64, "base64");
    bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  }

  if (bytes.length !== BLUE_NOISE_BYTE_LENGTH) {
    throw new Error(`expected ${BLUE_NOISE_BYTE_LENGTH} blue-noise bytes, got ${bytes.length}`);
  }

  cachedBlueNoise = bytes;
  return cachedBlueNoise;
}

/**
 * Allocate and upload the tileable 64×64 `R8` blue-noise `WebGLTexture`.
 *
 * Configures `NEAREST` min/mag filtering, `REPEAT` wrapping on both axes, and `UNPACK_ALIGNMENT = 1` (restoring the
 * previous unpack alignment when supported by the context).
 *
 * @param gl - WebGL2 context that owns the texture.
 * @returns The newly created `WebGLTexture`; the caller owns it and must delete it on teardown.
 * @throws Error when `gl.createTexture()` returns `null`.
 */
export function createBlueNoiseTexture(gl: WebGL2RenderingContext): WebGLTexture {
  const texture = gl.createTexture();
  if (texture === null) {
    throw new Error("could not allocate a WebGLTexture for blue-noise");
  }

  const prevUnpackAlignment =
    typeof gl.getParameter === "function" ? (gl.getParameter(gl.UNPACK_ALIGNMENT) as unknown) : null;

  try {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8,
      BLUE_NOISE_SIZE,
      BLUE_NOISE_SIZE,
      0,
      gl.RED,
      gl.UNSIGNED_BYTE,
      decodeBlueNoise64(),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.bindTexture(gl.TEXTURE_2D, null);
  } finally {
    if (typeof prevUnpackAlignment === "number") {
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, prevUnpackAlignment);
    }
  }

  return texture;
}
