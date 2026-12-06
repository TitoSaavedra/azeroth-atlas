# Import log viewer

Small standalone viewer for the importer's JSONL logs: full records, per-phase progress, search and a command
line. Node.js only (no dependencies) and vanilla HTML/CSS/ES modules; it is not part of the runtime app.

## Quick start

```powershell
# 1. Run an import and tee its JSON lines to a file
$env:IMPORT_LOG_FILE = "X:\Github\Personal\wow-map\.me\logs\foliage.log"
uv run --project importer wowmap-import foliage --all --no-db --atlas --no-atlas-bin

# 2. Open the viewer (reads .me/logs by default)
mise run logs:viewer            # Docker service `logs`, http://127.0.0.1:5175
```

The importer still prints to stdout; `--log-file PATH` does the same as `IMPORT_LOG_FILE` for one run.

## UI

- File picker, follow/pause, minimum level (`debug`..`error`), live filter, whole-file search (`Enter`).
- Progress panel: current phase, `%`, done/total, ETA, elapsed time, pages written and bytes, steps with
  durations, and the final `*.summary` counters.
- Log list: time, level chip, event and compact fields; click a row for the full JSON. Plain stdout lines are
  shown as-is, with matches highlighted.
- Keys: `/` focuses the filter, `:` focuses the command bar, `Escape` returns to the live tail.

Commands: `:file <name>`, `:level warn`, `:follow on|off`, `:search <text>`, `:clear`, `:stats`, `:help`.

## Command line

```powershell
node tools/log-viewer/cli.mjs files
node tools/log-viewer/cli.mjs tail 80 --file foliage.log
node tools/log-viewer/cli.mjs search "fdid=189927" --file foliage.log
node tools/log-viewer/cli.mjs search "/error|warn/i" --file foliage.log --level warn
node tools/log-viewer/cli.mjs progress --file foliage.log
```

`mise run logs:search -- "fdid=189927"` forwards to `cli.mjs search`.

## Server

Docker (default): `mise run logs:viewer` builds and starts the `logs` service with `./.me/logs` mounted
read-only at `/logs`.

Host fallback:

```powershell
node tools/log-viewer/server.mjs [--dir .me/logs] [--port 5175] [--host 127.0.0.1]
```

| Endpoint | Purpose |
|---|---|
| `GET /api/files` | `{ dir, files: [{ name, size, mtimeMs }] }`, newest first. |
| `GET /api/logs?file&offset&limit` | Lines from a byte offset; without `offset`, the last bytes. Returns `{ lines, offset, size, reset }`. |
| `GET /api/search?file&q&limit&regex&level` | Whole-file matches `{ matches: [{ line, text }], truncated, scanned }`. |

Requests are confined to the log directory and only `*.log`, `*.jsonl` and `*.txt` are served.

## Notes

- `.me/logs/` is gitignored: logs contain local paths and counts.
- Docker runs mount `./.me/logs` at `/logs` and set `IMPORT_LOG_FILE=/logs/import.log`, so container imports show up
  next to local ones.
- Tests: `node --test tools/log-viewer/test/shared.test.mjs`.
