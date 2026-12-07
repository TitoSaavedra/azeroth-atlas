import { describe, expect, it } from "vitest";
import {
  detectKtx2Target,
  GL_COMPRESSED_RGBA_ASTC_4x4,
  GL_COMPRESSED_RGBA_BPTC_UNORM,
  transcodeKtx2Array,
  type BasisModule,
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
