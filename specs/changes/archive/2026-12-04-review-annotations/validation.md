# Validation: review-annotations

## Acceptance checks
- [ ] `db/migrations/003_annotations.sql` applies cleanly on startup, enables PostGIS (`postgis` extension), creates `annotations` (with `geometry(Geometry, 4326)` + `GIST` index) and `annotation_replies` (`ON DELETE CASCADE`).
- [ ] `POST /api/annotations` works with both `multipart/form-data` (JSON `data` + PNG `snapshot`) and `application/json` (without snapshot), persisting the PNG under `ANNOTATIONS_DIR` (`wowmap-annotations` volume) and returning `201` with full `AnnotationDto`.
- [ ] `GET /api/annotations/:id/snapshot.png` returns HTTP `200` (`Content-Type: image/png`) showing the map viewport with the drawn annotation overlay composited on top.
- [ ] Filtering `GET /api/annotations` by `status=open|resolved|all`, `kind`, and `mapId` returns matching items with nested `replies`.
- [ ] `PATCH /api/annotations/:id`, `PATCH /api/annotations/:id/status`, `POST /api/annotations/:id/replies`, and `DELETE /api/annotations/:id` (removing both DB row and PNG file) behave as specified with structured pino logs and OpenTelemetry trace context.
- [ ] In the web UI (`http://127.0.0.1:3100`), enabling the **Grid** toggle (`gridVisible = true`) automatically loads annotations and shows the annotation toolbar and overlay; disabling the **Grid** toggle (`gridVisible = false`) cancels any active drawing/draft, closes any open drawer, and hides the toolbar and overlay.
- [ ] Inside grid mode, all four tools (`pin`, `rect`, `polygon`, `arrow`) draw cleanly on the map, save automatic context (`geometry`, `bbox`, `underneath` maps/ADTs/chunks when `<= 1 ADT`/z8 tiles, `camera`, `layers`, `build`, `client`), and render distinctly on the overlay.
- [ ] Clicking an existing annotation opens its drawer/popover where the owner can view the snapshot, edit text/kind, add a reply, resolve/reopen, or delete.
- [ ] Inside grid mode, the visibility toggle hides/shows saved annotations on the map, and the `open` / `resolved` / `all` filter updates the visible set cleanly.
- [ ] Every UI string works in both `es` and `en` with full key parity.
- [ ] `mise run annotations` prints open annotations clearly from the local API.
- [ ] `AGENTS.md` documents the rule to check `mise run annotations` before map work and reply/resolve fixed items.
- [ ] `mise run test`, `mise run check`, and `mise run check-specs` pass with 0 errors and 0 warnings.

## How to verify
1. **Static & unit checks:**
   - Run `mise run test`
   - Run `mise run check`
   - Run `mise run check-specs`
2. **Docker stack & API (`curl`):**
   - Run `mise run up`
   - Verify `curl -s http://127.0.0.1:3102/api/annotations?status=open` returns `{"annotations":[]}` (or existing open items).
   - Create, read, reply, resolve, and delete a test annotation via `curl`, verifying `snapshot.png` returns `200 image/png` and `404` after delete.
3. **Browser UI (`http://127.0.0.1:3100`):**
   - Draw one `pin` (verify `underneath.chunks` is populated), one `rect`, one `polygon`, and one `arrow` (verify large box leaves `chunks: []` and populates `adts` and `z8Tiles`).
   - Open each annotation's popover/drawer, confirm the composited PNG snapshot shows both terrain/water and the drawn shape, edit, reply, toggle visibility, switch `open` / `resolved` / `all`, and switch `es`/`en`.
4. **Agent CLI loop:**
   - Run `mise run annotations` and confirm the open annotations, coordinates/ADTs/chunks/tiles, and snapshot URLs print cleanly.

## Non-regression
- [ ] Existing map rendering (Kalimdor, Zephras Isle, Eastern Kingdoms, animated water/liquids, Maelstrom, continent picker, and coordinate grid toggle) works identically when annotations are hidden or absent.
- [ ] `GET /api/health` and `GET /api/maps` continue returning the exact existing payloads.
- [ ] `web/src/map/world-map.ts` remains the single MapLibre integration boundary, with no MapLibre imports leaked into Svelte components or pure geometry modules.
