import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { KTX2_HEADER_BYTES, KTX2_LEVEL_INDEX_BYTES, KTX2_SUPERCOMPRESSION, parseKtx2Header } from "../formats/ktx2.js";
import type { Ktx2Result } from "./basis.js";
import { runDecodeJob, type JobDeps } from "./decode-jobs.js";

/**
 * Builds a minimal valid KTX2 container for a 2D texture with one mip level.
 *
 * @param width - Width in texels.
 * @param height - Height in texels.
 * @param vkFormat - Vulkan format enum (e.g. `37` for `VK_FORMAT_R8G8B8A8_UNORM`, `0` for Basis UASTC).
 * @param supercompression - KTX2 supercompression scheme value.
 * @param levelPayload - Stored bytes for level 0.
 * @param uncompressedLength - Uncompressed byte length for level 0.
 * @returns KTX2 file as an `ArrayBuffer`.
 */
function buildKtx2File(
  width: number,
  height: number,
  vkFormat: number,
  supercompression: number,
  levelPayload: Uint8Array,
  uncompressedLength: number,
): ArrayBuffer {
  const dataOffset = KTX2_HEADER_BYTES + KTX2_LEVEL_INDEX_BYTES;
  const buf = new ArrayBuffer(dataOffset + levelPayload.byteLength);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
  bytes.set(magic, 0);
  view.setUint32(12, vkFormat, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, width, true);
  view.setUint32(24, height, true);
  view.setUint32(28, 0, true);
  view.setUint32(32, 0, true);
  view.setUint32(36, 1, true);
  view.setUint32(40, 1, true);
  view.setUint32(44, supercompression, true);

  // Level 0 index entry (3x uint64 little-endian).
  view.setBigUint64(KTX2_HEADER_BYTES, BigInt(dataOffset), true);
  view.setBigUint64(KTX2_HEADER_BYTES + 8, BigInt(levelPayload.byteLength), true);
  view.setBigUint64(KTX2_HEADER_BYTES + 16, BigInt(uncompressedLength), true);
  bytes.set(levelPayload, dataOffset);

  return buf;
}

/**
 * Builds {@link JobDeps} backed by the real `parseKtx2Header` and spy transcoder.
 *
 * @param payloadBuffer - Buffer returned by `fetchBytes`.
 * @returns Dependencies and transcoder spy.
 */
function createDeps(payloadBuffer: ArrayBuffer | null) {
  const transcode = vi.fn((): Promise<Ktx2Result> =>
    Promise.resolve({
      width: 4,
      height: 4,
      layers: 1,
      levels: 1,
      images: [],
    }),
  );

  const deps: JobDeps = {
    fetchBytes: () => Promise.resolve(payloadBuffer),
    decoders: {
      parseKtx2Header: (bytes: Uint8Array) => {
        const info = parseKtx2Header(bytes);
        return {
          width: info.pixelWidth,
          height: info.pixelHeight,
          layers: Math.max(1, info.layerCount),
          levels: Math.max(1, info.levelCount),
          vkFormat: info.vkFormat,
          supercompression: info.supercompression,
          levelIndex: info.levels,
        };
      },
      decodeWti1: () => ({}),
      decodeWmsh: () => ({}),
      decodeWmb2: () => ({}),
      parseIndexJson: (_index, text) => JSON.parse(text) as unknown,
    },
    images: {
      decodeToBitmap: () => Promise.reject(new Error("not used")),
      decodeToRgba8: () => Promise.reject(new Error("not used")),
    },
    transcoder: { transcode },
    log: () => undefined,
    now: () => 0,
  };

  return { deps, transcode };
}

