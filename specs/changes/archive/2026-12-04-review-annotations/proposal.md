# Change: review-annotations

## Why
Give the owner a visual review loop directly on the map so they can mark bugs, visual defects, ideas, or questions without typing coordinates, and give coding agents self-contained JSON + PNG snapshots via HTTP and `mise run annotations` so they can act without follow-up questions.

## What changes
- **Database (`db/migrations/003_annotations.sql`):**
  - Enable PostGIS (`CREATE EXTENSION IF NOT EXISTS postgis;`) idempotently.
  - Create `annotations` table with a real `geometry(Geometry, 4326)` column + GiST spatial index, `tool_type` (`pin` | `rect` | `polygon` | `arrow`), `body`, optional `kind` (`bug` | `visual` | `idea` | `question`), `status` (`open` | `resolved`, default `open`), `geometry_world` JSONB, `context` JSONB, `snapshot_filename`, `created_at`, and `updated_at`.
  - Create `annotation_replies` table (`id`, `annotation_id` FK `ON DELETE CASCADE`, `author`, `body`, `created_at`).
- **Storage (`docker-compose.yml`):**
  - Add local Docker volume `wowmap-annotations` mounted into `api` (e.g. `ANNOTATIONS_DIR=/var/lib/wowmap/annotations`) to persist PNG snapshots locally, never committed to git.
- **API (`api/`):**
  - Hono routes under `/api/annotations`:
    - `GET /api/annotations?status=open` (optional filters: `status=open|resolved|all`, `kind`, `mapId`);
    - `GET /api/annotations/:id`;
    - `GET /api/annotations/:id/snapshot.png`;
    - `POST /api/annotations` (accepts `multipart/form-data` with JSON `data` + optional PNG `snapshot`, or `application/json`);
    - `PATCH /api/annotations/:id` (edit `body`, `kind`, `status`, or geometry);
    - `PATCH /api/annotations/:id/status` (resolve/reopen shortcut for agents);
    - `POST /api/annotations/:id/replies` (append agent/human reply, e.g. `"done in <commit>"`);
    - `DELETE /api/annotations/:id` (deletes DB row + snapshot file).
  - Propagate OpenTelemetry tracing (`traceparent`), emit structured pino logs with operation duration and explicit error logging, and enforce complete TSDoc on every function, method, and class.
- **Web (`web/`):**
  - Grid-linked activation: review annotations, the drawing toolbar, and the canvas overlay automatically activate whenever the user enables the coordinate grid (`gridVisible = true`). When the grid is turned off (`gridVisible = false`), any active drawing tool or unsaved draft is cancelled, any open detail drawer closes, and the toolbar + overlay are hidden so the map stays clean.
  - Small i18n (`es`/`en`) drawing toolbar supporting four tools: `pin` (point), `rect` (rectangle), `polygon` (freehand or polygon outline), and `arrow` (directed line with arrowhead).
  - Clicking an existing annotation opens a drawer/popover to view its details and snapshot, edit `body`/`kind`, post replies, resolve/reopen, or delete.
  - Inside grid mode, visibility toggle to temporarily hide/show all annotations on the map and filter by `open` / `resolved` / `all`.
  - Automatic context capture on save:
    - geometry & bounding boxes in both world-grid coordinates and lng/lat;
    - underlying map(s) `id` and `internalName`, per-map ADT `x_y` list, chunk `(cx, cy)` coordinates when the selection is small (pin or bbox <= 1 ADT), and covered `z8` tiles `{z}/{x}/{y}`;
    - camera state (`center`, `zoom`, `bearing`, `pitch`, `mode: "2d" | "3d"`);
    - visible layers & settings (`waterAnimation`, `gridOverlay`, `language`);
    - build metadata (`gitCommit`, `gitBranch` injected at build time via Vite `define` / Docker build-args, plus `importedAtMs` and the import `build` of each shown map from `/api/maps`);
    - client metadata (`userAgent`, viewport width/height, `devicePixelRatio`);
    - viewport PNG snapshot with the annotation overlay composited on top.
  - Keep `map-viewer` architecture clean: MapLibre remains encapsulated in `web/src/map/`, with pure geometry/context helpers unit-tested independently.
  - Store geometries in lng/lat (WGS 84 / world plane) so annotations continue working pinned to terrain in the 3D prototype (Phase 1b).
- **Developer workflow (`mise.toml`, `AGENTS.md`):**
  - Add `mise run annotations` task printing open annotations from the local API.
  - Add a rule in `AGENTS.md`: before working on the map, read open annotations (`mise run annotations`) and reply/resolve those fixed.

## Affected capabilities
- `review-annotations` (new): annotation persistence, snapshot storage, API endpoints, drawing UI, automatic context capture, and `mise run annotations` agent loop.
- `map-viewer` (modified): annotation toolbar, map overlay integration, visibility toggle, status filter, and build metadata injection.

## Out of scope
- Multi-user authentication or user accounts.
- Exporting annotations back into WoW or addons.
- 3D terrain pinning implementation (deferred to Phase 1b, though the annotation schema and camera `mode: "2d" | "3d"` already support it).
