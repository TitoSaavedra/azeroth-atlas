# Scene format

Synthetic data only. `scripts/gen_scene.py` writes every file here; `scripts/check_scene.py` verifies them.
The `.bin` files are not committed (regenerate them). `scene.json` is committed and carries the sha256 of each
`.bin`, so a reader can tell that its regenerated files match. `scene.json` holds no date, path or machine
information, and two runs give byte-identical output.

## Files

| File | Content |
|---|---|
| `world<N>.vertices.bin` | `N` vertices, each three `f32` (x, y, z) in frame F. Little-endian, no header, 12 bytes per vertex. |
| `world<N>.triangles.bin` | `M` triangles, each three `u32` vertex indices. Little-endian, no header, 12 bytes per triangle. |
| `world<N>.areas.bin` | `M` bytes, one `u8` area id per triangle, in triangle order. |
| `scene.json` | Everything else. Counts, sizes and hashes of the files are in `worlds[].files`, `vertexCount`, `triangleCount`. |

`N = 1, 2, 3` (world 1: two tiles, world 2: twelve tiles, world 3: one stress tile).

## Frame and units

- Unit: yard. Frame `F`: `x` north, `y` west, `z` up, right-handed. Every coordinate in every file is in `F`.
- To Recast's Y-up frame: `recast = (F.y, F.z, F.x)`. Back: `F = (r.z, r.x, r.y)`. This is a cyclic permutation:
  winding and handedness do not change. A triangle is wound so that its normal `(b-a) x (c-a)` points up (`+z`
  in F, `+y` in Recast) for a surface that faces up.
- `origin` of a world is its south-east corner in F: `(origin.x, origin.y)`. South is low `x`, east is low `y`.
- Tile size `tileSizeYd = 533.3333` (the double `533.3333`, not `1600/3`). Tile `(tx, ty)` covers
  `x in [origin.x + ty*T, origin.x + (ty+1)*T]` and `y in [origin.y + tx*T, origin.y + (tx+1)*T]`. `tx` counts
  along Recast `x` (F.y, west), `ty` along Recast `z` (F.x, north).
- `halfExtents` of a query: `{horizontal, vertical}`; Recast half extents are `(horizontal, vertical, horizontal)`.

## Tiles and the triangles of a tile

`worlds[].tiles[]`: `tx`, `ty`, `boundsF {xMin,xMax,yMin,yMax}`, `zMin`, `zMax` (yards, multiples of `ch = 0.2`
from datum `z = 0`), `zMinCells`, `zMaxCells` (the same as integers), and
`trianglesOverlappingExpandedBounds`, the count a reader must reproduce.

A tile is built from every triangle whose footprint overlaps its bounds expanded by `haloYd = borderSize * cs`
(`settings.haloYd`). Test, in float64 after widening the float32 vertices, inclusive:
`tri.maxX >= xMin - halo && tri.minX <= xMax + halo && tri.maxY >= yMin - halo && tri.minY <= yMax + halo`
(same for y). Height is not part of the test: the tile's `zMin`/`zMax` clip the heightfield.

Recast tile box: `bmin = (yMin - halo, zMin, xMin - halo)`, `bmax = (yMax + halo, zMax, xMax + halo)` in Recast axes,
`cs` cells wide, `settings.cellsPerTileSide + 2 * borderSize` cells per side.

## Areas, slope rule and flags

Areas: `0` not walkable, `1` Ground, `2` Steep, `3` ShallowWater, `4` DeepWater, `5` Blocked, `6` Elevator.
The generator stores the area of every triangle. Rule, in float64 from the stored float32 vertices:
`n = (b-a) x (c-a)`. If `|n|` is not finite or `|n| <= 1e-12`: area 0. Else `slope = acos(nz / |n|)` in degrees
(a downward facing triangle has a slope above 90, so area 0). `slope <= 46`: 1. `46 < slope <= 50`: 2. Above 50: 0.
Worlds 1 and 2 have no degenerate triangle and no triangle within 1 degree of 46 or 50 (asserted by both scripts).
Areas 3 to 6 are not in the triangle file: DeepWater and Blocked come from `convexVolumes`, Elevator from links.

Polygon flags in both legs: `1 | (1 << area)` for areas 1 to 15. `filters` in `scene.json`: `includeFlags`,
`excludeFlags` (integers: default `32`, avoidSteep `36`), `areaCost` per area, `unlistedAreaCost`, and
`referenceSpeedYdPerSecond = 7.0` (used to turn a link wait in seconds into the cost unit).

## settings and sweepSettings