describe("workers/decode-jobs KTX2 RGBA8 + coast", () => {
  it("decompresses VK_FORMAT_R8G8B8A8_UNORM + ZLIB KTX2 natively without invoking Basis transcoder", async () => {
    const rawRgba = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
    const compressed = new Uint8Array(deflateSync(rawRgba));
    const ktx2Buf = buildKtx2File(2, 2, 37, KTX2_SUPERCOMPRESSION.zlib, compressed, rawRgba.byteLength);

    const { deps, transcode } = createDeps(ktx2Buf);
    const controller = new AbortController();
    const result = (await runDecodeJob(
      { kind: "ktx2", url: "/tiles/3d/tex/1.ktx2", version: 1, levels: 1 },
      "bc7-rgba",
      controller.signal,
      deps,
    )) as Ktx2Result;

    expect(transcode).not.toHaveBeenCalled();
    expect(result.format).toBe("rgba8");
    expect(result.width).toBe(2);
    expect(result.height).toBe(2);
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.bytesPerRow).toBe(8);
    expect(result.images[0]?.blockRows).toBe(2);
    expect(Array.from(result.images[0]?.bytes ?? [])).toEqual(Array.from(rawRgba));
  });

  it("reads uncompressed VK_FORMAT_R8G8B8A8_SRGB (43) + none KTX2 without invoking Basis transcoder", async () => {
    const rawRgba = new Uint8Array([255, 0, 128, 255]);
    const ktx2Buf = buildKtx2File(1, 1, 43, KTX2_SUPERCOMPRESSION.none, rawRgba, rawRgba.byteLength);

    const { deps, transcode } = createDeps(ktx2Buf);
    const result = (await runDecodeJob(
      { kind: "ktx2", url: "/tiles/ui/icons/icons.ktx2", version: 1, levels: 1 },
      "bc7-rgba",
      new AbortController().signal,
      deps,
    )) as Ktx2Result;

    expect(transcode).not.toHaveBeenCalled();
    expect(result.format).toBe("rgba8");
    expect(Array.from(result.images[0]?.bytes ?? [])).toEqual([255, 0, 128, 255]);
  });

  it("still invokes Basis transcoder for vkFormat=0 (Basis UASTC) KTX2 files", async () => {
    const dummyPayload = new Uint8Array([1, 2, 3, 4]);
    const ktx2Buf = buildKtx2File(4, 4, 0, KTX2_SUPERCOMPRESSION.zstd, dummyPayload, 16);

    const { deps, transcode } = createDeps(ktx2Buf);
    await runDecodeJob(
      { kind: "ktx2", url: "/tiles/world/0/0/0.ktx2", version: 1, levels: 1 },
      "bc7-rgba",
      new AbortController().signal,
      deps,
    );

    expect(transcode).toHaveBeenCalledTimes(1);
  });

  it("returns raw ArrayBuffer for coast jobs", async () => {
    const coastBuf = new Uint8Array([0x57, 0x43, 0x53, 0x54, 1, 0, 0, 0]).buffer;
    const { deps } = createDeps(coastBuf);
    const result = await runDecodeJob(
      { kind: "coast", url: "/tiles/world/coast.bin", version: 5 },
      "bc7-rgba",
      new AbortController().signal,
      deps,
    );

    expect(result).toBe(coastBuf);
  });

  it("decodes webp jobs with output: rgba8 via decodeToRgba8 using image/webp", async () => {
    const webpBuf = new Uint8Array([0x52, 0x49, 0x46, 0x46]).buffer;
    const expectedPixels = { width: 2, height: 2, data: new Uint8Array(16).fill(255) };
    const decodeToRgba8 = vi.fn(() => Promise.resolve(expectedPixels));
    const decodeToBitmap = vi.fn(() => Promise.reject(new Error("bitmap should not be called")));
    const { deps } = createDeps(webpBuf);
    const customDeps: JobDeps = {
      ...deps,
      images: { decodeToBitmap, decodeToRgba8 },
    };

    const result = await runDecodeJob(
      { kind: "webp", output: "rgba8", url: "/tiles/world/0/0/0.webp", version: 3 },
      "bc7-rgba",
      new AbortController().signal,
      customDeps,
    );

    expect(decodeToBitmap).not.toHaveBeenCalled();
    expect(decodeToRgba8).toHaveBeenCalledTimes(1);
    expect(decodeToRgba8).toHaveBeenCalledWith(webpBuf, "image/webp");
    expect(result).toBe(expectedPixels);
  });
});
