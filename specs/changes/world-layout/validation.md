# Validation: world-layout

## Acceptance checks
- [ ] `mise run import` imports Kalimdor and the Eastern Kingdoms with 0 failed tiles.
- [ ] Zooming all the way out shows both continents side by side, with no overlap, seams or flipped tiles.
- [ ] The continent picker flies smoothly to each continent and back to the world.
- [ ] Re-importing one continent keeps the other one intact.
- [ ] `mise run test` and `mise run check` are green.
- [ ] Coastlines: in a stitched z7 preview, the ocean and the lakes are transparent, magma and slime are opaque, and the
      edge of the water is soft, not stepped.
- [ ] The sea under the tiles animates at a steady frame rate, pauses in a hidden tab, and is one still frame with
      reduced motion.

## Open items to confirm by eye
- [ ] Liquid types 1338, 1339 and 1340 are brownish on the minimap and are treated as water for now. Confirm they are
      water (not dirt or lava). If they are not, list them in `MAGMA_LIQUID_TYPES` or leave them out of
      `TRANSPARENT_LIQUID_TYPES`.
- [ ] Magma (types 7 and 1267) is opaque in the preview, at the places where it sits.

## How to verify
- `mise run up`, then `mise run import`, then open `http://127.0.0.1:3100`.
- Preview: copy the z2 world tiles out of the `wowmap-tiles` volume and stitch them. Stitch a z7 coastal area on a
  solid blue background to check the transparency.

## Non-regression
- [ ] Zooming into the Eastern Kingdoms looks the same as before, at the same detail (one zoom level lower on the world
      grid than the per-map pyramid had).
