#!/usr/bin/env node
/**
 * Zero-dependency live WebGPU stress benchmark harness for `@wowmap/web` (`mise run bench`).
 *
 * Serves `apps/web/dist` plus deterministic synthetic `/api/*` and `/tiles/*` endpoints on a free `199xx` port with
 * COOP/COEP headers (or targets an existing live stack via `--base-url`), launches Chrome/Chromium with WebGPU enabled,
 * drives four automated stress scenarios over native CDP WebSocket, evaluates machine-checked pass/fail regression
 * gates, and exits `0` on pass or `1` on regression.
 *
 * Usage:
 *   `node apps/web/scripts/bench.mjs [--dist <dir>] [--base-url <url>] [--chrome <exe>]`
 *   `  [--uncapped] [--headed] [--min-fps <n>] [--idle-seconds <n>]`
 *   `  [--out <json>] [--screenshot <png>] [--strict]`
 *
 * Dependencies: Node.js >= 22 built-ins and global `WebSocket`/`fetch` only.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DIST_DIR = resolve(SCRIPT_DIR, "..", "dist");

const WORLD_EXTENT_YARDS = 128 * (1600.0 / 3.0);
const TERRAIN_RGB_OFFSET = -10000.0;
const TERRAIN_RGB_STEP = 0.1;
const TILE_PX = 512;

const VIEWPORT_WIDTH = 1600;
const VIEWPORT_HEIGHT = 900;

const DEFAULT_MIN_FPS_VSYNC = 55;
const DEFAULT_MIN_FPS_UNCAPPED = 120;
const MAX_FIRST_WEBP_TILE_MS = 1500;
const MAX_P95_FRAME_MS_VSYNC = 20.0;
const DEFAULT_IDLE_SECONDS = 5.0;

const WORLD_WEBP_RE = /^\/tiles\/world\/(\d+)\/(\d+)\/(\d+)\.webp$/;
const WORLD_KTX2_RE = /^\/tiles\/world\/(\d+)\/(\d+)\/(\d+)\.ktx2$/;
const DEM_PNG_RE = /^\/tiles\/dem\/(\d+)\/(\d+)\/(\d+)\.png$/;
const BUILDING_WMB_RE = /^\/tiles\/3d\/(\d+)_(\d+)\.wmb$/;
const WALK_INDEX_RE = /^\/tiles\/walk\/v1\/(\d+)\/index\.json$/;
const WALK_CELL_RE = /^\/tiles\/walk\/v1\/(\d+)\/([^/]+\.wwlk)$/;

const WWLK_HEADER_BYTES = 64;
const WWLK_MAGIC_BYTES = [0x57, 0x57, 0x4c, 0x4b];
const MAX_ROUTE_READY_MS = 5000;
const MAX_TERRAIN_EXCESS_P95_YD = 0.05;
const MAX_ROUTE_RAF_CPU_MS = 8.0;

/** The 9 synthetic walkability cells served for map 0 (`ax, ay` in `40..42`, `wx = 56 + ax`, `wy = 32 + ay`). */
export const ROUTE_BENCH_CELLS = Object.freeze(
  [40, 41, 42].flatMap((ay) => [40, 41, 42].map((ax) => Object.freeze({ ax, ay, wx: 56 + ax, wy: 32 + ay }))),
);

const WEBGPU_WARNING_RE = /webgpu|dawn|lazy[- ]?clear|validation|gpudevice/i;
const LAZY_CLEAR_RE = /lazy[- ]?clear/i;
const BENIGN_GPU_WARNING_RE = /powerPreference|369219127/i;

/** Synthetic `/api/maps` payload mirroring Azeroth and Kalimdor world extents. */
const SYNTHETIC_MAPS_RESPONSE = {
  world: {
    sizeAdt: 128,
    minZoom: 0,
    maxZoom: 8,
    tileSize: 512,
    importedAt: "2026-12-09T00:00:00.000Z",
  },
  maps: [
    {
      id: 0,
      internalName: "Azeroth",
      build: "1.14.4",
      minZoom: 0,
      maxZoom: 8,
      tileSize: 512,
      adtMinX: 19,
      adtMaxX: 56,
      adtMinY: 10,
      adtMaxY: 60,
      worldX: 56,
      worldY: 32,
      displayBaselineZYards: 0,
      importedAt: "2026-12-09T00:00:00.000Z",
    },
    {
      id: 1,
      internalName: "Kalimdor",
      build: "1.14.4",
      minZoom: 0,
      maxZoom: 8,
      tileSize: 512,
      adtMinX: 22,
      adtMaxX: 48,
      adtMinY: 7,
      adtMaxY: 55,
      worldX: 0,
      worldY: 32,
      displayBaselineZYards: 0,
      importedAt: "2026-12-09T00:00:00.000Z",
    },
  ],
};

/** Synthetic empty foliage index JSON. */
const SYNTHETIC_FOLIAGE_INDEX = {
  version: 1,
  partial: false,
  atlasBaked: false,
  hasMeshes: false,
  viewsPerSide: 8,
  tileSize: 64,
  layersPerSpecies: 64,
  maxLayers: 256,
  importedAtMs: 1796774400000,
  pages: [],
  species: [],
  tiles: [],
};

/** Default meshoptimizer v1 auxiliary encoding table. */
const MESHOPT_CODEAUX_TABLE = Uint8Array.from([
  0x00, 0x76, 0x87, 0x56, 0x67, 0x78, 0xa9, 0x86, 0x65, 0x89, 0x68, 0x98, 0x01, 0x69, 0x00, 0x00,
]);

/**
 * Generates a valid deterministic RGBA8 PNG for `/tiles/world/liquids.png` (R=category, G/B=flow, A=mask).
 *
 * @param size - Square texture side in pixels.
 * @returns Complete PNG binary buffer.
 */
export function makeSyntheticLiquidsPng(size = 128) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA8
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + size * 4;
  const raw = Buffer.allocUnsafe(size * stride);
  let off = 0;
  for (let py = 0; py < size; py += 1) {
    raw[off] = 0;
    off += 1;
    for (let px = 0; px < size; px += 1) {
      const isBorderOcean = px < 16 || px >= size - 16 || py < 16 || py >= size - 16;
      const isRiver = Math.abs(px - Math.floor(size * 0.7)) <= 2 && py >= 20 && py <= size - 20;
      if (isBorderOcean) {
        raw[off] = 10;
        raw[off + 1] = 136;
        raw[off + 2] = 128;
        raw[off + 3] = 255;
      } else if (isRiver) {
        raw[off] = 64;
        raw[off + 1] = 128;
        raw[off + 2] = 148;
        raw[off + 3] = 255;
      } else {
        raw[off] = 0;
        raw[off + 1] = 128;
        raw[off + 2] = 128;
        raw[off + 3] = 0;
      }
      off += 4;
    }
  }

  const idat = makePngChunk("IDAT", deflateSync(raw, { level: 1 }));
  return Buffer.concat([PNG_SIGNATURE, makePngChunk("IHDR", ihdr), idat, PNG_IEND]);
}

/**
 * Generates a valid `WCST` v1 coastal distance-field binary for `/tiles/world/coast.bin`.
 *
 * @param size - Square grid side in texels.
 * @returns Complete `WCST` v1 binary buffer.
 */
export function makeSyntheticCoastBin(size = 128) {
  const out = Buffer.allocUnsafe(20 + size * size);
  out.write("WCST", 0, "ascii");
  out.writeUInt32LE(1, 4);
  out.writeUInt32LE(size, 8);
  out.writeUInt32LE(size, 12);
  out.writeFloatLE(14.0, 16);
  let off = 20;
  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      const edgeDist = Math.min(px, py, size - 1 - px, size - 1 - py);
      out[off] = edgeDist < 16 ? Math.min(255, Math.round(((16 - edgeDist) / 16) * 255)) : 0;
      off += 1;
    }
  }
  return out;
}

/**
 * Encodes an interleaved vertex buffer into a valid meshoptimizer v0 (`0xa0`) byte stream using raw 8-bit groups.
 *
 * @param rawVerts - Raw interleaved vertex bytes (`vertexCount * vertexSize`).
 * @param vertexCount - Number of vertices (`1..256`).
 * @param vertexSize - Vertex stride in bytes (`28`).
 * @returns Meshopt v0 vertex byte stream.
 */
function encodeMeshoptVertexV0Raw(rawVerts, vertexCount, vertexSize) {
  const alignedSize = (vertexCount + 15) & ~15;
  const groupCount = alignedSize >>> 4;
  const headerSize = (groupCount + 3) >>> 2;
  const chunks = [0xa0];
  const firstVertex = rawVerts.subarray(0, vertexSize);
  const channelBuf = new Uint8Array(alignedSize);

  for (let k = 0; k < vertexSize; k += 1) {
    let prev = firstVertex[k];
    for (let i = 0; i < vertexCount; i += 1) {
      const cur = rawVerts[i * vertexSize + k];
      const delta = (cur - prev) & 0xff;
      const signed = (delta << 24) >> 24;
      channelBuf[i] = ((signed << 1) ^ (signed >> 7)) & 0xff;
      prev = cur;
    }
    for (let i = vertexCount; i < alignedSize; i += 1) {
      channelBuf[i] = 0;
    }
    // Mode 3 (8-bit raw) for every 16-byte group in this channel.
    const headerStart = chunks.length;
    for (let h = 0; h < headerSize; h += 1) {
      chunks.push(0);
    }
    for (let g = 0; g < groupCount; g += 1) {
      chunks[headerStart + (g >>> 2)] |= 3 << ((g & 3) * 2);
      const base = g * 16;
      for (let i = 0; i < 16; i += 1) {
        chunks.push(channelBuf[base + i]);
      }
    }
  }

  for (let k = 0; k < vertexSize; k += 1) {
    chunks.push(firstVertex[k]);
  }
  return Buffer.from(chunks);
}

/**
 * Generates a valid `WMB2` v3 synthetic building tile (a 12-triangle stone prism inside ADT cell `(wx, wy)`).
 *
 * @param wx - World ADT column.
 * @param wy - World ADT row.
 * @returns Complete `WMB2` v3 binary buffer.
 */
export function makeSyntheticWmb2V3Tile(wx, wy) {
  const cx = (wx + 0.5) / 128;
  const cy = (wy + 0.5) / 128;
  const half = 0.12 / 128;
  const z0 = 120.0;
  const z1 = 165.0;

  const p000 = [cx - half, cy - half, z0];
  const p100 = [cx + half, cy - half, z0];
  const p110 = [cx + half, cy + half, z0];
  const p010 = [cx - half, cy + half, z0];
  const p001 = [cx - half, cy - half, z1];
  const p101 = [cx + half, cy - half, z1];
  const p111 = [cx + half, cy + half, z1];
  const p011 = [cx - half, cy + half, z1];

  const faces = [
    { verts: [p001, p101, p111, p001, p111, p011], n: [0, 0, 127] },
    { verts: [p000, p100, p101, p000, p101, p001], n: [0, -127, 0] },
    { verts: [p100, p110, p111, p100, p111, p101], n: [127, 0, 0] },
    { verts: [p110, p010, p011, p110, p011, p111], n: [0, 127, 0] },
    { verts: [p010, p000, p001, p010, p001, p011], n: [-127, 0, 0] },
    { verts: [p000, p010, p110, p000, p110, p100], n: [0, 0, -127] },
  ];

  const vertexCount = faces.length * 6;
  const rawVerts = Buffer.allocUnsafe(vertexCount * 28);
  let vi = 0;
  for (const face of faces) {
    for (const pos of face.verts) {
      const at = vi * 28;
      rawVerts.writeFloatLE(pos[0], at);
      rawVerts.writeFloatLE(pos[1], at + 4);
      rawVerts.writeFloatLE(pos[2], at + 8);
      rawVerts.writeFloatLE(0, at + 12);
      rawVerts.writeFloatLE(0, at + 16);
      rawVerts.writeInt8(face.n[0], at + 20);
      rawVerts.writeInt8(face.n[1], at + 21);
      rawVerts.writeInt8(face.n[2], at + 22);
      rawVerts.writeInt8(0, at + 23);
      rawVerts.writeUInt8(195, at + 24);
      rawVerts.writeUInt8(180, at + 25);
      rawVerts.writeUInt8(155, at + 26);
      rawVerts.writeUInt8(0, at + 27);
      vi += 1;
    }
  }

  const vertexStream = encodeMeshoptVertexV0Raw(rawVerts, vertexCount, 28);
  const triCount = vertexCount / 3;
  // Sequential triangles [0,1,2, 3,4,5, ...] encode as 0xf0 (codeaux index 0 = 0x00) per triangle.
  const indexStream = Buffer.allocUnsafe(1 + triCount + MESHOPT_CODEAUX_TABLE.length);
  indexStream[0] = 0xe1;
  indexStream.fill(0xf0, 1, 1 + triCount);
  Buffer.from(MESHOPT_CODEAUX_TABLE).copy(indexStream, 1 + triCount);

  const totalBytes = 16 + 16 + 12 + vertexStream.length + indexStream.length;
  const out = Buffer.allocUnsafe(totalBytes);
  out.write("WMB2", 0, "ascii");
  out.writeUInt32LE(3, 4);
  out.writeUInt32LE(vertexCount, 8);
  out.writeUInt32LE(1, 12);
  // v3 extension header
  out.writeUInt32LE(vertexCount, 16);
  out.writeUInt32LE(vertexStream.length, 20);
  out.writeUInt32LE(indexStream.length, 24);
  out.writeUInt32LE(0, 28);
  // 1 untextured batch
  out.writeUInt32LE(0, 32);
  out.writeUInt32LE(0, 36);
  out.writeUInt32LE(vertexCount, 40);
  vertexStream.copy(out, 44);
  indexStream.copy(out, 44 + vertexStream.length);
  return out;
}

/**
 * Converts a world-grid ADT position `(wx, wy)` into EPSG:4326 `[lng, lat]` degrees for synthetic pins.
 *
 * @param wx - World ADT X coordinate.
 * @param wy - World ADT Y coordinate.
 * @returns `[lng, lat]` degrees matching `lngLatToWorldYards`.
 */
function adtToLngLat(wx, wy) {
  const u = wx / 128;
  const v = wy / 128;
  const lng = u * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * v))) * 180) / Math.PI;
  return [lng, lat];
}

