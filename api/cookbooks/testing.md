# Testing in `api/`

Vitest patterns, boundary fakes, and verification workflow for `api/`. Stack-agnostic discipline lives in `.claude/references/test-rules.md`.

## Commands and change-to-test map

- All tests: `pnpm --filter api test` (`vitest run` in `api/package.json`)
- Single file: `pnpm --filter api test test/<file>.test.ts`
- Pattern match: `pnpm --filter api test -t '<name>'`
- Type check (includes `api/tsconfig.test.json`): `pnpm --filter api typecheck`

Run only tests relevant to your change locally; run the full suite when changing shared wiring or before push when CI does not run it:

| If you changed... | Run |
|---|---|
| `api/src/http/app.ts`, `api/src/http/routes/annotations.route.ts` | `api/test/annotations.route.test.ts` |
| `api/src/services/annotations.service.ts` | `api/test/annotations.service.test.ts` |
| `api/src/services/health.service.ts` | `api/test/health.service.test.ts` |
| `api/src/services/maps.service.ts` | `api/test/maps.service.test.ts` |
| `api/src/db/migrate.ts`, `db/migrations/` | `api/test/migrate.test.ts` |

## Discipline alignment (`.claude/references/test-rules.md`)

- Test public contracts and observable side effects (HTTP status, headers, JSON DTOs, written/deleted files, thrown domain errors), never internal helpers or private call counts.
- Import production modules directly from `../src/...`; never reimplement production logic in tests.
- Mock only at boundaries (`pg.Pool`, repository interfaces, silent logger).
- Pair every happy path with negative and boundary tests: malformed JSON, wrong `Content-Type`, bad PNG magic bytes, oversized snapshots (`MAX_SNAPSHOT_BYTES`), invalid or zero IDs, `toolType`/geometry mismatches, missing records (404 / `AnnotationNotFoundError`), missing snapshot files (`ENOENT`), and DB rollback on failure.
- Never commit focused tests (`.only`, `fdescribe`, `fit` are blocked by hook).

## Established fake and fixture patterns

- **HTTP route tests** (`api/test/annotations.route.test.ts`): compose real `createApp` + real `createAnnotationsService` with an in-memory `AnnotationsRepository` (`Map<string, AnnotationRecord>` and monotonic `tick` clock), stub `HealthService`/`MapsService`, and `pino({ level: "silent" })`. Invoke routes via `app.request(...)` without binding a port.
- **Service tests** (`api/test/annotations.service.test.ts`, `api/test/maps.service.test.ts`, `api/test/health.service.test.ts`): inject lightweight repository fakes (`repositoryReturning(rows)`) or a minimal `pg.Pool` fake (`poolWithQuery`). Spy on `logger.warn` (`vi.spyOn(logger, "warn")`) only when warning emission is part of the observable contract (e.g. missing snapshot file on disk).
- **Migration tests** (`api/test/migrate.test.ts`): inject `fakePool(appliedVersions, failOn)` recording executed SQL statements and a real temporary directory (`mkdtemp`) populated with synthetic `.sql` files; assert lexical order, per-file `BEGIN`/`COMMIT`, `pg_advisory_lock`/`pg_advisory_unlock`, `ROLLBACK` on failure, and that `MIGRATIONS_DIR` contains real repo migrations.
- **Filesystem isolation**: create a fresh `mkdtemp(path.join(os.tmpdir(), ...))` directory in `beforeEach` and delete it with `rm(dir, { recursive: true, force: true })` in `afterEach`. Never write test files into production or repo directories.
- **Synthetic data only**: construct PNG fixtures from `PNG_MAGIC_BYTES` and synthetic metadata; never use real personal data or game-client dumps.

## Baseline capture (Healthy Baseline Rule)

When a test fails after your change and may be pre-existing, capture evidence before claiming it is pre-existing (`.claude/references/test-rules.md` rule 7):

1. Save post-change output of `pnpm --filter api test` to `.me/<slug>/logs/after.log`.
2. Run `git stash -u`, run `pnpm --filter api test` into `.me/<slug>/logs/baseline.log`, then `git stash pop`.
3. Diff both logs. Failures present in both are pre-existing (STOP and ASK); new failures are yours.
