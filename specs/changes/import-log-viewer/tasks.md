# Tasks: import-log-viewer

## Importer

- [x] `telemetry.configure(log_file=...)` appends the same JSON lines to a file (UTF-8, flushed per record).
- [x] `--log-file PATH` on every subcommand, defaulting to `IMPORT_LOG_FILE`.
- [x] `foliage.census_progress`, `foliage.validate_progress`, `foliage.bake_progress`, `foliage.page_written`
      events, plus the existing `species_unbakeable` / `species_skipped` warnings.
- [x] Unit test for the file sink (configure with a temp file, log, assert one JSON object per line).

## Viewer

- [x] `server.mjs`: static files, `/api/files`, `/api/logs` (tail from offset), `/api/search`, path confinement.
- [x] `public/shared.mjs`: line parsing, level filter, literal/regex matcher, `ProgressTracker`, formatting.
- [x] `public/index.html` + `app.js` + `style.css`: file picker, follow, level filter, search, command bar,
      progress panel, ring-buffer log list.
- [x] `cli.mjs`: `files`, `tail`, `search`, `progress`.
- [x] `node --test` coverage for `shared.mjs` (parse, matcher, tracker).
- [x] Verify the UI with a real foliage bake log (progress reaches 100 %, page counter matches).

## Wiring

- [x] `mise run logs:viewer` and `mise run logs:search`.
- [x] `.gitignore` keeps `.me/logs/` local.
- [x] `docker-compose.yml`: importer mounts `./.me/logs` and sets `IMPORT_LOG_FILE=/logs/import.log`; the viewer
      is the `logs` service (built from `tools/log-viewer/Dockerfile`).
- [x] `tools/log-viewer/README.md` with usage and endpoints.

## Docs

- [x] `specs/capabilities/client-import/spec.md` documents the log sink and progress events.
- [x] `specs/capabilities/import-observability/spec.md` documents the viewer and CLI.
- [x] `.me/HANDOFF.md` explains how to start the viewer and search from the command line.