/** Synthetic Elwynn Forest pins served by `/api/layers/*` and `/api/search`. */
const SYNTHETIC_PINS = [
  {
    id: 1001,
    layer: "flights",
    kind: "flight_master",
    icon: "flight_alliance",
    mapId: 0,
    npcId: 352,
    label: "Dungar Longdrink",
    sublabel: "Gryphon Master",
    category: "flight",
    serviceKind: "flight_master",
    faction: "Alliance",
    rank: 1,
    coords: adtToLngLat(88.6, 68.8),
  },
  {
    id: 1002,
    layer: "services",
    kind: "service",
    icon: "innkeeper",
    mapId: 0,
    npcId: 295,
    label: "Innkeeper Farley",
    sublabel: "Goldshire Inn",
    category: "service",
    serviceKind: "innkeeper",
    faction: "Alliance",
    rank: 2,
    coords: adtToLngLat(89.2, 69.5),
  },
  {
    id: 1003,
    layer: "transport",
    kind: "transport",
    icon: "tram",
    mapId: 0,
    npcId: null,
    label: "Deeprun Tram",
    sublabel: "Stormwind - Ironforge",
    category: "transport",
    serviceKind: "tram",
    faction: "Alliance",
    rank: 1,
    coords: adtToLngLat(88.9, 68.5),
  },
];

/** Synthetic non-empty buildings tile and index JSON for Elwynn Forest (89, 69). */
const SYNTHETIC_BUILDING_TILE_89_69 = makeSyntheticWmb2V3Tile(89, 69);
const SYNTHETIC_BUILDINGS_INDEX = {
  version: 2,
  tiles: [
    {
      wx: 89,
      wy: 69,
      file: "89_69.wmb",
      triangles: 12,
      bytes: SYNTHETIC_BUILDING_TILE_89_69.length,
    },
  ],
};

/** Precomputed IEEE 802.3 CRC-32 lookup table for PNG chunk checksums. */
const CRC32_TABLE = buildCrc32Table();

/**
 * Builds the 256-entry IEEE 802.3 CRC-32 lookup table.
 *
 * @returns Unsigned 32-bit CRC lookup table.
 */
function buildCrc32Table() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

/**
 * Computes the IEEE 802.3 CRC-32 checksum over a byte buffer.
 *
 * @param data - Input bytes.
 * @returns Unsigned 32-bit CRC-32 checksum.
 */
function crc32(data) {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Sleeps for the specified duration in milliseconds.
 *
 * @param ms - Sleep duration in milliseconds.
 * @returns Promise resolving after `ms` milliseconds.
 */
function sleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, Math.max(0, ms));
  });
}

/**
 * LSB-first bit packer for VP8L lossless WebP encoding.
 */
class BitWriter {
  /**
   * Initializes an empty bit writer.
   */
  constructor() {
    this.chunks = [];
    this.acc = 0;
    this.bits = 0;
  }

  /**
   * Writes the lowest `numBits` bits of `value` into the stream.
   *
   * @param value - Integer value whose low bits are written.
   * @param numBits - Bit count (`1..16`).
   */
  write(value, numBits) {
    const mask = (1 << numBits) - 1;
    this.acc |= (value & mask) << this.bits;
    this.bits += numBits;
    while (this.bits >= 8) {
      this.chunks.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.bits -= 8;
    }
  }

  /**
   * Appends byte-aligned data into the bit stream.
   *
   * @param data - Bytes to append.
   */
  writeBytesAligned(data) {
    if (this.bits === 0) {
      for (let i = 0; i < data.length; i += 1) {
        this.chunks.push(data[i]);
      }
      return;
    }
    for (let i = 0; i < data.length; i += 1) {
      this.write(data[i], 8);
    }
  }

  /**
   * Flushes any trailing partial byte and returns the encoded buffer.
   *
   * @returns Encoded bytes.
   */
  finish() {
    if (this.bits > 0) {
      this.chunks.push(this.acc & 0xff);
      this.acc = 0;
      this.bits = 0;
    }
    return Buffer.from(this.chunks);
  }
}

/**
 * Writes a VP8L 1-symbol simple Huffman prefix code.
 *
 * @param bw - Target bit writer.
 * @param sym - 8-bit symbol value.
 */
function writeVp8lSimple1Sym(bw, sym) {
  bw.write(1, 1);
  bw.write(0, 1);
  bw.write(1, 1);
  bw.write(sym & 0xff, 8);
}

/**
 * Writes a VP8L 2-symbol simple Huffman prefix code.
 *
 * @param bw - Target bit writer.
 * @param sym0 - First 8-bit symbol.
 * @param sym1 - Second 8-bit symbol.
 */
function writeVp8lSimple2Sym(bw, sym0, sym1) {
  bw.write(1, 1);
  bw.write(1, 1);
  bw.write(1, 1);
  bw.write(sym0 & 0xff, 8);
  bw.write(sym1 & 0xff, 8);
}

/**
 * Builds one 512-pixel packed row of 3-bit VP8L symbol codes for a synthetic tile pattern.
 *
 * @param rowKind - Row variant (`0` border, `2` even band, `3` odd band).
 * @returns Packed byte row of length `TILE_PX * 3 / 8`.
 */
function buildSyntheticWebpRow(rowKind) {
  const out = new Uint8Array((TILE_PX * 3) / 8);
  let rowBits = 0;
  let bitPos = 0;
  let outIdx = 0;
  for (let px = 0; px < TILE_PX; px += 1) {
    const isBorder = rowKind === 0 || px < 4 || px >= TILE_PX - 4;
    let code;
    if (isBorder) {
      code = 0b011;
    } else {
      const cx = (px >> 5) & 1;
      const cy = rowKind & 1;
      const diag = ((px + rowKind * 16) >> 4) & 1;
      const gBit = (cx ^ cy) !== 0 ? 1 : 0;
      const rBit = diag !== 0 && cx === 0 ? 1 : 0;
      const bBit = (px >> 6) & 1;
      code = gBit | (rBit << 1) | (bBit << 2);
    }
    rowBits |= code << bitPos;
    bitPos += 3;
    while (bitPos >= 8) {
      out[outIdx] = rowBits & 0xff;
      outIdx += 1;
      rowBits >>>= 8;
      bitPos -= 8;
    }
  }
  return out;
}

/** Precomputed row templates shared by every synthetic WebP tile. */
const WEBP_BORDER_ROW = buildSyntheticWebpRow(0);
const WEBP_EVEN_ROW = buildSyntheticWebpRow(2);
const WEBP_ODD_ROW = buildSyntheticWebpRow(3);
const WEBP_BODY = buildSyntheticWebpBody();

/**
 * Builds the reusable 512-row packed VP8L pixel payload for synthetic WebP tiles.
 *
 * @returns Reusable packed pixel payload.
 */
function buildSyntheticWebpBody() {
  const rowLen = WEBP_BORDER_ROW.length;
  const body = new Uint8Array(TILE_PX * rowLen);
  for (let py = 0; py < TILE_PX; py += 1) {
    let row = WEBP_ODD_ROW;
    if (py < 4 || py >= TILE_PX - 4) {
      row = WEBP_BORDER_ROW;
    } else if (((py >> 5) & 1) === 0) {
      row = WEBP_EVEN_ROW;
    }
    body.set(row, py * rowLen);
  }
  return body;
}

/**
 * Generates a valid deterministic 512x512 VP8L lossless WebP tile.
 *
 * @param z - Tile zoom level.
 * @param x - Tile X index.
 * @param y - Tile Y index.
 * @returns Complete RIFF/WEBP binary buffer.
 */
export function makeSyntheticWebpTile(z, x, y) {
  const seed = (Math.imul(z, 73856093) ^ Math.imul(x, 19349663) ^ Math.imul(y, 83492791)) >>> 0;
  const g0 = 84 + ((seed >>> 0) & 31);
  const g1 = 148 + ((seed >>> 5) & 47);
  const r0 = 42 + ((seed >>> 10) & 31);
  const r1 = 114 + ((seed >>> 15) & 47);
  const b0 = 38 + ((seed >>> 20) & 31);
  const b1 = 94 + ((seed >>> 24) & 47);

  const bw = new BitWriter();
  bw.write(0x2f, 8);
  bw.write(TILE_PX - 1, 14);
  bw.write(TILE_PX - 1, 14);
  bw.write(0, 1);
  bw.write(0, 3);
  bw.write(0, 1);
  bw.write(0, 1);
  bw.write(0, 1);

  writeVp8lSimple2Sym(bw, g0, g1);
  writeVp8lSimple2Sym(bw, r0, r1);
  writeVp8lSimple2Sym(bw, b0, b1);
  writeVp8lSimple1Sym(bw, 255);
  writeVp8lSimple1Sym(bw, 0);

  bw.writeBytesAligned(WEBP_BODY);
  const vp8l = bw.finish();
  const padLen = vp8l.length & 1;
  const riffSize = 4 + 8 + vp8l.length + padLen;

  const out = Buffer.allocUnsafe(8 + riffSize);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(riffSize, 4);
  out.write("WEBP", 8, "ascii");
  out.write("VP8L", 12, "ascii");
  out.writeUInt32LE(vp8l.length, 16);
  vp8l.copy(out, 20);
  if (padLen === 1) {
    out[20 + vp8l.length] = 0;
  }
  return out;
}

/**
 * Encodes one PNG chunk with length, 4-byte ASCII type, payload, and CRC-32.
 *
 * @param tag - 4-character chunk type (e.g. `IHDR`, `IDAT`, `IEND`).
 * @param data - Chunk payload bytes.
 * @returns Serialized PNG chunk buffer.
 */
function makePngChunk(tag, data) {
  const tagBuf = Buffer.from(tag, "ascii");
  const crcInput = Buffer.concat([tagBuf, data]);
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  tagBuf.copy(out, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return out;
}

/** Precomputed PNG signature and IHDR/IEND chunks for 512x512 RGB8 DEM tiles. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_DEM_IHDR = (() => {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(TILE_PX, 0);
  ihdr.writeUInt32BE(TILE_PX, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return makePngChunk("IHDR", ihdr);
})();
const PNG_IEND = makePngChunk("IEND", Buffer.alloc(0));

/**
 * Generates a valid deterministic 512x512 RGB8 Terrain-RGB PNG tile with smooth rolling hills.
 *
 * @param z - Tile zoom level.
 * @param x - Tile X index.
 * @param y - Tile Y index.
 * @returns Complete PNG binary buffer.
 */
export function makeSyntheticDemPng(z, x, y) {
  const tileYards = WORLD_EXTENT_YARDS / (1 << z);
  const originX = x * tileYards;
  const originY = y * tileYards;
  const step = tileYards / TILE_PX;

  const sinX1 = new Float64Array(TILE_PX);
  const cosX2 = new Float64Array(TILE_PX);
  for (let px = 0; px < TILE_PX; px += 1) {
    const wx = originX + px * step;
    sinX1[px] = Math.sin(wx * 0.00055);
    cosX2[px] = Math.cos(wx * 0.0019);
  }

  const stride = 1 + TILE_PX * 3;
  const raw = Buffer.allocUnsafe(TILE_PX * stride);
  let off = 0;
  for (let py = 0; py < TILE_PX; py += 1) {
    const wy = originY + py * step;
    const sinY1 = Math.sin(wy * 0.00055);
    const cosY2 = Math.cos(wy * 0.0019);
    raw[off] = 0;
    off += 1;
    for (let px = 0; px < TILE_PX; px += 1) {
      const h = 120.0 + 95.0 * sinX1[px] * sinY1 + 42.0 * cosX2[px] * cosY2;
      let code = Math.round((h - TERRAIN_RGB_OFFSET) / TERRAIN_RGB_STEP);
      if (code < 0) {
        code = 0;
      } else if (code > 0xffffff) {
        code = 0xffffff;
      }
      raw[off] = (code >>> 16) & 0xff;
      raw[off + 1] = (code >>> 8) & 0xff;
      raw[off + 2] = code & 0xff;
      off += 3;
    }
  }

  const idat = makePngChunk("IDAT", deflateSync(raw, { level: 1 }));
  return Buffer.concat([PNG_SIGNATURE, PNG_DEM_IHDR, idat, PNG_IEND]);
}

/**
 * LRU tile cache and request telemetry state for the synthetic benchmark HTTP server.
 */
class SyntheticServerState {
  /**
   * Initializes the server state.
   *
   * @param distDir - Resolved `apps/web/dist` directory path.
   * @param maxCache - Maximum cached synthetic tile buffers.
   */
  constructor(distDir, maxCache = 512) {
    this.distDir = resolve(distDir);
    this.maxCache = maxCache;
    this.cache = new Map();
    this.counts = { webp: 0, dem: 0, index: 0, api: 0, static: 0, missing_204: 0 };
    this.bytesServed = 0;
    this.navStartedMs = null;
    this.firstWebpMs = null;
    this.firstDemMs = null;
  }

  /**
   * Marks navigation start so first-tile timestamps are measured relative to page load.
   */
  markNavStart() {
    this.navStartedMs = performance.now();
    this.firstWebpMs = null;
    this.firstDemMs = null;
  }

  /**
   * Fetches a cached tile buffer or generates and caches it with LRU eviction.
   *
   * @param key - Cache key.
   * @param builder - Generator function invoked on cache miss.
   * @returns Tile payload buffer.
   */
  getOrBuild(key, builder) {
    const existing = this.cache.get(key);
    if (existing !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, existing);
      return existing;
    }
    const built = builder();
    this.cache.set(key, built);
    if (this.cache.size > this.maxCache) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    return built;
  }

  /**
   * Increments request counters and records first WebP/DEM arrival timestamps.
   *
   * @param bucket - Request category.
   * @param byteLength - Response size in bytes.
   */
  inc(bucket, byteLength = 0) {
    this.counts[bucket] = (this.counts[bucket] ?? 0) + 1;
    this.bytesServed += byteLength;
    if (this.navStartedMs !== null) {
      const elapsed = Math.round((performance.now() - this.navStartedMs) * 10) / 10;
      if (bucket === "webp" && this.firstWebpMs === null) {
        this.firstWebpMs = elapsed;
      } else if (bucket === "dem" && this.firstDemMs === null) {
        this.firstDemMs = elapsed;
      }
    }
  }
}

/**
 * Returns the MIME content-type header for a static asset path.
 *
 * @param filePath - Static file path.
 * @returns Content-Type header value.
 */
