import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { KTX2_HEADER_BYTES, KTX2_LEVEL_INDEX_BYTES, KTX2_SUPERCOMPRESSION, parseKtx2Header } from "../formats/ktx2.js";
import type { Ktx2Result } from "./basis.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { FormatError } from "../formats/format-error.js";
import { parseJsonText } from "../formats/index-json.js";
import { parseWwlk } from "../formats/wwlk.js";
import { parseWalkIndex, type WalkIndex, type WalkIndexCell } from "../tiles/walk-index.js";
import type { MapFrame } from "../tiles/client-frame.js";
import type { WwlkCellPayload } from "../tiles/walk-cell.js";
import { collectTransferables } from "./protocol.js";
import { fetchContentAddressedWith, runDecodeJob, type JobDeps } from "./decode-jobs.js";

/**
 * SHA-256 with the Web Crypto of Node, as the worker computes it.
 *
 * @param bytes - The bytes.
 * @returns 64 lowercase hex characters.
 */
async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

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
    fetchContentAddressed: () => Promise.resolve(payloadBuffer),
    sha256Hex,
    decoders: {
      parseWwlk,
      parseWalkIndex: (text, mapId) => parseWalkIndex(parseJsonText("walk index.json", text), mapId),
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

const FIXTURE_DIR = fileURLToPath(new URL("../../../../crates/bakers/tests/fixtures/wwlk/", import.meta.url));
const fixture = readFileSync(`${FIXTURE_DIR}synthetic-v1.wwlk`);
const fixtureBuffer = fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength);
const fixtureHeader = (
  JSON.parse(readFileSync(`${FIXTURE_DIR}synthetic-v1.json`, "utf8")) as { header: Record<string, number> }
).header;

const frame: MapFrame = {
  mapId: fixtureHeader["mapId"] as number,
  worldX: (fixtureHeader["wx"] as number) - (fixtureHeader["ax"] as number),
  worldY: (fixtureHeader["wy"] as number) - (fixtureHeader["ay"] as number),
  footprint: { minX: 30, maxX: 34, minY: 30, maxY: 34 },
  displayBaselineZ: 0,
};

/**
 * Builds the index cell of the fixture with its real hash.
 *
 * @param sha256 - Hash the index claims.
 * @returns The cell with its map id.
 */
function fixtureCell(sha256: string): WalkIndexCell & { mapId: number } {
  return {
    mapId: frame.mapId,
    wx: fixtureHeader["wx"] as number,
    wy: fixtureHeader["wy"] as number,
    ax: fixtureHeader["ax"] as number,
    ay: fixtureHeader["ay"] as number,
    status: "baked",
    file: "cell.wwlk",
    bytes: fixtureBuffer.byteLength,
    sha256,
  };
}

/**
 * Runs a `wwlk` job over a fake fetch.
 *
 * @param fetched - What the fetch yields, or a function to run in its place.
 * @param signal - Job signal.
 * @param claimedHash - Hash in the index entry; the real one when absent.
 * @returns The job result and the URLs fetched.
 */
async function runWwlk(
  fetched: ArrayBuffer | null | (() => Promise<ArrayBuffer | null>),
  signal: AbortSignal = new AbortController().signal,
  claimedHash?: string,
): Promise<{ result: unknown; urls: string[] }> {
  const urls: string[] = [];
  const { deps } = createDeps(null);
  const wired: JobDeps = {
    ...deps,
    fetchContentAddressed: (url) => {
      urls.push(url);
      return typeof fetched === "function" ? fetched() : Promise.resolve(fetched);
    },
  };
  const hash = claimedHash ?? (await sha256Hex(fixtureBuffer));
  const result = await runDecodeJob(
    { kind: "wwlk", url: "/tiles/walk/v1/4242/cell.wwlk", cell: fixtureCell(hash), frame, structuresOnly: false },
    "bc7-rgba",
    signal,
    wired,
  );
  return { result, urls };
}

