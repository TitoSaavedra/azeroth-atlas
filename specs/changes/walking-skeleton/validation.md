# Validation: walking-skeleton

## Acceptance checks
- [ ] `mise run up` starts `db`, `api` and `web`, and they all report healthy.
- [ ] `mise run import` finishes without errors. Its log shows the counts of tiles read, written and skipped, and each
      line has a `trace_id`.
- [ ] `/tiles/terrain/0/6/...` holds one WebP per ADT that has a minimap, and z 0 is a single tile of the whole
      continent.
- [ ] `GET 127.0.0.1:3100/api/maps` returns map 0 with build `1.60.1.71139` and zoom 0 to 6.
- [ ] The browser shows the Eastern Kingdoms terrain at `127.0.0.1:3100`. Zoom and pan are smooth, and the image has
      no seams and no swapped or flipped tiles (check Stormwind, Ironforge and Booty Bay).
- [ ] The language switch changes every visible text between es and en.
- [ ] No file in the WoW install was modified (the mount is `:ro`).

## How to verify
- `mise run up`, then `mise run import`, then open `http://127.0.0.1:3100`.
- `curl 127.0.0.1:3100/api/health` and `curl 127.0.0.1:3100/api/maps`.
- `mise run test` and `mise run check-specs`.

## Non-regression
- [ ] Not applicable: this is the first change.