function mimeTypeFor(filePath) {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "application/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".wasm":
      return "application/wasm";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".webp":
      return "image/webp";
    case ".ktx2":
      return "image/ktx2";
    case ".ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

/**
 * Writes an HTTP response with COOP/COEP/CORP isolation headers.
 *
 * @param res - Node HTTP server response.
 * @param status - HTTP status code.
 * @param body - Response body buffer.
 * @param contentType - Content-Type header value.
 * @param cacheControl - Cache-Control header value.
 */
function sendIsolatedBytes(res, status, body, contentType, cacheControl = "no-cache") {
  res.writeHead(status, {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Type": contentType,
    "Content-Length": String(body.length),
    "Cache-Control": cacheControl,
  });
  res.end(body);
}

/**
 * Writes a `204 No Content` response with COOP/COEP/CORP isolation headers.
 *
 * @param res - Node HTTP server response.
 */
function sendIsolated204(res) {
  res.writeHead(204, {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cache-Control": "no-cache",
    "Content-Length": "0",
  });
  res.end();
}

/**
 * Validates that a value is an integer inside `[min, max]`.
 *
 * @param name - Field name for error messages.
 * @param value - Candidate value.
 * @param min - Minimum allowed integer (inclusive).
 * @param max - Maximum allowed integer (inclusive).
 * @throws {RangeError} When `value` is not an integer in `[min, max]`.
 */
function assertIntRange(name, value, min, max) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer in [${String(min)}, ${String(max)}], got ${String(value)}`);
  }
}

/**
 * Returns a copy of a `WWLK` v1 buffer with its header addressing bytes (offsets 8..17) patched for one cell.
 *
 * Writes little-endian `mapId` (`u32` at 8), `ax` (`u8` at 12), `ay` (`u8` at 13), `wx` (`u16` at 14), and
 * `wy` (`u16` at 16), leaving all other bytes unchanged.
 *
 * @param bytes - Input `WWLK` binary buffer.
 * @param addressing - Target cell addressing (`{ mapId, ax, ay, wx, wy }`).
 * @returns Patched copy as a `Uint8Array`.
 * @throws {RangeError} When `bytes` is shorter than 64 bytes, lacks the `"WWLK"` magic, or any field is out of range.
 */
export function patchWwlkAddressing(bytes, addressing) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < WWLK_HEADER_BYTES) {
    throw new RangeError(`WWLK buffer must be a Uint8Array of at least ${String(WWLK_HEADER_BYTES)} bytes`);
  }
  for (let i = 0; i < WWLK_MAGIC_BYTES.length; i += 1) {
    if (bytes[i] !== WWLK_MAGIC_BYTES[i]) {
      throw new RangeError("WWLK buffer does not start with magic 'WWLK'");
    }
  }
  if (addressing === null || typeof addressing !== "object") {
    throw new RangeError("WWLK addressing must be an object");
  }
  const { mapId, ax, ay, wx, wy } = addressing;
  assertIntRange("mapId", mapId, 0, 0xffffffff);
  assertIntRange("ax", ax, 0, 255);
  assertIntRange("ay", ay, 0, 255);
  assertIntRange("wx", wx, 0, 0xffff);
  assertIntRange("wy", wy, 0, 0xffff);

  const copy = new Uint8Array(bytes);
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  view.setUint32(8, mapId, true);
  view.setUint8(12, ax);
  view.setUint8(13, ay);
  view.setUint16(14, wx, true);
  view.setUint16(16, wy, true);
  return copy;
}

/**
 * Builds the synthetic walk index JSON and patched `WWLK` file map for a set of cells.
 *
 * Cells are sorted by `(wy, wx)`. Each cell's bytes are patched from `fixture` via {@link patchWwlkAddressing},
 * hashed with SHA-256, and named `"{wx}_{wy}-{first16hex}.wwlk"`.
 *
 * @param mapId - Target map id (`u32`).
 * @param cells - Cell descriptors `{ ax, ay, wx, wy }`.
 * @param fixture - Golden `synthetic-v1.wwlk` bytes.
 * @returns `{ index, files }` where `index` is the walk index object and `files` maps file name to `Uint8Array`.
 * @throws {RangeError} When `mapId`, `fixture`, or any cell addressing field is invalid.
 */
export function buildBenchWalkIndex(mapId, cells, fixture) {
  assertIntRange("mapId", mapId, 0, 0xffffffff);
  if (!Array.isArray(cells)) {
    throw new RangeError("cells must be an array");
  }
  const sorted = [...cells].sort((a, b) => a.wy - b.wy || a.wx - b.wx);
  const files = new Map();
  const entries = [];

  for (const cell of sorted) {
    const patched = patchWwlkAddressing(fixture, {
      mapId,
      ax: cell.ax,
      ay: cell.ay,
      wx: cell.wx,
      wy: cell.wy,
    });
    const sha256 = createHash("sha256").update(patched).digest("hex");
    const file = `${String(cell.wx)}_${String(cell.wy)}-${sha256.slice(0, 16)}.wwlk`;
    files.set(file, patched);
    entries.push({
      wx: cell.wx,
      wy: cell.wy,
      ax: cell.ax,
      ay: cell.ay,
      status: "baked",
      file,
      bytes: patched.byteLength,
      sha256,
    });
  }

  return {
    index: {
      version: 1,
      format: "wwlk",
      mapId,
      navGeneration: "3f1c0a9e5b7d2c40",
      settingsHash: "0123456789abcdef",
      cells: entries,
    },
    files,
  };
}

/**
 * Flattens a `RouteFlushReport` into the flat `routeFlush.*` bench JSON key map.
 *
 * Returns `null` when `report` is nullish or not an object, and preserves missing or non-finite numeric fields
 * as `null` so `evaluateRouteGates` fails `route.terrainFlush` rather than passing on a defaulted `0`.
 *
 * @param report - Flush report returned by `window.__wowmapDebug.probeRouteFlush()`, or `null`/`undefined`.
 * @returns Flat key-value record matching `routeFlush.<row><Stat>`, `skipped`, and `air`, or `null` when absent.
 */
export function flattenRouteFlush(report) {
  if (report === null || report === undefined || typeof report !== "object") {
    return null;
  }
  const toFiniteOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const flat = {};
  const rows = [
    ["terrain", report.terrain],
    ["terrainClamped", report.terrainClamped],
    ["structure", report.structure],
    ["detail", report.detail],
  ];
  for (const [prefix, row] of rows) {
    flat[`${prefix}Count`] = toFiniteOrNull(row?.count);
    flat[`${prefix}GapP50Yd`] = toFiniteOrNull(row?.gapP50Yd);
    flat[`${prefix}GapP95Yd`] = toFiniteOrNull(row?.gapP95Yd);
    flat[`${prefix}GapMaxYd`] = toFiniteOrNull(row?.gapMaxYd);
    flat[`${prefix}ExcessP50Yd`] = toFiniteOrNull(row?.excessP50Yd);
    flat[`${prefix}ExcessP95Yd`] = toFiniteOrNull(row?.excessP95Yd);
    flat[`${prefix}ExcessMaxYd`] = toFiniteOrNull(row?.excessMaxYd);
  }
  flat.skipped = toFiniteOrNull(report.skipped);
  flat.air = toFiniteOrNull(report.air);
  return flat;
}

/**
 * Evaluates all nine route and walkability bench gates (part 05 section 8.2, excluding the separate `bundle-size` gate).
 *
 * Missing or undefined counters always fail their gate.
 *
 * @param result - Benchmark result payload containing `route`, `walkability`, `routeFlush`, `routeIdle`,
 *   `routePersistence`, and `lazyClearWarnings`.
 * @returns Array of 9 gate check records `{ name, passed, actual, expected }`.
 */
export function evaluateRouteGates(result) {
  const checks = [];
  const record = (name, passed, actual, expected) => {
    checks.push({ name, passed, actual, expected });
  };

  const routeCounters = result?.route?.counters ?? {};
  const routeLegs = routeCounters["route.legs"];
  const routeReadyMs = result?.route?.readyMs;
  record(
    "route.drawn",
    routeLegs === 9 &&
      typeof routeReadyMs === "number" &&
      Number.isFinite(routeReadyMs) &&
      routeReadyMs <= MAX_ROUTE_READY_MS,
    `legs=${String(routeLegs)}, readyMs=${String(routeReadyMs)}`,
    `route.legs === 9 within ${String(MAX_ROUTE_READY_MS)} ms`,
  );

  const walkCounters = result?.walkability?.counters ?? {};
  const thrash = walkCounters["walkability.thrash"];
  const evicted = walkCounters["walkability.evictedWhileDesired"];
  const arenaWaits = walkCounters["walkability.arenaWaits"];
  record(
    "walkability.residency",
    thrash === 0 && evicted === 0 && arenaWaits === 0,
    `thrash=${String(thrash)}, evictedWhileDesired=${String(evicted)}, arenaWaits=${String(arenaWaits)}`,
    "thrash=0, evictedWhileDesired=0, arenaWaits=0",
  );

  const idleWindows = Array.isArray(result?.routeIdle?.windows) ? result.routeIdle.windows : [];
  const idleAllZero =
    idleWindows.length >= 2 && idleWindows.every((win) => win && win.rafFrames === 0 && win.gpuSubmits === 0);
  record(
    "route.idle",
    idleAllZero,
    idleWindows.length === 0
      ? "no idle windows"
      : idleWindows
          .map((win) => `${String(win?.name ?? "?")}:raf=${String(win?.rafFrames)},submits=${String(win?.gpuSubmits)}`)
          .join("; "),
    "0 rAF callbacks and 0 GPU submits in all 5 s idle windows",
  );

  const terrainExcessP95 = result?.routeFlush?.terrainExcessP95Yd;
  record(
    "route.terrainFlush",
    typeof terrainExcessP95 === "number" &&
      Number.isFinite(terrainExcessP95) &&
      terrainExcessP95 <= MAX_TERRAIN_EXCESS_P95_YD,
    String(terrainExcessP95),
    `routeFlush.terrainExcessP95Yd <= ${String(MAX_TERRAIN_EXCESS_P95_YD)}`,
  );

  const withoutPlacement = routeCounters["route.structureWithoutPlacement"];
  record(
    "route.placementCoverage",
    withoutPlacement === 0,
    String(withoutPlacement),
    "route.structureWithoutPlacement === 0",
  );

  const unknownModes = routeCounters["route.unknownModes"];
  record("route.unknownModes", unknownModes === 0, String(unknownModes), "route.unknownModes === 0");

  const lazyClearCount = Array.isArray(result?.lazyClearWarnings) ? result.lazyClearWarnings.length : null;
  record("startup.lazyClearWarnings", lazyClearCount === 0, String(lazyClearCount), "0 Dawn lazy-clear warnings");

  const maxRafCpuMs = result?.route?.maxRafCpuMs;
  record(
    "route.mainThread",
    typeof maxRafCpuMs === "number" && Number.isFinite(maxRafCpuMs) && maxRafCpuMs <= MAX_ROUTE_RAF_CPU_MS,
    String(maxRafCpuMs),
    `max rAF task <= ${String(MAX_ROUTE_RAF_CPU_MS)} ms after route ready`,
  );

  const persistedOpen = result?.routePersistence?.panelOpen === true;
  const persistedLegs = result?.routePersistence?.counters?.["route.legs"];
  record(
    "route.persistence",
    persistedOpen && persistedLegs === 9,
    `panelOpen=${String(persistedOpen)}, legs=${String(persistedLegs)}`,
    "panel open and route.legs === 9 after reload",
  );

  return checks;
}

/**
 * Loads the committed synthetic route, profile, catalog, and `WWLK` fixtures used by the bench server.
 *
 * @returns Loaded fixture buffers and walk index map.
 */
function loadBenchRouteAssets() {
  const repoRoot = resolve(SCRIPT_DIR, "..", "..", "..");
  const routeFixturePath = resolve(repoRoot, "api", "test", "fixtures", "route", "bench-9-legs.json");
  const wwlkFixturePath = resolve(repoRoot, "crates", "bakers", "tests", "fixtures", "wwlk", "synthetic-v1.wwlk");
  const profilesFixturePath = resolve(SCRIPT_DIR, "fixtures", "bench-profiles.json");
  const catalogFixturePath = resolve(SCRIPT_DIR, "fixtures", "bench-route-catalog.json");

  const routeBody = readFileSync(routeFixturePath);
  const profilesBody = readFileSync(profilesFixturePath);
  const catalogBody = readFileSync(catalogFixturePath);
  const wwlkFixture = readFileSync(wwlkFixturePath);
  const { index: walkIndex, files: walkFiles } = buildBenchWalkIndex(0, ROUTE_BENCH_CELLS, wwlkFixture);
  const walkIndexBody = Buffer.from(JSON.stringify(walkIndex), "utf8");

  return {
    routeBody,
    routeJson: JSON.parse(routeBody.toString("utf8")),
    profilesBody,
    catalogBody,
    walkIndexBody,
    walkFiles,
  };
}

/**
 * Creates and starts the local synthetic benchmark HTTP server on `127.0.0.1:<port>`.
 *
 * @param distDir - Path to `apps/web/dist`.
 * @param port - TCP port to listen on.
 * @returns Running HTTP server and its shared telemetry state.
 */
async function startSyntheticServer(distDir, port) {
  const state = new SyntheticServerState(distDir);
  const mapsBody = Buffer.from(JSON.stringify(SYNTHETIC_MAPS_RESPONSE), "utf8");
  const healthBody = Buffer.from(JSON.stringify({ status: "ok", db: "ok" }), "utf8");
  const annotationsBody = Buffer.from('{"annotations":[]}', "utf8");
  const emptyFeatureBody = Buffer.from('{"type":"FeatureCollection","features":[]}', "utf8");
  const foliageBody = Buffer.from(JSON.stringify(SYNTHETIC_FOLIAGE_INDEX), "utf8");
  const buildingsBody = Buffer.from(JSON.stringify(SYNTHETIC_BUILDINGS_INDEX), "utf8");
  const liquidsBody = makeSyntheticLiquidsPng(128);
  const coastBody = makeSyntheticCoastBin(128);
  const routeAssets = loadBenchRouteAssets();
  const okBody = Buffer.from("ok", "utf8");
  const emptyObjBody = Buffer.from("{}", "utf8");
  const notFoundBody = Buffer.from("not found", "utf8");

  const server = http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const parsed = new URL(req.url ?? "/", `http://127.0.0.1:${String(port)}`);
    const reqPath = parsed.pathname;

    if (method === "POST") {
      req.resume();
      req.on("end", () => {
        if (reqPath === "/api/route") {
          state.inc("api", routeAssets.routeBody.length);
          sendIsolatedBytes(res, 200, routeAssets.routeBody, "application/json; charset=utf-8");
          return;
        }
        sendIsolatedBytes(res, 200, emptyObjBody, "application/json; charset=utf-8");
      });
      return;
    }

    if (reqPath === "/healthz") {
      sendIsolatedBytes(res, 200, okBody, "text/plain; charset=utf-8");
      return;
    }
    if (reqPath === "/favicon.ico") {
      sendIsolated204(res);
      return;
    }
    if (reqPath === "/api/health") {
      state.inc("api", healthBody.length);
      sendIsolatedBytes(res, 200, healthBody, "application/json; charset=utf-8");
      return;
    }
    if (reqPath === "/api/maps") {
      state.inc("api", mapsBody.length);
      sendIsolatedBytes(res, 200, mapsBody, "application/json; charset=utf-8");
      return;
    }
    if (reqPath === "/api/profiles") {
      state.inc("api", routeAssets.profilesBody.length);
      sendIsolatedBytes(res, 200, routeAssets.profilesBody, "application/json; charset=utf-8");
      return;
    }
    if (reqPath === "/api/route-data/catalog") {
      state.inc("api", routeAssets.catalogBody.length);
      sendIsolatedBytes(res, 200, routeAssets.catalogBody, "application/json; charset=utf-8");
      return;
    }
    if (reqPath === "/api/annotations") {
      state.inc("api", annotationsBody.length);
      sendIsolatedBytes(res, 200, annotationsBody, "application/json; charset=utf-8");
      return;
    }
    if (reqPath.startsWith("/api/layers/")) {
      const layerName = reqPath.slice("/api/layers/".length);
      const mapParam = Number.parseInt(parsed.searchParams.get("map") ?? "0", 10);
      const features = SYNTHETIC_PINS.filter((pin) => pin.layer === layerName && pin.mapId === mapParam).map((pin) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: pin.coords },
        properties: {
          id: pin.id,
          layer: pin.layer,
          kind: pin.kind,
          icon: pin.icon,
          label: pin.label,
          sublabel: pin.sublabel,
          category: pin.category,
          serviceKind: pin.serviceKind,
          faction: pin.faction,
          rank: pin.rank,
        },
      }));
      const body =
        features.length === 0
          ? emptyFeatureBody
          : Buffer.from(JSON.stringify({ type: "FeatureCollection", features }), "utf8");
      state.inc("api", body.length);
      sendIsolatedBytes(res, 200, body, "application/json; charset=utf-8");
      return;
    }
    if (reqPath === "/api/search") {
      const q = (parsed.searchParams.get("q") ?? "").trim().toLowerCase();
      const lang = parsed.searchParams.get("lang") === "es" ? "es" : "en";
      const results =
        q.length === 0
          ? []
          : SYNTHETIC_PINS.filter(
              (pin) => pin.label.toLowerCase().includes(q) || (pin.sublabel ?? "").toLowerCase().includes(q),
            ).map((pin) => ({
              id: pin.id,
              layer: pin.layer,
              kind: pin.kind,
              icon: pin.icon,
              mapId: pin.mapId,
              npcId: pin.npcId,
              label: pin.label,
              sublabel: pin.sublabel,
              category: pin.category,
              serviceKind: pin.serviceKind,
              faction: pin.faction,
              rank: pin.rank,
              lng: pin.coords[0],
              lat: pin.coords[1],
              score: 1.0,
            }));
      const body = Buffer.from(JSON.stringify({ query: q, lang, results }), "utf8");
      state.inc("api", body.length);
      sendIsolatedBytes(res, 200, body, "application/json; charset=utf-8");
      return;
    }
    if (reqPath === "/tiles/world/liquids.png") {
      state.inc("static", liquidsBody.length);
      sendIsolatedBytes(res, 200, liquidsBody, "image/png", "public, max-age=31536000, immutable");
      return;
    }
    if (reqPath === "/tiles/world/coast.bin") {
      state.inc("static", coastBody.length);
      sendIsolatedBytes(res, 200, coastBody, "application/octet-stream", "public, max-age=31536000, immutable");
      return;
    }
    if (reqPath === "/tiles/foliage/index.json") {
      state.inc("index", foliageBody.length);
      sendIsolatedBytes(res, 200, foliageBody, "application/json; charset=utf-8");
      return;
    }
    if (reqPath === "/tiles/3d/index.json" || reqPath === "/tiles/buildings/index.json") {
      state.inc("index", buildingsBody.length);
      sendIsolatedBytes(res, 200, buildingsBody, "application/json; charset=utf-8");
      return;
    }
    const walkIndexMatch = WALK_INDEX_RE.exec(reqPath);
    if (walkIndexMatch !== null) {
      const mapId = Number.parseInt(walkIndexMatch[1], 10);
      if (mapId === 0) {
        state.inc("index", routeAssets.walkIndexBody.length);
        sendIsolatedBytes(res, 200, routeAssets.walkIndexBody, "application/json; charset=utf-8");
        return;
      }
      state.inc("missing_204", 0);
      sendIsolated204(res);
      return;
    }
    const walkCellMatch = WALK_CELL_RE.exec(reqPath);
    if (walkCellMatch !== null) {
      const mapId = Number.parseInt(walkCellMatch[1], 10);
      const file = walkCellMatch[2];
      const cellBytes = mapId === 0 ? routeAssets.walkFiles.get(file) : undefined;
      if (cellBytes !== undefined) {
        state.inc("static", cellBytes.byteLength);
        sendIsolatedBytes(
          res,
          200,
          Buffer.from(cellBytes),
          "application/octet-stream",
          "public, max-age=31536000, immutable",
        );
        return;
      }
      state.inc("missing_204", 0);
      sendIsolated204(res);
      return;
    }
    const wmbMatch = BUILDING_WMB_RE.exec(reqPath);
    if (wmbMatch !== null) {
      const wx = Number.parseInt(wmbMatch[1], 10);
      const wy = Number.parseInt(wmbMatch[2], 10);
      const body =
        wx === 89 && wy === 69
          ? SYNTHETIC_BUILDING_TILE_89_69
          : state.getOrBuild(`wmb:${String(wx)}_${String(wy)}`, () => makeSyntheticWmb2V3Tile(wx, wy));
      state.inc("static", body.length);
      sendIsolatedBytes(res, 200, body, "application/octet-stream", "public, max-age=31536000, immutable");
      return;
    }
    if (reqPath.startsWith("/tiles/ui/")) {
      const relUi = reqPath.replace(/^\/+/, "");
      const candidateUi = resolve(state.distDir, relUi);
      if (candidateUi.startsWith(state.distDir) && existsSync(candidateUi) && statSync(candidateUi).isFile()) {
        const body = readFileSync(candidateUi);
        state.inc("static", body.length);
        sendIsolatedBytes(res, 200, body, mimeTypeFor(candidateUi), "public, max-age=31536000, immutable");
        return;
      }
    }

    const webpMatch = WORLD_WEBP_RE.exec(reqPath);
    if (webpMatch !== null) {
      const z = Number.parseInt(webpMatch[1], 10);
      const x = Number.parseInt(webpMatch[2], 10);
      const y = Number.parseInt(webpMatch[3], 10);
      const limit = 1 << z;
      if (z > 8 || x >= limit || y >= limit) {
        state.inc("missing_204", 0);
        sendIsolated204(res);
        return;
      }
      const body = state.getOrBuild(`webp:${String(z)}/${String(x)}/${String(y)}`, () =>
        makeSyntheticWebpTile(z, x, y),
      );
      state.inc("webp", body.length);
      sendIsolatedBytes(res, 200, body, "image/webp", "public, max-age=31536000, immutable");
      return;
    }

    const demMatch = DEM_PNG_RE.exec(reqPath);
    if (demMatch !== null) {
      const z = Number.parseInt(demMatch[1], 10);
      const x = Number.parseInt(demMatch[2], 10);
      const y = Number.parseInt(demMatch[3], 10);
      const limit = 1 << z;
      if (z > 7 || x >= limit || y >= limit) {
        state.inc("missing_204", 0);
        sendIsolated204(res);
        return;
      }
      const body = state.getOrBuild(`dem:${String(z)}/${String(x)}/${String(y)}`, () => makeSyntheticDemPng(z, x, y));
      state.inc("dem", body.length);
      sendIsolatedBytes(res, 200, body, "image/png", "public, max-age=31536000, immutable");
      return;
    }

    if (WORLD_KTX2_RE.test(reqPath) || reqPath.startsWith("/tiles/")) {
      state.inc("missing_204", 0);
      sendIsolated204(res);
      return;
    }

    const rel = reqPath.replace(/^\/+/, "") || "index.html";
    const candidate = resolve(state.distDir, rel);
    if (!candidate.startsWith(state.distDir) || !existsSync(candidate) || !statSync(candidate).isFile()) {
      sendIsolatedBytes(res, 404, notFoundBody, "text/plain; charset=utf-8");
      return;
    }
    const body = readFileSync(candidate);
    state.inc("static", body.length);
    const cache = rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    sendIsolatedBytes(res, 200, body, mimeTypeFor(candidate), cache);
  });

  server.keepAliveTimeout = 60000;
  server.headersTimeout = 65000;
  server.maxRequestsPerSocket = 0;

  await new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, "127.0.0.1", 512, () => {
      server.removeListener("error", rejectPromise);
      resolvePromise();
    });
  });

  return { server, state };
}

