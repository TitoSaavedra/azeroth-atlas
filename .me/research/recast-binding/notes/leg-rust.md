# Rust leg: `navmesh-rs =0.2.6`

Package `scripts/spike/`, runner `scripts/run_leg_rust.py`, results `results/navmesh-rs-windows.json` and
`results/navmesh-rs-linux.json`. Both results come from the second attempt, produced by the runner from a clean work
folder. Timings were taken while no other agent was building, but another process may have been active; the lead's
rerun is the record.

Crate facts cite the 0.2.6 tarball in the cargo registry (`navmesh-rs-0.2.6/`). Upstream C++ facts are not cited
here: the C++ leg owns them.

## Toolchain

- Windows: `rustc 1.96.0 (ac68faa20 2026-05-25)`, host `x86_64-pc-windows-msvc`, through `mise exec`.
- Linux: image `rust:1.96.0` (digest `sha256:58fe97504a0e4cbba5d85599619a589923d3e779472a6fb0840d58d1c4ba99d7`),
  `cargo 1.96.0`; the Docker engine has 6 CPUs and 8 GB.
- Release profile: the package copies the workspace root's `[profile.release]` (`lto = true`, `codegen-units = 1`),
  so the timings match what the product builds.
- Build settings: the crate's `BakeConfig` defaults for everything the scene does not set. The defaults that matter
  (`src/bake.rs:185-205`): watershed partition, all three span filters on (`filter_low_hanging`, `filter_ledge`,
  `filter_low_height`), `links: None`, no strict triangulation. The order of the stages is `bake/task.rs:405-500`:
  low hanging obstacles, ledge spans, low height spans, compact heightfield, erosion, convex volumes in file order,
  distance field, regions, contours, polygon mesh, detail mesh, DNAV bytes with 64-bit refs (`polyref64`).

## What ran

`run_leg_rust.py --platform windows` and `--platform linux` (the Linux run uses `docker create`, `docker cp`,
`docker start -a`, `docker cp`, `docker rm`; no host folder is mounted; every docker command has a time limit and a
log). Subcommands, each its own process: `bake`, `check`, `query`, `long-route`, `cold-load`, `churn`, `stress`,
`sweep`, `export-metrics`. `dump` and `route` are diagnostics (list polygons near a point, print one path). Windows
also runs `cargo deny` once.

Diagnostic switches, never used for a result: `SPIKE_NO_LEDGE=1` (ledge filter off; the runner reruns the world 1
bake and checks with it and stores the outcome under `extra.runner.ledgeFilterOffDiagnostic`), `SPIKE_DIAG_RADIUS`,
`SPIKE_DIAG_MIN_REGION`.

## Outcome by check

| Check | Windows | Linux |
|---|---|---|
| Classifier | pass (0 of 916,784 triangles differ) | pass |
| Slope band | **fail** | **fail** |
| Steep toggle | **fail** | **fail** |
| Step height | pass | pass |
| Bridge | pass | pass |
| Blocked | pass | pass |
| Tunnel | pass | pass |
| Off-mesh, one tile | pass | pass |
| Off-mesh, two tiles | pass | pass |
| Cross-tile stitch | pass | pass |
| Lazy load | pass | pass |
| Area crossings | pass | pass |
| Height sampling | **fail** | **fail** |
| XY-only snap | pass | pass |
| Thread safety | pass | pass |
| Stress | **fail** | **fail** |
| Platforms | pass (0 of 15 tiles differ in polygons per area and vertices; 0 of 33 queries differ in corner count; tile bytes identical, 0 of 15 differ) | pass |
| Bake time (median of 5, world 1) | 1,305 ms (limit 5,000) | 1,267 ms |
| Bake peak memory (one tile) | 72.7 MiB (limit 1 GiB); 169 parallel bakes fit in 12 GiB | 70.1 MiB; 175 |
| Tile bytes | largest 83,100 (worlds 1 and 2; limit 1 MiB) | same |
| Cross-tile query p95 | 21.7 us (limit 2,000 us) | 20.6 us |
| Query object p95 (65,535 nodes) | 983 us (limit 1,000 us; passes with 1.7% margin) | 89.5 us |
| Tile load p95 | 256 us (limit 10,000 us) | 208 us |
| Cold load, 12 tiles | total 3.05 ms, per tile median 237 us, p95 377 us | total 2.86 ms, median 235 us, p95 272 us |
| Long route p95 | 47.2 us (limit 20,000 us); 200 of 200 `Complete` | 40.2 us; 200 of 200 |
| Churn | **fail** on the process working-set rule | pass |
| Resolution sweep | n=1280: 1,327 ms, 287 polys, 83,100 B; n=2000: 3,510 ms, 291 polys, 88,320 B | 1,300 ms / 3,473 ms |
| Licence audit | exit 0 | not run (cargo-deny is not in the image) |

