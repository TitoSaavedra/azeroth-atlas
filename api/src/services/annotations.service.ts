import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import type {
  AnnotationBboxData,
  AnnotationBuildData,
  AnnotationBuildMapData,
  AnnotationCameraData,
  AnnotationClientData,
  AnnotationContextData,
  AnnotationGeoJsonGeometry,
  AnnotationGeometryWorldData,
  AnnotationKind,
  AnnotationLayersData,
  AnnotationRecord,
  AnnotationReplyRow,
  AnnotationsRepository,
  AnnotationStatus,
  AnnotationStatusFilter,
  AnnotationToolType,
  AnnotationUnderneathChunkData,
  AnnotationUnderneathData,
  AnnotationUnderneathMapData,
  BboxTuple,
  GeoJsonLineString,
  GeoJsonPoint,
  GeoJsonPolygon,
  ListAnnotationsFilter,
  UpdateAnnotationRecordInput,
} from "../db/annotations.repository.js";

export type {
  AnnotationGeoJsonGeometry,
  AnnotationKind,
  AnnotationStatus,
  AnnotationStatusFilter,
  AnnotationToolType,
  BboxTuple,
  GeoJsonLineString,
  GeoJsonPoint,
  GeoJsonPolygon,
};

/** Maximum permitted snapshot PNG size in bytes (10 MiB). */
export const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;

/** Standard 8-byte PNG file signature. */
export const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const VALID_TOOL_TYPES = new Set<AnnotationToolType>(["pin", "rect", "polygon", "arrow"]);
const VALID_KINDS = new Set<AnnotationKind>(["bug", "visual", "idea", "question"]);
const VALID_STATUSES = new Set<AnnotationStatus>(["open", "resolved"]);
const VALID_STATUS_FILTERS = new Set<AnnotationStatusFilter>(["open", "resolved", "all"]);
const VALID_CAMERA_MODES = new Set<"2d" | "3d">(["2d", "3d"]);
const VALID_LANGUAGES = new Set<"es" | "en">(["es", "en"]);
const TOOL_GEOMETRY_TYPE: Record<AnnotationToolType, AnnotationGeoJsonGeometry["type"]> = {
  pin: "Point",
  arrow: "LineString",
  rect: "Polygon",
  polygon: "Polygon",
};
const POSITIVE_INT_ID_RE = /^[1-9]\d*$/;
const SIGNED_INT_RE = /^-?\d+$/;

/** Paired geometry representation in lng/lat degrees and world ADT coordinates. */
export interface AnnotationGeometryDto {
  lngLat: AnnotationGeoJsonGeometry;
  world: AnnotationGeoJsonGeometry;
}

/** Paired bounding boxes in lng/lat degrees and world ADT coordinates. */
export type AnnotationBboxDto = AnnotationBboxData;

/** Underneath map coverage entry in `AnnotationDto`. */
export type AnnotationUnderneathMapDto = AnnotationUnderneathMapData;

/** Underneath chunk coverage entry in `AnnotationDto`. */
export type AnnotationUnderneathChunkDto = AnnotationUnderneathChunkData;

/** Underneath spatial context in `AnnotationDto`. */
export type AnnotationUnderneathDto = AnnotationUnderneathData;

/** Camera state snapshot in `AnnotationDto`. */
export type AnnotationCameraDto = AnnotationCameraData;

/** Active viewer layer and language settings in `AnnotationDto`. */
export type AnnotationLayersDto = AnnotationLayersData;

/** Map build metadata entry in `AnnotationDto`. */
export type AnnotationBuildMapDto = AnnotationBuildMapData;

/** Build metadata in `AnnotationDto`. */
export type AnnotationBuildDto = AnnotationBuildData;

/** Client viewport and user-agent metadata in `AnnotationDto`. */
export type AnnotationClientDto = AnnotationClientData;

/** Public DTO for a single threaded reply. */
export interface AnnotationReplyDto {
  id: string;
  annotationId: string;
  author: string;
  body: string;
  createdAt: string;
}

/** Public DTO for a map review annotation. */
export interface AnnotationDto {
  id: string;
  toolType: AnnotationToolType;
  kind: AnnotationKind | null;
  status: AnnotationStatus;
  body: string;
  geometry: AnnotationGeometryDto;
  bbox: AnnotationBboxDto;
  underneath: AnnotationUnderneathDto;
  camera: AnnotationCameraDto;
  layers: AnnotationLayersDto;
  build: AnnotationBuildDto;
  client: AnnotationClientDto;
  snapshotUrl: string | null;
  replies: AnnotationReplyDto[];
  createdAt: string;
  updatedAt: string;
}

/** Response envelope for `GET /api/annotations`. */
export interface AnnotationsListResponse {
  annotations: AnnotationDto[];
}

/** Raw query parameters accepted by `GET /api/annotations`. */
export interface ListAnnotationsQuery {
  status?: string;
  kind?: string;
  mapId?: string;
}

/** Dependencies required to construct `AnnotationsService`. */
export interface AnnotationsServiceDeps {
  readonly repository: AnnotationsRepository;
  readonly annotationsDir: string;
  readonly logger: Logger;
}

/** Error raised when caller input fails validation (HTTP 400). */
export class AnnotationValidationError extends Error {
  /**
   * Create a validation error with a descriptive message.
   *
   * @param message - Human-readable validation failure description.
   */
  constructor(message: string) {
    super(message);
    this.name = "AnnotationValidationError";
  }
}

/** Error raised when a requested annotation or snapshot does not exist (HTTP 404). */
export class AnnotationNotFoundError extends Error {
  /**
   * Create a not-found error with a descriptive message.
   *
   * @param message - Human-readable description of the missing resource.
   */
  constructor(message: string) {
    super(message);
    this.name = "AnnotationNotFoundError";
  }
}

