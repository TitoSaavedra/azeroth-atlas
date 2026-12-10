import type { TranscodeTarget } from "../core/workers.js";

/**
 * Path of the Basis Universal transcoder script. The binaries are not vendored yet (see the change's tasks, A4). The
 * script and its `.wasm` must be placed here, with their licence file, before the first KTX2 job runs.
 */
export const BASIS_TRANSCODER_PATH = "/basis/basis_transcoder.js";

/** One transcoded image: one layer of one mip level, ready for `writeTexture`. */
export interface TranscodedImage {
  /** Mip level. */
  readonly level: number;
  /** Array layer. */
  readonly layer: number;
  /** Width of the level in texels. */
  readonly width: number;
  /** Height of the level in texels. */
  readonly height: number;
  /** Bytes of one row of blocks. */
  readonly bytesPerRow: number;
  /** Rows of blocks (or texels for uncompressed targets). */
  readonly blockRows: number;
  /** The transcoded bytes of the whole subresource. */
  readonly bytes: Uint8Array;
}

/** Result of one KTX2 job. */
export interface Ktx2Result {
  /** Width of level 0 in texels. */
  readonly width: number;
  /** Height of level 0 in texels. */
  readonly height: number;
  /** Array layers in the file. */
  readonly layers: number;
  /** Mip levels that were transcoded (the top `maxLevels`). */
  readonly levels: number;
  /** Optional decoded pixel format (`"rgba8"` for uncompressed RGBA8 KTX2 payloads). */
  readonly format?: "rgba8" | TranscodeTarget;
  /** Every transcoded subresource. */
  readonly images: readonly TranscodedImage[];
}

/**
 * Transcodes KTX2 files (Basis UASTC with Zstd, map-renderer D10).
 */
export interface Ktx2Transcoder {
  /**
   * Transcodes the top mip levels of a KTX2 file to one target.
   *
   * @param bytes - The file.
   * @param target - Texture family to transcode to.
   * @param maxLevels - How many top levels to transcode.
   * @returns Every transcoded subresource.
   * @throws Rejects when the transcoder cannot read the file.
   */
  transcode(bytes: Uint8Array, target: TranscodeTarget, maxLevels: number): Promise<Ktx2Result>;
}

/**
 * Bytes of one block and the block width in texels, for a transcode target. Pure.
 *
 * @param target - The transcode target.
 * @returns Bytes per block and texels per block side.
 */
export function blockLayout(target: TranscodeTarget): { readonly blockBytes: number; readonly blockTexels: number } {
  switch (target) {
    case "bc7-rgba":
    case "astc-4x4":
    case "etc2-rgba8":
      return { blockBytes: 16, blockTexels: 4 };
    case "rgba32":
      return { blockBytes: 4, blockTexels: 1 };
  }
}

/**
 * Computes the row layout of a transcoded level. Pure.
 *
 * @param target - The transcode target.
 * @param width - Level width in texels.
 * @param height - Level height in texels.
 * @returns Bytes per row of blocks and rows of blocks.
 */
export function rowLayout(
  target: TranscodeTarget,
  width: number,
  height: number,
): { readonly bytesPerRow: number; readonly blockRows: number } {
  const { blockBytes, blockTexels } = blockLayout(target);
  const blocksPerRow = Math.ceil(width / blockTexels);
  const blockRows = Math.ceil(height / blockTexels);
  return { bytesPerRow: blocksPerRow * blockBytes, blockRows };
}

/**
 * The subset of the Basis Universal JavaScript API that the engine uses. Names follow the emscripten build of the
 * transcoder (`initializeBasis`, `KTX2File`, `TranscoderTextureFormat`).
 */
export interface BasisModule {
  /** Initialises the transcoder tables. Call once after the module loads. */
  initializeBasis(): void;
  /** Format enumeration of the transcoder. */
  readonly TranscoderTextureFormat: Readonly<Record<string, number>>;
  /** KTX2 reader constructor. */
  readonly KTX2File: new (bytes: Uint8Array) => BasisKtx2File;
}

