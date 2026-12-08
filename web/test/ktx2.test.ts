import { afterEach, describe, expect, it, vi } from "vitest";
import { createGpuUploadBudget } from "../src/map/gpu-upload-budget";
import {
  createKtx2ArrayUploader,
  detectKtx2Target,
  GL_COMPRESSED_RGBA_ASTC_4x4,
  GL_COMPRESSED_RGBA_BPTC_UNORM,
  resetKtx2PoolForTests,
  stepUploaderWithinBudget,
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

/** One recorded WebGL call: the method name and its arguments, in call order. */
interface GlCall {
  readonly fn: string;
  readonly args: readonly unknown[];
}

/**
 * Build a WebGL2 stand-in that records every texture call the KTX2 upload helpers make.
 *
 * @param calls - Log that each recorded call is appended to, in call order.
 * @returns The mock context, cast to `WebGL2RenderingContext`.
 */
function createUploadMockGl(calls: GlCall[]): WebGL2RenderingContext {
  const record =
    (fn: string) =>
    (...args: unknown[]): void => {
      calls.push({ fn, args });
    };
  return {
    TEXTURE_2D_ARRAY: 0x8c1a,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_BASE_LEVEL: 0x813c,
    TEXTURE_MAX_LEVEL: 0x813d,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    RGBA: 0x1908,
    RGBA8: 0x8058,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_ALIGNMENT: 0x0cf5,
    createTexture: () => {
      const handle = {};
      calls.push({ fn: "createTexture", args: [handle] });
      return handle;
    },
    deleteTexture: record("deleteTexture"),
    bindTexture: record("bindTexture"),
    getParameter: () => 4,
    pixelStorei: record("pixelStorei"),
    texParameteri: record("texParameteri"),
    compressedTexImage3D: record("compressedTexImage3D"),
    texImage3D: record("texImage3D"),
    texStorage3D: record("texStorage3D"),
    compressedTexSubImage3D: record("compressedTexSubImage3D"),
    texSubImage3D: record("texSubImage3D"),
  } as unknown as WebGL2RenderingContext;
}

/**
 * Select the recorded calls with the given method name.
 *
 * @param calls - Recorded calls.
 * @param fn - WebGL method name to keep.
 * @returns The matching calls, in call order.
 */
function callsNamed(calls: readonly GlCall[], fn: string): GlCall[] {
  return calls.filter((call) => call.fn === fn);
}

/** Base-level BC7 array of `layers` layers at `size` pixels, with one smaller mip level that must never upload. */
function bc7Array(size: number, layers: number, bytesPerLayer: number): Ktx2ArrayTexture {
  return {
    width: size,
    height: size,
    layers,
    levels: [
      { width: size, height: size, data: new Uint8Array(layers * bytesPerLayer) },
      { width: size / 2, height: size / 2, data: new Uint8Array(layers * (bytesPerLayer / 4)) },
    ],
    target: { name: "bc7", basisFormat: 6, glInternalFormat: GL_COMPRESSED_RGBA_BPTC_UNORM },
    vramBytes: layers * bytesPerLayer,
    transcodeMs: 1,
  };
}

describe("transcodeKtx2Array maxLevels", () => {
  /**
   * Build a two-level KTX2 stand-in that records which mip levels are transcoded.
   *
   * @param transcoded - Array the level of every `transcodeImage` call is pushed to.
   * @returns A Basis module whose file has two levels of two layers each.
   */
  function twoLevelModule(transcoded: number[]): BasisModule {
    return {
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
          return 2;
        }
        getLayers(): number {
          return 2;
        }
        getImageLevelInfo(level: number): { origWidth: number; origHeight: number } {
          const size = level === 0 ? 16 : 8;
          return { origWidth: size, origHeight: size };
        }
        getImageTranscodedSizeInBytes(level: number): number {
          return level === 0 ? 256 : 64;
        }
        startTranscoding(): boolean {
          return true;
        }
        transcodeImage(destination: Uint8Array, level: number): boolean {
          transcoded.push(level);
          destination.fill(0x11);
          return true;
        }
        close(): void {}
        delete(): void {}
      },
    };
  }

  it("transcodes only the base level when maxLevels is 1, and vramBytes covers that level alone", () => {
    const transcoded: number[] = [];
    const target = detectKtx2Target(mockGlWithExtensions(["EXT_texture_compression_bptc"]));
    const result = transcodeKtx2Array(new ArrayBuffer(32), twoLevelModule(transcoded), target, 1);

    expect(transcoded).toEqual([0, 0]);
    expect(result.levels).toHaveLength(1);
    expect(result.levels[0]?.width).toBe(16);
    expect(result.vramBytes).toBe(256 * 2);
  });

  it("treats values below 1 as 1 and transcodes every level by default", () => {
    const target = detectKtx2Target(mockGlWithExtensions(["EXT_texture_compression_bptc"]));

    const floored: number[] = [];
    expect(transcodeKtx2Array(new ArrayBuffer(32), twoLevelModule(floored), target, 0).levels).toHaveLength(1);

    const all: number[] = [];
    const result = transcodeKtx2Array(new ArrayBuffer(32), twoLevelModule(all), target);
    expect(result.levels).toHaveLength(2);
    expect(result.vramBytes).toBe((256 + 64) * 2);
  });
});

