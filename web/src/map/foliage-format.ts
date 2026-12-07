/**
 * Pure `WTI1` and `foliage/index.json` parsing for the viewer.
 *
 * Kept free of MapLibre and WebGL so the binary contract can be unit-tested in Node.
 */

/** Four-byte magic of a foliage instance tile. */
export const WTI_MAGIC = "WTI1";

/** Current `WTI1` contract version. */
export const WTI_VERSION = 1;

/** Byte length of the foliage tile header. */
export const WTI_HEADER_BYTES = 64;

/** Byte length of one tree instance. */
export const TREE_INSTANCE_BYTES = 28;

/** Byte length of one species-table entry. */
export const WTI_SPECIES_BYTES = 16;

/** Byte length of one draw group. */
export const WTI_GROUP_BYTES = 12;

/** One tree instance decoded from a `.wti` tile. */
export interface TreeInstanceData {
  readonly rtcX: number;
  readonly rtcY: number;
  readonly rtcZ: number;
  readonly yaw: number;
  readonly species: number;
  readonly scale: number;
  readonly seed: number;
  readonly flags: number;
  readonly lodBias: number;
}

/** One species-table entry decoded from a `.wti` tile. */
export interface TileSpeciesData {
  readonly speciesHash: number;
  readonly globalSpecies: number;
  readonly page: number;
  readonly layerBase: number;
  readonly viewsPerSide: number;
  readonly tileSizeLog2: number;
  readonly flags: number;
}

/** One draw group decoded from a `.wti` tile. */
export interface DrawGroupData {
  readonly page: number;
  readonly firstInstance: number;
  readonly instanceCount: number;
}

/** One decoded `WTI1` tile. */
export interface FoliageTileData {
  readonly tileWx: number;
  readonly tileWy: number;
  readonly center: readonly [number, number, number];
  readonly species: readonly TileSpeciesData[];
  readonly instances: readonly TreeInstanceData[];
  readonly groups: readonly DrawGroupData[];
}

/** One species entry of `foliage/index.json`. */
export interface FoliageSpeciesData {
  readonly index: number;
  readonly hash: number;
  readonly fdid: number;
  readonly path: string;
  readonly page: number;
  readonly layerBase: number;
  readonly viewsPerSide: number;
  readonly tileSize: number;
  readonly triangles: number;
  readonly extentYards: number;
  /** Model height in yards, present when the species was baked. */
  readonly heightYards?: number;
  /** Horizontal radius in yards, present when the species was baked. */
  readonly radiusYards?: number;
  /** Vertical centre of the impostor box in yards, present when the species was baked. */
  readonly centerZYards?: number;
  /** Half side of the impostor box in yards, present when the species was baked. */
  readonly halfExtentYards?: number;
}

/** One page entry of `foliage/index.json`. */
export interface FoliagePageData {
  readonly index: number;
  readonly layers: number;
  readonly albedo: string;
  readonly surface: string;
  readonly albedoBin?: string;
  readonly surfaceBin?: string;
}

/** One tile entry of `foliage/index.json`. */
export interface FoliageTileEntry {
  readonly wx: number;
  readonly wy: number;
  readonly file: string;
  readonly instances: number;
  readonly bytes: number;
}

/** Root schema of `foliage/index.json`. */
export interface FoliageIndexData {
  readonly version: number;
  readonly partial: boolean;
  readonly atlasBaked: boolean;
  readonly hasMeshes: boolean;
  readonly viewsPerSide: number;
  readonly tileSize: number;
  readonly layersPerSpecies: number;
  readonly maxLayers: number;
  readonly importedAtMs: number;
  readonly pages: readonly FoliagePageData[];
  readonly species: readonly FoliageSpeciesData[];
  readonly tiles: readonly FoliageTileEntry[];
}

/** Contiguous instance range of one species inside a tile. */
export interface SpeciesRange {
  readonly species: number;
  readonly firstInstance: number;
  readonly instanceCount: number;
}

/**
 * Decode one `WTI1` tile.
 *
 * @param buffer - Raw `.wti` bytes.
 * @returns The decoded tile.
 * @throws Error when the magic, version, header, offsets or record counts are invalid.
 */
