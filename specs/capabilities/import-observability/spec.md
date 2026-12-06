# Capability: import-observability

> LIVING truth: keep this current. Changes arrive as `specs/changes/<name>/spec-delta.md` and are merged here when
> the change is archived. This file always describes what the system does *now*.

## Purpose
Let the owner follow a long import (minutes to an hour) outside the console: full JSONL records, the current phase
with its percentage and ETA, page/byte counters, and search over the whole log. This is a developer tool for the
local machine; it is not part of the runtime map app and never talks to the WoW client, the database or the API.

## Requirements

- **Log source:** the importer writes JSONL to stdout and, with `--log-file PATH` (default `IMPORT_LOG_FILE`), the
  same records to a file. Logs live in `.me/logs/` on the host (gitignored); container runs mount `./.me/logs` at
  `/logs` and set `IMPORT_LOG_FILE=/logs/import.log`.
- **Viewer server** (`tools/log-viewer/server.mjs`, Node.js built-ins only; shipped as the `logs` Docker service
  with `./.me/logs` mounted read-only at `/logs`, host fallback via `node tools/log-viewer/server.mjs`):
  - binds `127.0.0.1` (default port `5175`, `--port`/`--host`/`--dir` flags);
  - `GET /api/files` returns `{ dir, files: [{ name, size, mtimeMs }] }`, newest first, only `*.log`, `*.jsonl`
    and `*.txt`;
  - `GET /api/logs?file&offset&limit` returns complete lines from a byte offset (`{ lines, offset, size, reset }`);
    without `offset` it returns the last bytes (capped at 4 MB);
  - `GET /api/search?file&q&limit&regex&level` scans the file and returns `{ matches: [{ line, text }], truncated,
    scanned }`, capped by lines/bytes and by the requested limit;
  - file names are confined to the log directory (no separators, no `..`);
  - serves the UI as static files with `Cache-Control: no-store`.
- **UI** (vanilla HTML/CSS/ES modules, no framework):
  - file picker, follow/pause, minimum level (`debug`..`error`), a live filter (literal or `/regex/flags`) and a
    whole-file search on Enter;
  - a progress panel with the current phase, percentage, done/total, ETA, elapsed time, pages written and bytes,
    the running/finished steps with durations, warning/error counters and the last `*.summary` record;
  - a log list that renders JSON records as time + level chip + event + compact fields (click for the full JSON)
    and plain stdout lines as-is, with matches highlighted; a 5.000-line ring buffer;
  - a command bar with `:file`, `:level`, `:follow`, `:search`, `:clear`, `:stats` and `:help`; `/` focuses the
    filter, `:` focuses the command bar and `Escape` returns to the live tail.
- **Command line** (`tools/log-viewer/cli.mjs`): `files`, `tail [n]`, `search <pattern> [--file] [--regex] [--level]
  [--limit] [--json]` and `progress` (phase/percent/ETA, step timings, summary, counters).
- **Tasks:** `mise run logs:viewer` starts the server; `mise run logs:search -- <pattern>` forwards to the CLI.
- **Tests:** `node --test tools/log-viewer/test/shared.test.mjs` covers line parsing, level normalization, the
  matcher and the progress tracker.

## Behavior / scenarios
- **Given** an import writing to `.me/logs/foliage.log`, **when** the viewer is open, **then** the phase, percentage,
  ETA, pages and counters update within a second and every record is listed in order.
- **Given** a finished run, **when** the owner searches `fdid=189927` or `/error|warn/i`, **then** the list shows
  only the matches (whole file on Enter) with the matching text highlighted.
- **Given** a container import, **when** it starts, **then** `/logs/import.log` on the host receives the same records
  and the viewer lists it next to local runs.
- **Given** a log file that was rotated or truncated, **when** the viewer polls, **then** it resets cleanly instead
  of mixing old and new content.

## Notes
- The viewer never writes: it only reads the log directory.
- Progress is derived from `step.*`, the `foliage.*_progress` events and the `*.summary` records; plain
  `baked species N/M` and `page N:` lines are a fallback for older logs.
- `.me/logs/` is local (paths and counts) and is not committed.
