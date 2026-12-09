# Capability: import-observability

## Purpose
Follow a long import outside the console: JSON records, the current phase with percentage and ETA, counters, and
whole-file search. Developer tool on the host. It never reads the WoW install, the database or the API.

## Log records
- Every importer subcommand writes one JSON object per line to stdout.
- Fields: `timestamp`, `level` (`debug | info | warn | error`), `event`, `trace_id`, `span_id`, then event fields.
- `--log-file PATH` (default `IMPORT_LOG_FILE`) appends the identical lines to a file (UTF-8, flushed per record,
  parent directory created). Redactions apply to both sinks.
- Each step emits `step.start`, `step.end` (with duration) and `step.error` (with stack and context). Each subcommand ends with a `*.summary` record.
- Progress events (`info`):
  - `foliage.census_progress { scanned, total, found }`, every 200 unique FileDataIDs;
  - `foliage.validate_progress { done, total, kept }`, every 10 species;
  - `foliage.bake_progress { done, total, page, pages, fdid, triangles, seconds }`, once per species;
  - `foliage.page_written { page, pages, layers, albedo_bytes, surface_bytes }`, once per KTX2 page;
  - `foliage.species_unbakeable` (`warning`) `{ file_data_id, index, reason, message }`;
  - `foliage.species_skipped { dropped }`.
- Step and summary records are the source of truth for phase timings and final counters.

## Log viewer (`tools/log-viewer`)
- Server: Node built-ins only. Binds `127.0.0.1`, default port `5175` (`--port`, `--host`, `--dir`; default dir `.me/logs`).
- `GET /api/files`: `*.log`, `*.jsonl`, `*.txt` in the log directory, newest first, with size and mtime.
- `GET /api/logs?file&offset&limit`: complete lines from `offset`, file size, and `reset` when the file shrank. Without `offset`, the last `limit` bytes (capped at 4 MB).
- `GET /api/search?file&q&limit&regex&level`: matching lines with line numbers, capped and flagged when truncated.
- File names are confined to the log directory. Path separators and `..` are rejected. The viewer never writes.
- UI: file picker, follow and pause (polls every 700 ms, file list every 5 s), minimum level, live filter (literal or `/regex/flags`),
  whole-file search, progress panel (phase, percent, done/total, ETA, elapsed, pages, bytes, steps with durations, last summary),
  ring buffer of 5000 lines, command bar (`:file`, `:level`, `:follow`, `:search`, `:clear`, `:stats`, `:help`).
- CLI (`tools/log-viewer/cli.mjs`): `files`, `tail [n]`, `search <pattern> [--file] [--regex] [--level] [--limit] [--json]`, `progress`.
- Docker service `logs` mounts `./.me/logs` read-only at `/logs`. The importer container writes `/logs/import.log`.
- Tasks: `mise run logs:viewer` (service), `mise run logs:search -- <pattern>`.
- Tests: `node --test tools/log-viewer/test/shared.test.mjs`.
