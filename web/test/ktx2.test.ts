import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKtx2ArrayUploader,
  detectKtx2Target,
  GL_COMPRESSED_RGBA_ASTC_4x4,
  GL_COMPRESSED_RGBA_BPTC_UNORM,
  resetKtx2PoolForTests,
  transcodeKtx2Array,
  transcodeKtx2ArrayAsync,
  uploadKtx2Array,
  type BasisModule,
  type Ktx2ArrayTexture,
  type Ktx2WorkerRequest,
  type Ktx2WorkerResponse,
} from "../src/map/ktx2";

afterEach(() => {
  resetKtx2PoolForTests();
  vi.unstubAllGlobals();
});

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

describe("createKtx2ArrayUploader", () => {
  it("falls back to uploadKtx2Array when texStorage3D or compressedTexSubImage3D is absent", () => {
    let fullUploadCalls = 0;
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
      getParameter: () => 4,
      pixelStorei: () => undefined,
      compressedTexImage3D: () => {
        fullUploadCalls += 1;
      },
      texParameteri: () => undefined,
    } as unknown as WebGL2RenderingContext;

    const texture: Ktx2ArrayTexture = {
      width: 16,
      height: 16,
      layers: 4,
      levels: [{ width: 16, height: 16, data: new Uint8Array(64) }],
      target: { name: "bc7", basisFormat: 6, glInternalFormat: GL_COMPRESSED_RGBA_BPTC_UNORM },
      vramBytes: 64,
      transcodeMs: 1,
    };

    const uploader = createKtx2ArrayUploader(mockGl, texture, 2);
    expect(uploader.done).toBe(true);
    expect(uploader.step()).toBe(true);
    expect(fullUploadCalls).toBe(1);
    uploader.dispose();
  });

  it("allocates texStorage3D and uploads bounded layer slices across step() calls", () => {
    const storageCalls: Array<{ levels: number; format: number; w: number; h: number; layers: number }> = [];
    const subCalls: Array<{ level: number; zoffset: number; depth: number; byteLength: number }> = [];
    let deletedTextures = 0;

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
      deleteTexture: () => {
        deletedTextures += 1;
      },
      bindTexture: () => undefined,
      getParameter: () => 4,
      pixelStorei: () => undefined,
      texParameteri: () => undefined,
      texStorage3D: (_t: number, levels: number, format: number, w: number, h: number, layers: number) => {
        storageCalls.push({ levels, format, w, h, layers });
      },
      compressedTexSubImage3D: (
        _t: number,
        level: number,
        _x: number,
        _y: number,
        zoffset: number,
        _w: number,
        _h: number,
        depth: number,
        _format: number,
        data: Uint8Array,
      ) => {
        subCalls.push({ level, zoffset, depth, byteLength: data.byteLength });
      },
    } as unknown as WebGL2RenderingContext;

    const texture: Ktx2ArrayTexture = {
      width: 16,
      height: 16,
      layers: 5,
      levels: [
        { width: 16, height: 16, data: new Uint8Array(5 * 32) },
        { width: 8, height: 8, data: new Uint8Array(5 * 8) },
      ],
      target: { name: "bc7", basisFormat: 6, glInternalFormat: GL_COMPRESSED_RGBA_BPTC_UNORM },
      vramBytes: 200,
      transcodeMs: 1,
    };

    const uploader = createKtx2ArrayUploader(mockGl, texture, 2);
    expect(storageCalls).toEqual([
      { levels: 2, format: GL_COMPRESSED_RGBA_BPTC_UNORM, w: 16, h: 16, layers: 5 },
    ]);
    expect(uploader.done).toBe(false);

    expect(uploader.step()).toBe(false);
    expect(uploader.done).toBe(false);
    expect(uploader.step()).toBe(false);
    expect(uploader.step()).toBe(true);
    expect(uploader.done).toBe(true);

    expect(subCalls).toEqual([
      { level: 0, zoffset: 0, depth: 2, byteLength: 64 },
      { level: 1, zoffset: 0, depth: 2, byteLength: 16 },
      { level: 0, zoffset: 2, depth: 2, byteLength: 64 },
      { level: 1, zoffset: 2, depth: 2, byteLength: 16 },
      { level: 0, zoffset: 4, depth: 1, byteLength: 32 },
      { level: 1, zoffset: 4, depth: 1, byteLength: 8 },
    ]);

    // Disposing a completed uploader does not delete the handed-off texture.
    uploader.dispose();
    expect(deletedTextures).toBe(0);

    // Disposing an incomplete uploader deletes the partial texture.
    const partial = createKtx2ArrayUploader(mockGl, texture, 2);
    partial.step();
    partial.dispose();
    expect(deletedTextures).toBe(1);
  });
});

