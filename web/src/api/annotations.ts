import { log } from "../log";
import type {
  AnnotationBuildInfo,
  AnnotationCamera,
  AnnotationClientInfo,
  AnnotationLayers,
  CreateAnnotationPayload,
} from "../map/annotation-context";
import type {
  AnnotationBbox,
  AnnotationGeometry,
  AnnotationKind,
  AnnotationStatus,
  AnnotationToolType,
  AnnotationUnderneath,
} from "../map/annotation-geometry";
import { ApiError } from "./client";

/**
 * Single reply attached to an annotation (`annotation_replies` row).
 */
export interface AnnotationReplyDto {
  id: string;
  annotationId: string;
  author: string;
  body: string;
  createdAt: string;
}

/**
 * Full annotation record returned by `/api/annotations` endpoints.
 */
export interface AnnotationDto {
  id: string;
  toolType: AnnotationToolType;
  kind: AnnotationKind | null;
  status: AnnotationStatus;
  body: string;
  geometry: AnnotationGeometry;
  bbox: AnnotationBbox;
  underneath: AnnotationUnderneath;
  camera: AnnotationCamera;
  layers: AnnotationLayers;
  build: AnnotationBuildInfo;
  client: AnnotationClientInfo;
  snapshotUrl: string | null;
  replies: AnnotationReplyDto[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Envelope returned by `GET /api/annotations`.
 */
export interface AnnotationsListResponse {
  annotations: AnnotationDto[];
}

/**
 * Status filter accepted by `GET /api/annotations`.
 */
export type AnnotationStatusFilter = AnnotationStatus | "all";

/**
 * Optional query filters for {@link listAnnotations}.
 */
export interface ListAnnotationsFilters {
  status?: AnnotationStatusFilter;
  kind?: AnnotationKind;
  mapId?: number;
}

/**
 * Partial fields accepted by `PATCH /api/annotations/:id`.
 */
export interface UpdateAnnotationInput {
  body?: string;
  kind?: AnnotationKind | null;
  status?: AnnotationStatus;
  geometry?: AnnotationGeometry;
  bbox?: AnnotationBbox;
}

const BASE_PATH = "/api/annotations";

function buildAnnotationUrl(id: string, suffix = ""): string {
  return `${BASE_PATH}/${encodeURIComponent(id)}${suffix}`;
}

async function requestJson<T>(url: string, init: RequestInit, operation: string): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    log.error("annotation API request failed", { operation, url, status: response.status });
    throw new ApiError(response.status);
  }
  return (await response.json()) as T;
}

/**
 * Fetch annotations matching optional status, kind, and map filters, ordered newest-first.
 *
 * @param filters - Optional query parameters (`status`, `kind`, `mapId`).
 * @param signal - Optional abort signal to cancel the request.
 * @returns Array of matching annotation DTOs.
 * @throws ApiError when the API responds with a non-2xx HTTP status.
 */
export async function listAnnotations(
  filters?: ListAnnotationsFilters,
  signal?: AbortSignal,
): Promise<AnnotationDto[]> {
  const params = new URLSearchParams();
  if (filters?.status !== undefined) {
    params.set("status", filters.status);
  }
  if (filters?.kind !== undefined) {
    params.set("kind", filters.kind);
  }
  if (filters?.mapId !== undefined) {
    params.set("mapId", String(filters.mapId));
  }
  const query = params.toString();
  const url = query.length > 0 ? `${BASE_PATH}?${query}` : BASE_PATH;

  const data = await requestJson<AnnotationsListResponse>(
    url,
    {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: signal ?? null,
    },
    "listAnnotations",
  );
  return data.annotations;
}

/**
 * Fetch a single annotation by ID.
 *
 * @param id - Annotation identifier.
 * @param signal - Optional abort signal to cancel the request.
 * @returns The matching annotation DTO.
 * @throws ApiError when the annotation is not found (`404`) or the API returns another non-2xx status.
 */
export async function getAnnotation(id: string, signal?: AbortSignal): Promise<AnnotationDto> {
  return requestJson<AnnotationDto>(
    buildAnnotationUrl(id),
    {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: signal ?? null,
    },
    "getAnnotation",
  );
}