/** Business logic interface for review annotations and snapshot files. */
export interface AnnotationsService {
  /**
   * List annotations matching optional query filters.
   *
   * @param query - Raw query parameters (`status`, `kind`, `mapId`).
   * @returns Envelope containing matching `AnnotationDto` items.
   */
  listAnnotations(query: ListAnnotationsQuery): Promise<AnnotationsListResponse>;

  /**
   * Fetch a single annotation by ID.
   *
   * @param id - Annotation ID string.
   * @returns The hydrated `AnnotationDto`.
   */
  getAnnotation(id: string): Promise<AnnotationDto>;

  /**
   * Read the PNG snapshot bytes for an annotation.
   *
   * @param id - Annotation ID string.
   * @returns PNG buffer if the annotation and snapshot file exist, or `null` otherwise.
   */
  readSnapshot(id: string): Promise<Buffer | null>;

  /**
   * Validate and create a new annotation with an optional PNG snapshot.
   *
   * @param payload - Unvalidated request JSON payload.
   * @param snapshot - Optional PNG bytes uploaded via multipart form-data.
   * @returns The newly created `AnnotationDto`.
   */
  createAnnotation(payload: unknown, snapshot?: Buffer): Promise<AnnotationDto>;

  /**
   * Validate and apply a partial update to an existing annotation.
   *
   * @param id - Annotation ID string.
   * @param payload - Unvalidated partial patch JSON payload.
   * @returns The updated `AnnotationDto`.
   */
  updateAnnotation(id: string, payload: unknown): Promise<AnnotationDto>;

  /**
   * Validate and update only the status of an existing annotation.
   *
   * @param id - Annotation ID string.
   * @param payload - Unvalidated `{ status }` JSON payload.
   * @returns The updated `AnnotationDto`.
   */
  updateStatus(id: string, payload: unknown): Promise<AnnotationDto>;

  /**
   * Validate and append a reply to an existing annotation.
   *
   * @param id - Parent annotation ID string.
   * @param payload - Unvalidated `{ author, body }` JSON payload.
   * @returns The created `AnnotationReplyDto`.
   */
  createReply(id: string, payload: unknown): Promise<AnnotationReplyDto>;

  /**
   * Delete an annotation and remove its snapshot PNG from disk if present.
   *
   * @param id - Annotation ID string.
   */
  deleteAnnotation(id: string): Promise<void>;
}

/**
 * Type guard checking whether an unknown value is a non-null plain record.
 *
 * @param value - Unknown value to inspect.
 * @returns `true` if `value` is a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Type guard checking whether an unknown error carries a specific Node errno code.
 *
 * @param error - Unknown thrown value.
 * @param code - Expected POSIX/Node error code (e.g. `"ENOENT"`).
 * @returns `true` if `error` is an object whose `code` matches `code`.
 */
function hasErrnoCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

/**
 * Validate that a value is a non-empty string after trimming.
 *
 * @param value - Unknown input value.
 * @param field - Field label used in error messages.
 * @returns The trimmed non-empty string.
 * @throws AnnotationValidationError when `value` is not a string or is blank.
 */
function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AnnotationValidationError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Validate that a value is a string (possibly empty).
 *
 * @param value - Unknown input value.
 * @param field - Field label used in error messages.
 * @returns The validated string.
 * @throws AnnotationValidationError when `value` is not a string.
 */
function assertString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new AnnotationValidationError(`${field} must be a string`);
  }
  return value;
}

/**
 * Validate that a value is a finite number.
 *
 * @param value - Unknown input value.
 * @param field - Field label used in error messages.
 * @returns The validated finite number.
 * @throws AnnotationValidationError when `value` is not a finite number.
 */
function assertFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new AnnotationValidationError(`${field} must be a finite number`);
  }
  return value;
}

/**
 * Validate that a value is a finite integer.
 *
 * @param value - Unknown input value.
 * @param field - Field label used in error messages.
 * @returns The validated integer.
 * @throws AnnotationValidationError when `value` is not an integer.
 */
function assertInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new AnnotationValidationError(`${field} must be an integer`);
  }
  return value;
}

/**
 * Validate that a value is a boolean.
 *
 * @param value - Unknown input value.
 * @param field - Field label used in error messages.
 * @returns The validated boolean.
 * @throws AnnotationValidationError when `value` is not a boolean.
 */
function assertBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new AnnotationValidationError(`${field} must be a boolean`);
  }
  return value;
}

/**
 * Validate a positive integer annotation ID string.
 *
 * @param rawId - Raw route parameter string.
 * @returns Normalized numeric ID string.
 * @throws AnnotationValidationError when `rawId` is not a positive integer string.
 */
function assertValidId(rawId: string): string {
  if (!POSITIVE_INT_ID_RE.test(rawId)) {
    throw new AnnotationValidationError(`id must be a positive integer, got "${rawId}"`);
  }
  return rawId;
}

/**
 * Validate and parse a `[x, y]` coordinate pair.
 *
 * @param value - Unknown coordinate pair.
 * @param field - Field label used in error messages.
 * @returns Validated `[number, number]` tuple.
 * @throws AnnotationValidationError when `value` is not a 2-number tuple.
 */
function parsePosition(value: unknown, field: string): [number, number] {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new AnnotationValidationError(`${field} must be a [x, y] pair`);
  }
  return [assertFiniteNumber(value[0], `${field}[0]`), assertFiniteNumber(value[1], `${field}[1]`)];
}