Query numbers are small because the scene's navmesh is small (287 and 128 polygons per world 1 tile, 64 per world 2
tile). They say nothing about a real, dense tile.

## Failed pass conditions

1. **Slope band** and **Steep toggle** (both platforms). The 48 degree ramp segment has no polygon
   (`ramp_seg2_mid`: none, expected `Steep`). The ramp up is `Incomplete` with 0 polygons under both filters. Cause,
   measured: with the ledge filter off (`SPIKE_NO_LEDGE=1`, everything else equal) both checks pass (48 degree segment
   `Steep`, default path `Complete` with 6 polygons and 61.2 yd, `avoidSteep` `Incomplete`). Cause, by source:
   `filter_ledge_spans` marks a span unwalkable when `highest_trav - lowest_trav > walkable_climb`
   (`recast/heightfield.rs:626-627`). Over the four neighbours, a 48 degree slope changes height by about
   `2 * cs * tan(48) / ch = 4.6` cells across a span, above the climb of 4. The same rule removes slopes above about
   43.8 degrees at these cell sizes, so the 46 to 50 degree band cannot survive the standard filters at
   `cs = 0.4167`, `ch = 0.2`, climb 4. Whether upstream C++ behaves the same is for the C++ leg to show.
2. **Height sampling** (both platforms). Ten feature probes: the 48 degree probe has no polygon, so its error is
   infinite. Over 2,000 terrain samples (the pair ends) the navmesh surface is above the input by a mean of 0.304 yd
   (median 0.308, p95 0.501, max 0.826); 1,698 of 2,000 are above 0.2 yd. No sample was without a polygon. The
   surface read is `closest_point_on_poly` over the detail mesh (`detour/query.rs:539-548`); `poly_height`
   (`detour/query.rs:566`) is the other public route. I did not find the cause of the +0.3 bias; the span tops are
   rounded up to `ch = 0.2` and a span covers a whole cell, but I did not separate those from the detail mesh.
3. **Stress** (both platforms). The one-tile bake of world 3 fails after 2.8 s (Windows) and 2.4 s (Linux) with
   `FormatLimit("too many vertices for a polygon mesh")`, from `recast/mesh.rs:93-95`: the summed contour vertices
   reach 0xfffe. The same bake without the last triangle group (`slivers`, 42,267 triangles) succeeds in 1.9 s:
   21,629 polygons, 3,753,512 bytes (under the 4 MiB limit). The other 173,269 triangles bake. On that variant: all
   five stair queries are `Complete` (73 to 133 yd paths, from the ground floor to each of floors 1 to 5); the 2.4
   yd doorway between rooms 1 and 2 and the 2.4 yd entry door are `Complete`; the doorways of 1.6, 1.2 and 0.8 yd are
   `Incomplete`; the spiral ramp is `Incomplete` (4 polygons, 6 yd). With the full triangle set cut into 4 x 4 tiles
   (320 cells each) the bake works (1.5 s) but no stair query completes (0 of 5) and the entry door is `Incomplete`.
   Diagnostics on the no-slivers variant, not in the results files: with `SPIKE_DIAG_RADIUS=0` the 1.6 and 1.2 yd
   doorways become `Complete`, the 0.8 yd doorway and the spiral stay `Incomplete`. I did not find why a 1.6 yd gap
   (3.8 cells) is not passable with a radius of one cell. The check fails because the plain bake errors; the numbers
   above say what works around it.
4. **Churn, Windows only.** 10,000 `unload` + `prepare_tile` + `commit` cycles: no error, salt headroom 65,534 before
   and after, adapter resident bytes 287,952 before and after. The process working set grows from 8,196,096 to
   8,994,816 bytes (+9.75%, limit 5%). After 40,000 cycles it is +8.42%: the growth stops in the first cycles and does
   not continue. Linux: +3.40% (RSS), pass. The rule as written measures the process, so the Windows result is a fail;
   the adapter's own accounting shows no growth.

## `route` and `dynamic` at source level

Not run: the long-route pass condition held without `route`, and the brief asks for the feature measurement only when
that line fails. Everything below is from reading the 0.2.6 tarball.

`dynamic` (`src/dynamic/mod.rs`, 433 lines; `snapshot.rs`, 336; `Cargo.toml` feature `dynamic = ["detour"]`):
- Public items: `ModifierId`, `Selector` (`Prism`, `DetailPrism`, `Links { user_id_min, user_id_max }`, `mod.rs:23-65`),
  `Effect` (`ClearFlags(u16)`, `SetFlags(u16)`, `SetArea(u8)`, `mod.rs:73-80`), `SelectionReport`, `ModifierSpec`,
  `DynamicLayer` (`new`, `get`, `upsert`, `remove`, `set_enabled`, `mod.rs:175-295`), `PolyBaseEdit`, byte snapshot
  `to_bytes`/`from_bytes`/`digest` (`snapshot.rs:204-218`).