Integer voxel values are given; never recompute them. `settings` is `n = 1280`: `cellSizeYd = 533.3333/1280`,
`cellHeightYd 0.2`, `walkableHeight 10`, `walkableClimb 4`, `walkableRadius 1`, `borderSize 4`, `maxEdgeLen 28`,
`maxSimplificationError 1.3`, `minRegionArea 64`, `mergeRegionArea 400`, `maxVertsPerPoly 6`,
`detailSampleDist 2.4999998`, `detailSampleMaxError 0.2`. `sweepSettings` is `n = 2000` with the same agent in
yards: `walkableRadius 2`, `borderSize 5`, `maxEdgeLen 45`, `minRegionArea 156`, `mergeRegionArea 977`
(`round(base * (2000/1280)^2)`, same world area), `detailSampleDist 1.6`. `settingsSource` cites the upstream
file and line (tag `v1.6.0`, commit `6dc1667f580357e8a2154c28b7867bea7e8ad3a7`) for every value.

## Voxel arithmetic behind the step test

Upstream rasterization rounds a span to `smin = floor(h / ch)` and `smax = ceil(h / ch)` with `h` the height above
the tile's `zMin` (`RecastRasterization.cpp:445-446`). The compact span `y` is that `smax` (`Recast.cpp:473`) and
two spans connect when `|y_a - y_b| <= walkableClimb` (`Recast.cpp:517`; the low hanging filter compares `smax`
the same way, `RecastFilter.cpp:48`). A lip of 0.7 yd is 3.5 cells and 0.9 yd is 4.5 cells against a climb of 4, so
the result depends on the sub-voxel offset of the ground. The flat ground of the scene is `padZ = 0.15` yd, which
is `0.75` of a cell above a multiple of `ch` for every tile `zMin` used (`-320`, `-20`, `-60`, `-120`). Result:
ground `smax = n + 1`; the 0.7 lip top is 4 cells above (connects), the 0.9 lip top is 5 above (does not), the 1.5
lip is 8 above. `check_scene.py` asserts these numbers and that the ground fraction is between 0.2 and 0.8.

## scene.json top level

`schema`, `seed`, `units`, `frame`, `areas`, `slopeRule`, `flagsRule`, `filters`, `settings`, `sweepSettings`,
`settingsSource`, `worlds[]`. A world has: `id`, `name`, `origin`, `tilesX`, `tilesY`, `files`, `vertexCount`,
`triangleCount`, `trianglesByArea`, `groups[]` (`name`, `firstTriangle`, `triangleCount`: contiguous triangle
ranges per feature, so a check can measure from geometry), `tiles[]`, `convexVolumes[]`, `offMeshLinks[]`,
`features`, `polygonProbes[]`, `xyProbes[]`, `queries[]`, `pairs`.

- `convexVolumes[]` (file order = painting order): `name`, `area`, `zMin`, `zMax`, `polygonF` (`[x, y]` pairs in F, convex,
  any winding). A span is painted when its `y` is inside `[zMin, zMax]` and its centre is inside the polygon.
- `offMeshLinks[]`: `userId`, `aF`, `bF` (the lower end is `a`), `radius`, `bidirectional`, `area`, `flags`, `lowerTile`,
  `upperTile`.
- `polygonProbes[]`: `x, y, z` (F), `horizontalRadius`, `zTolerance`, `expectArea`. `expectArea` is the area of the
  navmesh polygon found by a nearest-polygon query with half extents `(horizontalRadius, zTolerance)`. `null` means
  no polygon exists inside that box.
- `xyProbes[]`: `x, y`, `verticalRangeYd`, `expectLevels[] {z, area}`: the walkable levels a query with unknown Z must
  return within that range above and below.
- `queries[]`: `name`, `world`, `purpose` (the check it serves), `filter`, `start`, `end` (F), `halfExtents`,
  `straightYd`, optional `tilesUnloaded` (tile `[tx, ty]` pairs that are known but not loaded), optional
  `linkWaitSeconds`, and `expect` (below).
- `pairs`: `info` and `list` of `[sx, sy, sz, ex, ey, ez]` in F. World 1: 1,000 pairs, each starts in tile A and ends in
  tile B, so every query crosses the border (start `y` in `[T-400, T-6]`, end in `[T+6, T+400]`, outside every flat
  zone). World 2: 200 pairs at least 5,000 yd apart (start `y` in `[10, 1000]`, end at least 5,000 yd further west).
  `z` is the height of the terrain triangle mesh at the point.