/**
 * Validate a GeoJSON geometry object against the expected annotation tool type.
 *
 * @param toolType - Annotation tool type (`pin`, `rect`, `polygon`, `arrow`).
 * @param value - Unknown GeoJSON geometry object.
 * @param field - Field label used in error messages.
 * @returns Validated `AnnotationGeoJsonGeometry`.
 * @throws AnnotationValidationError when the GeoJSON shape or coordinates are invalid.
 */
function parseGeoJsonForTool(toolType: AnnotationToolType, value: unknown, field: string): AnnotationGeoJsonGeometry {
  if (!isRecord(value)) {
    throw new AnnotationValidationError(`${field} must be an object`);
  }
  const expectedType = TOOL_GEOMETRY_TYPE[toolType];
  if (value.type !== expectedType) {
    throw new AnnotationValidationError(`${field}.type must be "${expectedType}" for toolType "${toolType}"`);
  }

  if (expectedType === "Point") {
    return {
      type: "Point",
      coordinates: parsePosition(value.coordinates, `${field}.coordinates`),
    };
  }

  if (expectedType === "LineString") {
    if (!Array.isArray(value.coordinates) || value.coordinates.length < 2) {
      throw new AnnotationValidationError(`${field}.coordinates must contain at least 2 positions`);
    }
    return {
      type: "LineString",
      coordinates: value.coordinates.map((pos, idx) => parsePosition(pos, `${field}.coordinates[${idx}]`)),
    };
  }

  if (!Array.isArray(value.coordinates) || value.coordinates.length === 0) {
    throw new AnnotationValidationError(`${field}.coordinates must contain at least 1 linear ring`);
  }
  const rings = value.coordinates.map((ring, rIdx) => {
    if (!Array.isArray(ring) || ring.length < 4) {
      throw new AnnotationValidationError(`${field}.coordinates[${rIdx}] must contain at least 4 positions`);
    }
    return ring.map((pos, pIdx) => parsePosition(pos, `${field}.coordinates[${rIdx}][${pIdx}]`));
  });
  return {
    type: "Polygon",
    coordinates: rings,
  };
}

/**
 * Validate a `[minX, minY, maxX, maxY]` bounding box tuple.
 *
 * @param value - Unknown bbox value.
 * @param field - Field label used in error messages.
 * @returns Validated `BboxTuple`.
 * @throws AnnotationValidationError when `value` is not a valid ordered 4-number tuple.
 */
function parseBboxTuple(value: unknown, field: string): BboxTuple {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new AnnotationValidationError(`${field} must be a 4-number tuple [minX, minY, maxX, maxY]`);
  }
  const minX = assertFiniteNumber(value[0], `${field}[0]`);
  const minY = assertFiniteNumber(value[1], `${field}[1]`);
  const maxX = assertFiniteNumber(value[2], `${field}[2]`);
  const maxY = assertFiniteNumber(value[3], `${field}[3]`);
  if (minX > maxX || minY > maxY) {
    throw new AnnotationValidationError(`${field} must satisfy minX <= maxX and minY <= maxY`);
  }
  return [minX, minY, maxX, maxY];
}

/**
 * Compute an axis-aligned bounding box from a validated GeoJSON geometry.
 *
 * @param geometry - GeoJSON Point, LineString, or Polygon.
 * @returns `[minX, minY, maxX, maxY]` bounding box tuple.
 */
function computeBboxFromGeometry(geometry: AnnotationGeoJsonGeometry): BboxTuple {
  if (geometry.type === "Point") {
    const [x, y] = geometry.coordinates;
    return [x, y, x, y];
  }
  const positions = geometry.type === "LineString" ? geometry.coordinates : geometry.coordinates.flat();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of positions) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

/**
 * Validate the `underneath` context block.
 *
 * @param value - Unknown `underneath` value.
 * @returns Validated `AnnotationUnderneathData`.
 * @throws AnnotationValidationError when any field has an invalid shape or type.
 */
function parseUnderneath(value: unknown): AnnotationUnderneathData {
  if (!isRecord(value)) {
    throw new AnnotationValidationError("underneath must be an object");
  }
  if (!Array.isArray(value.maps)) {
    throw new AnnotationValidationError("underneath.maps must be an array");
  }
  const maps: AnnotationUnderneathMapData[] = value.maps.map((entry, idx) => {
    if (!isRecord(entry)) {
      throw new AnnotationValidationError(`underneath.maps[${idx}] must be an object`);
    }
    if (!Array.isArray(entry.adts)) {
      throw new AnnotationValidationError(`underneath.maps[${idx}].adts must be an array`);
    }
    return {
      id: assertInteger(entry.id, `underneath.maps[${idx}].id`),
      internalName: assertNonEmptyString(entry.internalName, `underneath.maps[${idx}].internalName`),
      adts: entry.adts.map((adt, aIdx) => assertNonEmptyString(adt, `underneath.maps[${idx}].adts[${aIdx}]`)),
    };
  });

  if (!Array.isArray(value.chunks)) {
    throw new AnnotationValidationError("underneath.chunks must be an array");
  }
  const chunks: AnnotationUnderneathChunkData[] = value.chunks.map((entry, idx) => {
    if (!isRecord(entry)) {
      throw new AnnotationValidationError(`underneath.chunks[${idx}] must be an object`);
    }
    const cx = assertInteger(entry.cx, `underneath.chunks[${idx}].cx`);
    const cy = assertInteger(entry.cy, `underneath.chunks[${idx}].cy`);
    if (cx < 0 || cx > 15 || cy < 0 || cy > 15) {
      throw new AnnotationValidationError(`underneath.chunks[${idx}] cx/cy must be within 0..15`);
    }
    return {
      mapId: assertInteger(entry.mapId, `underneath.chunks[${idx}].mapId`),
      adt: assertNonEmptyString(entry.adt, `underneath.chunks[${idx}].adt`),
      cx,
      cy,
    };
  });

  if (!Array.isArray(value.z8Tiles)) {
    throw new AnnotationValidationError("underneath.z8Tiles must be an array");
  }
  const z8Tiles = value.z8Tiles.map((tile, idx) => assertNonEmptyString(tile, `underneath.z8Tiles[${idx}]`));

  return { maps, chunks, z8Tiles };
}

