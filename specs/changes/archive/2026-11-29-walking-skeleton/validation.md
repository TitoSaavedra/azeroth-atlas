# Validation: walking-skeleton

## Acceptance checks
- [x] `mise run up` starts `db`, `api` and `web`, and they all report healthy.
- [x] `mise run import` finishes without errors. Its log shows the counts of tiles read, written and skipped, and each
      line has a `trace_id`.
- [x] `/tiles/terrain/0/6/...` holds one WebP per ADT that has a minimap, and z 0 is a single tile of the whole
      continent.
- [x] `GET 127.0.0.1:3100/api/maps` returns map 0 with build `1.60.1.71139` and zoom 0 to 6.
- [x] The browser shows the Eastern Kingdoms terrain at `127.0.0.1:3100`. Zoom and pan are smooth, and the image has
      no seams and no swapped or flipped tiles (check Stormwind, Ironforge and Booty Bay).
- [ ] The language switch changes every visible text between es and en. (Covered by the i18n key-parity test; not yet
      checked by the owner in the browser.)
- [x] No file in the WoW install was modified (the mount is `:ro`).

## How to verify
- `mise run up`, then `mise run import`, then open `http://127.0.0.1:3100`.
- `curl 127.0.0.1:3100/api/health` and `curl 127.0.0.1:3100/api/maps`.
- `mise run test` and `mise run check-specs`.

## Non-regression
- [x] Not applicable: this is the first change. `mise run test` (147 unit tests) and `mise run check` pass.

## Result (2026-11-29)
- **First run:** 694 of 736 tiles. 42 entries had no 30-byte local header (fixed, see
  `.me/research/blte-magic-failures/findings.md`).
- **Second run:** 736 of 736 tiles in 14 s, and the `maps` row was written with build 1.60.1.71139.
- **Owner review:** the Eastern Kingdoms terrain looks right. Leaflet's wheel zoom was not smooth enough, so the map
  moved to MapLibre GL in this same change, and the owner approved it ("Perfecto").