/**
 * Create a new annotation, sending multipart `FormData` when a PNG snapshot blob is provided or JSON otherwise.
 *
 * @param payload - Annotation geometry, body, kind, and captured context.
 * @param snapshotBlob - Optional PNG snapshot blob composited from the map viewport.
 * @param signal - Optional abort signal to cancel the request.
 * @returns The newly created annotation DTO.
 * @throws ApiError when validation fails (`400`) or the API responds with a non-2xx status.
 */
export async function createAnnotation(
  payload: CreateAnnotationPayload,
  snapshotBlob?: Blob | null,
  signal?: AbortSignal,
): Promise<AnnotationDto> {
  if (snapshotBlob) {
    const formData = new FormData();
    formData.append("data", JSON.stringify(payload));
    formData.append("snapshot", snapshotBlob, "snapshot.png");
    return requestJson<AnnotationDto>(
      BASE_PATH,
      {
        method: "POST",
        headers: { Accept: "application/json" },
        body: formData,
        signal: signal ?? null,
      },
      "createAnnotation",
    );
  }

  return requestJson<AnnotationDto>(
    BASE_PATH,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal: signal ?? null,
    },
    "createAnnotation",
  );
}

/**
 * Update an existing annotation's editable fields (`body`, `kind`, `status`, `geometry`, `bbox`).
 *
 * @param id - Annotation identifier.
 * @param patch - Subset of fields to update.
 * @param signal - Optional abort signal to cancel the request.
 * @returns The updated annotation DTO.
 * @throws ApiError when the annotation is missing (`404`), validation fails (`400`), or another non-2xx occurs.
 */
export async function updateAnnotation(
  id: string,
  patch: UpdateAnnotationInput,
  signal?: AbortSignal,
): Promise<AnnotationDto> {
  return requestJson<AnnotationDto>(
    buildAnnotationUrl(id),
    {
      method: "PATCH",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(patch),
      signal: signal ?? null,
    },
    "updateAnnotation",
  );
}

/**
 * Update an annotation's status (`"open"` or `"resolved"`).
 *
 * @param id - Annotation identifier.
 * @param status - Target status.
 * @param signal - Optional abort signal to cancel the request.
 * @returns The updated annotation DTO.
 * @throws ApiError when the annotation is missing (`404`) or the API returns a non-2xx status.
 */
export async function updateAnnotationStatus(
  id: string,
  status: AnnotationStatus,
  signal?: AbortSignal,
): Promise<AnnotationDto> {
  return requestJson<AnnotationDto>(
    buildAnnotationUrl(id, "/status"),
    {
      method: "PATCH",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status }),
      signal: signal ?? null,
    },
    "updateAnnotationStatus",
  );
}

/**
 * Append a reply to an existing annotation.
 *
 * @param id - Parent annotation identifier.
 * @param author - Display author name (e.g. `"owner"` or `"agent"`).
 * @param body - Reply text content.
 * @param signal - Optional abort signal to cancel the request.
 * @returns The newly created reply DTO.
 * @throws ApiError when the annotation is missing (`404`), validation fails (`400`), or another non-2xx occurs.
 */
export async function addAnnotationReply(
  id: string,
  author: string,
  body: string,
  signal?: AbortSignal,
): Promise<AnnotationReplyDto> {
  return requestJson<AnnotationReplyDto>(
    buildAnnotationUrl(id, "/replies"),
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ author, body }),
      signal: signal ?? null,
    },
    "addAnnotationReply",
  );
}

/**
 * Delete an annotation (and its replies and snapshot) by ID.
 *
 * @param id - Annotation identifier.
 * @param signal - Optional abort signal to cancel the request.
 * @throws ApiError when the annotation is missing (`404`) or the API returns another non-2xx status.
 */
export async function deleteAnnotation(id: string, signal?: AbortSignal): Promise<void> {
  const url = buildAnnotationUrl(id);
  const response = await fetch(url, {
    method: "DELETE",
    signal: signal ?? null,
  });
  if (!response.ok) {
    log.error("annotation API request failed", { operation: "deleteAnnotation", url, status: response.status });
    throw new ApiError(response.status);
  }
}