/**
 * Checks whether a localhost TCP port is currently free.
 *
 * @param port - Candidate TCP port number.
 * @returns Promise resolving to `true` when the port can be bound.
 */
function isPortFree(port) {
  return new Promise((resolvePromise) => {
    const tester = net.createServer();
    tester.once("error", () => {
      resolvePromise(false);
    });
    tester.listen(port, "127.0.0.1", () => {
      tester.close(() => {
        resolvePromise(true);
      });
    });
  });
}

/**
 * Picks a free disposable TCP port inside `[start, end]`.
 *
 * @param start - Range start (inclusive).
 * @param end - Range end (inclusive).
 * @param exclude - Optional set of ports to skip.
 * @returns First available TCP port.
 * @throws {Error} When no free port exists in the range.
 */
async function pickFreePort(start, end, exclude = new Set()) {
  for (let port = start; port <= end; port += 1) {
    if (exclude.has(port)) {
      continue;
    }
    if (await isPortFree(port)) {
      return port;
    }
  }
  throw new Error(`No free port found in ${String(start)}..${String(end)}`);
}

/**
 * Locates a Chrome, Chromium, or Edge binary on the local machine.
 *
 * @param explicitPath - Optional `--chrome` path override.
 * @returns Absolute path to the browser executable.
 * @throws {Error} When no browser binary is found.
 */
function findChrome(explicitPath) {
  if (explicitPath) {
    const resolved = resolve(explicitPath);
    if (!existsSync(resolved)) {
      throw new Error(`Chrome binary not found: ${resolved}`);
    }
    return resolved;
  }

  const localAppData = process.env.LOCALAPPDATA ?? "";
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
          join(localAppData, "ms-playwright", "chromium-1255", "chrome-win64", "chrome.exe"),
          join(localAppData, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error("No Chrome/Chromium binary found (pass --chrome <path>)");
}

/**
 * Polls Chrome's DevTools HTTP endpoint until the primary page WebSocket debugger URL is available.
 *
 * @param port - Remote debugging port.
 * @param timeoutMs - Maximum wait time in milliseconds.
 * @returns Page target WebSocket URL.
 * @throws {Error} When the target does not become ready before `timeoutMs`.
 */
async function waitForCdpTarget(port, timeoutMs = 15000) {
  const deadline = performance.now() + timeoutMs;
  const listUrl = `http://127.0.0.1:${String(port)}/json/list`;
  let lastErr = "no response";
  while (performance.now() < deadline) {
    try {
      const response = await fetch(listUrl, { signal: AbortSignal.timeout(2000) });
      if (response.ok) {
        const targets = await response.json();
        if (Array.isArray(targets)) {
          for (const target of targets) {
            if (target && target.type === "page" && typeof target.webSocketDebuggerUrl === "string") {
              return target.webSocketDebuggerUrl;
            }
          }
        }
      }
    } catch (error) {
      lastErr = error instanceof Error ? error.message : String(error);
    }
    await sleep(120);
  }
  throw new Error(`Timed out waiting for CDP on port ${String(port)}: ${lastErr}`);
}

/**
 * Minimal Chrome DevTools Protocol client built directly on Node's native global `WebSocket`.
 */
class CdpClient {
  /**
   * Connects to a Chrome DevTools page WebSocket endpoint.
   *
   * @param wsUrl - Target WebSocket debugger URL.
   * @returns Connected {@link CdpClient}.
   * @throws {Error} When the WebSocket connection fails or times out.
   */
  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        rejectPromise(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, 15000);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolvePromise();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          rejectPromise(new Error(`CDP WebSocket error connecting to ${wsUrl}`));
        },
        { once: true },
      );
    });
    return new CdpClient(ws);
  }

  /**
   * Wraps an open native `WebSocket` instance.
   *
   * @param ws - Connected WebSocket.
   */
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.consoleWarnings = [];
    this.webgpuWarnings = [];
    this.lazyClearWarnings = [];
    this.pickDepthProbeLines = [];

    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      const msg = JSON.parse(raw);
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry !== undefined) {
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error !== undefined) {
            entry.reject(new Error(`CDP ${entry.method} error: ${JSON.stringify(msg.error)}`));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
        return;
      }
      this.recordEvent(msg);
    });

    ws.addEventListener("close", () => {
      for (const [id, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP WebSocket closed while awaiting ${entry.method}`));
        this.pending.delete(id);
      }
    });
  }

  /**
   * Records console errors, warnings, and WebGPU/Dawn diagnostics from CDP event notifications.
   *
   * @param msg - Parsed CDP notification payload.
   */
  recordEvent(msg) {
    const method = msg.method ?? "";
    const params = msg.params ?? {};
    if (method === "Runtime.consoleAPICalled") {
      const ctype = String(params.type ?? "");
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args.map((arg) => String(arg.value ?? arg.description ?? "")).join(" ");
      if (ctype === "error") {
        this.consoleErrors.push(text);
      } else if (ctype === "warning") {
        this.consoleWarnings.push(text);
      }
      if (WEBGPU_WARNING_RE.test(text)) {
        this.webgpuWarnings.push(`[${ctype}] ${text}`);
      }
      if (LAZY_CLEAR_RE.test(text)) {
        this.lazyClearWarnings.push(`[${ctype}] ${text}`);
      }
      if (text.includes("pick.depth_copy_probe")) {
        this.pickDepthProbeLines.push(text);
      }
      return;
    }
    if (method === "Runtime.exceptionThrown") {
      const details = params.exceptionDetails ?? {};
      const exc = details.exception ?? {};
      this.consoleErrors.push(`Exception: ${String(exc.description ?? details.text ?? "unknown")}`);
      return;
    }
    if (method === "Log.entryAdded") {
      const entry = params.entry ?? {};
      const level = String(entry.level ?? "");
      const text = String(entry.text ?? "");
      if (level === "error") {
        this.consoleErrors.push(`LogError: ${text}`);
      } else if (level === "warning") {
        this.consoleWarnings.push(`LogWarn: ${text}`);
      }
      if (WEBGPU_WARNING_RE.test(text)) {
        this.webgpuWarnings.push(`[Log:${level}] ${text}`);
      }
      if (LAZY_CLEAR_RE.test(text)) {
        this.lazyClearWarnings.push(`[Log:${level}] ${text}`);
      }
    }
  }

  /**
   * Sends a CDP command and resolves with its result payload.
   *
   * @param method - CDP method name (e.g. `Page.navigate`).
   * @param params - Optional command parameters.
   * @param timeoutMs - Per-command timeout in milliseconds.
   * @returns Command result object.
   * @throws {Error} When CDP returns an error or times out.
   */
  send(method, params = undefined, timeoutMs = 20000) {
    const id = this.nextId;
    this.nextId += 1;
    const payload = params === undefined ? { id, method } : { id, method, params };
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`CDP ${method} timed out after ${String(timeoutMs)} ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolvePromise, reject: rejectPromise, timer });
      this.ws.send(JSON.stringify(payload));
    });
  }

  /**
   * Evaluates a JavaScript expression in the inspected page and returns its serialized value.
   *
   * @param expression - JavaScript expression to evaluate.
   * @param awaitPromise - Whether to await a returned promise.
   * @param timeoutMs - Evaluation timeout in milliseconds.
   * @returns Evaluated JSON value.
   * @throws {Error} When the expression throws in the page.
   */
  async evaluate(expression, awaitPromise = true, timeoutMs = 25000) {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise }, timeoutMs);
    if (result.exceptionDetails !== undefined) {
      const details = result.exceptionDetails;
      const exc = details.exception ?? {};
      throw new Error(`JS eval error: ${String(exc.description ?? details.text ?? "unknown")}`);
    }
    return result.result ? result.result.value : undefined;
  }

  /**
   * Dispatches a synthetic pointer move event over CDP.
   *
   * @param x - Viewport X in CSS pixels.
   * @param y - Viewport Y in CSS pixels.
   * @param buttons - Active mouse button bitmask.
   * @returns Promise resolving once dispatched.
   */
  mouseMove(x, y, buttons = 0) {
    return this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons });
  }

  /**
   * Dispatches a synthetic mouse button press event over CDP.
   *
   * @param x - Viewport X in CSS pixels.
   * @param y - Viewport Y in CSS pixels.
   * @param button - Button name (`left` or `right`).
   * @param buttons - Active button bitmask (`1` left, `2` right).
   * @returns Promise resolving once dispatched.
   */
  mouseDown(x, y, button = "left", buttons = 1) {
    return this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      buttons,
      clickCount: 1,
    });
  }

  /**
   * Dispatches a synthetic mouse button release event over CDP.
   *
   * @param x - Viewport X in CSS pixels.
   * @param y - Viewport Y in CSS pixels.
   * @param button - Button name (`left` or `right`).
   * @returns Promise resolving once dispatched.
   */
  mouseUp(x, y, button = "left") {
    return this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      buttons: 0,
      clickCount: 1,
    });
  }

  /**
   * Dispatches a synthetic cursor-anchored wheel event over CDP.
   *
   * @param x - Viewport X in CSS pixels.
   * @param y - Viewport Y in CSS pixels.
   * @param deltaY - Vertical wheel delta (negative zooms in, positive zooms out).
   * @returns Promise resolving once dispatched.
   */
  mouseWheel(x, y, deltaY) {
    return this.send("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x,
      y,
      deltaX: 0,
      deltaY,
    });
  }

  /**
   * Closes the CDP WebSocket cleanly.
   */
  close() {
    try {
      this.ws.close();
    } catch {
      // Ignore close errors during teardown.
    }
  }
}

