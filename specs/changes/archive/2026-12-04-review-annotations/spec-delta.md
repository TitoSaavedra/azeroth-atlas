# Spec delta: review-annotations

## Capability: review-annotations (new)

### Added requirements
- **Database schema (`db/migrations/003_annotations.sql`):**
  - Ensures PostGIS is enabled (`CREATE EXTENSION IF NOT EXISTS postgis;`).
  - Creates `annotations`:
    - `id` (`bigserial PRIMARY KEY` or `uuid`/`bigint` serialized cleanly as string/number ID in DTOs — `bigserial PRIMARY KEY`);
    - `tool_type text NOT NULL CHECK (tool_type IN ('pin', 'rect', 'polygon', 'arrow'))`;
    - `kind text CHECK (kind IS NULL OR kind IN ('bug', 'visual', 'idea', 'question'))`;
    - `status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved'))`;
    - `body text NOT NULL`;
    - `geom geometry(Geometry, 4326) NOT NULL` with a `GIST` index (`annotations_geom_gix`);
    - `geometry_world jsonb NOT NULL` storing world-grid coordinates and bbox;
    - `context jsonb NOT NULL` storing `underneath`, `camera`, `layers`, `build`, and `client`;
    - `snapshot_filename text` (nullable when created without a snapshot);
    - `created_at timestamptz NOT NULL DEFAULT now()`;
    - `updated_at timestamptz NOT NULL DEFAULT now()`.
  - Creates `annotation_replies`:
    - `id bigserial PRIMARY KEY`;
    - `annotation_id bigint NOT NULL REFERENCES annotations(id) ON DELETE CASCADE`;
    - `author text NOT NULL`;
    - `body text NOT NULL`;
    - `created_at timestamptz NOT NULL DEFAULT now()`.
- **Snapshot storage (`docker-compose.yml`):**
  - A named Docker volume `wowmap-annotations` is mounted into `api` at `ANNOTATIONS_DIR` (default `/var/lib/wowmap/annotations`).
  - Snapshots are stored on disk under `ANNOTATIONS_DIR` as `<id>.png` and never committed to git.
  - Deleting an annotation removes both the DB row (and cascading replies) and its PNG file on disk (missing file on disk is logged at `warn` and does not block deletion).
- **HTTP API (`/api/annotations`):**
  - `GET /api/annotations`: optional query parameters `status` (`open` | `resolved` | `all`, default `open`), `kind` (`bug` | `visual` | `idea` | `question`), and `mapId` (integer map ID matched against `context.underneath.maps[*].id`). Returns `{ annotations: AnnotationDto[] }` ordered newest-first (`created_at DESC, id DESC`), each with its `replies` array.
  - `GET /api/annotations/:id`: returns `AnnotationDto` (`404` when missing, `400` on invalid ID).
  - `GET /api/annotations/:id/snapshot.png`: streams the stored PNG with `Content-Type: image/png` and `Cache-Control: private, max-age=0, must-revalidate` (`404` when annotation or snapshot does not exist).
  - `POST /api/annotations`: accepts either `multipart/form-data` (part `data` as JSON string + optional part `snapshot` as PNG bytes, max 10 MiB, PNG magic-bytes validated) or `application/json`. Validates payload with explicit `400` errors, writes DB row (converting GeoJSON lng/lat geometry via `ST_SetSRID(ST_GeomFromGeoJSON(...), 4326)`), persists snapshot if provided, updates `snapshot_filename`, and returns `201` with `AnnotationDto`.
  - `PATCH /api/annotations/:id`: updates any subset of `body`, `kind`, `status`, `geometry` (GeoJSON + `geometryWorld`), updating `updated_at`. Returns `200` with updated `AnnotationDto`.
  - `PATCH /api/annotations/:id/status`: accepts `{ status: "open" | "resolved" }`, updates `status` and `updated_at`, and returns `200` with `AnnotationDto`.
  - `POST /api/annotations/:id/replies`: accepts `{ author: string, body: string }`, inserts into `annotation_replies`, touches parent `updated_at`, and returns `201` with `AnnotationReplyDto`.
  - `DELETE /api/annotations/:id`: deletes the annotation (cascading replies) and removes its snapshot file if present; returns `204` (`404` when missing).
  - Every handler propagates OpenTelemetry `traceparent`, logs structured pino JSON with duration and error context, and has full TSDoc.
