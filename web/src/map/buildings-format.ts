/**
 * Pure binary format parser, URL builders, and viewport tile filtering for low-poly 3D building meshes (`WMB2`).
 *
 * Kept free of MapLibre and WebGL imports so every function can be unit-tested in Node.
 */

/** Four-byte magic header identifying version 2 WoW building mesh tiles. */
export const WMB_MAGIC = "WMB2";

/** Expected binary format version stored in the `WMB2` header. */
export const WMB_VERSION = 2;

/** Byte length of the little-endian `WMB2` file header (`magic`, `version`, `vertex_count`, `batch_count`). */
export const WMB_HEADER_BYTES = 16;

/** Byte length of one `WMB2` batch table entry (`texture_fdid`, `first_vertex`, `vertex_count`). */
export const WMB_BATCH_BYTES = 12;

/** Byte stride of one non-indexed vertex (`float32 x,y,z` + `float32 u,v` + `int8 nx,ny,nz,pad` + `uint8 r,g,b,pad`). */
export const WMB_VERTEX_STRIDE = 28;

/** High-bit flag on a batch's raw `uint32 texture_fdid` identifying M2 foliage/tree canopy geometry. */
export const WMB_BATCH_FLAG_FOLIAGE = 0x80000000;

/** Lower 31-bit mask extracting the Blizzard FileDataID from a batch's raw `uint32 texture_fdid`. */
export const WMB_TEXTURE_FDID_MASK = 0x7fffffff;

/** Minimum MapLibre zoom level (`7`) at which 3D building `.wmb` tiles are streamed and rendered. */
export const BUILDINGS_MIN_ZOOM = 2.0;
/** Zoom threshold below which continent-level LOD 0 silhouettes are rendered instead of per-ADT tiles. */
export const BUILDINGS_LOD0_MAX_ZOOM = 5.5;

/**
 * Minimal world metadata needed to build cache-busted `/tiles/3d/*` URLs.
 */
export interface WorldInfo {
  readonly importedAtMs?: number | null;
}

/**
 * Single world-ADT building tile entry inside `/tiles/3d/index.json`.
 */
export interface BuildingsIndexEntry {
  readonly wx: number;
  readonly wy: number;
  readonly file: string;
  readonly triangles: number;
  readonly bytes: number;
}

/**
 * Continent-level LOD 0 silhouette entry in `/tiles/3d/index.json`.
 */
export interface BuildingsLod0Entry {
  readonly mapId: number;
  readonly file: string;
  readonly bytes: number;
}

/**
 * 4x4 ADT super-tile chunk entry in `/tiles/3d/index.json`.
 */
export interface BuildingsChunkEntry {
  readonly cx: number;
  readonly cy: number;
  readonly wxMin: number;
  readonly wyMin: number;
  readonly wxMax: number;
  readonly wyMax: number;
  readonly file: string;
  readonly triangles: number;
  readonly bytes: number;
}

/**
 * Root schema of `/tiles/3d/index.json`.
 */
export interface BuildingsIndex {
  readonly version: number;
  readonly tiles: readonly BuildingsIndexEntry[];
  readonly lod0: readonly BuildingsLod0Entry[];
  readonly chunks: readonly BuildingsChunkEntry[];
}

/**
 * Single texture-grouped draw batch within a `WMB2` building mesh tile.
 */
export interface WmbBatch {
  readonly textureFdid: number;
  readonly isFoliage: boolean;
  readonly firstVertex: number;
  readonly vertexCount: number;
}

/**
 * Decoded `WMB2` header, batch table, and zero-copy view over its interleaved vertex payload.
 */
export interface ParsedWmb {
  readonly version: number;
  readonly vertexCount: number;
  readonly batches: WmbBatch[];
  readonly vertexData: Uint8Array;
}

function appendCacheBuster(path: string, world: WorldInfo): string {
  if (typeof world.importedAtMs === "number" && Number.isFinite(world.importedAtMs)) {
    return `${path}?v=${world.importedAtMs}`;
  }
  return path;
}

/**
 * Build the cache-busted URL for `/tiles/3d/index.json`.
 *
 * @param world - World descriptor containing optional `importedAtMs` timestamp.
 * @returns Site-root-relative URL for the 3D buildings tile index.
 */
