# Library test: `navmesh-rs` against upstream C++ Recast/Detour

Question: can the pure-Rust crate `navmesh-rs =0.2.6` carry the milestone 2 navmesh (bake and path queries), measured
against upstream C++ Recast/Detour 1.6.0 on the same synthetic scene?

## Setup

- Rust leg: `scripts/spike/` (release profile, LTO, one codegen unit, no `unsafe`), run by `scripts/run_leg_rust.py`
  on Windows and in a pinned Linux container.
- C++ leg: `scripts/reference-cpp/`, upstream v1.6.0 (commit `6dc1667f`) with 64-bit polygon references,
  g++ 14.2.0 `-O3`, run by `scripts/run_leg_cpp.py` in a pinned Linux container.
- Scene: `scripts/gen_scene.py` (seeded, deterministic), described in `scene/FORMAT.md`. World 1: two tiles with
  ramps, lips, a trench, a bridge, a tunnel, holes and two off-mesh links. World 2: twelve tiles of terrain.
  World 3: one dense stress tile.
- Settings: 1280 cells per 533.33 yd tile (cell 0.4167 yd), cell height 0.2 yd, agent height 2.0, radius 0.4,
  climb 0.8 yd, walkable slope 50 degrees, "steep" area from 46 degrees.
- `scripts/compare.py` writes `results/comparison.json`. Notes of each leg: `notes/`.

## Same results in both libraries

| Comparison | Result |
|---|---|
| Path queries on worlds 1 and 2 | 22 of 22 agree in status and in off-mesh link use |
| Path length, same straight-path variant | identical (for example 61.8954 yd plain and 62.4355 yd with area crossings) |
| Polygons per tile | equal on 13 of 14 tiles; one tile has 119 against 138 polygons |
| Walkable area per tile | 0.000% difference on 13 tiles, 0.073% on the tile whose polygon count differs |
| Height of the navmesh against the input, 2,000 samples | identical: mean +0.304 yd, p95 0.501, max 0.826, 1,698 above 0.2 yd |
| Stress tile without its sliver group, one tile | 21,629 against 21,630 polygons; same status on all 11 queries |
| Stress tile, full triangle set in 4 x 4 tiles | 29,353 against 29,370 polygons; same status on all 11 queries |
| 1,000 seeded pairs on the stress tile | 723 complete, 277 incomplete, 0 snap failures in both |
| Rust on Windows against Rust on Linux | 0 of 15 tiles differ in counts or bytes; 0 queries differ |

Licence and advisory audit of the Rust package (12 packages in its lockfile) with the repository's `deny.toml`
unchanged: `cargo deny check` exits 0 with advisories, bans, licenses and sources ok.

## Checks that fail in both libraries, with the cause

1. **The 46 to 50 degree "steep" band has no polygons.** The ledge filter removes a span when its neighbours' floors
   differ by more than the climb (`RecastFilter.cpp:148`, crate `recast/heightfield.rs:626`). A slope survives only
   when climb >= 2 x cell size x tan(slope). With cell 0.4167 and climb 0.8 everything above 43.8 degrees is removed.
2. **The stress tile does not bake as one tile.** The build rejects 0xfffe or more contour vertices
   (`RecastMesh.cpp:1017`; the tile has 66,926). A built or merged mesh is capped at 0xffff vertices and polygons
   (`RecastMesh.cpp:1298`, `1302`, `1477`, `1481`). Cut into 4 x 4 tiles it bakes in both libraries.
3. **The navmesh surface is above the input by more than 0.2 yd.** The detail mesh adds one cell height to every
   vertex (`RecastMeshDetail.cpp:1314`) and rasterization rounds span tops up (`RecastRasterization.cpp:446`).
4. **Doorways of 1.6, 1.2 and 0.8 yd are not passable; 2.4 yd is.** Voxelized walls plus one cell of erosion close
   a 1.6 yd gap at this cell size. The spiral ramp is not passable either (cause not found).
5. **Stairs on the 4 x 4 split complete 0 of 5.** The cause is the scene's sliver group (triangles 0.0001 to 0.01 yd
   wide), not the tile cut: without that group the Rust leg completes 5 of 5. Not rerun in C++.

## Speed (Linux, each leg alone, median of three runs)

| Quantity | Rust | C++ | Rust / C++ |
|---|---|---|---|
| Short path, world 1, median (us) | 9.6 | 7.8 | 1.25 |
| Short path, world 1, p95 (us) | 21.6 | 17.4 | 1.33 |
| Path on 21,629 polygons, one tile, median (us) | 142.5 | 121.7 | 1.10 |
| Path on 21,629 polygons, one tile, p95 (us) | 2,389 | 1,946 | 1.21 |
| Path on 29,353 polygons, 4 x 4 tiles, median (us) | 57.7 | 40.7 | 1.42 |
| Path on 29,353 polygons, 4 x 4 tiles, p95 (us) | 421 | 296 | 1.42 |
| 5,000 yd route over 12 tiles, median (us) | 31.5 | 28.8 | 1.07 |
| 5,000 yd route over 12 tiles, p95 (us) | 48.9 | 41.0 | 1.10 |
| Bake, world 1 tile (ms) | 1,374 | 1,141 | 1.20 |
| Bake, dense tile of 21,629 polygons (ms) | 2,147 | 2,594 | 0.83 |
| Bake peak memory (MiB) | 70.2 | 67.7 | 1.04 |

Ratios are the median of the three per-run ratios. Single runs moved by up to 30% on the C++ side.

Rust only:

- Creating a query object with a 65,535-node pool costs 89.5 us (p95) on Linux and about 1 ms on Windows; C++ 1.7 us.
- Tile load p95 208 us; largest world 1 tile 83,100 bytes; 175 parallel bakes fit in 12 GiB by peak memory.
- Churn (load and unload cycles): working set +3.4% on Linux, +9.75% on Windows against a 5% limit.

## Not measured

- The crate's `route` feature (long routes completed without it).
- The stress 4 x 4 split without slivers in C++; the mechanism by which slivers block the stairs.
- Why one world 2 tile has 119 against 138 polygons at equal walkable area.
- A Windows build of the C++ reference; sanitizer or debug runs of either leg.
- Real game geometry: every number here comes from the synthetic scene.
