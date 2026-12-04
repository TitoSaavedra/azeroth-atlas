# Validation: world-layout

## Acceptance checks
- [ ] `mise run import` imports Kalimdor, the Eastern Kingdoms, and Zephras Isle (`map_id = 2991`, 72 ADTs) with 0 failed tiles.
- [ ] Debug/removed islands are excluded during import: GM Island (`kalimdor` `0..2, 0..2`) and Gillijim's Isle
      (`azeroth` `25..27, 56..57`) do not appear in the world pyramid.
- [ ] Zooming all the way out shows Kalimdor, the Eastern Kingdoms, and Zephras Isle (`x = 61..69, y = 39..46` in the
      upper-centre Mare Magnum) with a balanced Mare Magnum proportion (26-ADT central channel) and no excessive empty
      sea above or below, and no overlap, seams or flipped tiles.
- [ ] The top-bar continent picker is ordered geographically west-to-east (`Kalimdor · World · Zephras Isle · Eastern
      Kingdoms`, localized as `Isla Zephras / Zephras Isle`), flies smoothly to centre each exact landmass on screen
      without horizontal clamping issues, and flies smoothly back out to `World`.
- [ ] The coordinate grid toggle in the top bar (off by default) switches the `0..128` ADT grid ON/OFF, showing
      zoom-adaptive steps (`8 / 4 / 1`), `X`/`Y` axis labels, and live cursor coordinates (world cell and local
      continent ADT when applicable).
- [ ] Re-importing one continent keeps the other one intact.
- [ ] `mise run test` and `mise run check` are green.
- [ ] Coastlines: in a stitched z7 preview, all verified `LiquidType.db2` liquids (ocean, lakes, rivers, swamp, magma/lava,
      fel/slime, and tar) are transparent with soft, non-stepped edges, while unlisted types and land stay opaque, and
      `/tiles/world/liquids.png` (`2048 × 2048` RGB) encodes the 7 liquid categories in `R` and downhill river flow in
      `(G, B)`.
- [ ] Isla Zephras coasts (`5/16/10`, `8/128/80`): smooth transparency along the coastline without an opaque black rim
      or salt-and-pepper speckle, and dark interior terrain on Kalimdor and Eastern Kingdoms stays unaffected.
- [ ] Tile serving & open-sea panning: panning over open sea returns HTTP `204` for missing `*.webp` tiles with zero
      `404` errors in the browser console or network panel, while existing land `.webp` tiles still return `200` with
      `Content-Type: image/webp` and `Cache-Control: public, max-age=31536000, immutable`.
- [ ] Per-liquid-type animation: each of the 7 liquid categories animates distinctly via `u_liquid_type` (`RGBA8`,
      `NEAREST` sampling) over its transparent areas — ocean (bathymetry + breaking beach waves/foam + Maelstrom),
      still lakes (calm in-place breeze ripples without running in any direction), rivers (flowing downhill toward the sea
      along the `(G, B)` vector from `MH2O` with current threads and foam streaks), swamp/muddy water
      (`#5A6638`/`#8A995C`/`#A68B55`), lava/magma (dark basalt crust, red-orange veins, pulsing golden cores), fel/slime
      (neon green toxic flow + bubbles), and tar/Tar Pits (`#0D0F16` slow viscous folds) — all static when
      `prefers-reduced-motion` is enabled.
- [ ] The sea under the tiles animates at a steady frame rate, pauses in a hidden tab, and is one still frame with
      reduced motion.
- [ ] Ocean bathymetry derived from the `z0` tile alpha channel transitions smoothly from crystal turquoise coastal
      shallows through coastal shelf and mid-ocean to deep abyssal ocean, with visible animated breaking surf waves and
      `#B3DBC6` shoreline foam along all beaches (never overwritten by river shaders, falling back cleanly to deep ocean
      if `z0` fails to load).
- [ ] The Maelstrom renders in the centre of the Mare Magnum (without overlapping Kalimdor, Zephras Isle, or the Eastern
      Kingdoms) as a slow, majestic swirling vortex with spiral foam arms and a deep abyssal central eye integrated into
      the Mare Magnum, anchored to world coordinates and static when reduced motion is enabled.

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
