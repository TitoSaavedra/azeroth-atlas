# Leg notes: upstream C++ Recast/Detour 1.6.0

Record: `results/reference-cpp-linux.json`, written by `scripts/run_leg_cpp.py` (one command, about 1 minute, clean
container and volume each run). Source for every fact below: upstream tag `v1.6.0`, read from the clone used in the
build (paths are relative to the upstream repository root; line numbers are from that clone).

## Toolchain

| Item | Value |
|---|---|
| Upstream | `recastnavigation` tag `v1.6.0`, commit `6dc1667f580357e8a2154c28b7867bea7e8ad3a7` (checked by `container-run.sh`; the tree must be clean) |
| Image | `gcc:14.2.0-bookworm`, digest `sha256:b99b86a28812b1e6453a231a947dc43d76fe192788a12f344a9b568bf9f5d24c` |
| Compiler, CMake | g++ (GCC) 14.2.0; cmake 3.25.1 (installed with `apt-get` in the container, the image has none) |
| Build | `Release`, flags `-O3 -DNDEBUG`, C++17, `-Wall -Wextra -Wpedantic -Werror` on the program only |
| Upstream options | `RECASTNAVIGATION_DT_POLYREF64=ON` (`CMakeLists.txt:15`, defines `DT_POLYREF64` in `Detour/CMakeLists.txt:9-10`); `RECASTNAVIGATION_DT_VIRTUAL_QUERYFILTER=OFF` (default, `CMakeLists.txt:16`); demo, tests and examples off. The program asserts `sizeof(dtPolyRef) == 8` at compile time |
| Threads | 1 (single-threaded as the brief asks); container 6 CPUs, `--jobs 6` for the build |

## What it does

`refbench full` loads the scene, bakes every tile of worlds 1, 2 and 3 in the shared build order (modelled on
`RecastDemo/Source/Sample_TileMesh.cpp`), adds the tiles to one `dtNavMesh` per world, runs every named query,
polygon probe and XY probe of `scene.json`, then the timings. `refbench bake-one` bakes one tile in its own process
and reports `ru_maxrss`; `full` runs it twice (n = 1280 and n = 2000). The 17 checks of the schema are in the results
file; `Thread safety` and `Platforms` are `null` (not applicable to this leg).

## Result summary (record run)

| Quantity | Value |
|---|---|
| Checks passed | 10 of 15 evaluated (2 more are not applicable); failed: Slope band, Steep toggle, XY-only snap, Stress, Height sampling |
| Bake time per tile, world 1, median of 5 (10 runs, 2 tiles) | 1075 ms (tile A 1050 ms, tile B 1100 ms) |
| Bake peak memory, one process, one tile, n = 1280 | 70.9 MB (process baseline after loading the world 1 scene: 10.5 MB) |
| Tile bytes | A 83,100; B 60,640; world 2 tiles 76,564 to 82,956; none above 83,100 |
| Pair query, world 1, 1,000 pairs, 2 snaps + path + straight path | median 7.1 us, p95 15.2 us; 1000 Complete |
| Query object (`dtNavMeshQuery::init`, 65,535 nodes) | median 1.6 us, p95 1.7 us |
| Cold load of 12 tiles (bytes already in memory) | 0.109 ms total; per tile median 8.75 us, p95 11.7 us |
| Long route, world 2, 200 pairs | median 28.8 us, p95 39.1 us; 200 of 200 Complete inside the node limit; nodes used median 648, max 762; nodes per yard median 0.119, max 0.129 |
| Stress tile bake | fails (see below), `stressBakeMs` is 0 |
| Resolution sweep, tile A | n = 1280: 1050 ms, 70.9 MB, 83,100 bytes, 285 polygons. n = 2000: 4015 ms, 159.3 MB, 88,320 bytes, 289 polygons |

Timing spread between three clean runs of the runner (nothing else running): bake median 1499, 1056, 1075 ms; pair
p95 32.4, 32.4, 15.2 us; long route p95 82.8, 67.7, 39.1 us. The pair and long route timings vary by a factor of two
between runs on this PC (Docker Desktop VM). Treat them as an order of magnitude. The recorded file is the last run.
The lead's rerun alone replaces them.

The "cold load" number is not file I/O: the tile bytes are in memory and the number is `memcpy` plus
`dtNavMesh::addTile`. A file read is not in it.

## Failed checks, with cause

1. **Slope band** and **Steep toggle**. No polygon exists on the 48 degree segment, so the 48 degree probe finds
   nothing and the ramp queries end in `SnapFailed` (their end point is on that segment). Cause: the ledge filter
   `rcFilterLedgeSpans` removes those spans (`Recast/Source/RecastFilter.cpp:148`: a span whose accessible
   neighbours differ by more than `walkableClimb` is set to `RC_NULL_AREA`). Measured: tile A baked once with the
   filter skipped (diagnostic, `extra.ledgeFilterSkippedTileA`, never used for a recorded value) has 2 `Steep`
   polygons; the recorded bake has 0. The scene has 2 `Steep` triangles in total. The arithmetic behind it (derived,
   not measured): across a slope the four neighbours differ by 2 * tan(slope) * cs / ch cells, which exceeds 4 above
   about 43.8 degrees at cs = 0.4167 and ch = 0.2. The 40 degree segment survives, the 48 degree one does not, so
   with these settings `Steep` polygons cannot exist. The Steep toggle also cannot be tested in this scene. This is
   a scene and settings property that the Rust leg shares if its crate ports the same filter; it is not a harness
   defect. `avoidSteep` returns `SnapFailed` as well, which the check counts as a failure.