export function parseWtiTile(buffer: ArrayBuffer): FoliageTileData {
  if (buffer.byteLength < WTI_HEADER_BYTES) {
    throw new Error(`WTI1 tile needs at least ${WTI_HEADER_BYTES} bytes`);
  }
  const view = new DataView(buffer);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== WTI_MAGIC) {
    throw new Error(`invalid WTI1 magic: ${JSON.stringify(magic)}`);
  }
  const version = view.getUint16(4, true);
  if (version !== WTI_VERSION) {
    throw new Error(`unsupported WTI1 version ${version}`);
  }
  const headerBytes = view.getUint16(6, true);
  if (headerBytes !== WTI_HEADER_BYTES) {
    throw new Error(`invalid WTI1 header size ${headerBytes}`);
  }
  const tileWx = view.getInt16(8, true);
  const tileWy = view.getInt16(10, true);
  const speciesCount = view.getUint16(12, true);
  const groupCount = view.getUint16(14, true);
  const instanceCount = view.getUint32(16, true);
  const speciesOffset = view.getUint32(20, true);
  const instanceOffset = view.getUint32(24, true);
  const groupOffset = view.getUint32(28, true);
  const centerX = view.getFloat64(32, true);
  const centerY = view.getFloat64(40, true);
  const centerZ = view.getFloat64(48, true);
  const expectedSpeciesOffset = WTI_HEADER_BYTES;
  const expectedInstanceOffset = expectedSpeciesOffset + speciesCount * WTI_SPECIES_BYTES;
  const expectedGroupOffset = expectedInstanceOffset + instanceCount * TREE_INSTANCE_BYTES;
  const expectedBytes = expectedGroupOffset + groupCount * WTI_GROUP_BYTES;
  if (
    speciesOffset !== expectedSpeciesOffset ||
    instanceOffset !== expectedInstanceOffset ||
    groupOffset !== expectedGroupOffset ||
    buffer.byteLength !== expectedBytes
  ) {
    throw new Error("WTI1 offsets or byte length do not match the documented layout");
  }

  const species: TileSpeciesData[] = [];
  for (let i = 0; i < speciesCount; i += 1) {
    const offset = speciesOffset + i * WTI_SPECIES_BYTES;
    species.push({
      speciesHash: view.getUint32(offset, true),
      globalSpecies: view.getUint16(offset + 4, true),
      page: view.getUint16(offset + 6, true),
      layerBase: view.getUint32(offset + 8, true),
      viewsPerSide: view.getUint8(offset + 12),
      tileSizeLog2: view.getUint8(offset + 13),
      flags: view.getUint16(offset + 14, true),
    });
  }

  const instances: TreeInstanceData[] = [];
  for (let i = 0; i < instanceCount; i += 1) {
    const offset = instanceOffset + i * TREE_INSTANCE_BYTES;
    instances.push({
      rtcX: view.getFloat32(offset, true),
      rtcY: view.getFloat32(offset + 4, true),
      rtcZ: view.getFloat32(offset + 8, true),
      yaw: view.getUint16(offset + 12, true),
      species: view.getUint16(offset + 14, true),
      scale: view.getFloat32(offset + 16, true),
      seed: view.getUint16(offset + 20, true),
      flags: view.getUint8(offset + 22),
      lodBias: view.getInt8(offset + 23),
    });
  }

  const groups: DrawGroupData[] = [];
  for (let i = 0; i < groupCount; i += 1) {
    const offset = groupOffset + i * WTI_GROUP_BYTES;
    groups.push({
      page: view.getUint16(offset, true),
      firstInstance: view.getUint32(offset + 2, true),
      instanceCount: view.getUint32(offset + 6, true),
    });
  }

  return {
    tileWx,
    tileWy,
    center: [centerX, centerY, centerZ],
    species,
    instances,
    groups,
  };
}

/**
 * Build contiguous instance ranges per species.
 *
 * Instances are sorted by page/species at bake time; if the order is not contiguous, the range is split.
 *
 * @param instances - Decoded tile instances.
 * @returns Species ranges in draw order.
 */