describe("uploadKtx2Array", () => {
  it("uploads only the base level with compressedTexImage3D and pins BASE_LEVEL and MAX_LEVEL to 0", () => {
    const calls: GlCall[] = [];
    const mockGl = createUploadMockGl(calls);
    const texture = bc7Array(128, 64, 16);

    uploadKtx2Array(mockGl, texture);

    const uploads = callsNamed(calls, "compressedTexImage3D");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.args.slice(0, 7)).toEqual([
      0x8c1a,
      0,
      GL_COMPRESSED_RGBA_BPTC_UNORM,
      128,
      128,
      64,
      0,
    ]);
    expect(uploads[0]?.args[7]).toBe(texture.levels[0]?.data);
    expect(callsNamed(calls, "texStorage3D")).toHaveLength(0);
    expect(callsNamed(calls, "compressedTexSubImage3D")).toHaveLength(0);
    expect(callsNamed(calls, "texParameteri").map((call) => call.args)).toEqual(
      expect.arrayContaining([
        [0x8c1a, 0x813c, 0],
        [0x8c1a, 0x813d, 0],
      ]),
    );
    expect(callsNamed(calls, "pixelStorei").map((call) => call.args)).toEqual([
      [0x0cf5, 1],
      [0x0cf5, 4],
    ]);
  });

  it("uploads RGBA8 arrays with texImage3D and the base level", () => {
    const calls: GlCall[] = [];
    const texture: Ktx2ArrayTexture = {
      ...bc7Array(16, 2, 1024),
      target: { name: "rgba8", basisFormat: 13, glInternalFormat: 0 },
    };

    uploadKtx2Array(createUploadMockGl(calls), texture);

    const uploads = callsNamed(calls, "texImage3D");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.args.slice(0, 6)).toEqual([0x8c1a, 0, 0x8058, 16, 16, 2]);
    expect(uploads[0]?.args[8]).toBe(texture.levels[0]?.data);
    expect(callsNamed(calls, "compressedTexImage3D")).toHaveLength(0);
  });

  it("deletes the texture it allocated and rethrows when the upload fails", () => {
    const calls: GlCall[] = [];
    const mockGl = createUploadMockGl(calls);
    (mockGl as unknown as Record<string, unknown>).compressedTexImage3D = () => {
      throw new Error("upload refused");
    };

    expect(() => uploadKtx2Array(mockGl, bc7Array(8, 1, 16))).toThrow("upload refused");
    const deleted = callsNamed(calls, "deleteTexture");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]?.args[0]).toBe(callsNamed(calls, "createTexture")[0]?.args[0]);
  });
});