2. **Stress**. World 3 does not bake. Recast log: `rcBuildRegions: 1 overlapping regions.`, `rcBuildContours:
   Expanding max contours from 3458 to 6916.`, `rcBuildPolyMesh: Too many vertices 66926.`. The limit is
   `maxVertices >= 0xfffe` (`Recast/Source/RecastMesh.cpp:1014`), 65,534 per tile. Every stress query then reports
   `NeedTiles` (the harness calls a known tile that is not loaded `NeedTiles`); none of them has a result. The
   doorways, the stairs and the building probe are therefore unmeasured. The failure is in `rcBuildPolyMesh`, after
   0 ms of timed work in the record, and it is reproducible in every run.
3. **XY-only snap**. Fails only for `building_column` (world 3, no tile). `tunnel_column`, `bridge_column` and
   `elevator1_column` pass, each with its 2 levels (queryPolygons with a 0.5 yd horizontal box and the vertical
   range, then `closestPointOnPoly` on each result and a test that the XY is over the polygon). Detour has no single
   call that returns every level at an XY with unknown Z; the program composes it from these two calls
   (`Detour/Source/DetourNavMeshQuery.cpp:899` `queryPolygons`).
4. **Height sampling**. Pass condition: within 0.2 yd. `dtNavMeshQuery::getPolyHeight`
   (`Detour/Source/DetourNavMeshQuery.cpp:591`) minus the input surface, in yards: ramp 40 deg 0.392; ramp 48 deg no
   polygon; plinth 0.7 lip 0.350; plinth 0.9 lip 0.150; plinth 1.5 lip 0.150; deck 0.050; trench floor 0.050;
   blocked square 0.050; tunnel roof 0.050; tunnel floor 0.061. Two probes exceed 0.2 (the 40 degree ramp and the
   0.7 yd plinth) and one has no polygon. I did not find the cause of the 0.350 and 0.392 values.

## Choices where the shared rules left it open

- **Areas** come from the scene files. `rcMarkWalkableTriangles(50)` is called only to count disagreements
  (`classifierDiffers`: world 1 0, world 2 0, world 3 5; the 5 are in the stress tile).
- **Bake time** runs from `rcCreateHeightfield` to the end of `dtCreateNavMeshData`; the triangle selection is
  reported apart (`gatherMs`). `bakeMsMedian` is the median of the 10 world 1 runs (2 tiles, 5 runs each).
- **Tile bounds and border** follow `FORMAT.md`: bmin and bmax in Recast axes, expanded by `borderSize * cs` in x and z,
  `width = height = cellsPerTileSide + 2 * borderSize`. `rcRasterizeTriangles` gets `walkableClimb` as the merge threshold.
- **Convex volumes** are painted after `rcErodeWalkableArea` in file order with the rule of `FORMAT.md`
  (span `y` inside `[zMin, zMax]`, span centre inside the polygon), because the demo's `rcMarkConvexPolyArea`
  works on the compact heightfield the same way.
- **Polygon flags** `1 | (1 << area)`; the off-mesh connections get the flags of `scene.json`.
- **Queries** use one reused `dtNavMeshQuery` per world with 65,535 nodes, room for 4,096 polygons and 4,096
  corners. Status: `Complete` when the path reaches the end polygon without `DT_PARTIAL_RESULT`, else `Incomplete`.
  `SnapFailed` (no polygon near an end) and `NeedTiles` (the failed snap lies in a tile that is known and not loaded)
  are derived by the harness; Detour reports neither.
- **Pair timing** is the sum of the stage timers (both snaps, `findPath`, `findStraightPath`), after one untimed
  warm-up pass over the same pairs.
- **Probe rule.** `findNearestPoly` returns the nearest polygon whose bounding box overlaps the query box, even when
  its nearest point is outside the box (`Detour/Source/DetourNavMeshQuery.cpp:644-678`, the closest point is never
  tested against the half extents). A probe counts as found only when the returned nearest point is inside the half
  extents. Without this rule the two "no polygon in the hole" probes failed (a merged ground polygon whose box covers
  the hole). Both numbers are in the check detail.
- **Avoided rectangle** (Blocked): the path fails when its corridor holds an area 5 polygon or a corner lies more
  than one cell (0.4167 yd) inside the rectangle. A corner on the rectangle's edge is a path that walks around it.
  With the strict inclusive test the check failed on such a corner.
- **Lowest corner** (tunnel): `minCornerZAtMost` is evaluated on the corners and on the vertices of the corridor
  polygons. Detour's straight path has a corner only where the path turns in plan; the straight run down the ramp
  and along the tunnel floor had 2 corners, both at z -7.78 and -7.48 before this change, while the corridor holds the
  floor polygons at about -9.8. The scene's expectation (-9.35) cannot hold for a corner list.
