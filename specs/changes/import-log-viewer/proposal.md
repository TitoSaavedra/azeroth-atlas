# Change: import-log-viewer

> Checked 2026-12-08 for the web archive: no part of this change was web-only. The importer log sink, the progress events and `tools/log-viewer` remain, so the change stays in place.

## Why

The importer runs for minutes (the full foliage bake takes roughly an hour) and only writes JSON lines to stdout.
When it runs through `docker compose run` or a background shell, the owner cannot see which phase is active, how far
it is, or what failed without scrolling a console. The runtime app does not expose import logs at all.

## What changes

- The importer accepts `--log-file PATH` (default `IMPORT_LOG_FILE`) and appends every JSON line to that file with
  the same formatter used for stdout (UTF-8, flushed per record).
- New progress telemetry so a viewer can draw per-phase bars without parsing free text:
  `foliage.census_progress`, `foliage.validate_progress`, `foliage.bake_progress` and `foliage.page_written`.
- A standalone Node.js log viewer under `tools/log-viewer/` (no dependencies, vanilla HTML/CSS/ES modules):
  - serves a dark single-page UI on `http://127.0.0.1:5175`;
  - lists the files in `.me/logs`, tails the selected file and renders structured records (time, level, event,
    fields) plus plain stdout lines;
  - aggregates progress: current phase (`%`, done/total, ETA), pages written, bytes, steps with timings and the
    final `*.summary` counters;
  - search box with literal or `/regex/` matching and a minimum-level filter;
  - command bar with `:file`, `:level`, `:follow`, `:clear`, `:search` and `:help`.
- A command line in the same folder: `node tools/log-viewer/cli.mjs files | tail | search | progress`.
- `mise run logs:viewer` and `mise run logs:search`.
- Docker: the one-shot importer service mounts `./.me/logs` at `/logs` and sets `IMPORT_LOG_FILE=/logs/import.log`,
  so container runs are visible in the same viewer.

## Affected capabilities

- `client-import` (modified): JSONL log file sink and structured progress events.
- `import-observability` (new, developer tool): the viewer, its HTTP API and its CLI.

## Out of scope

- Shipping the viewer inside the runtime app, or exposing it outside `127.0.0.1`.
- Committing logs: `.me/logs/` stays local (client-derived paths and counts).
- Streaming logs to a remote collector (no OpenTelemetry exporter is configured).