/**
 * Validate the `camera` context block.
 *
 * @param value - Unknown `camera` value.
 * @returns Validated `AnnotationCameraData`.
 * @throws AnnotationValidationError when any camera field is invalid.
 */
function parseCamera(value: unknown): AnnotationCameraData {
  if (!isRecord(value)) {
    throw new AnnotationValidationError("camera must be an object");
  }
  if (value.mode !== "2d" && value.mode !== "3d") {
    throw new AnnotationValidationError('camera.mode must be "2d" or "3d"');
  }
  if (!VALID_CAMERA_MODES.has(value.mode)) {
    throw new AnnotationValidationError('camera.mode must be "2d" or "3d"');
  }
  return {
    center: parsePosition(value.center, "camera.center"),
    zoom: assertFiniteNumber(value.zoom, "camera.zoom"),
    bearing: assertFiniteNumber(value.bearing, "camera.bearing"),
    pitch: assertFiniteNumber(value.pitch, "camera.pitch"),
    mode: value.mode,
  };
}

/**
 * Validate the `layers` context block.
 *
 * @param value - Unknown `layers` value.
 * @returns Validated `AnnotationLayersData`.
 * @throws AnnotationValidationError when any layers field is invalid.
 */
function parseLayers(value: unknown): AnnotationLayersData {
  if (!isRecord(value)) {
    throw new AnnotationValidationError("layers must be an object");
  }
  if (value.language !== "es" && value.language !== "en") {
    throw new AnnotationValidationError('layers.language must be "es" or "en"');
  }
  if (!VALID_LANGUAGES.has(value.language)) {
    throw new AnnotationValidationError('layers.language must be "es" or "en"');
  }
  return {
    waterAnimation: assertBoolean(value.waterAnimation, "layers.waterAnimation"),
    gridOverlay: assertBoolean(value.gridOverlay, "layers.gridOverlay"),
    ...(value.buildings !== undefined ? { buildings: assertBoolean(value.buildings, "layers.buildings") } : {}),
    language: value.language,
  };
}

/**
 * Validate the `build` context block.
 *
 * @param value - Unknown `build` value.
 * @returns Validated `AnnotationBuildData`.
 * @throws AnnotationValidationError when any build field is invalid.
 */
function parseBuild(value: unknown): AnnotationBuildData {
  if (!isRecord(value)) {
    throw new AnnotationValidationError("build must be an object");
  }
  const worldImportedAtMs =
    value.worldImportedAtMs === null ? null : assertFiniteNumber(value.worldImportedAtMs, "build.worldImportedAtMs");

  if (!Array.isArray(value.maps)) {
    throw new AnnotationValidationError("build.maps must be an array");
  }
  const maps: AnnotationBuildMapData[] = value.maps.map((entry, idx) => {
    if (!isRecord(entry)) {
      throw new AnnotationValidationError(`build.maps[${idx}] must be an object`);
    }
    return {
      id: assertInteger(entry.id, `build.maps[${idx}].id`),
      internalName: assertNonEmptyString(entry.internalName, `build.maps[${idx}].internalName`),
      build: assertString(entry.build, `build.maps[${idx}].build`),
      importedAtMs: assertFiniteNumber(entry.importedAtMs, `build.maps[${idx}].importedAtMs`),
    };
  });

  return {
    gitCommit: assertNonEmptyString(value.gitCommit, "build.gitCommit"),
    gitBranch: assertNonEmptyString(value.gitBranch, "build.gitBranch"),
    worldImportedAtMs,
    maps,
  };
}

/**
 * Validate the `client` context block.
 *
 * @param value - Unknown `client` value.
 * @returns Validated `AnnotationClientData`.
 * @throws AnnotationValidationError when any client field is invalid.
 */
function parseClient(value: unknown): AnnotationClientData {
  if (!isRecord(value)) {
    throw new AnnotationValidationError("client must be an object");
  }
  if (!isRecord(value.viewport)) {
    throw new AnnotationValidationError("client.viewport must be an object");
  }
  const width = assertFiniteNumber(value.viewport.width, "client.viewport.width");
  const height = assertFiniteNumber(value.viewport.height, "client.viewport.height");
  const devicePixelRatio = assertFiniteNumber(value.devicePixelRatio, "client.devicePixelRatio");
  if (width <= 0 || height <= 0) {
    throw new AnnotationValidationError("client.viewport dimensions must be positive");
  }
  if (devicePixelRatio <= 0) {
    throw new AnnotationValidationError("client.devicePixelRatio must be positive");
  }

  return {
    userAgent: assertString(value.userAgent, "client.userAgent"),
    viewport: { width, height },
    devicePixelRatio,
  };
}

/**
 * Validate and normalize `kind` when optional/nullable.
 *
 * @param value - Unknown `kind` field value.
 * @returns Validated `AnnotationKind | null`.
 * @throws AnnotationValidationError when `value` is not `null`, `undefined`, or a known kind.
 */