- **Link wait**: this build has no virtual query filter (`DT_VIRTUAL_QUERYFILTER` is off), so a filter cannot add a
  time to one link. The harness raises the area cost of the link's area so that the link's priced length times the
  extra cost equals `wait * 7 yd/s` = 210. The priced length is the distance between the two stored vertices of the
  off-mesh polygon, 39.84 yd, not the scene's 40.0: Detour moves the connection ends onto the surface when it builds
  the links (`Detour/Source/DetourNavMesh.cpp:585`). The check allows 0.01 yd of float32 error on the difference.
  The cost reported is Detour's own node cost (`dtNodePool`).
- **Peak memory** is `ru_maxrss` of a child process that loads only world 1 and bakes one tile; the baseline after
  loading is reported (`bakePeakBaselineBytes`). No parallel-bake count is measured here; 12 GB / 70.9 MB is the
  arithmetic bound only.

## Source facts used

- Rasterization of a span: `smin`, `smax` rounding is in `Recast/Source/RecastRasterization.cpp` (see `FORMAT.md` for
  the line numbers the scene role found; not re-read here).
- Straight path with `DT_STRAIGHTPATH_AREA_CROSSINGS` adds a corner at each area change
  (`Detour/Source/DetourNavMeshQuery.cpp:1752` and following). Check "Area crossings" passes: the trench exit has 2
  corners plain and 3 with the option.
- The off-mesh area cost is applied by the cost of the connection polygon in `findPath`, not by a link-specific hook.

## Docker use

No bind mount. Per run: `docker volume create` is implicit in `docker create -v rbspike-cpp-build-<pid>:/build`, then
`docker cp -` of one tar of the program sources and the scene into the container, `docker start -a`, `docker cp` of
the results file out, `docker rm -f`, `docker volume rm`. All Docker commands have time limits; none timed out.

Removed at the end: containers `rbspike-cpp-<pid>` of each run and `rbspike-cpp-src`; volumes `rbspike-cpp-build-<pid>`
of each clean run and the development volume `rbspike-cpp-dev`. Left over from the first attempt and removed
at the start: containers `rbspike-cpp-54832`, `rbspike-cpp-probe`, `peaceful_poincare`, `adoring_chebyshev`,
`romantic_burnell` (all in state Created, from the hung bind mount) and volume `rbspike-cpp-build`.
Nothing named `wowmap` was touched. The upstream sources used for reading line numbers are copied to the scratch
folder `logs/spike/vendor/recast-1.6.0-src` (not in git).

## What I could not do or did not do

- The stress tile does not bake, so the stairs, the six doorways and the spiral have no C++ result.
- Windows fallback not built: Docker worked, so `reference-cpp-windows.json` does not exist.
- No Debug build, no sanitizer run, no second compiler.
- Byte identity of tiles between runs is not compared (polygon counts of the n = 1280 tile A were equal in the
  three runs).
- ruff was not run on `run_leg_cpp.py` (not installed on this PC); the C++ is clean under `-Wall -Wextra -Wpedantic -Werror`.

## Problems in other roles' files

- `scene.json`: `minCornerZAtMost` on `w1_tunnel_through` (-9.35) cannot be evaluated on a straight path corner list
  (see "Lowest corner").
- `scene.json`: the Steep expectations (`w1_ramp_up_default`, `ramp_seg2_mid`) cannot hold with `walkableClimb` 4 and
  `ch` 0.2 at `cs` 0.4167 in a ledge-filtered build (failed check 1). The scene's `FORMAT.md` claim "gradient below 0.2"
  is already noted by the scene role as loose.
- `scene.json`: the two hole probes expect "no polygon" but Detour returns a polygon outside the box (probe rule above);
  the expectation needs the box test.

## Follow-up: like-for-like measurements

`main.cpp` `runFollowup` writes `extra.followup` and the added fields of `extra.pairQueryDetail` and
`extra.longRouteDetail` (`plainStraightTotalUs*`, `areaCrossingsTotalUs*`, `incomplete`).

- Pair timing: `PathRunner::run(..., timeCrossings = true)` times the plain `findStraightPath` and then a second one
  with `DT_STRAIGHTPATH_AREA_CROSSINGS` (`nav.cpp`); totals are snap + path + the respective straight time (sum of
  the stage timers, as before).
- Stress variants: a is world 3 cut at the first `slivers` triangle (one tile, 1280 cells); b is the full triangle
  set in 4 x 4 tiles of 320 cells, tile origin and extent as `Sample_TileMesh.cpp:736-752`, border and padded
  bounds as in `bake.cpp` (`config.borderSize`, `selectTriangles`). Both legs read the same 1,000 pairs from
  `scene/world3.stress-pairs.json`.
- Height sampling uses `queryPolygons` over a 0.01 yd column plus `getPolyHeight`, on the 2,000 pair ends of world 1.
- Tile area: shoelace area of each ground polygon in the Recast xz plane, from the loaded `dtMeshTile`.