describe("transcodeKtx2ArrayAsync", () => {
  it("falls back to main thread when Worker is undefined", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 8;
          }
          getHeight(): number {
            return 8;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 4;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 8, origHeight: 8 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 64;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0x5a);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });

    const target = detectKtx2Target(mockGlWithExtensions(["EXT_texture_compression_bptc"]));
    const result = await transcodeKtx2ArrayAsync(new ArrayBuffer(16), target);
    expect(result.layers).toBe(4);
    expect(result.vramBytes).toBe(256);
    expect(result.levels[0]?.data[0]).toBe(0x5a);
  });

  it("dispatches parallel jobs across a 2-worker pool with transferable ArrayBuffers", async () => {
    const createdWorkers: Array<{
      posted: Array<{ data: Ktx2WorkerRequest; transfer: Transferable[] | undefined }>;
      terminated: boolean;
    }> = [];

    class MockWorker {
      onmessage: ((event: MessageEvent<Ktx2WorkerResponse>) => void) | null = null;
      onerror: ((event: ErrorEvent) => void) | null = null;
      readonly record: {
        posted: Array<{ data: Ktx2WorkerRequest; transfer: Transferable[] | undefined }>;
        terminated: boolean;
      };

      constructor() {
        this.record = { posted: [], terminated: false };
        createdWorkers.push(this.record);
      }

      postMessage(data: Ktx2WorkerRequest, transfer?: Transferable[]): void {
        this.record.posted.push({ data, transfer });
        const result: Ktx2ArrayTexture = {
          width: 16,
          height: 16,
          layers: 2,
          levels: [{ width: 16, height: 16, data: new Uint8Array(128) }],
          target: data.target,
          vramBytes: 128,
          transcodeMs: 2.5,
        };
        queueMicrotask(() => {
          this.onmessage?.({ data: { id: data.id, result } } as MessageEvent<Ktx2WorkerResponse>);
        });
      }

      terminate(): void {
        this.record.terminated = true;
      }
    }

    vi.stubGlobal("Worker", MockWorker);
    const target = detectKtx2Target(mockGlWithExtensions(["EXT_texture_compression_bptc"]));
    const bufA = new ArrayBuffer(16);
    const bufB = new ArrayBuffer(32);

    const [resA, resB] = await Promise.all([
      transcodeKtx2ArrayAsync(bufA, target),
      transcodeKtx2ArrayAsync(bufB, target),
    ]);

    expect(createdWorkers).toHaveLength(2);
    expect(createdWorkers[0]?.posted).toHaveLength(1);
    expect(createdWorkers[1]?.posted).toHaveLength(1);
    expect(createdWorkers[0]?.posted[0]?.transfer).toEqual([bufA]);
    expect(createdWorkers[1]?.posted[0]?.transfer).toEqual([bufB]);
    expect(resA.vramBytes).toBe(128);
    expect(resB.vramBytes).toBe(128);
  });

  it("falls back to main thread if Worker construction throws", async () => {
    vi.stubGlobal("window", {
      BASIS: async () => ({
        initializeBasis: () => undefined,
        KTX2File: class {
          isValid(): boolean {
            return true;
          }
          getWidth(): number {
            return 4;
          }
          getHeight(): number {
            return 4;
          }
          getLevels(): number {
            return 1;
          }
          getLayers(): number {
            return 1;
          }
          getImageLevelInfo(): { origWidth: number; origHeight: number } {
            return { origWidth: 4, origHeight: 4 };
          }
          getImageTranscodedSizeInBytes(): number {
            return 16;
          }
          startTranscoding(): boolean {
            return true;
          }
          transcodeImage(dest: Uint8Array): boolean {
            dest.fill(0x22);
            return true;
          }
          close(): void {}
          delete(): void {}
        },
      }),
    });
    vi.stubGlobal("Worker", class {
      constructor() {
        throw new Error("workers blocked");
      }
    });

    const target = detectKtx2Target(mockGlWithExtensions(["EXT_texture_compression_bptc"]));
    const result = await transcodeKtx2ArrayAsync(new ArrayBuffer(8), target);
    expect(result.vramBytes).toBe(16);
  });
});