/**
 * Non-invasive page instrumentation injected before any app script executes.
 * Enables all 4 Phase A layers (`imagery`, `terrain`, `grid`, `loading-chunks`) and the HUD FPS badge, and hooks
 * `requestAnimationFrame`, `GPUQueue.prototype.submit`, `GPUAdapter.prototype.requestDevice`, and `PerformanceObserver`.
 */
const INSTRUMENTATION_SCRIPT = `
(() => {
  try {
    if (localStorage.getItem('wowmap.options') === null) {
      localStorage.setItem('wowmap.options', JSON.stringify({
        buildings: true,
        trees: true,
        grid: true,
        fps: true,
        reducedMotion: null,
      }));
    }
  } catch (_) {}

  const bench = {
    rafDeltas: [],
    rafCpuDurations: [],
    rafTotal: 0,
    lastRafTs: null,
    firstRafMs: null,
    gpuSubmits: 0,
    phaseSubmitsStart: 0,
    firstGpuSubmitMs: null,
    longTasks: [],
    maxLongTaskMs: 0,
    uncapturedGpuErrors: [],
    recording: false,
    startPhase() {
      this.rafDeltas = [];
      this.rafCpuDurations = [];
      this.lastRafTs = null;
      this.longTasks = [];
      this.maxLongTaskMs = 0;
      this.phaseSubmitsStart = this.gpuSubmits;
      this.recording = true;
    },
    endPhase() {
      this.recording = false;
      const fpsBadge = Array.from(document.querySelectorAll('[role="status"]')).find((el) => /FPS/i.test(el.textContent || ''));
      return {
        rafDeltas: this.rafDeltas.slice(),
        rafCpuDurations: this.rafCpuDurations.slice(),
        gpuSubmits: this.gpuSubmits - this.phaseSubmitsStart,
        longTasks: this.longTasks.slice(),
        maxLongTaskMs: this.maxLongTaskMs,
        fpsBadgeText: fpsBadge ? fpsBadge.textContent.trim() : null,
      };
    },
  };
  window.__wowmapBenchProbe = bench;

  const origRaf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = function(cb) {
    return origRaf((ts) => {
      const now = performance.now();
      bench.rafTotal += 1;
      if (bench.firstRafMs === null) {
        bench.firstRafMs = now;
      }
      if (bench.recording) {
        if (bench.lastRafTs !== null) {
          bench.rafDeltas.push(ts - bench.lastRafTs);
        }
        bench.lastRafTs = ts;
      }
      const t0 = performance.now();
      try {
        cb(ts);
      } finally {
        const dt = performance.now() - t0;
        if (bench.recording) {
          bench.rafCpuDurations.push(dt);
        }
      }
    });
  };

  if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype && GPUQueue.prototype.submit) {
    const origSubmit = GPUQueue.prototype.submit;
    GPUQueue.prototype.submit = function(buffers) {
      bench.gpuSubmits += 1;
      if (bench.firstGpuSubmitMs === null) {
        bench.firstGpuSubmitMs = performance.now();
      }
      return origSubmit.call(this, buffers);
    };
  }

  if (typeof GPUAdapter !== 'undefined' && GPUAdapter.prototype && GPUAdapter.prototype.requestDevice) {
    const origReq = GPUAdapter.prototype.requestDevice;
    GPUAdapter.prototype.requestDevice = async function(...args) {
      const dev = await origReq.apply(this, args);
      try {
        dev.addEventListener('uncapturederror', (ev) => {
          bench.uncapturedGpuErrors.push(ev.error ? (ev.error.constructor.name + ': ' + ev.error.message) : String(ev));
        });
      } catch (_) {}
      return dev;
    };
  }

  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (bench.recording && entry.duration > 50) {
            bench.longTasks.push(entry.duration);
            if (entry.duration > bench.maxLongTaskMs) {
              bench.maxLongTaskMs = entry.duration;
            }
          }
        }
      });
      obs.observe({ type: 'longtask', buffered: true });
    } catch (_) {}
  }
})();
`;

/**
 * Computes an interpolated percentile over an array of numbers.
 *
 * @param values - Sample array.
 * @param p - Percentile in `[0, 100]`.
 * @returns Interpolated percentile value (`0` for empty input).
 */
export function percentile(values, p) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (sorted.length - 1) * (p / 100);
  const lo = Math.floor(idx);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const frac = idx - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Rounds a number to a fixed number of decimal digits.
 *
 * @param value - Input value.
 * @param digits - Decimal digits.
 * @returns Rounded number.
 */
function roundTo(value, digits) {
  const factor = Math.pow(10, digits);
  return Math.round(value * factor) / factor;
}

/**
 * Summarizes raw phase probe samples into structured FPS, frame-time, CPU, and long-task metrics.
 *
 * @param raw - Raw phase object returned by `window.__wowmapBenchProbe.endPhase()`.
 * @param durationMs - Measured wall-clock duration of the phase in milliseconds.
 * @returns Structured phase summary.
 */
function summarizePhase(raw, durationMs) {
  const deltas = (raw.rafDeltas ?? []).map(Number).filter((x) => x > 0.05 && x < 2000);
  const cpuDurs = (raw.rafCpuDurations ?? []).map(Number);
  const avgDt = deltas.length > 0 ? deltas.reduce((a, b) => a + b, 0) / deltas.length : 0;
  const avgFps = avgDt > 0 ? 1000 / avgDt : 0;
  const maxCpu = cpuDurs.length > 0 ? Math.max(...cpuDurs) : 0;
  const maxDelta = deltas.length > 0 ? Math.max(...deltas) : 0;
  const longTasks = (raw.longTasks ?? []).map(Number);
  const maxLongTaskApi = Number(raw.maxLongTaskMs ?? 0);

  return {
    durationMs: roundTo(durationMs, 1),
    avgFps: roundTo(avgFps, 2),
    frameTimeMs: {
      samples: deltas.length,
      avg: roundTo(avgDt, 3),
      p5: roundTo(percentile(deltas, 5), 3),
      p50: roundTo(percentile(deltas, 50), 3),
      p95: roundTo(percentile(deltas, 95), 3),
      p99: roundTo(percentile(deltas, 99), 3),
      max: roundTo(maxDelta, 3),
    },
    rafCallbackCpuMs: {
      p50: roundTo(percentile(cpuDurs, 50), 3),
      p95: roundTo(percentile(cpuDurs, 95), 3),
      max: roundTo(maxCpu, 3),
      over8msCount: cpuDurs.filter((d) => d > 8.0).length,
    },
    gpuSubmits: Number(raw.gpuSubmits ?? 0),
    maxLongTaskMs: roundTo(Math.max(maxLongTaskApi, maxCpu), 3),
    longTasksApiCount: longTasks.length,
    longTasksApiMaxMs: roundTo(maxLongTaskApi, 3),
    fpsBadgeText: raw.fpsBadgeText ?? null,
  };
}

/**
 * Terminates only the spawned browser child process tree by exact PID (never by image name).
 *
 * @param proc - Spawned `ChildProcess` handle.
 */
function terminateBrowserProcess(proc) {
  if (!proc || proc.pid === undefined || proc.exitCode !== null) {
    return;
  }
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
        timeout: 10000,
      });
      return;
    } catch {
      // Fall back to direct signal if taskkill fails.
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process already exited.
  }
}

/**
 * Drives continuous smooth pan + simultaneous cursor-anchored wheel zoom at ~100 events/sec with zero idle gaps.
 *
 * @param cdp - Connected CDP client.
 * @param cx - Canvas center X in CSS pixels.
 * @param cy - Canvas center Y in CSS pixels.
 * @param options - Motion parameters (`steps`, `stepMs`, `radiusX`, `radiusY`, `wheelDelta`).
 * @returns Promise resolving once the continuous sweep completes.
 */
async function driveContinuousPanZoom(cdp, cx, cy, options) {
  const { steps, stepMs, radiusX, radiusY, wheelDelta } = options;
  const x0 = cx + radiusX;
  const y0 = cy;
  await cdp.mouseMove(x0, y0, 0);
  await cdp.mouseDown(x0, y0, "left", 1);

  const half = Math.floor(steps / 2);
  let nextTick = performance.now();
  for (let i = 1; i <= steps; i += 1) {
    const t = (i / steps) * (2 * Math.PI);
    const x = cx + Math.cos(t) * radiusX;
    const y = cy + Math.sin(2 * t) * radiusY;
    const wheel = i <= half ? -wheelDelta : wheelDelta * 0.75;
    await Promise.all([cdp.mouseMove(x, y, 1), cdp.mouseWheel(x, y, wheel)]);
    nextTick += stepMs;
    const waitMs = nextTick - performance.now();
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }

  await cdp.mouseUp(x0, y0, "left");
}

/**
 * Orbits the camera to a target bearing and pitch via smooth right-drag input.
 *
 * @param cdp - Connected CDP client.
 * @param cx - Canvas center X in CSS pixels.
 * @param cy - Canvas center Y in CSS pixels.
 * @param dxPx - Horizontal right-drag delta (`0.35 deg/px`).
 * @param dyPx - Vertical right-drag delta (`-0.25 deg/px`, negative pitches up into 2.5D).
 * @param steps - Number of interpolation steps.
 * @returns Promise resolving once the orbit gesture finishes.
 */
async function driveOrbitTo(cdp, cx, cy, dxPx, dyPx, steps = 24) {
  await cdp.mouseMove(cx, cy, 0);
  await cdp.mouseDown(cx, cy, "right", 2);
  let nextTick = performance.now();
  for (let i = 1; i <= steps; i += 1) {
    const frac = i / steps;
    await cdp.mouseMove(cx + dxPx * frac, cy + dyPx * frac, 2);
    nextTick += 10;
    const waitMs = nextTick - performance.now();
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }
  await cdp.mouseUp(cx + dxPx, cy + dyPx, "right");
}

/**
 * Drives the extreme tile-churn and 360-degree camera-spin stress burst at ~100 events/sec with all 4 layers active.
 * Rapidly oscillates zoom between overview (~z3) and close-up (~z11) while spinning bearing > 360 degrees at ~55 deg
 * pitch.
 *
 * @param cdp - Connected CDP client.
 * @param rect - Canvas bounding rectangle in CSS pixels.
 * @param steps - Total continuous input steps.
 * @param stepMs - Target interval between input steps in milliseconds.
 * @returns Promise resolving once the burst completes.
 */
async function driveExtremeChurnSpin(cdp, rect, steps = 260, stepMs = 10) {
  const startX = rect.left + Math.max(80, rect.width * 0.1);
  const endX = rect.left + Math.min(rect.width - 80, rect.width * 0.9);
  const spanX = Math.max(1060, endX - startX);
  const baseY = rect.top + rect.height * 0.55;

  await cdp.mouseMove(startX, baseY, 0);
  await cdp.mouseDown(startX, baseY, "right", 2);

  let nextTick = performance.now();
  for (let i = 1; i <= steps; i += 1) {
    const frac = i / steps;
    // Traverse > 1030 CSS px horizontally (>= 360 deg bearing spin at 0.35 deg/px) while maintaining ~55 deg pitch.
    const x = startX + spanX * frac;
    const y = baseY + Math.sin(frac * Math.PI * 4) * 14;

    // Rapid z3 <-> z11 zoom oscillation every 45 steps (~450 ms per half-cycle).
    const cyclePos = Math.floor((i - 1) / 45) % 2;
    const wheelDelta = cyclePos === 0 ? -52 : 52;

    await Promise.all([cdp.mouseMove(x, y, 2), cdp.mouseWheel(rect.left + rect.width * 0.5, baseY, wheelDelta)]);
    nextTick += stepMs;
    const waitMs = nextTick - performance.now();
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }

  await cdp.mouseUp(startX + spanX, baseY, "right");
}