describe("workers/decode-jobs wwlk", () => {
  it("fetches, hash-checks, parses and converts a cell, without a version query", async () => {
    const { result, urls } = await runWwlk(fixtureBuffer);
    const payload = result as WwlkCellPayload;
    expect(urls).toEqual(["/tiles/walk/v1/4242/cell.wwlk"]);
    expect(payload.mapId).toBe(frame.mapId);
    expect(payload.surface.indices.length).toBe(60);
    expect(payload.raster).toHaveLength(512 * 512);
  });

  it("answers hash_mismatch when the bytes do not hash to the index entry", async () => {
    const { result } = await runWwlk(fixtureBuffer, undefined, "0".repeat(64));
    expect(result).toEqual({ error: "hash_mismatch" });
  });

  it("gives null for a missing file", async () => {
    const { result } = await runWwlk(null);
    expect(result).toBeNull();
  });

  it.each([204, 404])("maps status %i to null and fetches the URL as given", async (status) => {
    const urls: string[] = [];
    const answer = await fetchContentAddressedWith(
      (url) => {
        urls.push(url);
        return Promise.resolve({ status, ok: status === 204, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
      },
      "/tiles/walk/v1/4242/cell.wwlk",
      new AbortController().signal,
    );
    expect(answer).toBeNull();
    expect(urls).toEqual(["/tiles/walk/v1/4242/cell.wwlk"]);
  });

  it("rejects a 500 and returns the bytes of a 200", async () => {
    const respond = (status: number) => () =>
      Promise.resolve({ status, ok: status < 300, arrayBuffer: () => Promise.resolve(fixtureBuffer) });
    await expect(fetchContentAddressedWith(respond(500), "/x", new AbortController().signal)).rejects.toThrow(
      "status 500",
    );
    await expect(fetchContentAddressedWith(respond(200), "/x", new AbortController().signal)).resolves.toBe(
      fixtureBuffer,
    );
  });

  it("rejects with AbortError when the signal aborted before the digest", async () => {
    const controller = new AbortController();
    const pending = runWwlk(() => {
      controller.abort();
      return Promise.resolve(fixtureBuffer);
    }, controller.signal);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects with a FormatError when the hashed bytes are not a WWLK file", async () => {
    const junk = new Uint8Array(128).buffer;
    await expect(runWwlk(junk, undefined, await sha256Hex(junk))).rejects.toBeInstanceOf(FormatError);
  });

  it("lists every typed array of the payload as transferable", async () => {
    const { result } = await runWwlk(fixtureBuffer);
    const payload = result as WwlkCellPayload;
    const transferables = collectTransferables(payload);
    const arrays = [
      payload.raster,
      payload.surface.positions,
      payload.surface.indices,
      payload.surface.classes,
      payload.surface.sourceKinds,
      payload.links,
      payload.linkIds,
      payload.linkBidirectional,
    ];
    for (const array of arrays) {
      expect(transferables).toContain(array?.buffer);
    }
  });

  it("omits the raster when structuresOnly", async () => {
    const urls: string[] = [];
    const { deps } = createDeps(null);
    const result = (await runDecodeJob(
      {
        kind: "wwlk",
        url: "/x.wwlk",
        cell: fixtureCell(await sha256Hex(fixtureBuffer)),
        frame,
        structuresOnly: true,
      },
      "bc7-rgba",
      new AbortController().signal,
      { ...deps, fetchContentAddressed: (url) => (urls.push(url), Promise.resolve(fixtureBuffer)) },
    )) as WwlkCellPayload;
    expect(result.raster).toBeNull();
  });
});

describe("workers/decode-jobs walk-index", () => {
  const index = {
    version: 1,
    format: "wwlk",
    mapId: 9001,
    navGeneration: "0123456789abcdef",
    settingsHash: "fedcba9876543210",
    cells: [{ wx: 1, wy: 2, ax: 3, ay: 4, status: "pending" }],
  };

  it("returns the parsed index and appends no version", async () => {
    const urls: string[] = [];
    const { deps } = createDeps(null);
    const text = new TextEncoder().encode(JSON.stringify(index));
    const result = (await runDecodeJob(
      { kind: "walk-index", url: "/tiles/walk/v1/9001/index.json", mapId: 9001 },
      "bc7-rgba",
      new AbortController().signal,
      {
        ...deps,
        fetchContentAddressed: (url) => {
          urls.push(url);
          return Promise.resolve(text.buffer);
        },
      },
    )) as WalkIndex;
    expect(urls).toEqual(["/tiles/walk/v1/9001/index.json"]);
    expect(result.mapId).toBe(9001);
    expect(result.cells).toHaveLength(1);
    expect(result.cells[0]?.file).toBeNull();
  });

  it("gives null when the index is missing and rejects an index of another map", async () => {
    const { deps } = createDeps(null);
    const missing = await runDecodeJob(
      { kind: "walk-index", url: "/i.json", mapId: 9001 },
      "bc7-rgba",
      new AbortController().signal,
      { ...deps, fetchContentAddressed: () => Promise.resolve(null) },
    );
    expect(missing).toBeNull();
    const text = new TextEncoder().encode(JSON.stringify(index));
    await expect(
      runDecodeJob({ kind: "walk-index", url: "/i.json", mapId: 1 }, "bc7-rgba", new AbortController().signal, {
        ...deps,
        fetchContentAddressed: () => Promise.resolve(text.buffer),
      }),
    ).rejects.toBeInstanceOf(FormatError);
  });
});
