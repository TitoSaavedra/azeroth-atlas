# Performance toward 144 FPS (WebGL2 / MapLibre renderer) — archived 2026-12-08

The owner decided on 2026-12-08 to stop the WebGL2 renderer and move to WebGPU. This file records what was measured
and fixed on `feat/foliage-impostor-lod` so the WebGPU work starts from the same lessons. Measurements: Edge,
ANGLE D3D11, AMD RX 7900 XTX, 1600 × 900, Vite dev build, real imported data, Elwynn Forest (world cell 89, 69.5),
pitch 50°, bearing 20°. Scripts used live in the session scratchpad (Playwright + CDP profiler + WebGL call wrapper);
the approach is described below so it can be rebuilt.

## Starting point (Gemini handoff)

- 7–8 FPS and > 1.5 GB / > 18k requests zooming into the Zephras isles.
- `/tiles/foliage`: 3 GB in 819 requests. Atlas pages were 44.8 MB each (`viewsPerSide` 16 → 256 layers per species,
  8 species per page = 2048 layers of 128 × 128 UASTC, **no supercompression**); 54 pages × 2 files = 4.4 GB.
- Impostors did not turn with the camera.

## Fixes that landed (commits on `feat/foliage-impostor-lod`)

| Commit | Change | Effect |
|---|---|---|
| `e96f93d` | Camera recovered as `inverse(mainMatrix) · (0,0,1,0)` | `-Rᵀt` assumed a rigid view; MapLibre's `mainMatrix` has a Y flip and a `worldSize` scale, so every impostor got a near-constant view direction |
| `dd159b0` | Page queue nearest-first, stale pages aborted, LRU eviction under `pageVramBudgetMb` | Pages were never released (~90 MB VRAM each) and the FIFO queue kept fetching off-screen pages |
| `c733487` | `foliage-repack`: one species per page + per-level Zstd (lossless) | 4.4 GB → 1.0 GB on disk; one visible species costs ~2 MB instead of ~90 MB. Transcoder output verified byte-identical |
| `133abc4`, `d6bf43b` | Dev overlay of loading chunks (on at every start) | Visual debugging of chunk/page states |
| WIP commit (this archive) | View-driven foliage tile upload, per-frame time budget, shared 2 MiB/frame GPU upload byte budget, building texture queue, page gating by projected tree size | See measurements below |

## Measurements (FPS while loading, then loaded)

| Stage | z7 | z8 | z9 | z10–11 | Foliage MB |
|---|---:|---:|---:|---:|---:|
| After repack + eviction | 4 | 4 | 44 | 144 | 217 |
| + view-driven tile upload, time budget | 3 | 2 | 2 | 96–144 | 256 |
| + 2 MiB/frame byte budget | 9 | 9 | 10 | 144 | 256 |
| Buildings off | 9 | 8 | 9 | — | 256 |
| Trees off | 121 | 144 | 144 | 144 | 0 |
| Trees on, `texStorage3D` + sub-uploads stubbed | **144** | **144** | **144** | 144 | 696 (thrash) |

Once everything is resident, the scene renders at 144 FPS, including while rotating.

## Root causes found

1. **CPU, main thread:** `uploadTile` built one VAO per (tile, page) group for every tile in the world at once
   (`vertexAttribPointer`/`Divisor` ~1.4 s per 5 s). Fixed by uploading only visible tiles, nearest first, under a
   time budget. WebGL2 has no base instance, so each group still needs its own VAO.
2. **GPU process saturation by upload volume:** 103 MB of `compressedTexSubImage3D` plus 230 building `texImage2D`
   in 6 s. Single calls blocked the main thread 200–700 ms waiting on the GPU process. A CPU-time budget doesn't catch
   this (the calls return fast until the queue backs up); a **byte** budget does.
3. **Texture zero-initialization (main remaining cause):** Chrome/ANGLE robust resource init clears every immutable
   texture allocated with `texStorage3D`. For 256-layer BC7 arrays with a full mip chain this kept the GPU process at
   ~95% busy (`CrGpuMain | WebGL` 2.8 s of 3 s) and held FPS at ~9 during loading. Isolated benchmark: uploading a
   full page into an already-cleared texture costs ~1.4 ms. The unfinished fix: allocate with `compressedTexImage3D`
   passing real data, level 0 only (the shader samples `MAX_LEVEL 0` anyway).
4. **VRAM budget too small:** at z7 more than 47 pages are wanted; 512 MB made pages evict and re-download in a loop.
5. Still open: `loadAll` downloads every `.wti` tile of the world (~255 MB) up front.

## Lessons for the WebGPU renderer

- Allocate textures by writing the full subresource (avoid lazy clears); upload only the mip levels actually sampled.
- Budget GPU uploads in **bytes per frame**, shared by every layer, not in CPU time.
- Keep the per-species pages and Zstd (the KTX2 files are API-agnostic).
- Use base instance / indirect draws so a tile is one draw, not one VAO per species.
- Fetch only the tiles and pages near the view; size the VRAM budget from what one view needs.
- Method that found each cause: CDP CPU profile (main thread), a wrapper timing every WebGL call with its caller,
  a Chrome trace of the GPU process, and A/B runs stubbing single GL entry points.