`expect` keys: `status` (`Complete`, `Incomplete`, `NeedTiles`), `statusIn`, `usesLink` (user id or `null`),
`areasVisitedInclude`, `areasVisitedExclude`, `passThrough[] {x, y, z, radius, zTolerance}` (some corner or corridor
polygon must come within that box), `minCornerZAtMost`, `minCornerZAtLeast`, `tilesNeeded`, `avoidRectF`
`[xMin, xMax, yMin, yMax]`, `ifComplete {lengthRatioMinAgainst, ratio}`, `crossesBorderTile`, `afterLoadingSameAs`,
`costExceedsQueryOf` with `extraCostAtLeastYd`. A key a leg cannot evaluate is reported as such, not guessed.

## Geometry by world

All dimensions are exact; the generator removes whole terrain cells under a hole and re-tiles the rest of those
cells with flat quads (`ring_<name>` groups), so no dimension is rounded to the 4.1667 yd terrain cell.

World 1 (origin `(1000, -2000)`, tile A `(0,0)`, tile B `(1,0)`, B is west of A):

- Terrain: 128 x 128 cells per tile, 4 triangles per cell around a centre vertex, cell `T/128`. One smooth seeded
  relief function (gradient below 0.2, flat `padZ` zones around every feature) is used by both tiles, so the terrain
  is continuous over the border.
- Tile ranges: A `[-320, 80]`, B `[-20, 380]`. B is exactly 300 yd above A. The brief leaves open whether the offset applies to
  the terrain or to the range. This scene offsets the ranges and keeps one continuous terrain, because a raised slab
  could not be reached by a ramp whose 52 degree segment has no polygons. Both ranges contain all terrain.
- Ramp (`features.ramp`): a 40 yd wide slab, 0.3 yd thick, three segments of 30 yd along the slope at 40, 48 and 52
  degrees, foot 40 yd before the tile border; the border lies inside the 48 degree segment. Segment areas: 1, 2, 0.
- Plinths: three 10 x 10 yd boxes with lips 0.7, 0.9, 1.5 above `padZ`.
- Link 1: a 30 x 30 yd slab 40 yd above a flat ground pad, link ends 0.3 yd above each floor (`userId 1001`). The
  lower floor is the flat pad itself.
- Trench: exact hole 140 x 20 yd (`features.trench`), 15 yd deep, 30 yd end ramps (26.57 degrees), a 6 x 28 yd deck 1
  yd thick, top 2 yd above the banks, 20 degree wedge ramps at both ends. Volume `trench_deepwater` (area 4) covers the
  flat floor and stops below the deck.
- Blocked square: 20 x 20 yd convex volume, area 5.
- Tunnel: two exact 12 x 12 yd holes, 30 yd clear distance between them (42 yd centre to centre; the brief says
  "30 yd apart" and leaves open which), a floor 10 yd below the surface, 6 yd wide, 4 yd high under the covered part,
  25 degree ramps from each hole.
- Link 2 (`userId 1002`): lower end on tile A ground, upper end on a slab in tile B, 40 yd above the ground.

World 2: origin `(-500, -3000)`, tiles `(0..11, 0)`, relief gradient bound below 0.35, no slope above 30 degrees,
every tile `[-60, 60]`. Cold load order: `features.coldLoadOrder`.

World 3 (stress, origin `(250, 750)`, tile `[-120, 120]`): 65,536 terrain triangles (group `terrain`) followed by exactly
150,000 difficult triangles (`features.difficult`): the six-storey building (floors 4 yd apart, 13 stair treads of 0.3 yd per
flight, the last 0.1 yd below the next floor, walls 0.3 yd thick, four doorways 2.4, 1.6, 1.2, 0.8 yd in a row of
rooms R1 to R5 on the ground floor, a 2.4 yd entry door), a 1.5 turn spiral ramp, 500 islands, 60 near-vertical
walls, one triangle larger than the tile, 20,000 zero-area triangles, 30,000 duplicated, 20,000 coincident and
30,000 reversed-winding terrain triangles, and slivers for the rest. World 3 has no timing pairs.

## Settings the brief left open (recorded choices)

1. The 300 yd offset applies to the ranges, not to the terrain (above).
2. "30 yd apart" is the clear gap between the holes.
3. The lower floor of link 1 is a flat pad, not a separate box.
4. Query endpoints are on terrain or on features, at least 2 yd below any ceiling, with a walkable ring of radius 0.8 yd
   (twice the agent radius); `check_scene.py` asserts it.
5. Ground at `padZ = 0.15` yd (voxel arithmetic above).