- **Explicit JSON schema (`AnnotationDto` & `AnnotationReplyDto`):**

```json
{
  "id": "42",
  "toolType": "rect",
  "kind": "visual",
  "status": "open",
  "body": "Coastline foam looks clipped along the bay edge.",
  "geometry": {
    "lngLat": {
      "type": "Polygon",
      "coordinates": [
        [
          [26.25, 31.12],
          [27.5, 31.12],
          [27.5, 30.25],
          [26.25, 30.25],
          [26.25, 31.12]
        ]
      ]
    },
    "world": {
      "type": "Polygon",
      "coordinates": [
        [
          [73.33, 52.94],
          [73.78, 52.94],
          [73.78, 53.25],
          [73.33, 53.25],
          [73.33, 52.94]
        ]
      ]
    }
  },
  "bbox": {
    "lngLat": [26.25, 30.25, 27.5, 31.12],
    "world": [73.33, 52.94, 73.78, 53.25]
  },
  "underneath": {
    "maps": [
      {
        "id": 0,
        "internalName": "azeroth",
        "adts": ["32_48", "33_48"]
      }
    ],
    "chunks": [
      {
        "mapId": 0,
        "adt": "32_48",
        "cx": 5,
        "cy": 14
      }
    ],
    "z8Tiles": ["8/146/105", "8/147/105", "8/146/106", "8/147/106"]
  },
  "camera": {
    "center": [26.875, 30.685],
    "zoom": 6.4,
    "bearing": 0,
    "pitch": 0,
    "mode": "2d"
  },
  "layers": {
    "waterAnimation": true,
    "gridOverlay": true,
    "language": "en"
  },
  "build": {
    "gitCommit": "abc1234",
    "gitBranch": "main",
    "worldImportedAtMs": 1764840000000,
    "maps": [
      {
        "id": 0,
        "internalName": "azeroth",
        "build": "1.15.7.60000",
        "importedAtMs": 1764840000000
      }
    ]
  },
  "client": {
    "userAgent": "Mozilla/5.0 ...",
    "viewport": {
      "width": 1440,
      "height": 900
    },
    "devicePixelRatio": 1
  },
  "snapshotUrl": "/api/annotations/42/snapshot.png",
  "replies": [
    {
      "id": "7",
      "annotationId": "42",
      "author": "agent",
      "body": "done in abc1234",
      "createdAt": "2026-12-04T12:30:00.000Z"
    }
  ],
  "createdAt": "2026-12-04T12:25:00.000Z",
  "updatedAt": "2026-12-04T12:30:00.000Z"
}
```

  - Field notes:
    - `toolType`: `"pin"` (`Point`), `"rect"` (`Polygon`), `"polygon"` (`Polygon`), or `"arrow"` (`LineString` ordered `[tail, head]`).
    - `kind`: `"bug" | "visual" | "idea" | "question" | null`.
    - `status`: `"open" | "resolved"`.
    - `geometry.lngLat`: GeoJSON `Point` / `LineString` / `Polygon` in `[lng, lat]` degrees (matching the MapLibre flat world plane so it stays compatible with Phase 1b 3D terrain pinning).
    - `geometry.world`: matching coordinates in `[worldX, worldY]` ADT grid units (`0..sizeAdt`).
    - `bbox.lngLat`: `[minLng, minLat, maxLng, maxLat]`; `bbox.world`: `[minWorldX, minWorldY, maxWorldX, maxWorldY]`.
    - `underneath.maps`: every map whose `worldX`/`worldY` + `adtMinX..adtMaxX`/`adtMinY..adtMaxY` footprint intersects `bbox.world`, each listing the intersected continent-local ADT keys `"${adtX}_${adtY}"`.
    - `underneath.chunks`: populated when the selection is small (`toolType === "pin"` or `bbox.world` spans `<= 1` ADT in both width and height), listing chunk `(cx, cy)` (`0..15`) inside each intersected ADT; empty `[]` for larger boxes/polygons/arrows.
    - `underneath.z8Tiles`: deduplicated list of `"8/${tx}/${ty}"` world pyramid tiles covering `bbox.world`.
    - `camera`: `{ center: [lng, lat], zoom, bearing, pitch, mode: "2d" | "3d" }`.
    - `layers`: `{ waterAnimation: boolean, gridOverlay: boolean, language: "es" | "en" }`.
    - `build`: `{ gitCommit: string, gitBranch: string, worldImportedAtMs: number | null, maps: Array<{ id: number, internalName: string, build: string, importedAtMs: number }> }` for the maps shown/available from `/api/maps`.
    - `client`: `{ userAgent: string, viewport: { width: number, height: number }, devicePixelRatio: number }`.
    - `snapshotUrl`: `"/api/annotations/<id>/snapshot.png"` when `snapshot_filename` is set, otherwise `null`.