/**
 * Evaluates all machine-checked pass/fail assertions over the collected benchmark metrics.
 *
 * @param result - Complete benchmark result payload.
 * @param config - Active CLI gate configuration.
 * @returns List of gate check records and overall pass boolean.
 */
function evaluateGates(result, config) {
  const minFps = config.minFps;
  const maxP95Ms = config.uncapped ? roundTo(1000 / minFps, 2) : MAX_P95_FRAME_MS_VSYNC;
  const checks = [];

  /**
   * Appends one named gate check record.
   *
   * @param name - Gate identifier.
   * @param passed - Whether the gate passed.
   * @param actual - Observed value summary.
   * @param expected - Threshold description.
   */
  const record = (name, passed, actual, expected) => {
    checks.push({ name, passed, actual, expected });
  };

  record(
    "startup.webgpuAvailable",
    Boolean(result.ready?.hasNavigatorGpu && result.ready?.gpu),
    result.ready?.gpu ? `${result.ready.gpu.vendor}/${result.ready.gpu.architecture}` : "none",
    "WebGPU adapter available",
  );

  const firstWebp = result.startup.firstWebpTileMs;
  record(
    "startup.firstWebpTileMs",
    typeof firstWebp === "number" && firstWebp < MAX_FIRST_WEBP_TILE_MS,
    firstWebp === null ? "null" : `${String(firstWebp)} ms`,
    `< ${String(MAX_FIRST_WEBP_TILE_MS)} ms (F5)`,
  );

  record(
    "startup.lazyClearWarnings",
    result.lazyClearWarnings.length === 0,
    result.lazyClearWarnings.length,
    "0 Dawn lazy-clear warnings (P4)",
  );

  record(
    "phase2d.avgFps",
    result.phase2d.frameTimeMs.samples >= 30 && result.phase2d.avgFps >= minFps,
    `${String(result.phase2d.avgFps)} FPS (${String(result.phase2d.frameTimeMs.samples)} samples)`,
    `>= ${String(minFps)} FPS`,
  );

  record(
    "phase2d.p95FrameMs",
    result.phase2d.frameTimeMs.samples >= 30 && result.phase2d.frameTimeMs.p95 <= maxP95Ms,
    `${String(result.phase2d.frameTimeMs.p95)} ms`,
    `<= ${String(maxP95Ms)} ms`,
  );

  record(
    "phase25d.avgFps",
    result.phase25d.frameTimeMs.samples >= 30 && result.phase25d.avgFps >= minFps,
    `${String(result.phase25d.avgFps)} FPS (${String(result.phase25d.frameTimeMs.samples)} samples)`,
    `>= ${String(minFps)} FPS`,
  );

  record(
    "phase25d.p95FrameMs",
    result.phase25d.frameTimeMs.samples >= 30 && result.phase25d.frameTimeMs.p95 <= maxP95Ms,
    `${String(result.phase25d.frameTimeMs.p95)} ms`,
    `<= ${String(maxP95Ms)} ms`,
  );

  record(
    "stressBurst.avgFps",
    result.stressBurst.frameTimeMs.samples >= 30 && result.stressBurst.avgFps >= minFps,
    `${String(result.stressBurst.avgFps)} FPS (${String(result.stressBurst.frameTimeMs.samples)} samples)`,
    `>= ${String(minFps)} FPS`,
  );

  record(
    "stressBurst.longTasksOver50ms",
    result.stressBurst.longTasksApiCount === 0,
    result.stressBurst.longTasksApiCount,
    "0 long tasks > 50 ms",
  );

  record(
    "idle.zeroRafFrames",
    result.idle.rafFrames === 0,
    result.idle.rafFrames,
    `0 rAF frames over ${String(result.idle.seconds)} s (A2/A3)`,
  );

  record(
    "idle.zeroGpuSubmits",
    result.idle.gpuSubmits === 0,
    result.idle.gpuSubmits,
    `0 GPU submits over ${String(result.idle.seconds)} s (A2/A3)`,
  );

  record("runtime.consoleErrors", result.consoleErrors.length === 0, result.consoleErrors.length, "0 console errors");

  record(
    "runtime.uncapturedGpuErrors",
    result.uncapturedGpuErrors.length === 0,
    result.uncapturedGpuErrors.length,
    "0 uncaptured GPU errors",
  );

  if (config.strict) {
    const actionableGpuWarnings = result.webgpuWarnings.filter((w) => !BENIGN_GPU_WARNING_RE.test(w));
    record(
      "strict.actionableGpuWarnings",
      actionableGpuWarnings.length === 0,
      actionableGpuWarnings.length,
      "0 non-benign WebGPU/Dawn warnings",
    );
  }

  if (result.route !== undefined) {
    for (const check of evaluateRouteGates(result)) {
      if (check.name !== "startup.lazyClearWarnings") {
        checks.push(check);
      }
    }
  }

  const passed = checks.every((check) => check.passed);
  return { passed, checks };
}

/**
 * Parses CLI arguments for the benchmark runner.
 *
 * @param argv - Command-line arguments after the script path (`process.argv.slice(2)`).
 * @returns Parsed configuration object.
 * @throws {Error} When an unknown flag is passed or a required flag value is missing/invalid.
 */
export function parseArgs(argv) {
  const options = {
    dist: DEFAULT_DIST_DIR,
    baseUrl: null,
    chrome: null,
    uncapped: false,
    headed: false,
    minFps: null,
    idleSeconds: DEFAULT_IDLE_SECONDS,
    out: null,
    screenshot: null,
    probe: null,
    strict: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      continue;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--uncapped") {
      options.uncapped = true;
    } else if (arg === "--headed") {
      options.headed = true;
    } else if (arg === "--strict") {
      options.strict = true;
    } else if (arg === "--dist") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--dist requires a directory path");
      }
      options.dist = resolve(value);
      i += 1;
    } else if (arg === "--base-url") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--base-url requires an http(s) URL");
      }
      options.baseUrl = value;
      i += 1;
    } else if (arg === "--chrome") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--chrome requires an executable path");
      }
      options.chrome = value;
      i += 1;
    } else if (arg === "--min-fps") {
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value) || value <= 0) {
        throw new Error("--min-fps requires a positive number");
      }
      options.minFps = value;
      i += 1;
    } else if (arg === "--idle-seconds") {
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error("--idle-seconds requires a non-negative number");
      }
      options.idleSeconds = value;
      i += 1;
    } else if (arg === "--out") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--out requires a file path");
      }
      options.out = resolve(value);
      i += 1;
    } else if (arg === "--screenshot") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("--screenshot requires a file path");
      }
      options.screenshot = resolve(value);
      i += 1;
    } else if (arg === "--probe") {
      const value = argv[i + 1];
      if (value !== "drape" && value !== "pick-depth") {
        throw new Error("--probe requires 'drape' or 'pick-depth'");
      }
      options.probe = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  options.minFps = options.minFps ?? (options.uncapped ? DEFAULT_MIN_FPS_UNCAPPED : DEFAULT_MIN_FPS_VSYNC);
  return options;
}

/**
 * Builds the `localStorage["wowmap.route"]` payload from the synthetic `bench-9-legs.json` stops so the route panel
 * opens and requests on boot without clicks.
 *
 * @param routeJson - Parsed `bench-9-legs.json` object.
 * @param open - Whether the route panel starts open.
 * @returns Serialized `RouteStateV1` JSON string.
 */
function buildBenchRouteStorage(routeJson, open = true) {
  const stops = (routeJson.stops ?? []).map((stop, idx) => ({
    mapId: stop.input.mapId,
    x: stop.input.x,
    y: stop.input.y,
    z: stop.input.z,
    label: `Bench Stop ${String(idx + 1)}`,
  }));
  return JSON.stringify({
    version: 1,
    open,
    stops,
    profileId: 1,
    options: { avoidSteep: false, useHearthstone: true },
    variant: "fastest",
  });
}

/**
 * Reads engine counters from `window.__wowmapDebug.counters()` when available, or from `FpsBadge` `data-*` attributes.
 *
 * @param cdp - Connected CDP client.
 * @returns Counter dictionary keyed by dotted engine counter name.
 */
async function readPageCounters(cdp) {
  return cdp.evaluate(
    `
    (() => {
      if (window.__wowmapDebug && typeof window.__wowmapDebug.counters === 'function') {
        return window.__wowmapDebug.counters();
      }
      const out = {};
      const badge = Array.from(document.querySelectorAll('[role="status"]')).find((el) => /FPS/i.test(el.textContent || ''));
      if (badge) {
        for (const attr of Array.from(badge.attributes)) {
          if (attr.name.startsWith('data-')) {
            const num = Number(attr.value);
            if (Number.isFinite(num)) {
              out[attr.name.slice(5)] = num;
            }
          }
        }
      }
      return out;
    })()
    `,
    false,
  );
}

/**
 * Navigates to `url` and waits until the previous page execution context has been replaced so subsequent waits do
 * not observe stale DOM or counter values from before navigation.
 *
 * @param cdp - Connected CDP client.
 * @param url - Target URL to navigate to.
 * @param timeoutMs - Maximum wait in milliseconds for the new document context.
 */
async function navigateFresh(cdp, url, timeoutMs = 10000) {
  try {
    await cdp.evaluate("window.__wowmapPreNav = true; true;", false);
  } catch {
    // Ignore when navigating from an uninitialized context.
  }
  await cdp.send("Page.navigate", { url });
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      const stillOld = await cdp.evaluate("Boolean(window.__wowmapPreNav)", false);
      if (!stillOld) {
        return;
      }
    } catch {
      // Execution context resets briefly while swapping documents.
    }
    await sleep(30);
  }
  throw new Error(`Timed out waiting for fresh document after navigating to ${url}`);
}

/**
 * Waits until `route.legs === targetLegs` on the page or `timeoutMs` elapses.
 *
 * @param cdp - Connected CDP client.
 * @param targetLegs - Expected leg count (9 for `bench-9-legs.json`).
 * @param timeoutMs - Maximum wait in milliseconds.
 * @returns `{ readyMs, counters }` where `readyMs` is `null` on timeout.
 */
async function waitForRouteLegs(cdp, targetLegs, timeoutMs = 8000) {
  const started = performance.now();
  const deadline = started + timeoutMs;
  let lastCounters = {};
  while (performance.now() < deadline) {
    lastCounters = await readPageCounters(cdp);
    if (lastCounters["route.legs"] === targetLegs) {
      return { readyMs: roundTo(performance.now() - started, 1), counters: lastCounters };
    }
    await sleep(50);
  }
  return { readyMs: null, counters: lastCounters };
}

/**
 * Drives the scripted 10 s route pan/zoom and 0..55 deg pitch sweep around the canvas center.
 *
 * @param cdp - Connected CDP client.
 * @param cx - Canvas center X in CSS pixels.
 * @param cy - Canvas center Y in CSS pixels.
 * @returns Promise resolving when the 10 s path completes.
 */
async function driveRouteCameraPath(cdp, cx, cy) {
  // 2.5 s 2D pan + zoom, pitch up to 55 deg, 5 s tilted pan + zoom, pitch back toward 0 deg, 2 s pan.
  await driveContinuousPanZoom(cdp, cx, cy, { steps: 250, stepMs: 10, radiusX: 140, radiusY: 80, wheelDelta: 10 });
  await driveOrbitTo(cdp, cx, cy, 35, -220, 24);
  await driveContinuousPanZoom(cdp, cx, cy, { steps: 500, stepMs: 10, radiusX: 160, radiusY: 90, wheelDelta: 12 });
  await driveOrbitTo(cdp, cx, cy, -35, 220, 24);
  await driveContinuousPanZoom(cdp, cx, cy, { steps: 200, stepMs: 10, radiusX: 120, radiusY: 70, wheelDelta: 8 });
}

/**
 * Measures one stationary idle window after reduced motion freezes animations.
 *
 * @param cdp - Connected CDP client.
 * @param name - Window identifier.
 * @param idleSeconds - Measurement duration in seconds.
 * @returns `{ name, seconds, rafFrames, gpuSubmits }`.
 */
async function measureIdleWindow(cdp, name, idleSeconds) {
  await sleep(1500);
  const before = await cdp.evaluate(
    "({ rafTotal: window.__wowmapBenchProbe.rafTotal, gpuSubmits: window.__wowmapBenchProbe.gpuSubmits })",
    false,
  );
  await sleep(idleSeconds * 1000);
  const after = await cdp.evaluate(
    "({ rafTotal: window.__wowmapBenchProbe.rafTotal, gpuSubmits: window.__wowmapBenchProbe.gpuSubmits })",
    false,
  );
  return {
    name,
    seconds: idleSeconds,
    rafFrames: Number(after.rafTotal) - Number(before.rafTotal),
    gpuSubmits: Number(after.gpuSubmits) - Number(before.gpuSubmits),
  };
}

/**
 * Navigates to the bench origin and waits until `location.origin` matches so `localStorage` is writable.
 *
 * @param cdp - Connected CDP client.
 * @param cleanBase - Base URL without trailing slash.
 */