/** One KTX2 file as the transcoder reads it. */
export interface BasisKtx2File {
  /** Width of level 0. */
  getWidth(): number;
  /** Height of level 0. */
  getHeight(): number;
  /** Array layers. */
  getLayers(): number;
  /** Mip levels in the file. */
  getLevels(): number;
  /** Prepares the file for transcoding. Returns `false` when the file is unusable. */
  startTranscoding(): boolean;
  /**
   * Size of one transcoded image in bytes.
   *
   * @param level - Mip level.
   * @param layer - Array layer.
   * @param face - Cube face (0 for 2D).
   * @param format - Transcoder format constant.
   * @returns Bytes.
   */
  getImageTranscodedSizeInBytes(level: number, layer: number, face: number, format: number): number;
  /**
   * Transcodes one image into `destination`.
   *
   * @param destination - Output buffer of the size given by `getImageTranscodedSizeInBytes`.
   * @param level - Mip level.
   * @param layer - Array layer.
   * @param face - Cube face (0 for 2D).
   * @param format - Transcoder format constant.
   * @param decodeFlags - Decoder flags (0 for defaults).
   * @param channel0 - Channel selector (-1 for default).
   * @param channel1 - Channel selector (-1 for default).
   * @returns `true` on success.
   */
  transcodeImage(
    destination: Uint8Array,
    level: number,
    layer: number,
    face: number,
    format: number,
    decodeFlags: number,
    channel0: number,
    channel1: number,
  ): boolean;
  /** Releases the file. */
  close(): void;
  /** Releases the file and its memory. */
  delete(): void;
}

/**
 * Maps a target to the transcoder's format constant.
 *
 * @param basis - The loaded transcoder.
 * @param target - The target.
 * @returns The constant.
 * @throws {Error} When the module does not define the constant for the target.
 */
function formatConstant(basis: BasisModule, target: TranscodeTarget): number {
  const names: Readonly<Record<TranscodeTarget, string>> = {
    "bc7-rgba": "cTFBC7_RGBA",
    "astc-4x4": "cTFASTC_4x4_RGBA",
    "etc2-rgba8": "cTFETC2_RGBA",
    rgba32: "cTFRGBA32",
  };
  const name = names[target];
  const value = basis.TranscoderTextureFormat[name];
  if (value === undefined) {
    throw new Error(`the Basis transcoder does not define ${name}`);
  }
  return value;
}

/**
 * Creates the Basis transcoder adapter. The module loads once, on the first call, and is reused.
 *
 * @param loadModule - Loads and initialises the transcoder module. Injected so tests and the worker choose the loader.
 * @returns The transcoder.
 */
export function createBasisTranscoder(loadModule: () => Promise<BasisModule>): Ktx2Transcoder {
  let modulePromise: Promise<BasisModule> | undefined;
  const ensureModule = (): Promise<BasisModule> => {
    modulePromise ??= loadModule();
    return modulePromise;
  };

  return {
    async transcode(bytes: Uint8Array, target: TranscodeTarget, maxLevels: number): Promise<Ktx2Result> {
      const basis = await ensureModule();
      const file = new basis.KTX2File(bytes);
      try {
        if (!file.startTranscoding()) {
          throw new Error("the Basis transcoder rejected the KTX2 file");
        }
        const format = formatConstant(basis, target);
        const levels = Math.min(maxLevels, file.getLevels());
        const layers = file.getLayers();
        const images: TranscodedImage[] = [];
        for (let level = 0; level < levels; level++) {
          const width = Math.max(1, file.getWidth() >> level);
          const height = Math.max(1, file.getHeight() >> level);
          const { bytesPerRow, blockRows } = rowLayout(target, width, height);
          for (let layer = 0; layer < layers; layer++) {
            const destination = new Uint8Array(file.getImageTranscodedSizeInBytes(level, layer, 0, format));
            if (!file.transcodeImage(destination, level, layer, 0, format, 0, -1, -1)) {
              throw new Error(`the Basis transcoder failed at level ${level}, layer ${layer}`);
            }
            images.push({ level, layer, width, height, bytesPerRow, blockRows, bytes: destination });
          }
        }
        return { width: file.getWidth(), height: file.getHeight(), layers, levels, images };
      } finally {
        file.close();
        file.delete();
      }
    },
  };
}

/**
 * Loads the transcoder script from {@link BASIS_TRANSCODER_PATH}. The script is expected to export a default factory
 * that resolves to the initialised module. Verify this when the binaries are vendored.
 *
 * @returns The initialised module.
 * @throws Rejects when the script is missing or does not export the factory.
 */
export async function loadBasisModule(): Promise<BasisModule> {
  const loaded = (await import(/* @vite-ignore */ BASIS_TRANSCODER_PATH)) as { default: () => Promise<BasisModule> };
  const basis = await loaded.default();
  basis.initializeBasis();
  return basis;
}
