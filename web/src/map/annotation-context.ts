import type { MapDto } from "../api/types";
import {
  resolveUnderneath,
  type AnnotationBbox,
  type AnnotationGeometry,
  type AnnotationKind,
  type AnnotationToolType,
  type AnnotationUnderneath,
  type Bbox2D,
  type PlacedNamedMap,
} from "./annotation-geometry";
import { toPlacedMap, type LngLat } from "./world-geometry";

/**
 * Camera projection mode captured in annotation context (`"3d"` is reserved for Phase 1b terrain pinning).
 */
export type AnnotationCameraMode = "2d" | "3d";

/**
 * UI language captured in annotation context.
 */
export type AnnotationLanguage = "es" | "en";

/**
 * Camera state at the moment an annotation is created.
 */
export interface AnnotationCamera {
  center: LngLat;
  zoom: number;
  bearing: number;
  pitch: number;
  mode: AnnotationCameraMode;
}

/**
 * Visible map layers and user preferences at the moment an annotation is created.
 */
export interface AnnotationLayers {
  waterAnimation: boolean;
  gridOverlay: boolean;
  buildings?: boolean;
  language: AnnotationLanguage;
}

/**
 * Per-map import metadata included in {@link AnnotationBuildInfo}.
 */
export interface AnnotationBuildMapInfo {
  id: number;
  internalName: string;
  build: string;
  importedAtMs: number;
}

/**
 * Web build and imported dataset provenance metadata.
 */
export interface AnnotationBuildInfo {
  gitCommit: string;
  gitBranch: string;
  worldImportedAtMs: number | null;
  maps: AnnotationBuildMapInfo[];
}

/**
 * Browser viewport dimensions in CSS pixels.
 */
export interface AnnotationViewport {
  width: number;
  height: number;
}

/**
 * Browser/environment metadata captured alongside an annotation.
 */
export interface AnnotationClientInfo {
  userAgent: string;
  viewport: AnnotationViewport;
  devicePixelRatio: number;
}

/**
 * Git commit and branch strings injected at build time.
 */
export interface BuildGitInfo {
  gitCommit: string;
  gitBranch: string;
}

/**
 * Full contextual metadata attached to an annotation (`underneath`, `camera`, `layers`, `build`, `client`).
 */
export interface AnnotationContext {
  underneath: AnnotationUnderneath;
  camera: AnnotationCamera;
  layers: AnnotationLayers;
  build: AnnotationBuildInfo;
  client: AnnotationClientInfo;
}

/**
 * Request payload sent to `POST /api/annotations`.
 */
export interface CreateAnnotationPayload {
  toolType: AnnotationToolType;
  kind: AnnotationKind | null;
  body: string;
  geometry: AnnotationGeometry;
  bbox: AnnotationBbox;
  underneath: AnnotationUnderneath;
  camera: AnnotationCamera;
  layers: AnnotationLayers;
  build: AnnotationBuildInfo;
  client: AnnotationClientInfo;
}

/**
 * Inputs needed to assemble an {@link AnnotationContext} from the current map view and environment.
 */
export interface BuildAnnotationContextInput {
  toolType: AnnotationToolType;
  bboxWorld: Bbox2D;
  sizeAdt: number;
  worldImportedAtMs: number | null;
  maps: readonly MapDto[];
  camera: AnnotationCamera;
  layers: AnnotationLayers;
  client?: AnnotationClientInfo;
  git?: BuildGitInfo;
}

function parseTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function readBrowserClientInfo(): AnnotationClientInfo {
  const nav = typeof globalThis.navigator !== "undefined" ? globalThis.navigator : undefined;
  const win = typeof globalThis.window !== "undefined" ? globalThis.window : undefined;

  return {
    userAgent: nav?.userAgent ?? "",
    viewport: {
      width: typeof win?.innerWidth === "number" && Number.isFinite(win.innerWidth) ? win.innerWidth : 0,
      height: typeof win?.innerHeight === "number" && Number.isFinite(win.innerHeight) ? win.innerHeight : 0,
    },
    devicePixelRatio:
      typeof win?.devicePixelRatio === "number" && Number.isFinite(win.devicePixelRatio) && win.devicePixelRatio > 0
        ? win.devicePixelRatio
        : 1,
  };
}

/**
 * Read build-time git commit and branch injected by Vite `define`, safely falling back to `"unknown"` when
 * running outside Vite (such as raw Node test runners).
 *
 * @returns The git commit short SHA and branch name.
 */
export function getBuildGitInfo(): BuildGitInfo {
  const gitCommit =
    typeof __APP_GIT_COMMIT__ === "string" && __APP_GIT_COMMIT__.trim().length > 0
      ? __APP_GIT_COMMIT__.trim()
      : "unknown";
  const gitBranch =
    typeof __APP_GIT_BRANCH__ === "string" && __APP_GIT_BRANCH__.trim().length > 0
      ? __APP_GIT_BRANCH__.trim()
      : "unknown";
  return { gitCommit, gitBranch };
}

/**
 * Assemble the complete {@link AnnotationContext} (`underneath`, `camera`, `layers`, `build`, `client`) for an
 * annotation without any MapLibre dependency.
 *
 * @param input - World geometry bounds, map list, camera state, layer settings, and optional client/git overrides.
 * @returns Structured context matching the `review-annotations` JSON schema.
 * @throws Error when `input.sizeAdt` is non-positive/non-finite or `input.bboxWorld` has non-finite coordinates.
 */
export function buildAnnotationContext(input: BuildAnnotationContextInput): AnnotationContext {
  const placedMaps: PlacedNamedMap[] = [];
  const buildMaps: AnnotationBuildMapInfo[] = [];

  for (const map of input.maps) {
    buildMaps.push({
      id: map.id,
      internalName: map.internalName,
      build: map.build,
      importedAtMs: parseTimestampMs(map.importedAt),
    });

    const placed = toPlacedMap(map);
    if (placed) {
      placedMaps.push({ ...placed, internalName: map.internalName });
    }
  }

  const underneath = resolveUnderneath(input.toolType, input.bboxWorld, input.sizeAdt, placedMaps);
  const git = input.git ?? getBuildGitInfo();
  const client = input.client ?? readBrowserClientInfo();

  return {
    underneath,
    camera: {
      center: [input.camera.center[0], input.camera.center[1]],
      zoom: input.camera.zoom,
      bearing: input.camera.bearing,
      pitch: input.camera.pitch,
      mode: input.camera.mode,
    },
    layers: {
      waterAnimation: input.layers.waterAnimation,
      gridOverlay: input.layers.gridOverlay,
      ...(input.layers.buildings !== undefined ? { buildings: input.layers.buildings } : {}),
      language: input.layers.language,
    },
    build: {
      gitCommit: git.gitCommit,
      gitBranch: git.gitBranch,
      worldImportedAtMs: input.worldImportedAtMs,
      maps: buildMaps,
    },
    client: {
      userAgent: client.userAgent,
      viewport: {
        width: client.viewport.width,
        height: client.viewport.height,
      },
      devicePixelRatio: client.devicePixelRatio,
    },
  };
}