export function buildingsIndexUrl(world: WorldInfo): string {
  return appendCacheBuster("/tiles/3d/index.json", world);
}

/**
 * Build the cache-busted URL for a single `.wmb` building mesh tile.
 *
 * @param world - World descriptor containing optional `importedAtMs` timestamp.
 * @param file - Relative `.wmb` filename from `index.json` (e.g. `"80_64.wmb"`).
 * @returns Site-root-relative URL for the `.wmb` tile.
 */
export function buildingsTileUrl(world: WorldInfo, file: string): string {
  const cleanFile = file.replace(/^\/+/, "");
  return appendCacheBuster(`/tiles/3d/${cleanFile}`, world);
}

/**
 * Build the cache-busted URL for a deduplicated building WebP texture.
 *
 * @param world - World descriptor containing optional `importedAtMs` timestamp.
 * @param textureFdid - Blizzard FileDataID of the texture asset.
 * @returns Site-root-relative URL for `/tiles/3d/tex/{textureFdid}.webp`.
 */
export function buildingTextureUrl(world: WorldInfo, textureFdid: number): string {
  return appendCacheBuster(`/tiles/3d/tex/${textureFdid}.webp`, world);
}

/**
 * Parse and validate a binary `WMB2` building tile buffer into its header metadata, batch table, and interleaved
 * vertex slice.
 *
 * @param buffer - Raw `ArrayBuffer` downloaded from `/tiles/3d/{file}`.
 * @returns Parsed header (`version`, `vertexCount`, `batches`) and `Uint8Array` view of the vertex payload.
 * @throws Error when the buffer is shorter than {@link WMB_HEADER_BYTES}, has an invalid magic/version, fails
 * `16 + batchCount * 12 + vertexCount * 28` byte length validation, or contains an out-of-bounds batch range.
 */
export function parseWmbHeader(buffer: ArrayBuffer): ParsedWmb {
  if (buffer.byteLength < WMB_HEADER_BYTES) {
    throw new Error(
      `WMB buffer too short: expected at least ${WMB_HEADER_BYTES} bytes, got ${buffer.byteLength}`,
    );
  }

  const magicBytes = new Uint8Array(buffer, 0, 4);
  const magic = String.fromCharCode(
    magicBytes[0] ?? 0,
    magicBytes[1] ?? 0,
    magicBytes[2] ?? 0,
    magicBytes[3] ?? 0,
  );
  if (magic !== WMB_MAGIC) {
    throw new Error(`Invalid WMB magic: expected "${WMB_MAGIC}", got "${magic}"`);
  }

  const view = new DataView(buffer);
  const version = view.getUint32(4, true);
  if (version !== WMB_VERSION) {
    throw new Error(`Unsupported WMB version: expected ${WMB_VERSION}, got ${version}`);
  }

  const vertexCount = view.getUint32(8, true);
  const batchCount = view.getUint32(12, true);
  const batchTableBytes = batchCount * WMB_BATCH_BYTES;
  const vertexDataOffset = WMB_HEADER_BYTES + batchTableBytes;
  const payloadBytes = vertexCount * WMB_VERTEX_STRIDE;
  const expectedBytes = vertexDataOffset + payloadBytes;
  if (!Number.isSafeInteger(expectedBytes) || buffer.byteLength !== expectedBytes) {
    throw new Error(
      `Malformed WMB buffer length: expected ${expectedBytes} bytes for ${batchCount} batches and ${vertexCount} vertices, got ${buffer.byteLength}`,
    );
  }

  const batches: WmbBatch[] = [];
  for (let i = 0; i < batchCount; i += 1) {
    const offset = WMB_HEADER_BYTES + i * WMB_BATCH_BYTES;
    const rawTextureFdid = view.getUint32(offset, true);
    const isFoliage = (rawTextureFdid & WMB_BATCH_FLAG_FOLIAGE) !== 0;
    const textureFdid = (rawTextureFdid & WMB_TEXTURE_FDID_MASK) >>> 0;
    const firstVertex = view.getUint32(offset + 4, true);
    const batchVertexCount = view.getUint32(offset + 8, true);
    if (firstVertex > vertexCount || firstVertex + batchVertexCount > vertexCount) {
      throw new Error(
        `WMB batch[${i}] out of bounds: [${firstVertex}, ${firstVertex + batchVertexCount}) exceeds vertexCount ${vertexCount}`,
      );
    }
    batches.push({
      textureFdid,
      isFoliage,
      firstVertex,
      vertexCount: batchVertexCount,
    });
  }

  return {
    version,
    vertexCount,
    batches,
    vertexData: new Uint8Array(buffer, vertexDataOffset, payloadBytes),
  };
}