describe("createKtx2ArrayUploader", () => {
  it("creates the texture up front and allocates nothing until step(), which uploads the base level once", () => {
    const calls: GlCall[] = [];
    const texture = bc7Array(16, 4, 32);
    const uploader = createKtx2ArrayUploader(createUploadMockGl(calls), texture);

    expect(callsNamed(calls, "createTexture")).toHaveLength(1);
    expect(callsNamed(calls, "compressedTexImage3D")).toHaveLength(0);
    expect(uploader.done).toBe(false);
    expect(uploader.nextStepBytes).toBe(4 * 32);

    expect(uploader.step()).toBe(true);
    expect(uploader.done).toBe(true);
    expect(uploader.nextStepBytes).toBe(0);
    const uploads = callsNamed(calls, "compressedTexImage3D");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.args[7]).toBe(texture.levels[0]?.data);
    expect(callsNamed(calls, "texStorage3D")).toHaveLength(0);
    expect(callsNamed(calls, "compressedTexSubImage3D")).toHaveLength(0);

    // A second step does nothing, and the finished texture is not deleted by dispose().
    expect(uploader.step()).toBe(true);
    uploader.dispose();
    expect(callsNamed(calls, "compressedTexImage3D")).toHaveLength(1);
    expect(callsNamed(calls, "deleteTexture")).toHaveLength(0);
  });

  it("uses texImage3D for RGBA8 arrays", () => {
    const calls: GlCall[] = [];
    const uploader = createKtx2ArrayUploader(createUploadMockGl(calls), {
      ...bc7Array(8, 2, 256),
      target: { name: "rgba8", basisFormat: 13, glInternalFormat: 0 },
    });

    expect(uploader.step()).toBe(true);
    expect(callsNamed(calls, "texImage3D")).toHaveLength(1);
    expect(callsNamed(calls, "compressedTexImage3D")).toHaveLength(0);
  });

  it("charges the whole base level as one step against the frame's byte allowance", () => {
    const calls: GlCall[] = [];
    const mockGl = createUploadMockGl(calls);
    // A 512 x 512 base level of 4 MiB, twice, against a 2 MiB frame: the first texture runs as the frame's first item,
    // and the second waits for the next frame even though it is the same size.
    const albedo = createKtx2ArrayUploader(mockGl, bc7Array(512, 4, 1024 * 1024));
    const surface = createKtx2ArrayUploader(mockGl, bc7Array(512, 4, 1024 * 1024));
    const budget = createGpuUploadBudget(2 * 1024 * 1024);

    expect(albedo.nextStepBytes).toBe(4 * 1024 * 1024);
    expect(stepUploaderWithinBudget(albedo, budget)).toBe(true);
    expect(stepUploaderWithinBudget(surface, budget)).toBe(false);
    expect(callsNamed(calls, "compressedTexImage3D")).toHaveLength(1);
    expect(surface.done).toBe(false);

    budget.beginFrame();
    expect(stepUploaderWithinBudget(surface, budget)).toBe(true);
    expect(callsNamed(calls, "compressedTexImage3D")).toHaveLength(2);
  });

  it("does not charge a base level at or below the upload gate", () => {
    const calls: GlCall[] = [];
    const uploader = createKtx2ArrayUploader(createUploadMockGl(calls), bc7Array(4, 1, 8));

    expect(uploader.nextStepBytes).toBe(8);
    expect(stepUploaderWithinBudget(uploader, createGpuUploadBudget(0))).toBe(true);
    expect(uploader.done).toBe(true);
  });

  it("deletes its texture when disposed before the upload, and does nothing after dispose", () => {
    const calls: GlCall[] = [];
    const uploader = createKtx2ArrayUploader(createUploadMockGl(calls), bc7Array(8, 2, 16));

    uploader.dispose();
    expect(callsNamed(calls, "deleteTexture").map((call) => call.args[0])).toEqual([uploader.handle]);
    expect(uploader.nextStepBytes).toBe(0);
    expect(uploader.step()).toBe(false);
    expect(callsNamed(calls, "compressedTexImage3D")).toHaveLength(0);
  });

  it("rejects an array without mip levels", () => {
    const texture: Ktx2ArrayTexture = { ...bc7Array(8, 1, 16), levels: [] };
    expect(() => createKtx2ArrayUploader(createUploadMockGl([]), texture)).toThrow(/no mip levels/);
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
      transcodeKtx2ArrayAsync(bufA, target, 1),
      transcodeKtx2ArrayAsync(bufB, target, 1),
    ]);

    expect(createdWorkers).toHaveLength(2);
    expect(createdWorkers.flatMap((worker) => worker.posted.map((post) => post.data.maxLevels))).toEqual([1, 1]);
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
