# AGENTS.md - api

<!-- AGENTIC-SETUP:AUTOGEN:overview START -->
**Purpose**: Hono HTTP API for maps, health, review annotations, and SQL migrations

- **Stack**: Node 26 / Hono / TypeScript / PostgreSQL (pg) / pino
- **Entry point**: `api/src/main.ts`
- **Cross-cutting rules**: see root `AGENTS.md`
<!-- AGENTIC-SETUP:AUTOGEN:overview END -->

## Commands

<!-- AGENTIC-SETUP:AUTOGEN:commands START -->
| Action | Command |
|---|---|
| Build | `pnpm --filter api build` |
| Type check | `pnpm --filter api typecheck` |
<!-- AGENTIC-SETUP:AUTOGEN:commands END -->

## Read before

| Task | Fragment |
|---|---|
| Adding or editing routes, services, env config, logging, or tracing | `cookbooks/routes-and-services.md` |
| Changing DB queries, PostGIS pool, SQL migrations, or snapshot storage | `cookbooks/database-and-migrations.md` |
| Writing or running Vitest tests, fakes, or baseline captures | `cookbooks/testing.md` |

## File map and pitfalls

- `api/src/main.ts` - composition root (`loadConfig`, `createLogger`, `createPool`, `migrateWithRetry`, `createApp`, graceful shutdown).
- `api/src/config/env.ts` - boot-time env validation (`DATABASE_URL`, `PORT`, `LOG_LEVEL`, `OTEL_SERVICE_NAME`, `ANNOTATIONS_DIR`).
- `api/src/http/` - Hono app (`app.ts`), `middleware/request-log.ts`, and `routes/*.route.ts` (no SQL in routes).
- `api/src/services/` - validation, domain errors, DTO mapping, and snapshot file I/O (`health.service.ts` is the only service using `pg.Pool` directly).
- `api/src/db/` - `pool.ts`, `migrate.ts` (runs `db/migrations/*.sql`), and `*.repository.ts` (parameterized SQL only).
- `api/src/logging/logger.ts` and `api/src/telemetry/tracing.ts` - Pino JSON logger with active OTel `trace_id`/`span_id`; `tracing.ts` must preload via `node --import`.
- Pitfalls: never log `DATABASE_URL`, headers, query strings, or bodies; cast `bigserial` IDs to `text`/`bigint` in SQL; normalize snapshot filenames with `path.basename`; never edit merged migrations; document every function, method, and class with TSDoc.

## Verification

<!-- AGENTIC-SETUP:AUTOGEN:test-mode START -->
Test runner: **Vitest**. Discipline: `.claude/references/test-rules.md`. Change-to-test map, fakes, and baseline capture: `cookbooks/testing.md`.

- Targeted tests: `pnpm --filter api test test/<file>.test.ts` (full suite: `pnpm --filter api test`)
- Before push: targeted tests -> `pnpm --filter api typecheck` -> `pnpm --filter api build` -> `/pl-review-working-tree`
<!-- AGENTIC-SETUP:AUTOGEN:test-mode END -->

## Lessons Learned

<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header START -->
Subproject-specific incidents. Format: see `.claude/references/lessons-learned-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:lessons-learned-header END -->

<!-- Add entries below this line. -->

## Code Path Parity

<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header START -->
Files inside this subproject that must stay in sync. Format: see `.claude/references/code-path-parity-format.md`.
<!-- AGENTIC-SETUP:AUTOGEN:code-path-parity-header END -->

<!-- Add parity rows below this line. -->

| Group | Files | What duplicates | Check | What breaks silently |
|---|---|---|---|---|
| Annotation enums and DB constraints | `db/migrations/003_annotations.sql`, `api/src/db/annotations.repository.ts`, `api/src/services/annotations.service.ts` | Allowed `tool_type`, `kind`, and `status` values in SQL `CHECK` constraints, TypeScript unions, and runtime `VALID_*` sets | Every value in SQL `CHECK` matches repository union types and service `VALID_*` sets | Inserts fail with Postgres check violations or valid rows are rejected with HTTP 400 |
| In-memory annotations test repo | `api/test/annotations.route.test.ts`, `api/test/annotations.service.test.ts` | Both files define a local `createInMemoryRepo()` implementing `AnnotationsRepository` | Both fakes implement identical methods, filtering, and timestamp bumps | One test suite diverges from repository behavior and hides regressions |