/**
 * Validate an unknown parsed JSON payload as a {@link BuildingsIndex}.
 *
 * @param raw - Unknown JSON value decoded from `/tiles/3d/index.json`.
 * @returns Validated {@link BuildingsIndex} with integer coordinates and non-empty tile filenames.
 * @throws Error when the payload does not conform to the `index.json` schema.
 */
export function parseBuildingsIndex(raw: unknown): BuildingsIndex {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Buildings index must be a JSON object");
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.version !== "number" || !Number.isInteger(record.version)) {
    throw new Error("Buildings index version must be an integer");
  }
  if (!Array.isArray(record.tiles)) {
    throw new Error("Buildings index tiles must be an array");
  }

  const tiles: BuildingsIndexEntry[] = [];
  for (let i = 0; i < record.tiles.length; i += 1) {
    const item = record.tiles[i];
    if (typeof item !== "object" || item === null) {
      throw new Error(`Buildings index tile[${i}] must be an object`);
    }
    const tile = item as Record<string, unknown>;
    if (
      typeof tile.wx !== "number" ||
      !Number.isInteger(tile.wx) ||
      typeof tile.wy !== "number" ||
      !Number.isInteger(tile.wy) ||
      typeof tile.file !== "string" ||
      tile.file.length === 0 ||
      typeof tile.triangles !== "number" ||
      !Number.isInteger(tile.triangles) ||
      tile.triangles < 0 ||
      typeof tile.bytes !== "number" ||
      !Number.isInteger(tile.bytes) ||
      tile.bytes < 0
    ) {
      throw new Error(`Buildings index tile[${i}] has invalid fields`);
    }
    tiles.push({
      wx: tile.wx,
      wy: tile.wy,
      file: tile.file,
      triangles: tile.triangles,
      bytes: tile.bytes,
    });
  }

  const lod0: BuildingsLod0Entry[] = [];
  if (Array.isArray(record.lod0)) {
    for (let i = 0; i < record.lod0.length; i += 1) {
      const item = record.lod0[i];
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.mapId === "number" &&
        Number.isInteger(entry.mapId) &&
        typeof entry.file === "string" &&
        entry.file.length > 0 &&
        typeof entry.bytes === "number" &&
        Number.isInteger(entry.bytes) &&
        entry.bytes >= 0
      ) {
        lod0.push({ mapId: entry.mapId, file: entry.file, bytes: entry.bytes });
      }
    }
  }

  const chunks: BuildingsChunkEntry[] = [];
  if (Array.isArray(record.chunks)) {
    for (let i = 0; i < record.chunks.length; i += 1) {
      const item = record.chunks[i];
      if (typeof item !== "object" || item === null) {
        continue;
      }
      const c = item as Record<string, unknown>;
      if (
        typeof c.cx === "number" &&
        typeof c.cy === "number" &&
        typeof c.wxMin === "number" &&
        typeof c.wyMin === "number" &&
        typeof c.wxMax === "number" &&
        typeof c.wyMax === "number" &&
        typeof c.file === "string" &&
        c.file.length > 0 &&
        typeof c.triangles === "number" &&
        typeof c.bytes === "number"
      ) {
        chunks.push({
          cx: c.cx,
          cy: c.cy,
          wxMin: c.wxMin,
          wyMin: c.wyMin,
          wxMax: c.wxMax,
          wyMax: c.wyMax,
          file: c.file,
          triangles: c.triangles,
          bytes: c.bytes,
        });
      }
    }
  }

  return { version: record.version, tiles, lod0, chunks };
}