function parseOptionalKind(value: unknown): AnnotationKind | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string" || !VALID_KINDS.has(value as AnnotationKind)) {
    throw new AnnotationValidationError('kind must be one of "bug", "visual", "idea", "question", or null');
  }
  return value as AnnotationKind;
}

/**
 * Validate query parameters for `GET /api/annotations`.
 *
 * @param query - Raw query parameters from the HTTP request.
 * @returns Normalized `ListAnnotationsFilter`.
 * @throws AnnotationValidationError when `status`, `kind`, or `mapId` is invalid.
 */
function parseListFilter(query: ListAnnotationsQuery): ListAnnotationsFilter {
  const statusRaw = query.status === undefined || query.status === "" ? "open" : query.status;
  if (!VALID_STATUS_FILTERS.has(statusRaw as AnnotationStatusFilter)) {
    throw new AnnotationValidationError('status must be one of "open", "resolved", or "all"');
  }

  let kind: AnnotationKind | undefined;
  if (query.kind !== undefined && query.kind !== "") {
    if (!VALID_KINDS.has(query.kind as AnnotationKind)) {
      throw new AnnotationValidationError('kind must be one of "bug", "visual", "idea", or "question"');
    }
    kind = query.kind as AnnotationKind;
  }

  let mapId: number | undefined;
  if (query.mapId !== undefined && query.mapId !== "") {
    if (!SIGNED_INT_RE.test(query.mapId)) {
      throw new AnnotationValidationError(`mapId must be an integer, got "${query.mapId}"`);
    }
    const parsed = Number(query.mapId);
    if (!Number.isSafeInteger(parsed)) {
      throw new AnnotationValidationError(`mapId must be a safe integer, got "${query.mapId}"`);
    }
    mapId = parsed;
  }

  return {
    status: statusRaw as AnnotationStatusFilter,
    kind,
    mapId,
  };
}

/**
 * Validate an uploaded PNG snapshot buffer for size and PNG magic bytes.
 *
 * @param buffer - Uploaded snapshot bytes.
 * @throws AnnotationValidationError when empty, oversized, or missing the PNG signature.
 */
function validateSnapshotBuffer(buffer: Buffer): void {
  if (buffer.byteLength === 0) {
    throw new AnnotationValidationError("snapshot must not be empty");
  }
  if (buffer.byteLength > MAX_SNAPSHOT_BYTES) {
    throw new AnnotationValidationError(`snapshot exceeds max size of ${MAX_SNAPSHOT_BYTES} bytes`);
  }
  if (buffer.byteLength < PNG_MAGIC_BYTES.byteLength || !buffer.subarray(0, 8).equals(PNG_MAGIC_BYTES)) {
    throw new AnnotationValidationError("snapshot must be a valid PNG (invalid magic bytes)");
  }
}

/**
 * Persist a PNG buffer atomically to `<annotationsDir>/<id>.png` via a `.part` temp file.
 *
 * @param annotationsDir - Target directory for snapshot PNG files.
 * @param id - Validated annotation ID string.
 * @param buffer - Validated PNG bytes.
 * @param logger - Pino logger for error diagnostics.
 * @returns The stored filename (`<id>.png`).
 * @throws Error when directory creation, writing, or renaming fails.
 */
async function writeSnapshotAtomic(
  annotationsDir: string,
  id: string,
  buffer: Buffer,
  logger: Logger,
): Promise<string> {
  await mkdir(annotationsDir, { recursive: true });
  const filename = `${id}.png`;
  const finalPath = path.join(annotationsDir, filename);
  const tempPath = path.join(annotationsDir, `.${id}.${randomUUID()}.png.part`);

  try {
    await writeFile(tempPath, buffer);
    await rename(tempPath, finalPath);
    return filename;
  } catch (error) {
    try {
      await unlink(tempPath);
    } catch (cleanupError: unknown) {
      if (!hasErrnoCode(cleanupError, "ENOENT")) {
        logger.error({ err: cleanupError, annotationId: id, tempPath }, "failed to clean up temp snapshot file");
      }
    }
    throw error;
  }
}

/**
 * Remove a snapshot file from disk, logging a warning if it is already missing.
 *
 * @param annotationsDir - Directory holding snapshot PNG files.
 * @param id - Annotation ID string for log context.
 * @param filename - Stored snapshot filename.
 * @param logger - Pino logger.
 * @throws Error when `unlink` fails for a reason other than `ENOENT`.
 */
async function removeSnapshotFile(annotationsDir: string, id: string, filename: string, logger: Logger): Promise<void> {
  const filePath = path.join(annotationsDir, path.basename(filename));
  try {
    await unlink(filePath);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      logger.warn({ annotationId: id, filePath }, "snapshot file missing on disk during delete");
      return;
    }
    logger.error({ err: error, annotationId: id, filePath }, "failed to delete snapshot file");
    throw error;
  }
}

/**
 * Map a database reply row to the public `AnnotationReplyDto`.
 *
 * @param row - Database row from `annotation_replies`.
 * @returns Public `AnnotationReplyDto`.
 */
function toReplyDto(row: AnnotationReplyRow): AnnotationReplyDto {
  return {
    id: row.id,
    annotationId: row.annotation_id,
    author: row.author,
    body: row.body,
    createdAt: row.created_at.toISOString(),
  };
}

/**
 * Map a hydrated database annotation record to the public `AnnotationDto`.
 *
 * @param record - Database annotation record with replies.
 * @returns Public `AnnotationDto`.
 */