async function ensureOriginReady(cdp, cleanBase) {
  const expectedOrigin = new URL(`${cleanBase}/`).origin;
  await cdp.send("Page.navigate", { url: `${cleanBase}/` });
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    try {
      const origin = await cdp.evaluate("window.location.origin", false);
      if (origin === expectedOrigin) {
        return;
      }
    } catch {
      // Context may briefly reset during navigation.
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for origin ${expectedOrigin} before setting localStorage`);
}

/**
 * Runs the LC32 `--probe drape` check: loads `?debug=walkability` with walkability enabled, tilts to 55 deg,
 * samples a 40 x 40 pixel grid via `window.__wowmapDebug.walkabilityAt`, and counts uncovered terrain pixels.
 *
 * @param cdp - Connected CDP client.
 * @param baseUrl - Base URL of the bench or live server.
 * @param routeJson - Parsed `bench-9-legs.json` object.
 * @returns Exit code (`0` when terrainCells > 0 and uncovered === 0, `1` otherwise).
 */
async function runDrapeProbe(cdp, baseUrl, routeJson) {
  const cleanBase = baseUrl.replace(/\/$/, "");
  await ensureOriginReady(cdp, cleanBase);
  const storageJson = buildBenchRouteStorage(routeJson, true);
  await cdp.evaluate(
    `localStorage.setItem('wowmap.route', ${JSON.stringify(storageJson)}); localStorage.setItem('wowmap.options', JSON.stringify({ buildings: true, trees: true, grid: true, fps: true, walkability: true, reducedMotion: null })); true;`,
    false,
  );
  const url = `${cleanBase}/?debug=walkability`;
  await navigateFresh(cdp, url);
  await waitForRouteLegs(cdp, 9, 8000);
  await cdp.evaluate(
    `(() => { const btn = document.querySelector('[data-route-step="0"] button') ?? document.querySelector('[data-route-step="0"]'); if (btn instanceof HTMLElement) btn.click(); return Boolean(btn); })()`,
    false,
  );
  await sleep(1000);

  const canvasRect = await cdp.evaluate(
    `(() => { const c = document.querySelector('canvas'); const r = c ? c.getBoundingClientRect() : null; return r ? { left: r.left, top: r.top, width: r.width, height: r.height } : { left: 0, top: 48, width: 1600, height: 852 }; })()`,
    false,
  );
  const cx = canvasRect.left + canvasRect.width * 0.5;
  const cy = canvasRect.top + canvasRect.height * 0.5;
  await driveOrbitTo(cdp, cx, cy, 0, -220, 24);
  await sleep(1500);

  const probe = await cdp.evaluate(
    `
    (async () => {
      const api = window.__wowmapDebug;
      if (!api || typeof api.walkabilityAt !== 'function') {
        return { error: 'missing window.__wowmapDebug.walkabilityAt', sampled: 0, uncovered: 1 };
      }
      const canvas = document.querySelector('canvas');
      const w = canvas ? canvas.width : 1600;
      const h = canvas ? canvas.height : 900;
      const cols = 40;
      const rows = 40;
      let sampled = 0;
      let terrainCells = 0;
      let uncovered = 0;
      for (let r = 0; r < rows; r += 1) {
        const py = Math.floor(((r + 0.5) / rows) * h);
        for (let c = 0; c < cols; c += 1) {
          const px = Math.floor(((c + 0.5) / cols) * w);
          sampled += 1;
          const res = await api.walkabilityAt(px, py);
          if (res && res.layer === 'terrain' && res.expected !== null && res.expected !== 'void' && res.expected !== 'noData') {
            terrainCells += 1;
            if (res.drawn !== res.expected) {
              uncovered += 1;
            }
          }
        }
      }
      return { sampled, terrainCells, uncovered };
    })()
    `,
    true,
    60000,
  );

  process.stdout.write(`${JSON.stringify({ probe: "drape", ...probe }, null, 2)}\n`);
  return probe && probe.terrainCells > 0 && probe.uncovered === 0 && !probe.error ? 0 : 1;
}

/**
 * Runs the LC32 `--probe pick-depth` check: loads `?debug=route`, tilts to 55 deg, moves the pointer over 10 terrain
 * pixels and 2 sky pixels to trigger hover picks, and verifies `pick.depth_copy_probe` console lines and 0 GPU errors.
 *
 * @param cdp - Connected CDP client.
 * @param baseUrl - Base URL of the bench or live server.
 * @param routeJson - Parsed `bench-9-legs.json` object.
 * @returns Exit code (`0` on pass, `1` on failure).
 */
async function runPickDepthProbe(cdp, baseUrl, routeJson) {
  const cleanBase = baseUrl.replace(/\/$/, "");
  await ensureOriginReady(cdp, cleanBase);
  const storageJson = buildBenchRouteStorage(routeJson, true);
  await cdp.evaluate(`localStorage.setItem('wowmap.route', ${JSON.stringify(storageJson)}); true;`, false);
  const url = `${cleanBase}/?debug=route`;
  await navigateFresh(cdp, url);
  await waitForRouteLegs(cdp, 9, 8000);

  const canvasRect = await cdp.evaluate(
    `(() => { const c = document.querySelector('canvas'); const r = c ? c.getBoundingClientRect() : null; return r ? { left: r.left, top: r.top, width: r.width, height: r.height } : { left: 0, top: 48, width: 1600, height: 852 }; })()`,
    false,
  );
  const cx = canvasRect.left + canvasRect.width * 0.5;
  const cy = canvasRect.top + canvasRect.height * 0.5;
  await driveOrbitTo(cdp, cx, cy, 0, -220, 24);
  await sleep(600);

  cdp.pickDepthProbeLines.length = 0;
  // 10 terrain pixels across the lower-center band.
  for (let i = 0; i < 10; i += 1) {
    const px = canvasRect.left + canvasRect.width * (0.25 + i * 0.05);
    const py = canvasRect.top + canvasRect.height * 0.65;
    await cdp.mouseMove(px, py, 0);
    await sleep(160);
  }
  const terrainLines = cdp.pickDepthProbeLines.slice();

  cdp.pickDepthProbeLines.length = 0;
  // 2 sky/background pixels near the top edge.
  for (const frac of [0.05, 0.95]) {
    const px = canvasRect.left + canvasRect.width * frac;
    const py = canvasRect.top + 8;
    await cdp.mouseMove(px, py, 0);
    await sleep(160);
  }
  const skyLines = cdp.pickDepthProbeLines.slice();

  const gpuErrors = await cdp.evaluate("window.__wowmapBenchProbe.uncapturedGpuErrors", false);
  const extractDepth = (line) => {
    const match = /"?depth"?[=:]\s*([0-9.eE+-]+)/.exec(line);
    return match ? Number(match[1]) : null;
  };
  const terrainDepths = terrainLines.map(extractDepth).filter((v) => v !== null);
  const skyDepths = skyLines.map(extractDepth).filter((v) => v !== null);
  const terrainOk = terrainDepths.length > 0 && terrainDepths.every((d) => d > 0);
  const skyOk = skyDepths.every((d) => d === 0);
  const gpuOk = Array.isArray(gpuErrors) && gpuErrors.length === 0;
  const passed = terrainOk && skyOk && gpuOk;

  process.stdout.write(
    `${JSON.stringify({ probe: "pick-depth", passed, terrainDepths, skyDepths, gpuErrors }, null, 2)}\n`,
  );
  return passed ? 0 : 1;
}

/**
 * Runs the route scenario (`?debug=route`), walkability scenario, three no-debug idle windows, and reload persistence.
 *
 * @param cdp - Connected CDP client.
 * @param baseUrl - Base URL of the bench or live server.
 * @param routeJson - Parsed `bench-9-legs.json` object.
 * @param idleSeconds - Idle window duration in seconds.
 * @returns Route, walkability, flush, idle, and persistence metrics for `evaluateRouteGates`.
 */
async function runRouteAndWalkabilityScenarios(cdp, baseUrl, routeJson, idleSeconds) {
  const storageJson = buildBenchRouteStorage(routeJson, true);
  const cleanBase = baseUrl.replace(/\/$/, "");

  // 1. Route scenario with ?debug=route for the flush probe.
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  await cdp.evaluate(
    `localStorage.setItem('wowmap.route', ${JSON.stringify(storageJson)}); localStorage.setItem('wowmap.options', JSON.stringify({ buildings: true, trees: true, grid: true, fps: true, walkability: false, reducedMotion: null })); true;`,
    false,
  );
  await navigateFresh(cdp, `${cleanBase}/?debug=route`);
  const routeReady = await waitForRouteLegs(cdp, 9, 8000);

  // Fly to the first route leg via the first step row.
  await cdp.evaluate(
    `(() => { const btn = document.querySelector('[data-route-step="0"] button') ?? document.querySelector('[data-route-step="0"]'); if (btn instanceof HTMLElement) btn.click(); return Boolean(btn); })()`,
    false,
  );
  await sleep(1000);

  const canvasRect = await cdp.evaluate(
    `(() => { const c = document.querySelector('canvas'); const r = c ? c.getBoundingClientRect() : null; return r ? { left: r.left, top: r.top, width: r.width, height: r.height } : { left: 0, top: 48, width: 1600, height: 852 }; })()`,
    false,
  );
  const cx = canvasRect.left + canvasRect.width * 0.5;
  const cy = canvasRect.top + canvasRect.height * 0.5;

  await cdp.evaluate("window.__wowmapBenchProbe.startPhase(); true;", false);
  const tRouteStart = performance.now();
  await driveRouteCameraPath(cdp, cx, cy);
  const routeMetrics = summarizePhase(
    await cdp.evaluate("window.__wowmapBenchProbe.endPhase()", false),
    performance.now() - tRouteStart,
  );

  // Flush probe at tilted pitch.
  await driveOrbitTo(cdp, cx, cy, 0, -220, 16);
  await sleep(400);
  const flushReport = await cdp.evaluate(
    `window.__wowmapDebug && typeof window.__wowmapDebug.probeRouteFlush === 'function' ? window.__wowmapDebug.probeRouteFlush(512) : null`,
    true,
    30000,
  );
  const routeFlush = flattenRouteFlush(flushReport);
  const routeCounters = await readPageCounters(cdp);

  // 2. Walkability scenario (options.walkability on, same path + zoom-out to 7 x 7 cells and back).
  await cdp.evaluate(
    `localStorage.setItem('wowmap.options', JSON.stringify({ buildings: true, trees: true, grid: true, fps: true, walkability: true, reducedMotion: null })); true;`,
    false,
  );
  await navigateFresh(cdp, `${cleanBase}/?debug=walkability`);
  await waitForRouteLegs(cdp, 9, 8000);
  await cdp.evaluate(
    `(() => { const btn = document.querySelector('[data-route-step="0"] button') ?? document.querySelector('[data-route-step="0"]'); if (btn instanceof HTMLElement) btn.click(); return Boolean(btn); })()`,
    false,
  );
  await sleep(1000);
  await driveRouteCameraPath(cdp, cx, cy);
  // Zoom out to ~7 x 7 cells and back.
  for (let i = 0; i < 20; i += 1) {
    await cdp.mouseWheel(cx, cy, 120);
    await sleep(25);
  }
  await sleep(400);
  for (let i = 0; i < 20; i += 1) {
    await cdp.mouseWheel(cx, cy, -120);
    await sleep(25);
  }
  await sleep(400);
  const walkabilityCounters = await readPageCounters(cdp);

  // 3. Three 5 s idle windows on a load WITHOUT any ?debug= flag (L115), plus reload persistence check.
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await cdp.evaluate(
    `localStorage.setItem('wowmap.options', JSON.stringify({ buildings: true, trees: true, grid: true, fps: true, walkability: false, reducedMotion: null })); true;`,
    false,
  );
  await navigateFresh(cdp, `${cleanBase}/`);
  const persistedReady = await waitForRouteLegs(cdp, 9, 8000);
  const panelOpenAfterReload = await cdp.evaluate(`Boolean(document.querySelector('[data-route-step="0"]'))`, false);
  const idleRouteOnly = await measureIdleWindow(cdp, "routeOnly", idleSeconds);

  await cdp.evaluate(
    `localStorage.setItem('wowmap.options', JSON.stringify({ buildings: true, trees: true, grid: true, fps: true, walkability: true, reducedMotion: null })); true;`,
    false,
  );
  await navigateFresh(cdp, `${cleanBase}/`);
  await waitForRouteLegs(cdp, 9, 8000);
  const idleBoth = await measureIdleWindow(cdp, "routeAndWalkability", idleSeconds);

  await cdp.evaluate(
    `localStorage.setItem('wowmap.route', ${JSON.stringify(buildBenchRouteStorage(routeJson, false))}); localStorage.setItem('wowmap.options', JSON.stringify({ buildings: true, trees: true, grid: true, fps: true, walkability: false, reducedMotion: null })); true;`,
    false,
  );
  await navigateFresh(cdp, `${cleanBase}/`);
  await sleep(1000);
  const idleClosed = await measureIdleWindow(cdp, "walkabilityOffPanelClosed", idleSeconds);

  return {
    route: {
      readyMs: routeReady.readyMs,
      counters: routeCounters,
      maxRafCpuMs: routeMetrics.rafCallbackCpuMs.max,
      metrics: routeMetrics,
    },
    routeFlush,
    walkability: {
      counters: walkabilityCounters,
    },
    routeIdle: {
      windows: [idleRouteOnly, idleBoth, idleClosed],
    },
    routePersistence: {
      panelOpen: Boolean(panelOpenAfterReload),
      readyMs: persistedReady.readyMs,
      counters: persistedReady.counters,
    },
  };
}

/**
 * Best-effort removal of the temporary Chrome profile directory, retrying transient Windows file locks after exit.
 *
 * @param profileDir - Temporary user-data directory created for this benchmark run.
 */
function removeProfileDir(profileDir) {
  try {
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  } catch {
    // Ignore transient Windows handle release races after the child process tree is killed.
  }
}

/**
 * Runs the full 4-scenario live WebGPU stress benchmark and returns its exit code (`0` pass, `1` regression).
 *
 * @param argv - Command-line arguments after the script path.
 * @returns Process exit code (`0` on pass, `1` on regression, `2` on invalid setup).
 */
export async function main(argv) {
  const config = parseArgs(argv);
  if (config.help) {
    process.stdout.write(
      [
        "Usage: node apps/web/scripts/bench.mjs [options]",
        "  --dist <dir>          Built web dist directory (default: apps/web/dist)",
        "  --base-url <url>      Benchmark an existing live server URL instead of synthetic tiles",
        "  --chrome <exe>        Explicit Chrome/Chromium binary path",
        "  --uncapped            Disable VSync / frame-rate limit to measure uncapped GPU headroom",
        "  --headed              Launch visible browser window instead of --headless=new",
        "  --min-fps <n>         Minimum sustained FPS gate (default: 55 VSync, 120 --uncapped)",
        "  --idle-seconds <n>    Stationary idle verification window in seconds (default: 5)",
        "  --out <json>          Write JSON benchmark report to path",
        "  --screenshot <png>    Capture 2.5D scene screenshot to path",
        "  --probe <kind>        Run only one LC32 probe ('drape' or 'pick-depth'), never the full bench",
        "  --strict              Also fail on any non-benign WebGPU/Dawn warning",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (config.baseUrl === null && (!existsSync(config.dist) || !existsSync(join(config.dist, "index.html")))) {
    process.stderr.write(`bench: dist dir missing index.html: ${config.dist} (run pnpm -C apps/web run build first)\n`);
    return 2;
  }

  const chromeExe = findChrome(config.chrome);
  let httpPort = null;
  let httpServer = null;
  let serverState = null;

  if (config.baseUrl === null) {
    httpPort = await pickFreePort(19910, 19950);
    const started = await startSyntheticServer(config.dist, httpPort);
    httpServer = started.server;
    serverState = started.state;
  }

  const cdpPort = await pickFreePort(19951, 19995, httpPort === null ? new Set() : new Set([httpPort]));
  const profileDir = join(os.tmpdir(), `wowmap-bench-chrome-${String(process.pid)}-${String(Date.now())}`);
  mkdirSync(profileDir, { recursive: true });

  const isLoopbackHttps =
    config.baseUrl !== null && /^https:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(config.baseUrl);
  const chromeArgs = [
    ...(config.headed ? [] : ["--headless=new"]),
    `--remote-debugging-port=${String(cdpPort)}`,
    `--user-data-dir=${profileDir}`,
    `--window-size=${String(VIEWPORT_WIDTH)},${String(VIEWPORT_HEIGHT)}`,
    "--enable-unsafe-webgpu",
    "--enable-features=WebGPUDeveloperFeatures",
    "--ignore-gpu-blocklist",
    ...(isLoopbackHttps ? ["--ignore-certificate-errors"] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-gpu-sandbox",
    ...(config.uncapped ? ["--disable-frame-rate-limit", "--disable-gpu-vsync"] : []),
    "about:blank",
  ];

  let proc = null;
  let cdp = null;

  const cleanupSignal = () => {
    if (cdp !== null) {
      cdp.close();
    }
    terminateBrowserProcess(proc);
    if (httpServer !== null) {
      httpServer.close();
    }
    removeProfileDir(profileDir);
    process.exit(130);
  };
  process.once("SIGINT", cleanupSignal);
  process.once("SIGTERM", cleanupSignal);

  try {
    proc = spawn(chromeExe, chromeArgs, {
      stdio: "ignore",
      windowsHide: !config.headed,
    });

    const wsUrl = await waitForCdpTarget(cdpPort, 15000);
    cdp = await CdpClient.connect(wsUrl);

    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
    });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: INSTRUMENTATION_SCRIPT });

    const targetUrl = config.baseUrl ?? `http://127.0.0.1:${String(httpPort)}/`;
    if (config.probe !== null) {
      const routeAssets = loadBenchRouteAssets();
      if (config.probe === "drape") {
        return await runDrapeProbe(cdp, targetUrl, routeAssets.routeJson);
      }
      return await runPickDepthProbe(cdp, targetUrl, routeAssets.routeJson);
    }

    if (serverState !== null) {
      serverState.markNavStart();
    }
    await cdp.send("Page.navigate", { url: targetUrl });

    // Scenario 1: Startup & First Tile Latency.
    const readyInfo = await cdp.evaluate(
      `
      (async () => {
        const deadline = performance.now() + 15000;
        let canvasReadyMs = null;
        while (performance.now() < deadline) {
          const canvas = document.querySelector('canvas');
          if (canvas && canvas.width > 0 && canvas.height > 0 && window.__wowmapBenchProbe.gpuSubmits > 0) {
            canvasReadyMs = performance.now();
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        const canvas = document.querySelector('canvas');
        const rect = canvas ? canvas.getBoundingClientRect() : null;
        const adapter = navigator.gpu
          ? await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })
          : null;
        const info = adapter ? (adapter.info || {}) : {};
        return {
          hasNavigatorGpu: Boolean(navigator.gpu),
          crossOriginIsolated: Boolean(window.crossOriginIsolated),
          canvasReadyMs: canvasReadyMs !== null ? Math.round(canvasReadyMs * 10) / 10 : null,
          firstRafMs: window.__wowmapBenchProbe.firstRafMs !== null ? Math.round(window.__wowmapBenchProbe.firstRafMs * 10) / 10 : null,
          firstGpuSubmitMs: window.__wowmapBenchProbe.firstGpuSubmitMs !== null ? Math.round(window.__wowmapBenchProbe.firstGpuSubmitMs * 10) / 10 : null,
          canvas: rect ? {
            w: canvas.width,
            h: canvas.height,
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
          } : null,
          gpu: adapter ? {
            vendor: info.vendor || '',
            architecture: info.architecture || '',
            device: info.device || '',
            description: info.description || '',
            isFallbackAdapter: Boolean(adapter.isFallbackAdapter),
            preferredCanvasFormat: navigator.gpu.getPreferredCanvasFormat(),
            featuresCount: Array.from(adapter.features || []).length,
          } : null,
        };
      })()
      `,
      true,
      20000,
    );

    const tileWaitDeadline = performance.now() + 5000;
    let browserTileTiming = { firstWebpMs: null, firstDemMs: null };
    while (performance.now() < tileWaitDeadline) {
      if (serverState !== null && serverState.counts.webp > 0) {
        break;
      }
      browserTileTiming = await cdp.evaluate(
        `
        (() => {
          const entries = performance.getEntriesByType('resource');
          let firstWebpMs = null;
          let firstDemMs = null;
          for (const e of entries) {
            if (firstWebpMs === null && /\\/tiles\\/world\\/.*\\.webp/i.test(e.name)) {
              firstWebpMs = Math.round(e.responseEnd * 10) / 10;
            }
            if (firstDemMs === null && /\\/tiles\\/dem\\/.*\\.png/i.test(e.name)) {
              firstDemMs = Math.round(e.responseEnd * 10) / 10;
            }
          }
          return { firstWebpMs, firstDemMs };
        })()
        `,
        false,
      );
      if (browserTileTiming.firstWebpMs !== null) {
        break;
      }
      await sleep(50);
    }
    await sleep(300);

    const startupSnapshot = await cdp.evaluate(
      "({ rafTotal: window.__wowmapBenchProbe.rafTotal, gpuSubmits: window.__wowmapBenchProbe.gpuSubmits })",
      false,
    );

    const canvasRect = readyInfo.canvas ?? { left: 0, top: 48, width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT - 48 };
    const cx = Number(canvasRect.left) + Number(canvasRect.width) * 0.5;
    const cy = Number(canvasRect.top) + Number(canvasRect.height) * 0.5;

    // Focus Eastern Kingdoms (Elwynn scenario) via the TopBar continent button.
    await cdp.evaluate(
      `
      (() => {
        const btns = Array.from(document.querySelectorAll('div[role="group"] button'));
        const ek = btns.find((b) => /eastern|reinos/i.test(b.textContent || '')) || btns[btns.length - 1];
        if (ek) ek.click();
        return ek ? ek.textContent.trim() : null;
      })()
      `,
      false,
    );
    await sleep(900);

    // Scenario 2a: Continuous 2D Pan + Zoom (NO 70 ms sleep gaps -> continuous 100 events/sec input).
    await cdp.evaluate("window.__wowmapBenchProbe.startPhase(); true;", false);
    const t2dStart = performance.now();
    await driveContinuousPanZoom(cdp, cx, cy, {
      steps: 220,
      stepMs: 10,
      radiusX: 180,
      radiusY: 95,
      wheelDelta: 14,
    });
    const dur2dMs = performance.now() - t2dStart;
    const raw2d = await cdp.evaluate("window.__wowmapBenchProbe.endPhase()", false);
    const metrics2d = summarizePhase(raw2d, dur2dMs);

    // Orbit into 2.5D (~50 deg pitch, ~20 deg bearing) before starting Scenario 2b.
    await driveOrbitTo(cdp, cx, cy, 57, -200, 24);
    await sleep(250);

    // Scenario 2b: Continuous 2.5D Tilted Pan + Zoom (NO sleep gaps).
    await cdp.evaluate("window.__wowmapBenchProbe.startPhase(); true;", false);
    const t25dStart = performance.now();
    await driveContinuousPanZoom(cdp, cx, cy, {
      steps: 220,
      stepMs: 10,
      radiusX: 190,
      radiusY: 105,
      wheelDelta: 15,
    });
    const dur25dMs = performance.now() - t25dStart;
    const raw25d = await cdp.evaluate("window.__wowmapBenchProbe.endPhase()", false);
    const metrics25d = summarizePhase(raw25d, dur25dMs);

    // Optional screenshot of the 2.5D tilted scene with all 4 layers active.
    if (config.screenshot !== null) {
      await sleep(350);
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      mkdirSync(dirname(config.screenshot), { recursive: true });
      writeFileSync(config.screenshot, Buffer.from(shot.data, "base64"));
    }

    // Scenario 3: Extreme Tile-Churn & 360-deg Camera-Spin Stress Burst (~55 deg pitch, z3 <-> z11, all 4 layers).
    await driveOrbitTo(cdp, cx, cy, 0, -24, 8);
    await sleep(150);
    await cdp.evaluate("window.__wowmapBenchProbe.startPhase(); true;", false);
    const tBurstStart = performance.now();
    await driveExtremeChurnSpin(cdp, canvasRect, 260, 10);
    const durBurstMs = performance.now() - tBurstStart;
    const rawBurst = await cdp.evaluate("window.__wowmapBenchProbe.endPhase()", false);
    const metricsBurst = summarizePhase(rawBurst, durBurstMs);

    // Scenario 4: Stationary Idle (freeze water animation via reduced motion per docs/perf-validation.md A2/A3/A5
    // so stationary idle verifies 0 rAF frames and 0 GPU submits).
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    await sleep(2500);
    const idleBefore = await cdp.evaluate(
      "({ rafTotal: window.__wowmapBenchProbe.rafTotal, gpuSubmits: window.__wowmapBenchProbe.gpuSubmits })",
      false,
    );
    await sleep(config.idleSeconds * 1000);
    const idleAfter = await cdp.evaluate(
      "({ rafTotal: window.__wowmapBenchProbe.rafTotal, gpuSubmits: window.__wowmapBenchProbe.gpuSubmits })",
      false,
    );

    const finalPage = await cdp.evaluate(
      `
      (() => {
        const resources = performance.getEntriesByType('resource');
        let transferBytes = 0;
        let firstWebpMs = null;
        let firstDemMs = null;
        for (const r of resources) {
          transferBytes += (r.transferSize || r.encodedBodySize || 0);
          if (firstWebpMs === null && /\\/tiles\\/world\\/.*\\.webp/i.test(r.name)) {
            firstWebpMs = Math.round(r.responseEnd * 10) / 10;
          }
          if (firstDemMs === null && /\\/tiles\\/dem\\/.*\\.png/i.test(r.name)) {
            firstDemMs = Math.round(r.responseEnd * 10) / 10;
          }
        }
        const fpsBadge = Array.from(document.querySelectorAll('[role="status"]')).find((el) => /FPS/i.test(el.textContent || ''));
        return {
          transferBytes,
          firstWebpMs,
          firstDemMs,
          uncapturedGpuErrors: window.__wowmapBenchProbe.uncapturedGpuErrors,
          fpsBadgeText: fpsBadge ? fpsBadge.textContent.trim() : null,
        };
      })()
      `,
      false,
    );

    const firstWebpTileMs = serverState !== null ? serverState.firstWebpMs : finalPage.firstWebpMs;
    const firstDemTileMs = serverState !== null ? serverState.firstDemMs : finalPage.firstDemMs;

    const routeBenchAssets = loadBenchRouteAssets();
    const routeData = await runRouteAndWalkabilityScenarios(
      cdp,
      targetUrl,
      routeBenchAssets.routeJson,
      config.idleSeconds,
    );

    const result = {
      chrome: chromeExe,
      headed: config.headed,
      uncapped: config.uncapped,
      strict: config.strict,
      minFpsGate: config.minFps,
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      server:
        config.baseUrl !== null ? { baseUrl: config.baseUrl, cdpPort } : { httpPort, cdpPort, distDir: config.dist },
      ready: readyInfo,
      startup: {
        canvasReadyMs: readyInfo.canvasReadyMs,
        firstRafMs: readyInfo.firstRafMs,
        firstGpuSubmitMs: readyInfo.firstGpuSubmitMs,
        firstWebpTileMs,
        firstDemTileMs,
        startupRafTotal: Number(startupSnapshot.rafTotal),
        startupGpuSubmits: Number(startupSnapshot.gpuSubmits),
      },
      phase2d: metrics2d,
      phase25d: metrics25d,
      stressBurst: metricsBurst,
      idle: {
        seconds: config.idleSeconds,
        rafFrames: Number(idleAfter.rafTotal) - Number(idleBefore.rafTotal),
        gpuSubmits: Number(idleAfter.gpuSubmits) - Number(idleBefore.gpuSubmits),
      },
      route: routeData.route,
      routeFlush: routeData.routeFlush,
      walkability: routeData.walkability,
      routeIdle: routeData.routeIdle,
      routePersistence: routeData.routePersistence,
      network: {
        transferBytes: Number(finalPage.transferBytes),
        serverCounts: serverState !== null ? { ...serverState.counts } : null,
        serverBytesServed: serverState !== null ? serverState.bytesServed : null,
      },
      fpsBadgeFinal: finalPage.fpsBadgeText,
      uncapturedGpuErrors: finalPage.uncapturedGpuErrors,
      consoleErrors: cdp.consoleErrors,
      consoleWarningsCount: cdp.consoleWarnings.length,
      consoleWarningsSample: cdp.consoleWarnings.slice(0, 20),
      webgpuWarnings: cdp.webgpuWarnings.slice(0, 30),
      lazyClearWarnings: cdp.lazyClearWarnings,
      screenshotPath: config.screenshot,
    };

    const gates = evaluateGates(result, config);
    const fullReport = { ...result, gates };

    if (config.out !== null) {
      mkdirSync(dirname(config.out), { recursive: true });
      writeFileSync(config.out, `${JSON.stringify(fullReport, null, 2)}\n`, "utf8");
    }

    process.stdout.write(`${JSON.stringify(fullReport, null, 2)}\n`);
    if (!gates.passed) {
      const failed = gates.checks.filter((check) => !check.passed);
      for (const check of failed) {
        process.stderr.write(
          `bench FAIL [${check.name}]: actual=${String(check.actual)} expected=${String(check.expected)}\n`,
        );
      }
      return 1;
    }
    return 0;
  } finally {
    process.removeListener("SIGINT", cleanupSignal);
    process.removeListener("SIGTERM", cleanupSignal);
    if (cdp !== null) {
      cdp.close();
    }
    terminateBrowserProcess(proc);
    if (httpServer !== null) {
      await new Promise((resolvePromise) => {
        httpServer.close(() => {
          resolvePromise();
        });
      });
    }
    removeProfileDir(profileDir);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(`bench: ${error instanceof Error ? error.message : String(error)}`);
      if (error instanceof Error && error.stack) {
        console.error(error.stack);
      }
      process.exitCode = 1;
    });
}