export function buildSpeciesRanges(instances: readonly TreeInstanceData[]): SpeciesRange[] {
  const ranges: SpeciesRange[] = [];
  for (let index = 0; index < instances.length; index += 1) {
    const species = instances[index]!.species;
    const previous = ranges[ranges.length - 1];
    if (previous !== undefined && previous.species === species) {
      ranges[ranges.length - 1] = {
        species,
        firstInstance: previous.firstInstance,
        instanceCount: previous.instanceCount + 1,
      };
    } else {
      ranges.push({ species, firstInstance: index, instanceCount: 1 });
    }
  }
  return ranges;
}

/** Subset of the world descriptor needed to build foliage asset URLs. */
export interface FoliageWorldInfo {
  readonly importedAtMs?: number | null;
}

/**
 * Append the map revision to a tile URL so a rebake is never served from the HTTP cache.
 *
 * @param path - Site-root-relative path.
 * @param world - World descriptor with an optional import timestamp.
 * @returns The path, with `?v=<ms>` when a timestamp is known.
 */
function appendCacheBuster(path: string, world: FoliageWorldInfo): string {
  if (typeof world.importedAtMs === "number" && Number.isFinite(world.importedAtMs)) {
    return `${path}?v=${world.importedAtMs}`;
  }
  return path;
}

/**
 * Build the cache-busted URL of `/tiles/foliage/index.json`.
 *
 * @param world - World descriptor with an optional import timestamp.
 * @returns Site-root-relative index URL.
 */
export function foliageIndexUrl(world: FoliageWorldInfo): string {
  return appendCacheBuster("/tiles/foliage/index.json", world);
}

/**
 * Build the cache-busted URL of one `.wti` instance tile.
 *
 * @param world - World descriptor with an optional import timestamp.
 * @param file - File name from the index (`"90_46.wti"`).
 * @returns Site-root-relative tile URL.
 */
export function foliageTileUrl(world: FoliageWorldInfo, file: string): string {
  return appendCacheBuster(`/tiles/foliage/${file.replace(/^\/+/, "")}`, world);
}

/**
 * Build the cache-busted URL of one KTX2 atlas page.
 *
 * @param world - World descriptor with an optional import timestamp.
 * @param file - Page path from the index (`"pages/0000_albedo.ktx2"`).
 * @returns Site-root-relative page URL.
 */
export function foliagePageUrl(world: FoliageWorldInfo, file: string): string {
  return appendCacheBuster(`/tiles/foliage/${file.replace(/^\/+/, "")}`, world);
}

/**
 * Build the cache-busted URL of a species near-camera `.wmesh` binary asset.
 *
 * @param baseUrl - Base foliage directory URL (for example `"/tiles/foliage"`).
 * @param speciesId - Global species index.
 * @param version - Optional cache-busting revision timestamp.
 * @returns Site-root-relative `.wmesh` URL.
 */
export function foliageSpeciesMeshUrl(baseUrl: string, speciesId: number, version?: number | null): string {
  const base = baseUrl.replace(/\/+$/, "");
  return appendCacheBuster(`${base}/species/${speciesId}.wmesh`, { importedAtMs: version });
}

/**
 * Build the cache-busted URL of a species near-camera `.webp` texture atlas.
 *
 * @param baseUrl - Base foliage directory URL (for example `"/tiles/foliage"`).
 * @param speciesId - Global species index.
 * @param version - Optional cache-busting revision timestamp.
 * @returns Site-root-relative `.webp` URL.
 */
export function foliageSpeciesAtlasUrl(baseUrl: string, speciesId: number, version?: number | null): string {
  const base = baseUrl.replace(/\/+$/, "");
  return appendCacheBuster(`${base}/species/${speciesId}.webp`, { importedAtMs: version });
}

/**
 * Validate and parse `/tiles/foliage/index.json`.
 *
 * @param raw - Parsed JSON value.
 * @returns The typed index.
 * @throws Error when a required field is missing or has the wrong type.
 */
