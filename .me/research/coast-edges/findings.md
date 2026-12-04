# Findings: dark lines on the Isla Zephras coast, and the 404 tile requests

Date: 2026-12-04. Client: product `wowf`, build `1.60.1.71139`. Branch `feat/world-layout` (uncommitted working tree,
after the Zephras re-bake with `min_terrain_z = 200`). Research only: nothing in the code was changed.

Script: `scripts/probe_coast_rim.py` (read-only, CASC). Served tiles were sampled from `http://127.0.0.1:3100/tiles/world/`.

## 1. The black line along the coast

### 1.1 What the served tiles show

- At z5 (`5/16/10`, north coast of Zephras) the coast has a 4–6 px band of opaque near-black pixels: RGB `1..8`,
  alpha `226..255`, then the terrain jumps to RGB ~90.
- At z8 (`8/128/80` = ADT `28_23`, columns 200–320) the same band is **20–50 px wide**: RGB `2..12`, fully opaque,
  ramping up to normal terrain (~80) over ~50 px. Around its outer edge there is salt-and-pepper speckle: isolated
  transparent and black pixels mixed together.
- Opaque pixels within 6 px of transparency that are darker than 40: 895 at `4/8/5`, 2360 at `5/16/10`, 770 at
  `5/16/11`.

### 1.2 Root cause: `MCCV` vertex colour fades to black at the island border

Probe of ADT `28_23`, column 240, rows 432–498 of the 1024 px bake (`bake_hd_adt` output, before any masking):

| row | baked RGB | height (yd) | directional | `MCCV` tint | layer |
|---:|---|---:|---:|---|---|
| 432 | 0,0,0 | 339 | 0.87 | 0.00 | 186823 (grey rock, mean ~116) at 1.0 |
| 450 | 3,5,4 | 386 | 0.87 | 0.04–0.06 | same |
| 470 | 6,6,6 | 434 | 0.86 | 0.06 | same |
| 486 | 12,16,17 | 468 | 0.85 | 0.12–0.17 | same |
| 494 | 51,54,52 | 483 | 0.84 | 0.56–0.59 | same |
| 498 | 81,83,79 | 490 | 0.83 | 0.83–0.85 | same |

- The texture is an ordinary grey rock and the directional shading is normal (0.83–0.87). The darkness comes only from
  the `MCCV` vertex colour, which the designers painted at ~0 along the island's outer wall and ramp back up over
  ~60 px (about one chunk). `MCCV / 127` is the correct scale (127 = neutral 1.0), so this is not a parsing bug.
- That wall is **high ground** (339–490 yd), so `min_terrain_z = 200` does not touch it: the height mask only removes
  the sea floor below the island.
- `_clear_void_black` (`importer/src/wowmap_import/tiles.py`) only clears pixels with `R, G, B <= 4`. The ramp from 5
  up to ~80 stays opaque, so it reads as a black outline. Pixels hovering around 4 flip between cleared and kept,
  and that gives the speckle along the outer edge. WebP lossy noise makes the flipping worse.
- In game, this black rim is the "end of the world" edge and is hidden by fog and distance. Seen straight down on a
  map, it becomes a visible line.

### 1.3 Secondary contributors (smaller, not measured one by one)

- The `min_terrain_z` mask is a 1 px Gaussian blur on a hard step, so it leaves a thin semi-transparent fringe.
- Transparent pixels keep RGB `0,0,0`. WebP lossy encodes colour in YUV 4:2:0, so chroma from the black transparent
  area can bleed into the first opaque pixels. Bleeding the edge colour into transparent pixels before encoding avoids it.
- Pillow's Lanczos `resize` premultiplies RGBA, so the pyramid downscale is not a source of dark halos.

### 1.4 Fix options (not applied)

1. **Fade by `MCCV` near the void, not by a hard threshold.** In `encode_hd_adt`, derive alpha from the `MCCV`
   luminance (for example `smoothstep(0.15, 0.6, mccv)`), applied only to pixels **connected to the transparent void**
   (a flood fill from alpha 0), so interior areas painted dark on purpose (caves, burned ground) are kept. This needs
   `bake_hd_adt` to also return the 1024 × 1024 `MCCV` map, or a "void" mask.
2. **Replace `_clear_void_black`'s `<= 4` step with a soft ramp**, also limited to void-connected pixels. This removes
   the speckle. On its own it is not enough, because it does not cover the 5–80 ramp.
3. **Bleed edge colour into transparent pixels** before `_save_webp` (dilate RGB under alpha 0), and consider
   `exact=True`. This removes the WebP chroma fringe.
4. Option 1 or 2 applied globally would also touch Kalimdor and the Eastern Kingdoms. Whether their coasts or the
   map borders have the same `MCCV` rim was **not checked**. Run the probe on a border ADT of each before choosing the
   scope (per map through `Placement`, or global).