- It changes flags and areas of baked polygons, by prism or by off-mesh user id range. It has no time or additive
  cost field. A gate (`ClearFlags`) can switch an elevator link off. An elevator wait cannot be carried as seconds:
  the only cost lever is `SetArea`, which changes the per-area multiplier that `DefaultFilter::cost` applies to the
  link's length (`detour/query.rs:96-99`: `vdist(pa, pb) * area_cost[area]`). The spike carries the wait in a custom
  `QueryFilter` instead (`cost` adds a constant on `POLYTYPE_OFFMESH_CONNECTION` polygons); the cost reported for the
  link query rose from 55.84 to 265.84 units with a 30 s wait at 7 yd/s.

`route` (`src/route/`, 5,972 lines with `dynamic`; feature `route = ["dynamic"]`):
- What it is: sector summaries (`'DNSS'`) and a super-sector graph (`'DNSR'`) built bake-side from tile bytes
  (`summarize_tiles`, `SectorCollector`, `route/mod.rs:1-30`), plus `RouteAtlas`, `Navigator` and `RouteState`
  (`route/navigator.rs:63`, `835`, `314-327`). Defaults: 8 x 8 tiles per sector, 8 x 8 sectors per super-sector
  (`mod.rs:81-100`).
- Long ground routes: it is built for them. A request plans over the region graph, then refines one live corridor
  window at a time. The Detour node pool per window must hold the largest sector's polygon count and is at most
  65,535 (`navigator.rs:853-868`).
- Cold tiles: `RouteState::Waiting(SectorKey)` ("refinement resumes after the named sector's tiles arrive",
  `navigator.rs:314-327`), so it names the sector to load.
- Constraints: summaries are bound to one `DefaultFilter` profile (`profile_hash`, `mod.rs:150-165`); a custom
  `QueryFilter` chooses its own id. `RouteAtlas::new` returns `Error::MeshChanged` unless the graph is the current
  result for this mesh, epoch, profile and (with `dynamic`) state epoch (`navigator.rs:77-120`), and `update` returns
  `MeshChanged` when the navmesh epoch moved (`navigator.rs:1033-1040`). Whether a tile commit moves that epoch
  was not read; it decides whether `route` survives an LRU that loads and unloads tiles.
- What was not tested: any run of it. It would add a bake output (summary records per sector) and a second query path
  to the router.

## Differences from memo section 4.2

- Bake: the adapter uses `GridLayout::new(origin, max_y, tiles_x, tiles_z, cfg)` (`bake/manifest.rs:140`), one layout
  per tile with its own vertical range, and `BakeJob::new(source, cfg, layout, keys, options)` with a
  `step(&mut Budget)` loop and `next_ready()` (`bake/job.rs:327,469,626`). `Budget::unlimited()` and `Progress::Done`
  come from the crate root. The memo's `bake_tile` signature takes no vertical range; the spike's takes `z_min` and
  `z_max`.
- Geometry source: the crate's `GeometrySource` has three methods (`triangles`, `volumes`, `off_mesh`) over Recast-frame
  boxes and sinks (`TriangleSink::push(id, [[f32;3];3], Option<u8>)`, `VolumeSink::push(id, verts, hmin, hmax, area)`,
  `OffMeshSink::push(id, start, end, radius, flags, area, bidirectional, user_id)`, `bake/source.rs:144,253`;
  `OffMeshSink::push` at `:388`). Ids must ascend per sink. The memo's `CollisionSource` with `AreaPaint` and
  `OffMeshLink` is a wrapper the adapter supplies. Its `triangles` hook converts a Recast box back to frame F; the
  vertical bound of that box is not used for selection.
- `TriangleOut::push` takes `Option<u8>` here, not `Option<SurfaceArea>`: the scene's area ids are read as given.
- `NavQuery::path` returning `NeedTiles`: the crate returns `(Status, Vec<TileKey>)` from `find_path_report`
  (`detour/query.rs:1135-1153`) and sets `Status::UNLOADED_BORDER`; the adapter maps that to `NeedTiles`. The
  frontier lists tiles that are known and not resident and touch an expanded polygon.
- `PathCorner.link_user_id` has no equivalent in the crate: a straight-path corner carries flags and a polygon ref,
  and the user id is read with `off_mesh_connection_by_ref` (used at `adapter.rs:1200`).
- Area changes along a path: needs the option `STRAIGHTPATH_AREA_CROSSINGS` (`detour/mod.rs:116-117`) on
  `find_straight_path` (`detour/query.rs:1575`). The memo does not list it.
- Height and XY-only snap are not in the memo. The crate has no XY-only nearest query: `find_nearest_poly` takes a
  3D box (`detour/query.rs:716`). The adapter lists every level through `query_polygons_with` (`:583`) with a thin
  box and a tall vertical range, then `closest_point_on_poly` per polygon (`:539`).