export function parseFoliageIndex(raw: unknown): FoliageIndexData {
  const record = asRecord(raw, "foliage index");
  const version = asNumber(record["version"], "version");
  if (version !== 1) {
    throw new Error(`unsupported foliage index version ${version}`);
  }
  const pages = asArray(record["pages"], "pages").map((entry, position): FoliagePageData => {
    const page = asRecord(entry, `pages[${position}]`);
    return {
      index: asNumber(page["index"], `pages[${position}].index`),
      layers: asNumber(page["layers"], `pages[${position}].layers`),
      albedo: asString(page["albedo"], `pages[${position}].albedo`),
      surface: asString(page["surface"], `pages[${position}].surface`),
      ...(page["albedoBin"] === undefined ? {} : { albedoBin: asString(page["albedoBin"], "albedoBin") }),
      ...(page["surfaceBin"] === undefined ? {} : { surfaceBin: asString(page["surfaceBin"], "surfaceBin") }),
    };
  });
  const species = asArray(record["species"], "species").map((entry, position): FoliageSpeciesData => {
    const item = asRecord(entry, `species[${position}]`);
    const bounds = {
      ...(item["heightYards"] === undefined ? {} : { heightYards: asNumber(item["heightYards"], "height") }),
      ...(item["radiusYards"] === undefined ? {} : { radiusYards: asNumber(item["radiusYards"], "radius") }),
      ...(item["centerZYards"] === undefined ? {} : { centerZYards: asNumber(item["centerZYards"], "centerZ") }),
      ...(item["halfExtentYards"] === undefined
        ? {}
        : { halfExtentYards: asNumber(item["halfExtentYards"], "halfExtent") }),
    };
    return {
      index: asNumber(item["index"], "species.index"),
      hash: asNumber(item["hash"], "species.hash"),
      fdid: asNumber(item["fdid"], "species.fdid"),
      path: asString(item["path"], "species.path"),
      page: asNumber(item["page"], "species.page"),
      layerBase: asNumber(item["layerBase"], "species.layerBase"),
      viewsPerSide: asNumber(item["viewsPerSide"], "species.viewsPerSide"),
      tileSize: asNumber(item["tileSize"], "species.tileSize"),
      triangles: asNumber(item["triangles"], "species.triangles"),
      extentYards: asNumber(item["extentYards"], "species.extentYards"),
      ...bounds,
    };
  });
  const tiles = asArray(record["tiles"], "tiles").map((entry, position): FoliageTileEntry => {
    const tile = asRecord(entry, `tiles[${position}]`);
    return {
      wx: asNumber(tile["wx"], "tiles.wx"),
      wy: asNumber(tile["wy"], "tiles.wy"),
      file: asString(tile["file"], "tiles.file"),
      instances: asNumber(tile["instances"], "tiles.instances"),
      bytes: asNumber(tile["bytes"], "tiles.bytes"),
    };
  });
  return {
    version,
    partial: record["partial"] === true,
    atlasBaked: record["atlasBaked"] === true,
    hasMeshes: record["hasMeshes"] === true,
    viewsPerSide: asNumber(record["viewsPerSide"], "viewsPerSide"),
    tileSize: asNumber(record["tileSize"], "tileSize"),
    layersPerSpecies: asNumber(record["layersPerSpecies"], "layersPerSpecies"),
    maxLayers: asNumber(record["maxLayers"], "maxLayers"),
    importedAtMs: asNumber(record["importedAtMs"], "importedAtMs"),
    pages,
    species,
    tiles,
  };
}

/**
 * Narrow a value to a plain object.
 *
 * @param value - Value to check.
 * @param name - Field name used in the error message.
 * @returns The object.
 * @throws Error when the value is not a plain object.
 */
function asRecord(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

/**
 * Narrow a value to an array.
 *
 * @param value - Value to check.
 * @param name - Field name used in the error message.
 * @returns The array.
 * @throws Error when the value is not an array.
 */
function asArray(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${name} must be an array`);
  }
  return value;
}

/**
 * Read a finite number.
 *
 * @param value - Value to check.
 * @param name - Field name used in the error message.
 * @returns The number.
 * @throws Error when the value is not a finite number.
 */
function asNumber(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return value;
}

/**
 * Read a string.
 *
 * @param value - Value to check.
 * @param name - Field name used in the error message.
 * @returns The string.
 * @throws Error when the value is not a string.
 */
function asString(value: unknown, name: string): string {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string`);
  }
  return value;
}
