# Validation: world-layout

## Acceptance checks
- [ ] `mise run import` imports Kalimdor and the Eastern Kingdoms with 0 failed tiles.
- [ ] Zooming all the way out shows both continents side by side, with no overlap, seams or flipped tiles.
- [ ] The continent picker flies smoothly to each continent and back to the world.
- [ ] Re-importing one continent keeps the other one intact.
- [ ] `mise run test` and `mise run check` are green.

## How to verify
- `mise run up`, then `mise run import`, then open `http://127.0.0.1:3100`.

## Non-regression
- [ ] Zooming into the Eastern Kingdoms looks the same as before, at the same detail.