- `NavWorld::unload` returns `UnloadedTile` (`detour/navmesh/stream.rs:777`) rather than a byte count; `salt_headroom`
  is `detour/navmesh/replace.rs:134`.
- `max_nodes` is a `usize` argument up to 65,535 (`detour/query.rs:190`); the memo says `u16`.
- Thread safety: `NavMesh`, the adapter's `NavWorld` and `PreparedTile` are `Send + Sync` (compile-time check).
- Tile file: the spike writes a 32-byte header (magic `NSPK`, world, tile, settings hash) before the DNAV bytes. The
  settings hash is FNV-1a 64 of the settings; the memo's header fields are otherwise untested.

## Surprises and inputs that cause them

- `NavMeshQuery::new` with 65,535 nodes costs 983 us p95 on Windows and 89.5 us on Linux, against 75 us and 4.8 us at
  4,096 nodes. A router that builds one per request on Windows is at the 1 ms limit.
- A bake with 150,000 difficult triangles stops with an `Err`, not a panic, at the vertex limit (above). No panic
  occurred in any run.
- The 46 to 50 degree band is removed by the ledge filter (above).
- Narrow doorways (1.6 yd and below at `cs = 0.4167`) are not passable although the agent diameter is 0.8 yd.
- `cargo deny` printed 10 warnings, all `license-not-encountered` (licence allowances in `deny.toml` that this tree
  does not use). Advisories, bans, licences and sources are `ok`; exit 0.

## Things in other roles' files

- `scene/FORMAT.md` says the world 1 relief gradient is below 0.2; the scene role's own report measured a maximum
  terrain slope of 17.09 degrees (gradient about 0.31). The wording is loose; no check uses it.
- World 3 as one tile cannot be baked by this crate at `n = 1280` because of the `slivers` group, so the scene's
  stress queries run on the variant above. The queries `w3_door_1.6`, `1.2`, `0.8` and `w3_spiral_up` carry no pass
  expectation; the report names the outcome.

## Everything I could not do

- Run the crate's `route` feature (not required by the pass line).
- Find the cause of the +0.3 yd height bias, of the 1.6 yd doorway failure and of the spiral failure.
- Run cargo-deny on Linux (not installed in the pinned image; one Windows audit stands for both).
- Compare with the C++ reference (the `compare` role).

## Docker objects

Created by this role: container `rbspike-rust-<pid>` per Linux run, removed by the runner (`docker rm -f`). No
volume was created. Left by the first attempt of the C++ role, not touched: containers `rbspike-cpp-54832` and
`rbspike-cpp-probe` (both `Created`, never started) and volume `rbspike-cpp-build`.

## Follow-up: like-for-like measurements

Subcommand `followup` (`scripts/spike/src/followup.rs`), run by `run_leg_rust.py` after `stress`; output under
`extra.followup` of the results file, pair timings under `extra.pairs` (`plainStraightPathUs`,
`areaCrossingsStraightPathUs`). Seeded stress pairs: `scene/world3.stress-pairs.json` from `scripts/gen_stress_pairs.py`.

- Pair timing: per pair one pass of two snaps and the path, then the plain straight path, then the straight path with
  `STRAIGHTPATH_AREA_CROSSINGS`; the two totals add each straight-path time to the same snaps-plus-path time.
- Stress variants run under world ids 31 (one tile without `slivers`) and 32 (4 x 4 split) so their tile files do not
  collide. `SPIKE_DIAG_DROP=<group,...>` drops groups from variant b; diagnostic only, never in a results file.
- The 0 of 5 stair queries on variant b come from the `slivers` group, not from the tile cut: with `slivers` dropped
  from the 4 x 4 split all 5 stair queries and the entry door are `Complete` (21,934 polygons); dropping `huge_triangle`
  or `islands` + `walls` changes nothing; dropping all five difficult groups (`slivers`, `zero_area`, `duplicate`,
  `coincident`, `reversed`) also gives 5 of 5. The C++ leg gives the same statuses and the same per-query polygon
  counts on variant b, so the legs do not differ there. Slivers are horizontal triangles 1 to 20 yd long and 1e-4 to
  1e-2 yd wide at random heights from -3 to 6 yd (`gen_scene.py:1469-1477`).
- Tile cut conformity with upstream `Sample_TileMesh.cpp`: border `walkableRadius + 3` cells (`:826`; here
  `links.rs:149-158` of the crate gives 1 + 3 = 4 with no links), bounds expanded by `borderSize * cs` (`:855-858`;
  crate `bake/manifest.rs:290-314`), every triangle overlapping the padded bounds (`:893-899`; harness
  `adapter.rs` `SceneSource::triangles`).