/**
 * Filter building tile entries to those whose world ADT cell `[wx, wx + 1] × [wy, wy + 1]` intersects the given
 * viewport bounds.
 *
 * @param indexTiles - All building tile entries from `index.json`.
 * @param minWx - Western viewport bound in world ADT coordinates.
 * @param minWy - Northern viewport bound in world ADT coordinates.
 * @param maxWx - Eastern viewport bound in world ADT coordinates.
 * @param maxWy - Southern viewport bound in world ADT coordinates.
 * @returns Subset of `indexTiles` intersecting `[minWx, maxWx] × [minWy, maxWy]`.
 */
export function visibleBuildingTiles(
  indexTiles: readonly BuildingsIndexEntry[],
  minWx: number,
  minWy: number,
  maxWx: number,
  maxWy: number,
): BuildingsIndexEntry[] {
  if (
    !Number.isFinite(minWx) ||
    !Number.isFinite(minWy) ||
    !Number.isFinite(maxWx) ||
    !Number.isFinite(maxWy) ||
    maxWx <= minWx ||
    maxWy <= minWy
  ) {
    return [];
  }

  return indexTiles.filter(
    (tile) => tile.wx + 1 > minWx && tile.wx < maxWx && tile.wy + 1 > minWy && tile.wy < maxWy,
  );
}

/**
 * Sort candidate building tiles by squared distance from each ADT cell center `(tile.wx + 0.5, tile.wy + 0.5)`
 * to `(centerWx, centerWy)` ascending and cap the result to `maxTiles`.
 *
 * @param tiles - Candidate building tile entries (typically returned by {@link visibleBuildingTiles}).
 * @param centerWx - Viewport center X in world ADT coordinates.
 * @param centerWy - Viewport center Y in world ADT coordinates.
 * @param maxTiles - Maximum number of nearest tiles to keep.
 * @returns New array of at most `maxTiles` tiles ordered nearest-first.
 */
export function selectNearestBuildingTiles(
  tiles: readonly BuildingsIndexEntry[],
  centerWx: number,
  centerWy: number,
  maxTiles: number,
): BuildingsIndexEntry[] {
  if (
    tiles.length === 0 ||
    !Number.isFinite(centerWx) ||
    !Number.isFinite(centerWy) ||
    Number.isNaN(maxTiles) ||
    maxTiles <= 0
  ) {
    return [];
  }

  const limit = Number.isFinite(maxTiles) ? Math.floor(maxTiles) : tiles.length;
  if (limit <= 0) {
    return [];
  }

  return [...tiles]
    .sort((a, b) => {
      const dax = a.wx + 0.5 - centerWx;
      const day = a.wy + 0.5 - centerWy;
      const dbx = b.wx + 0.5 - centerWx;
      const dby = b.wy + 0.5 - centerWy;
      return dax * dax + day * day - (dbx * dbx + dby * dby);
    })
    .slice(0, limit);
}

/**
 * Remove and return the tile in `tiles` whose ADT cell center `(wx + 0.5, wy + 0.5)` is closest to
 * `(centerWx, centerWy)` using an O(N) scan and O(1) swap-pop, mutating `tiles` in place.
 *
 * When `centerWx` or `centerWy` is non-finite, pops the last entry instead.
 *
 * @param tiles - Mutable queue of remaining building tiles.
 * @param centerWx - Current camera center X in world ADT coordinates.
 * @param centerWy - Current camera center Y in world ADT coordinates.
 * @returns The nearest tile removed from `tiles`, or `undefined` when `tiles` is empty.
 */
export function popNearestBuildingTile(
  tiles: BuildingsIndexEntry[],
  centerWx: number,
  centerWy: number,
): BuildingsIndexEntry | undefined {
  if (tiles.length === 0) {
    return undefined;
  }
  if (!Number.isFinite(centerWx) || !Number.isFinite(centerWy)) {
    return tiles.pop();
  }

  let bestIndex = 0;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i];
    if (tile === undefined) {
      continue;
    }
    const dx = tile.wx + 0.5 - centerWx;
    const dy = tile.wy + 0.5 - centerWy;
    const distSq = dx * dx + dy * dy;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestIndex = i;
    }
  }

  const chosen = tiles[bestIndex];
  const last = tiles.pop();
  if (bestIndex < tiles.length && last !== undefined) {
    tiles[bestIndex] = last;
  }
  return chosen;
}