After any of these, Zephras has to be re-baked (`2991`) and the pyramid rebuilt.

## 2. The 404 tile requests

### 2.1 What happens

- The pyramid only writes tiles that have content. Tiles in the volume: z0 1, z1 4, z2 8, z3 **19 of 64**,
  z4 45, z5 138, z6 479, z7 1739, z8 **6956 of 65536**. Every ocean tile that would be fully empty is simply missing.
- The raster source (`web/src/map/world-map.ts`, `bounds` = the whole world) asks MapLibre for every tile in the
  viewport, so each view of open sea produces a burst of `GET /tiles/world/{z}/{x}/{y}.webp → 404`. Caddy's
  `file_server` (`web/Caddyfile`, `handle_path /tiles/*`) answers 404 for a missing file.
- They are harmless for the image (the water layer draws the sea underneath), but they flood the console and the
  network panel, and MapLibre marks those tiles as `errored`.

### 2.2 How MapLibre 6.18 treats 404 vs 204

From `node_modules/maplibre-gl/src/source/raster_tile_source.ts`: an **empty response (HTTP 204)** is "a tile that
exists but has no content" and is drawn fully transparent. A **404** is a missing tile, so the tile is `errored`
and the parent tile shows through.

### 2.3 Fix options (not applied)

1. **Recommended: Caddy answers 204 for a missing tile.** Inside `handle_path /tiles/*`, a matcher for `*.webp` with
   `not file` followed by `respond @missing 204`. No client change, no 404s, empty tiles are drawn transparent, and the
   `immutable` cache header still applies because the `?v=` changes on every import.
2. Publish a tile availability index (for example a bitmap per zoom written by the importer) and filter requests on
   the client. More work and more moving parts, for the same visible result.

## 3. Pending checks before fixing

- Run `probe_coast_rim.py` on a border ADT of Kalimdor (`1`) and the Eastern Kingdoms (`0`) to decide whether the
  `MCCV` fade is Zephras-only.
- After a fix, compare the coast at z5 and z8 (`5/16/10`, `8/128/80`) against the samples above.

## 4. Resolution & Verification (2026-12-04)

### 4.1 CASC probe of Eastern Kingdoms (`0`) and Kalimdor (`1`)

- Normal coasts and map borders in Eastern Kingdoms (`0`) and Kalimdor (`1`) have **0** dark `MCCV` rim pixels.
- Applying a global flood-fill would eat into legitimate dark interior terrain (for example Kalimdor `(30, 24)` and
  `(32, 28)`) and shaded shorelines (Azeroth `(31, 54)`).
- Therefore `mccv_void_fade` is configured per-map on `Placement`: `(0.15, 0.6)` for Zephras (`2991`) and `None` for
  Eastern Kingdoms (`0`) and Kalimdor (`1`).

### 4.2 Implemented changes

- **`hd_bake.py`:** `bake_hd_adt` now returns a `BakedAdt` dataclass holding both the `1024 × 1024` RGB image and the
  `1024 × 1024` `float32` `mccv_luminance` array (Rec.709).
- **`tiles.py` & `world.py` & `terrain.py`:**
  - Added `mccv_void_fade` on `Placement` (`(0.15, 0.6)` for map `2991` only).
  - Implemented `_fade_void_mccv`, flood-filled (`4`-connected) from transparent void and outer ADT borders so dark
    interior terrain stays intact.
  - Replaced the hard `<= 4` void-black threshold with the void-connected soft ramp `_fade_void_black` (`4..16`).
  - Added `_bleed_edge_rgb` before `_save_webp` to dilate RGB into `alpha == 0` pixels and prevent WebP YUV chroma
    fringing.
- **`web/Caddyfile`:** added `@missing_webp` (`path *.webp` + `not file`) inside `handle_path /tiles/*` to respond with
  HTTP `204`, while existing `.webp` files continue serving `200` with `Content-Type: image/webp` and
  `Cache-Control: public, max-age=31536000, immutable`.

### 4.3 Post-fix verification metrics

- **Opaque dark pixels (`RGB < 40`) within 6 px of transparency:**
  - `4/8/5`: `895 -> 232`
  - `5/16/10`: `2360 -> 334`
  - `5/16/11`: `770 -> 400`
  - `8/128/80`: `20` dark opaque px near transparency, `0` speckle, smooth 7 px alpha ramp on column 240 (`y = 488..495`,
    opaque only from RGB ~50).
- **HTTP tile responses:**
  - Missing tile `8/0/0.webp`: HTTP `204`.
  - Existing tiles `5/16/10.webp` and `8/128/80.webp`: HTTP `200` with `Cache-Control: public, max-age=31536000, immutable`.
