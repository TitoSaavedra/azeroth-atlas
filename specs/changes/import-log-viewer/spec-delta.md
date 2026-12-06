# Spec delta: import-log-viewer

## Capability: client-import

### Added

- **Log file sink:** every subcommand accepts `--log-file PATH` (default: `IMPORT_LOG_FILE`). The importer keeps
  writing the JSON lines to stdout and also appends the identical records to the file (UTF-8, one object per line,
  flushed per record). The parent directory is created when missing. Redactions apply to both sinks.
- **Structured progress events** (all `info` unless noted):
  - `foliage.census_progress` `{ scanned, total, found }`, every 200 unique FileDataIDs while scanning the client;
  - `foliage.validate_progress` `{ done, total, kept }`, every 10 species while the baker checks that its mesh and
    textures are bakeable;
  - `foliage.bake_progress` `{ done, total, page, pages, fdid, triangles, seconds }`, once per baked species;
  - `foliage.page_written` `{ page, pages, layers, albedo_bytes, surface_bytes }`, once per KTX2 page;
  - `foliage.species_unbakeable` (`warning`) `{ file_data_id, index, reason, message }` when a collected species
    cannot be baked (for example, more than four textures), and `foliage.species_skipped` `{ dropped }`.
- The existing `step.start` / `step.end` / `step.error` records and the `*.summary` records remain the source of
  truth for phase timings and final counters.

## Capability: import-observability (new)

Developer tool. It runs on the host, reads the local log directory and never touches the WoW install, the database
or the runtime app.

### Added

- **Viewer server** (`tools/log-viewer/server.mjs`, Node.js built-ins only):
  - `GET /api/files` lists `*.log`, `*.jsonl` and `*.txt` in the log directory (default `.me/logs`, `--dir`), newest
    first, with size and modification time.
  - `GET /api/logs?file&offset&limit` returns complete lines from `offset`, the file size, and a `reset` flag when
    the file shrank; without `offset` it returns the last `limit` bytes.
  - `GET /api/search?file&q&limit&regex&level` scans the file line by line and returns matches with their line
    numbers, capped and flagged when truncated.
  - Static `/`, `/app.js`, `/style.css` and `/shared.mjs`; binds `127.0.0.1` only (default port `5175`, `--port`).
  - Requested file names are resolved inside the log directory; traversal outside it is rejected.
- **Single-page UI** (`public/index.html`, `public/app.js`, `public/shared.mjs`, `public/style.css`):
  - file picker, follow/pause, minimum level, live search (literal or `/regex/`), clear;
  - a progress panel with the current phase, percentage, done/total, ETA, elapsed time, pages written, bytes,
    steps with durations and the final summary;
  - a virtualized-by-truncation log list (ring buffer) that renders JSON records with time, level chip, event and
    compact fields, and plain lines as-is, with match highlighting;
  - a command bar (`:file`, `:level`, `:follow`, `:clear`, `:search`, `:help`).
- **Command line** (`tools/log-viewer/cli.mjs`): `files`, `tail [n]`, `search <pattern> [--file] [--regex]
  [--level] [--limit] [--json]` and `progress` (phase/percent/ETA, step timings and summary).
- **Delivery:** the `logs` Docker service builds `tools/log-viewer/Dockerfile` and mounts `./.me/logs` read-only at
  `/logs`; `mise run up` starts it with the stack and `logs:viewer` rebuilds/restarts it. The host `node` server
  remains as a fallback.
- **mise tasks:** `logs:viewer` starts the service and `logs:search` forwards to the CLI.

## Scenario

- **Given** an import writing to `.me/logs/foliage.log`, **when** the viewer opens, **then** the current phase, its
  percentage and the pages written update within a second, and the full records are listed in order.
- **Given** a finished run, **when** the user types `:search fdid=189927` or `/error|warn/i`, **then** only the
  matching records remain and the matches are highlighted.
- **Given** a container run, **when** the importer service starts, **then** `/logs/import.log` on the host receives
  the same records and the viewer lists it next to local runs.