function toAnnotationDto(record: AnnotationRecord): AnnotationDto {
  return {
    id: record.id,
    toolType: record.tool_type,
    kind: record.kind,
    status: record.status,
    body: record.body,
    geometry: {
      lngLat: record.geom_lng_lat,
      world: record.geometry_world.world,
    },
    bbox: record.geometry_world.bbox,
    underneath: record.context.underneath,
    camera: record.context.camera,
    layers: record.context.layers,
    build: record.context.build,
    client: record.context.client,
    snapshotUrl: record.snapshot_filename ? `/api/annotations/${record.id}/snapshot.png` : null,
    replies: record.replies.map(toReplyDto),
    createdAt: record.created_at.toISOString(),
    updatedAt: record.updated_at.toISOString(),
  };
}

/**
 * Create the annotations service managing validation, repository calls, and PNG snapshots.
 *
 * @param deps - Service dependencies (`repository`, `annotationsDir`, `logger`).
 * @returns The `AnnotationsService` instance.
 */
export function createAnnotationsService(deps: AnnotationsServiceDeps): AnnotationsService {
  const { repository, annotationsDir, logger } = deps;

  return {
    /**
     * List annotations matching optional query filters.
     *
     * @param query - Raw query parameters (`status`, `kind`, `mapId`).
     * @returns Envelope containing matching `AnnotationDto` items.
     * @throws AnnotationValidationError when query parameters are invalid.
     * @throws Error when the repository query fails.
     */
    async listAnnotations(query) {
      const started = performance.now();
      logger.info({ op: "listAnnotations", query }, "listing annotations");
      try {
        const filter = parseListFilter(query);
        const records = await repository.listAnnotations(filter);
        const annotations = records.map(toAnnotationDto);
        logger.info(
          { op: "listAnnotations", count: annotations.length, duration_ms: Math.round(performance.now() - started) },
          "listed annotations",
        );
        return { annotations };
      } catch (error) {
        logger.error(
          { err: error, op: "listAnnotations", duration_ms: Math.round(performance.now() - started) },
          "failed to list annotations",
        );
        throw error;
      }
    },

    /**
     * Fetch a single annotation by ID.
     *
     * @param id - Annotation ID string.
     * @returns The hydrated `AnnotationDto`.
     * @throws AnnotationValidationError when `id` is not a positive integer string.
     * @throws AnnotationNotFoundError when no annotation exists with `id`.
     * @throws Error when the repository query fails.
     */
    async getAnnotation(id) {
      const started = performance.now();
      logger.info({ op: "getAnnotation", annotationId: id }, "fetching annotation");
      try {
        const validId = assertValidId(id);
        const record = await repository.getAnnotationById(validId);
        if (!record) {
          throw new AnnotationNotFoundError(`annotation ${validId} not found`);
        }
        const dto = toAnnotationDto(record);
        logger.info(
          { op: "getAnnotation", annotationId: validId, duration_ms: Math.round(performance.now() - started) },
          "fetched annotation",
        );
        return dto;
      } catch (error) {
        logger.error(
          { err: error, op: "getAnnotation", annotationId: id, duration_ms: Math.round(performance.now() - started) },
          "failed to fetch annotation",
        );
        throw error;
      }
    },

    /**
     * Read the PNG snapshot bytes for an annotation.
     *
     * @param id - Annotation ID string.
     * @returns PNG buffer if the annotation and snapshot file exist, or `null` otherwise.
     * @throws AnnotationValidationError when `id` is not a positive integer string.
     * @throws Error when reading the snapshot file fails for a reason other than `ENOENT`.
     */
    async readSnapshot(id) {
      const started = performance.now();
      logger.info({ op: "readSnapshot", annotationId: id }, "reading annotation snapshot");
      try {
        const validId = assertValidId(id);
        const record = await repository.getAnnotationById(validId);
        if (!record || !record.snapshot_filename) {
          logger.info(
            {
              op: "readSnapshot",
              annotationId: validId,
              found: false,
              duration_ms: Math.round(performance.now() - started),
            },
            "annotation snapshot not present",
          );
          return null;
        }
        const filePath = path.join(annotationsDir, path.basename(record.snapshot_filename));
        try {
          const buffer = await readFile(filePath);
          logger.info(
            {
              op: "readSnapshot",
              annotationId: validId,
              bytes: buffer.byteLength,
              duration_ms: Math.round(performance.now() - started),
            },
            "read annotation snapshot",
          );
          return buffer;
        } catch (error) {
          if (hasErrnoCode(error, "ENOENT")) {
            logger.warn({ op: "readSnapshot", annotationId: validId, filePath }, "snapshot file missing on disk");
            return null;
          }
          throw error;
        }
      } catch (error) {
        logger.error(
          { err: error, op: "readSnapshot", annotationId: id, duration_ms: Math.round(performance.now() - started) },
          "failed to read annotation snapshot",
        );
        throw error;
      }
    },

    /**
     * Validate and create a new annotation with an optional PNG snapshot.
     *
     * @param payload - Unvalidated request JSON payload.
     * @param snapshot - Optional PNG bytes uploaded via multipart form-data.
     * @returns The newly created `AnnotationDto`.
     * @throws AnnotationValidationError when the payload or snapshot bytes fail validation.
     * @throws Error when persistence or disk snapshot storage fails.
     */
    async createAnnotation(payload, snapshot) {
      const started = performance.now();
      logger.info({ op: "createAnnotation", hasSnapshot: snapshot !== undefined }, "creating annotation");
      try {
        if (!isRecord(payload)) {
          throw new AnnotationValidationError("request body must be a JSON object");
        }
        if (typeof payload.toolType !== "string" || !VALID_TOOL_TYPES.has(payload.toolType as AnnotationToolType)) {
          throw new AnnotationValidationError('toolType must be one of "pin", "rect", "polygon", or "arrow"');
        }
        const toolType = payload.toolType as AnnotationToolType;
        const kind = parseOptionalKind(payload.kind);

        const statusRaw = payload.status === undefined ? "open" : payload.status;
        if (typeof statusRaw !== "string" || !VALID_STATUSES.has(statusRaw as AnnotationStatus)) {
          throw new AnnotationValidationError('status must be "open" or "resolved"');
        }
        const status = statusRaw as AnnotationStatus;

        const body = assertNonEmptyString(payload.body, "body");

        if (!isRecord(payload.geometry)) {
          throw new AnnotationValidationError("geometry must be an object");
        }
        const geomLngLat = parseGeoJsonForTool(toolType, payload.geometry.lngLat, "geometry.lngLat");
        const geomWorld = parseGeoJsonForTool(toolType, payload.geometry.world, "geometry.world");

        if (!isRecord(payload.bbox)) {
          throw new AnnotationValidationError("bbox must be an object");
        }
        const bbox: AnnotationBboxData = {
          lngLat: parseBboxTuple(payload.bbox.lngLat, "bbox.lngLat"),
          world: parseBboxTuple(payload.bbox.world, "bbox.world"),
        };

        const context: AnnotationContextData = {
          underneath: parseUnderneath(payload.underneath),
          camera: parseCamera(payload.camera),
          layers: parseLayers(payload.layers),
          build: parseBuild(payload.build),
          client: parseClient(payload.client),
        };

        if (snapshot !== undefined) {
          validateSnapshotBuffer(snapshot);
        }

        const geometryWorld: AnnotationGeometryWorldData = {
          world: geomWorld,
          bbox,
        };

        const created = await repository.createAnnotation({
          toolType,
          kind,
          status,
          body,
          geomLngLat,
          geometryWorld,
          context,
          snapshotFilename: null,
        });

        let finalRecord = created;
        if (snapshot !== undefined) {
          let writtenFilename: string | null = null;
          try {
            writtenFilename = await writeSnapshotAtomic(annotationsDir, created.id, snapshot, logger);
            const updated = await repository.updateSnapshotFilename(created.id, writtenFilename);
            if (!updated) {
              throw new Error(`annotation ${created.id} disappeared while setting snapshot_filename`);
            }
            finalRecord = updated;
          } catch (snapshotError) {
            if (writtenFilename) {
              await removeSnapshotFile(annotationsDir, created.id, writtenFilename, logger).catch(
                (unlinkErr: unknown) => {
                  logger.error({ err: unlinkErr, annotationId: created.id }, "failed rollback snapshot cleanup");
                },
              );
            }
            await repository.deleteAnnotation(created.id).catch((deleteErr: unknown) => {
              logger.error({ err: deleteErr, annotationId: created.id }, "failed rollback annotation delete");
            });
            throw snapshotError;
          }
        }

        const dto = toAnnotationDto(finalRecord);
        logger.info(
          {
            op: "createAnnotation",
            annotationId: dto.id,
            toolType: dto.toolType,
            hasSnapshot: dto.snapshotUrl !== null,
            duration_ms: Math.round(performance.now() - started),
          },
          "created annotation",
        );
        return dto;
      } catch (error) {
        logger.error(
          { err: error, op: "createAnnotation", duration_ms: Math.round(performance.now() - started) },
          "failed to create annotation",
        );
        throw error;
      }
    },

    /**
     * Validate and apply a partial update to an existing annotation.
     *
     * @param id - Annotation ID string.
     * @param payload - Unvalidated partial patch JSON payload.
     * @returns The updated `AnnotationDto`.
     * @throws AnnotationValidationError when `id` or patch fields are invalid.
     * @throws AnnotationNotFoundError when the annotation does not exist.
     * @throws Error when the repository update fails.
     */
    async updateAnnotation(id, payload) {
      const started = performance.now();
      logger.info({ op: "updateAnnotation", annotationId: id }, "updating annotation");
      try {
        const validId = assertValidId(id);
        if (!isRecord(payload)) {
          throw new AnnotationValidationError("request body must be a JSON object");
        }

        const patch: UpdateAnnotationRecordInput = {};
        let hasAnyField = false;

        if (payload.body !== undefined) {
          patch.body = assertNonEmptyString(payload.body, "body");
          hasAnyField = true;
        }
        if ("kind" in payload && payload.kind !== undefined) {
          patch.kind = parseOptionalKind(payload.kind);
          hasAnyField = true;
        }
        if (payload.status !== undefined) {
          if (typeof payload.status !== "string" || !VALID_STATUSES.has(payload.status as AnnotationStatus)) {
            throw new AnnotationValidationError('status must be "open" or "resolved"');
          }
          patch.status = payload.status as AnnotationStatus;
          hasAnyField = true;
        }

        const hasGeometry = payload.geometry !== undefined;
        const hasBbox = payload.bbox !== undefined;
        if (hasGeometry || hasBbox) {
          const existing = await repository.getAnnotationById(validId);
          if (!existing) {
            throw new AnnotationNotFoundError(`annotation ${validId} not found`);
          }

          let nextLngLat = existing.geom_lng_lat;
          let nextWorld = existing.geometry_world.world;
          if (hasGeometry) {
            if (!isRecord(payload.geometry)) {
              throw new AnnotationValidationError("geometry must be an object");
            }
            nextLngLat = parseGeoJsonForTool(existing.tool_type, payload.geometry.lngLat, "geometry.lngLat");
            nextWorld = parseGeoJsonForTool(existing.tool_type, payload.geometry.world, "geometry.world");
            patch.geomLngLat = nextLngLat;
          }

          let nextBbox: AnnotationBboxData;
          if (hasBbox) {
            if (!isRecord(payload.bbox)) {
              throw new AnnotationValidationError("bbox must be an object");
            }
            nextBbox = {
              lngLat: parseBboxTuple(payload.bbox.lngLat, "bbox.lngLat"),
              world: parseBboxTuple(payload.bbox.world, "bbox.world"),
            };
          } else {
            nextBbox = {
              lngLat: computeBboxFromGeometry(nextLngLat),
              world: computeBboxFromGeometry(nextWorld),
            };
          }

          patch.geometryWorld = {
            world: nextWorld,
            bbox: nextBbox,
          };
          hasAnyField = true;
        }

        if (!hasAnyField) {
          throw new AnnotationValidationError("patch body must include at least one updatable field");
        }

        const updated = await repository.updateAnnotation(validId, patch);
        if (!updated) {
          throw new AnnotationNotFoundError(`annotation ${validId} not found`);
        }
        const dto = toAnnotationDto(updated);
        logger.info(
          { op: "updateAnnotation", annotationId: validId, duration_ms: Math.round(performance.now() - started) },
          "updated annotation",
        );
        return dto;
      } catch (error) {
        logger.error(
          {
            err: error,
            op: "updateAnnotation",
            annotationId: id,
            duration_ms: Math.round(performance.now() - started),
          },
          "failed to update annotation",
        );
        throw error;
      }
    },

    /**
     * Validate and update only the status of an existing annotation.
     *
     * @param id - Annotation ID string.
     * @param payload - Unvalidated `{ status }` JSON payload.
     * @returns The updated `AnnotationDto`.
     * @throws AnnotationValidationError when `id` or `status` is invalid.
     * @throws AnnotationNotFoundError when the annotation does not exist.
     * @throws Error when the repository update fails.
     */
    async updateStatus(id, payload) {
      const started = performance.now();
      logger.info({ op: "updateStatus", annotationId: id }, "updating annotation status");
      try {
        const validId = assertValidId(id);
        if (!isRecord(payload)) {
          throw new AnnotationValidationError("request body must be a JSON object");
        }
        if (typeof payload.status !== "string" || !VALID_STATUSES.has(payload.status as AnnotationStatus)) {
          throw new AnnotationValidationError('status must be "open" or "resolved"');
        }
        const status = payload.status as AnnotationStatus;
        const updated = await repository.updateAnnotationStatus(validId, status);
        if (!updated) {
          throw new AnnotationNotFoundError(`annotation ${validId} not found`);
        }
        const dto = toAnnotationDto(updated);
        logger.info(
          {
            op: "updateStatus",
            annotationId: validId,
            status: dto.status,
            duration_ms: Math.round(performance.now() - started),
          },
          "updated annotation status",
        );
        return dto;
      } catch (error) {
        logger.error(
          { err: error, op: "updateStatus", annotationId: id, duration_ms: Math.round(performance.now() - started) },
          "failed to update annotation status",
        );
        throw error;
      }
    },

    /**
     * Validate and append a reply to an existing annotation.
     *
     * @param id - Parent annotation ID string.
     * @param payload - Unvalidated `{ author, body }` JSON payload.
     * @returns The created `AnnotationReplyDto`.
     * @throws AnnotationValidationError when `id`, `author`, or `body` is invalid.
     * @throws AnnotationNotFoundError when the parent annotation does not exist.
     * @throws Error when the repository transaction fails.
     */
    async createReply(id, payload) {
      const started = performance.now();
      logger.info({ op: "createReply", annotationId: id }, "creating annotation reply");
      try {
        const validId = assertValidId(id);
        if (!isRecord(payload)) {
          throw new AnnotationValidationError("request body must be a JSON object");
        }
        const author = assertNonEmptyString(payload.author, "author");
        const body = assertNonEmptyString(payload.body, "body");

        const row = await repository.createReply(validId, author, body);
        if (!row) {
          throw new AnnotationNotFoundError(`annotation ${validId} not found`);
        }
        const dto = toReplyDto(row);
        logger.info(
          {
            op: "createReply",
            annotationId: validId,
            replyId: dto.id,
            duration_ms: Math.round(performance.now() - started),
          },
          "created annotation reply",
        );
        return dto;
      } catch (error) {
        logger.error(
          { err: error, op: "createReply", annotationId: id, duration_ms: Math.round(performance.now() - started) },
          "failed to create annotation reply",
        );
        throw error;
      }
    },

    /**
     * Delete an annotation and remove its snapshot PNG from disk if present.
     *
     * @param id - Annotation ID string.
     * @throws AnnotationValidationError when `id` is not a positive integer string.
     * @throws AnnotationNotFoundError when the annotation does not exist.
     * @throws Error when the repository delete or non-ENOENT file unlink fails.
     */
    async deleteAnnotation(id) {
      const started = performance.now();
      logger.info({ op: "deleteAnnotation", annotationId: id }, "deleting annotation");
      try {
        const validId = assertValidId(id);
        const deleted = await repository.deleteAnnotation(validId);
        if (!deleted) {
          throw new AnnotationNotFoundError(`annotation ${validId} not found`);
        }
        if (deleted.snapshotFilename) {
          await removeSnapshotFile(annotationsDir, validId, deleted.snapshotFilename, logger);
        }
        logger.info(
          { op: "deleteAnnotation", annotationId: validId, duration_ms: Math.round(performance.now() - started) },
          "deleted annotation",
        );
      } catch (error) {
        logger.error(
          {
            err: error,
            op: "deleteAnnotation",
            annotationId: id,
            duration_ms: Math.round(performance.now() - started),
          },
          "failed to delete annotation",
        );
        throw error;
      }
    },
  };
}
