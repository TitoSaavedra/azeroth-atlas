# AGENTS.md (api)

Hono API on Node, listening on `127.0.0.1:3102`, backed by PostgreSQL with PostGIS. The root `AGENTS.md` rules apply
here too.

Specs: `specs/constitution/tech-stack.md` (live system rows) and `specs/capabilities/` for the endpoints.

## Commands (run from the repository root)
- `mise run check`: typecheck of the whole repository, including `api`.
- `mise run test`: vitest for `api` (and the other suites).
- `mise run up` and `mise run down`: start and stop the Docker stack (`db`, `api`, `logs`).
- `mise run logs:viewer`: import log viewer at `http://127.0.0.1:5175`.

## Hard constraints
- Schema changes are new migration files in `db/migrations/`. Never edit an applied migration.
- Tile files are never stored in the database; the API returns their paths or metadata only.
- Search (`GET /api/search`) uses the `es` or `en` text configuration, `pg_trgm` and `unaccent`.
- Every function, class and method has TSDoc with parameters, return value and errors.
- Every request and step logs its start, end and duration, with `traceparent` context.
- No secrets, tokens or personal data in logs or responses beyond what the route returns.
- Listen on loopback only; ports are not exposed beyond `127.0.0.1`.
