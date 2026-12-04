/**
 * Pure binary format parser, URL builders, and viewport tile filtering for low-poly 3D building meshes (`WMB1`).
 *
 * Kept free of MapLibre and WebGL imports so every function can be unit-tested in Node.
 */

/** Four-byte magic header identifying version 1 WoW building mesh tiles. */
export const WMB_MAGIC = "WMB1";

/** Expected binary format version stored in the `WMB1` header. */
export const WMB_VERSION = 1;

/** Byte length of the little-endian `WMB1` file header (`magic`, `version`, `vertex_count`, `flags`). */
export const WMB_HEADER_BYTES = 16;

/** Byte stride of one non-indexed vertex (`float32 x,y,z` + `int8 nx,ny,nz,pad` + `uint8 r,g,b,pad`). */
export const WMB_VERTEX_STRIDE = 20;

/** Minimum MapLibre zoom level at which 3D building `.wmb` tiles are streamed and rendered (`0` = all zooms). */
export const BUILDINGS_MIN_ZOOM = 0;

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
 * Root schema of `/tiles/3d/index.json`.
 */
export interface BuildingsIndex {
  readonly version: number;
  readonly tiles: readonly BuildingsIndexEntry[];
}

/**
 * Decoded `WMB1` header and zero-copy view over its interleaved vertex payload.
 */
export interface ParsedWmb {
  readonly version: number;
  readonly vertexCount: number;
  readonly flags: number;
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
 * Parse and validate a binary `WMB1` building tile buffer into its header metadata and interleaved vertex slice.
 *
 * @param buffer - Raw `ArrayBuffer` downloaded from `/tiles/3d/{file}`.
 * @returns Parsed header (`version`, `vertexCount`, `flags`) and `Uint8Array` view of the vertex payload.
 * @throws Error when the buffer is shorter than {@link WMB_HEADER_BYTES}, has an invalid magic/version, or does not
 * match `16 + vertexCount * 20` bytes.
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
  const flags = view.getUint32(12, true);
  const payloadBytes = vertexCount * WMB_VERTEX_STRIDE;
  const expectedBytes = WMB_HEADER_BYTES + payloadBytes;
  if (!Number.isSafeInteger(expectedBytes) || buffer.byteLength !== expectedBytes) {
    throw new Error(
      `Malformed WMB buffer length: expected ${expectedBytes} bytes for ${vertexCount} vertices, got ${buffer.byteLength}`,
    );
  }

  return {
    version,
    vertexCount,
    flags,
    vertexData: new Uint8Array(buffer, WMB_HEADER_BYTES, payloadBytes),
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

  return { version: record.version, tiles };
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
