# Validation: import-log-viewer

## Owner scorecard (pending)

| # | Check | How | Result |
|---|-------|-----|--------|
| 1 | The viewer lists every file in `.me/logs` | Open `http://127.0.0.1:5175` | Pending |
| 2 | A live bake shows the phase, % and pages without reloading | Run an import with `--log-file`, watch the panel | Pending |
| 3 | Search filters the full log and highlights matches | Type `fdid=189927` and `/error|warn/i` | Pending |
| 4 | The command bar handles `:file`, `:level`, `:follow`, `:clear` | Type each command | Pending |
| 5 | `node tools/log-viewer/cli.mjs progress` prints the same phase as the UI | Terminal | Pending |
| 6 | A container run appears in the viewer | `mise run import` while the viewer is open | Pending |

## Automated

| # | Check | How | Result |
|---|-------|-----|--------|
| 1 | Importer suite (including the new file sink) | `mise run test` | Pass |
| 2 | Typecheck of the app | `mise run check` | Pass |
| 3 | SDD structure | `mise run check-specs` | Pass |

## Progress log

- 2026-12-06: importer file sink, progress events, viewer, CLI, mise tasks and Docker mount implemented.
  Verified with the live foliage bake snapshot: `/api/files`, `/api/logs` (474 lines), `/api/search` and the UI
  (headless Edge) show 416/472 = 88.1 %, 12 pages and 1.0 GB, with zero console errors. The owner scorecard is
  the remaining step.
