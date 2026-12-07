import { describe, expect, it } from "vitest";
import {
  detectKtx2Target,
  GL_COMPRESSED_RGBA_ASTC_4x4,
  GL_COMPRESSED_RGBA_BPTC_UNORM,
  transcodeKtx2Array,
  uploadKtx2Array,
  type BasisModule,
  type Ktx2ArrayTexture,
} from "../src/map/ktx2";

function mockGlWithExtensions(supported: readonly string[]): WebGL2RenderingContext {
  return {
    getExtension: (name: string) => (supported.includes(name) ? {} : null),
  } as unknown as WebGL2RenderingContext;
}

describe("detectKtx2Target", () => {
  it("picks BC7 when EXT_texture_compression_bptc is available", () => {
    const gl = mockGlWithExtensions(["EXT_texture_compression_bptc", "WEBGL_compressed_texture_astc"]);
    const target = detectKtx2Target(gl);
    expect(target.name).toBe("bc7");
    expect(target.glInternalFormat).toBe(GL_COMPRESSED_RGBA_BPTC_UNORM);
  });

  it("picks ASTC when BPTC is absent and WEBGL_compressed_texture_astc is available", () => {
    const gl = mockGlWithExtensions(["WEBGL_compressed_texture_astc"]);
    const target = detectKtx2Target(gl);
    expect(target.name).toBe("astc");
    expect(target.glInternalFormat).toBe(GL_COMPRESSED_RGBA_ASTC_4x4);
  });

  it("falls back to RGBA8 when no compressed texture extension is present", () => {
    const gl = mockGlWithExtensions([]);
    const target = detectKtx2Target(gl);
    expect(target.name).toBe("rgba8");
    expect(target.glInternalFormat).toBe(0);
  });
});

describe("transcodeKtx2Array", () => {
  it("accumulates vramBytes across all mip levels and measures transcodeMs", () => {
    const levelSizes = [256, 64];
    const layers = 2;
    let closed = false;
    let deleted = false;

    const mockModule: BasisModule = {
      initializeBasis: () => undefined,
      KTX2File: class {
        isValid(): boolean {
          return true;
        }
        getWidth(): number {
          return 16;
        }
        getHeight(): number {
          return 16;
        }
        getLevels(): number {
          return levelSizes.length;
        }
        getLayers(): number {
          return layers;
        }
        getImageLevelInfo(level: number): { origWidth: number; origHeight: number } {
          const size = level === 0 ? 16 : 8;
          return { origWidth: size, origHeight: size };
        }
        getImageTranscodedSizeInBytes(level: number): number {
          return levelSizes[level] ?? 0;
        }
        startTranscoding(): boolean {
          return true;
        }
        transcodeImage(destination: Uint8Array): boolean {
          destination.fill(0xab);
          return true;
        }
        close(): void {
          closed = true;
        }
        delete(): void {
          deleted = true;
        }
      },
    };

    const target = detectKtx2Target(mockGlWithExtensions(["EXT_texture_compression_bptc"]));
    const result = transcodeKtx2Array(new ArrayBuffer(32), mockModule, target);

    expect(closed).toBe(true);
    expect(deleted).toBe(true);
    expect(result.layers).toBe(layers);
    expect(result.levels).toHaveLength(2);
    expect(result.vramBytes).toBe((256 + 64) * layers);
    expect(Number.isFinite(result.transcodeMs)).toBe(true);
    expect(result.transcodeMs).toBeGreaterThanOrEqual(0);
  });
});

describe("uploadKtx2Array", () => {
  it("sets TEXTURE_MAX_LEVEL to levels.length - 1 and restores UNPACK_ALIGNMENT", () => {
    const texParams: Array<{ target: number; pname: number; param: number }> = [];
    const pixelStores: Array<{ pname: number; param: number }> = [];
    const mockGl = {
      TEXTURE_2D_ARRAY: 0x8c1a,
      TEXTURE_WRAP_S: 0x2802,
      TEXTURE_WRAP_T: 0x2803,
      TEXTURE_MIN_FILTER: 0x2801,
      TEXTURE_MAG_FILTER: 0x2800,
      TEXTURE_MAX_LEVEL: 0x813d,
      CLAMP_TO_EDGE: 0x812f,
      LINEAR_MIPMAP_LINEAR: 0x2703,
      LINEAR: 0x2601,
      UNPACK_ALIGNMENT: 0x0cf5,
      createTexture: () => ({}),
      bindTexture: () => undefined,
      getParameter: (pname: number) => (pname === 0x0cf5 ? 4 : null),
      pixelStorei: (pname: number, param: number) => {
        pixelStores.push({ pname, param });
      },
      compressedTexImage3D: () => undefined,
      texParameteri: (target: number, pname: number, param: number) => {
        texParams.push({ target, pname, param });
      },
    } as unknown as WebGL2RenderingContext;

    const texture: Ktx2ArrayTexture = {
      width: 128,
      height: 128,
      layers: 64,
      levels: [
        { width: 128, height: 128, data: new Uint8Array(64) },
        { width: 64, height: 64, data: new Uint8Array(16) },
      ],
      target: { name: "bc7", basisFormat: 6, glInternalFormat: GL_COMPRESSED_RGBA_BPTC_UNORM },
      vramBytes: 80,
      transcodeMs: 1,
    };

    uploadKtx2Array(mockGl, texture);

    expect(texParams).toContainEqual({
      target: 0x8c1a,
      pname: 0x813d,
      param: 1,
    });
    expect(pixelStores).toEqual([
      { pname: 0x0cf5, param: 1 },
      { pname: 0x0cf5, param: 4 },
    ]);
  });
});