- **CLI & Agent workflow:**
  - `mise run annotations` queries `GET http://127.0.0.1:3102/api/annotations?status=open` (configurable via `API_URL`) and prints a compact, human/agent-readable summary (ID, kind, tool, body, map/ADTs/chunks/z8 tiles, snapshot URL, and replies) or a clear message when none are open or the API is unreachable.
  - `AGENTS.md` documents the rule: before working on the map, agents inspect open annotations via `mise run annotations` and reply + resolve (`POST /replies` + `PATCH /status`) for those fixed.

### Added scenarios
- **Given** the map viewer is open, **when** the owner picks `pin`, `rect`, `polygon`, or `arrow`, draws on the map, enters a body (and optional kind), and saves, **then** the client captures world + lng/lat geometry, bboxes, underneath maps/ADTs/chunks (when small)/z8 tiles, camera, layers/settings, build metadata, client viewport/UA, and a composited viewport PNG snapshot, and posts them to `POST /api/annotations`.
- **Given** an annotation has been saved with a PNG snapshot, **when** an agent or browser fetches `GET /api/annotations/:id/snapshot.png`, **then** the API returns HTTP `200` with `Content-Type: image/png` showing the map viewport with the annotation shape composited on top.
- **Given** annotations exist with `open` and `resolved` statuses, **when** the owner switches the filter (`open` / `resolved` / `all`) or toggles annotation visibility, **then** the map overlay updates accordingly without mutating stored annotations.
- **Given** an existing annotation on the map, **when** the owner clicks it, **then** a drawer/popover displays its body, kind, status, metadata, snapshot preview, and replies, and allows editing, posting a reply, resolving/reopening, or deleting.
- **Given** open annotations exist in Postgres, **when** an agent runs `mise run annotations`, **then** open annotations are printed with their IDs, text, map/ADT/chunk/tile context, and snapshot URL, and the agent can append `"done in <commit>"` via `POST /api/annotations/:id/replies` and mark it resolved via `PATCH /api/annotations/:id/status`.

## Capability: map-viewer (modified)

### Added / changed requirements
- **Grid-linked activation & annotation toolbar (`web/`):**
  - Review annotations and the drawing toolbar activate automatically whenever the user turns on the coordinate grid (`gridVisible = true`). When `gridVisible` becomes `false`, any active drawing tool or unsaved draft is cancelled, any open annotation drawer closes, and the annotation toolbar and overlay are hidden so the map stays clean.
  - Inside grid mode (`gridVisible = true`), a compact dark/gold floating toolbar provides localized (`es`/`en`) controls for drawing (`pin`, `rect`, `polygon`, `arrow`), cancel active drawing (`Esc` or button), a visibility toggle (to temporarily hide/show saved annotations while keeping the grid open), and a status filter (`open` / `resolved` / `all`) with count badge.
  - MapLibre remains encapsulated in `web/src/map/`; annotation geometry, context calculation (`geometry`, `bbox`, `underneath` maps/ADTs/chunks/z8 tiles), and the pure 2D `<canvas>` overlay (`web/src/map/annotation-overlay.ts`) live in unit-tested modules under `web/src/map/` without MapLibre imports.
  - Clicking an annotation opens a detail drawer/popover with edit, reply, resolve/reopen, and delete actions.
  - Snapshot capture composites the WebGL canvas, visible grid overlay, and annotation overlay into a single PNG blob on save (`once("render")` + `triggerRepaint()` inside MapLibre's render loop so WebGL content is never blank).
- **Build metadata (`web/`):**
  - `gitCommit` and `gitBranch` are injected at build time via Vite `define` / Docker build arguments (falling back to `"unknown"` when built outside git).
- **i18n (`es` / `en`):**
  - All toolbar labels, tool names, kinds, statuses, form prompts, drawer actions, empty/error states, and tooltips are added to both `es` and `en` catalogs with matching keys verified by the existing i18n parity test.
