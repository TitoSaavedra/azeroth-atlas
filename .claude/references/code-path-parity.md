# Code Path Parity: full matrix

Passive reference, reached from root `AGENTS.md` "Code Path Parity". It holds the full cross-subproject parity rows; root keeps one summary bullet per group naming its files. Read the full row here before touching any file named in root's Code Path Parity section.

Each row states:

- **Files**: every copy or twin, by repo-relative path. No "and similar": a file not listed is not checked.
- **What duplicates**: the logic that is shared and the shape the duplication has (byte-identical copy, matching halves of a contract, same literal across layers).
- **Check**: for byte-identical copies, the command that recomputes the hash of every copy and the expected value; a hash nobody can recompute is not a baseline. For copies that have already diverged, say so and name how to establish the good version before propagating anything.
- **What breaks silently**: the failure a missed update produces, so the reader knows what to look for.

Format and examples: `.claude/references/code-path-parity-format.md`.

---

<!-- Add parity rows below this line. The skill never edits below. -->

| Group | Files | What duplicates | Check | What breaks silently |
|---|---|---|---|---|
| Area table | `crates/navmesh/src/area.rs`, `crates/router/src/cost.rs` (navmesh and router sides; the engine side joins in its track) | Surface area ids 1 to 8, polygon flags `1 \| (1 << id)`, names and producer strings, hashed into the settings hash; router area costs from `navmesh::area::AREAS`, exclusions and `INCLUDE_IMPASSABLE` | `NavSettings::product(4).settings_hash()` before and after the change; `cargo test -p navmesh`; `cargo test -p router --test cost` | A changed id, flag or producer changes the settings hash, so every baked `.wnav` is judged stale, or a query reads the wrong area |
| Curated JSON Schema and `routedata::curated` | `docs/schemas/transports.v1.schema.json`, `crates/routedata/src/curated.rs`, `crates/routedata/tests/fixtures/transports.example.json` | The field table: required fields, enums, numeric bounds, string lengths, patterns and array sizes, in the schema and in `FIELD_RULES` | `cargo test -p routedata curated_schema_parity` | An editor validating with the schema accepts a file the stage rejects, or the reverse |
| `WWLK` encoder and reader with the shared fixture | `crates/bakers/src/walk/mod.rs` (writer), `crates/bakers/src/walk/golden.rs` (input of the fixture), `crates/bakers/tests/fixtures/wwlk/synthetic-v1.wwlk`, `crates/bakers/tests/fixtures/wwlk/synthetic-v1.json` (the engine reader and the bench patch join in `route-live-check-docs`) | The `WWLK` v1 layout: the 64-byte header (the `mapId`, `ax`, `ay`, `wx`, `wy` offsets the bench patches), the run-length raster, the surface vertex, index, area, source, link and source-row sections, and the JSON decoded form the engine reader asserts against | `cargo test -p bakers walk` (the golden bytes equal the committed `.wwlk`, the generated JSON equals the committed `.json`); after a change of the format on purpose, `cargo test -p cli write_wwlk_fixture -- --ignored` twice, then `git status` shows only the intended fixture change | The engine reads a layout the encoder no longer writes: overlay classes or surface heights are wrong with no error, or every overlay file is refused |
| C5 schema | `crates/router/src/api.rs`, `packages/api-client/src/dto.ts`, `api/src/services/route-validation.ts`, `api/test/fixtures/route/*.json`, `docs/route-api.md` | The request, response, error and health shapes and the fixed error texts | `cargo test -p router --test api`, `pnpm -C api exec vitest run test/route-fixtures.test.ts`, `pnpm -C packages/api-client exec vitest run test/route.test.ts` | A field renamed on one side parses as `null` or is dropped, and the web draws an empty route |
| Route snapshot writer and reader | `crates/routedata/src/snapshot.rs` (writer and parser), `crates/routedata/tests/fixtures/snapshot.example.json`, `importer/src/wowmap_import/route_data_db.py`, `crates/routerd/src/watch.rs` (the router's read path) | The canonical snapshot JSON format and transport generation fields read by Postgres import and `routerd` | `cargo test -p routedata`, `uv run --project importer pytest importer/tests/test_route_data_db.py`, `cargo test -p routerd watch` | Postgres and the router hold different transports for one generation |
| Innkeeper conversion | `importer/src/wowmap_import/route_data_db.py` (`lng_lat_to_client_xy`), `importer/src/wowmap_import/coords.py` (`wow_to_lng_lat`) | Forward and inverse conversion between WoW client `(x, y)` yards and map `(lng, lat)` | Forward-and-back pytest within 0.001 yd in `importer/tests/test_route_data_db.py` | Hearthstone binds land on the wrong spot |
| `routerd` and `cli` telemetry twins | `crates/routerd/src/telemetry.rs`, `crates/cli/src/telemetry.rs` | JSON log keys (`ts`, `level`, `event`, `trace_id`, `span_id`), key order, and W3C trace and span ids | The key-order tests of both `crates/routerd/src/telemetry.rs` and `crates/cli/src/telemetry.rs` | `tools/log-viewer` and the API logs stop joining router lines on `trace_id` |
