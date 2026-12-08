# Tasks: map-points-and-npcs

## Milestone 1 — Database schema
- [x] Add `db/migrations/004_map_points_and_npcs.sql` with `npcs` and `map_points` tables and indexes.
- [ ] Verify migration runs cleanly on `mise run up` / `api` migrate tests.

## Milestone 2 — Importer & OpenMap icons
- [x] Implement QuestieDB Forever decoder + OpenMap icon mapping in `importer/src/wowmap_import/npcs.py`.
- [x] Add `wowmap-import npcs` CLI command and unit tests (`importer/tests/test_npcs.py`).
- [ ] Extract OpenMap icon PNGs locally (outside git) and import `services` + `flights` points into Postgres.

## Milestone 3 — API layer endpoint
- [ ] Add `GET /api/layers/:layer?map=:mapId` service, repository and route with Zod validation and OpenTelemetry logging.
- [ ] Add API unit/integration tests (`api/test/layers.service.test.ts`).

## Milestone 4 — Decoupled Web PointsLayer & filters
- [ ] Implement `web/src/map/points-layer.ts` (generic GeoJSON clustering + OpenMap sprite loader + hover tooltip).
- [ ] Wire `PointsLayer` into `WorldMap.svelte` with es/en i18n filter toggles.
- [ ] Add unit tests (`web/test/points-layer.test.ts`).

## Milestone 5 — Verification & Archive
- [ ] Run `mise run test`, `mise run check` and Playwright E2E for pins rendering and filtering.
- [ ] Human visual validation against `validation.md` and archive change.
