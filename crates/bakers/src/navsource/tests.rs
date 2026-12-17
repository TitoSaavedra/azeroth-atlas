//! Golden tests of the navmesh source on synthetic scenes, from a collision gather to a path.
//!
//! Every scene is built in code (see `testkit`) with its own literal settings; nothing is read from disk.

use navmesh::{
    AdtKey, BakeBox, BakeLimits, CollisionSource, NavError, NavQuery, NavSettings, NavWorld,
    OffMeshLink, PathCorner, PathOutcome, SurfaceArea, WorldPoint, audit, bake_adt,
};

use super::testkit::{
    self, EAST_ADT, Rect, adt, bake_world, complete_corners, default_cost, is_complete, length,
    path_between, probe, profile, pt, settings, surface,
};
use super::{InputSource, InputTriangle, NavInputItems, NavSource};
use crate::collision::{HoleChunk, LiquidClass, LiquidSource, TileCollision, TriangleSource};

/// The agent of most scenes: radius 1 cell, height 8 cells.
fn agent() -> NavSettings {
    settings(8)
}

/// The bordered box of a rectangle of the scene, for asking a source for its items.
fn box_of(rect: Rect) -> BakeBox {
    BakeBox {
        min_x: f64::from(rect.0),
        min_y: f64::from(rect.1),
        max_x: f64::from(rect.2),
        max_y: f64::from(rect.3),
    }
}

/// The box that holds the whole ground of the scenes.
fn everything() -> BakeBox {
    box_of(testkit::GROUND_AREA)
}

/// Builds the source of a gather with no links.
fn source<'a>(tc: &'a TileCollision, settings: &NavSettings) -> NavSource<'a> {
    NavSource::new(tc, &[], settings).expect("the gather is valid")
}

/// The areas of the corners of a path.
fn areas(corners: &[PathCorner]) -> Vec<SurfaceArea> {
    corners.iter().map(|corner| corner.area).collect()
}

/// Whether the point lies inside the rectangle shrunk by `margin` yards on every side.
fn inside(rect: Rect, margin: f32, point: WorldPoint) -> bool {
    point.x > rect.0 + margin
        && point.x < rect.2 - margin
        && point.y > rect.1 + margin
        && point.y < rect.3 - margin
}

/// The highest height sampled every yard along a complete path.
fn highest_sample(world: &navmesh::NavWorld, outcome: &PathOutcome) -> f32 {
    let PathOutcome::Complete {
        corners, corridor, ..
    } = outcome
    else {
        panic!("the path is not complete: {outcome:?}");
    };
    let query: NavQuery<'_> = world.query(4_096).expect("the query builds");
    let samples = query
        .sample_heights(corridor, corners, 1.0)
        .expect("the heights are sampled");
    samples
        .iter()
        .map(|sample| sample.point.z)
        .fold(f32::MIN, f32::max)
}

#[test]
fn g5_impassable_polygons_cover_the_chunk_and_nothing_else() {
    let tc = testkit::impassable_scene();
    let probe = probe(&tc, &agent());
    let inside_points = [
        (-83.3, -83.3),
        (-99.0, -99.0),
        (-67.7, -67.7),
        (-99.0, -67.7),
        (-67.7, -99.0),
    ];
    for (x, y) in inside_points {
        let found = surface(&probe, x, y, 0.0).expect("a polygon is over the chunk");
        assert_eq!(found.0, SurfaceArea::Impassable, "({x}, {y})");
    }
    let outside_points = [
        (-101.0, -83.0),
        (-65.7, -83.0),
        (-83.0, -101.0),
        (-83.0, -65.7),
        (-110.0, -110.0),
    ];
    for (x, y) in outside_points {
        let found = surface(&probe, x, y, 0.0).expect("ground lies around the chunk");
        assert_eq!(found.0, SurfaceArea::Ground, "({x}, {y})");
    }
}

#[test]
fn g5_the_default_profile_paths_around_the_chunk_and_one_that_allows_impassable_goes_through() {
    let tc = testkit::impassable_scene();
    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let (from, to) = (pt(-83.3, -120.0, 0.0), pt(-83.3, -50.0, 0.0));
    let around = complete_corners(path_between(&world, from, to, 1.0, &default_cost()));
    assert!(!areas(&around).contains(&SurfaceArea::Impassable));
    assert!(
        around
            .iter()
            .all(|corner| !inside(testkit::IMPASSABLE_CHUNK, 0.5, corner.point)),
        "{around:?}"
    );
    let allowing = profile(&[SurfaceArea::Fatigue], Vec::new());
    let through = complete_corners(path_between(&world, from, to, 1.0, &allowing));
    assert!(areas(&through).contains(&SurfaceArea::Impassable));
    assert!(length(&through) < 70.5, "{}", length(&through));
    assert!(
        length(&around) > length(&through) + 5.0,
        "{}",
        length(&around)
    );
}

#[test]
fn g6_a_floor_comes_only_from_the_faces_the_l11_rule_keeps() {
    let tc = testkit::wmo_group_scene();
    let wmo_triangles = tc
        .sources
        .iter()
        .filter(|source| matches!(source, TriangleSource::Wmo { .. }))
        .count();
    assert_eq!(wmo_triangles, 4);
    assert_eq!(tc.stats.wmo_faces, 4);
    let probe = probe(&tc, &agent());
    let floor = surface(&probe, -65.0, -60.0, 0.0).expect("the kept floor holds ground");
    assert_eq!(floor.0, SurfaceArea::Ground);
    assert!(floor.1.abs() < 0.4, "{}", floor.1);
    assert!(surface(&probe, -80.0, -60.0, 0.0).is_none());
}

#[test]
fn g6_a_kept_wall_blocks_a_path_and_a_dropped_wall_does_not() {
    let tc = testkit::wmo_group_scene();
    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let cost = default_cost();
    let across_kept = path_between(
        &world,
        pt(-65.0, -60.0, 0.0),
        pt(-55.0, -60.0, 0.0),
        0.5,
        &cost,
    );
    assert!(!is_complete(&across_kept), "{across_kept:?}");
    let across_dropped = path_between(
        &world,
        pt(-55.0, -75.0, 0.0),
        pt(-55.0, -65.0, 0.0),
        0.5,
        &cost,
    );
    assert!(is_complete(&across_dropped));
}

#[test]
fn g7_an_m2_fence_across_a_corridor_makes_the_path_go_around() {
    let cost = default_cost();
    let (from, to) = (pt(-80.0, -60.0, 0.0), pt(-40.0, -60.0, 0.0));
    let open = testkit::fence_scene(false, false);
    let open_world = bake_world(&[(adt(), &open)], &[], &agent());
    let straight = complete_corners(path_between(&open_world, from, to, 0.5, &cost));
    let fenced = testkit::fence_scene(true, false);
    let fenced_world = bake_world(&[(adt(), &fenced)], &[], &agent());
    let around = complete_corners(path_between(&fenced_world, from, to, 0.5, &cost));
    assert!(length(&straight) < 40.5, "{}", length(&straight));
    assert!(length(&around) > 46.0, "{}", length(&around));
}

#[test]
fn g7_a_model_with_no_collision_triangles_changes_nothing() {
    let plain = testkit::fence_scene(false, false);
    let with_empty_model = testkit::fence_scene(false, true);
    let settings = agent();
    let items = |tc: &TileCollision| source(tc, &settings).input_items(&everything()).unwrap();
    assert_eq!(items(&plain), items(&with_empty_model));
    let bytes = |tc: &TileCollision| testkit::wnav_bytes(&[(adt(), tc)], &[], &settings);
    assert_eq!(bytes(&plain), bytes(&with_empty_model));
}

#[test]
fn g8_the_deck_is_ground_the_river_surface_deep_water_and_the_banks_shallow_water() {
    let tc = testkit::river_scene();
    let probe = probe(&tc, &agent());
    let deck = surface(&probe, -60.0, -65.0, 2.0).expect("the deck has a polygon");
    assert_eq!(deck.0, SurfaceArea::Ground);
    assert!((deck.1 - 2.0).abs() < 0.3, "{}", deck.1);
    let river = surface(&probe, -60.0, -65.0, 0.0).expect("the river has a surface");
    assert_eq!(river.0, SurfaceArea::DeepWater);
    assert!(river.1.abs() < 0.4, "{}", river.1);
    let bed = surface(&probe, -100.0, -65.0, -3.0).expect("the river bed has a polygon");
    assert_eq!(bed.0, SurfaceArea::DeepWater);
    for y in [-72.0, -58.0] {
        let bank = surface(&probe, -100.0, y, -0.3).expect("the bank has a polygon");
        assert_eq!(bank.0, SurfaceArea::ShallowWater, "y = {y}");
    }
}

#[test]
fn g8_a_path_over_the_deck_and_a_swim_path_under_it_are_both_complete() {
    let tc = testkit::river_scene();
    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let cost = default_cost();
    let walk = path_between(
        &world,
        pt(-60.0, -100.0, 0.0),
        pt(-60.0, -30.0, 0.0),
        1.0,
        &cost,
    );
    assert!(highest_sample(&world, &walk) > 1.8);
    let corners = complete_corners(walk);
    assert!(
        areas(&corners)
            .iter()
            .all(|area| *area == SurfaceArea::Ground)
    );

    let swim = path_between(
        &world,
        pt(-100.0, -65.0, 0.0),
        pt(-20.0, -65.0, 0.0),
        0.5,
        &cost,
    );
    assert!(highest_sample(&world, &swim) < 0.5);
    let swim_corners = complete_corners(swim);
    assert!(
        areas(&swim_corners)
            .iter()
            .all(|area| *area == SurfaceArea::DeepWater)
    );
    assert!(
        swim_corners
            .iter()
            .any(|corner| (corner.point.y + 65.0).abs() < 1.0)
    );
}

#[test]
fn g8_a_crossing_where_there_is_no_deck_wades_through_the_banks_and_swims_the_river() {
    let tc = testkit::river_scene();
    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let crossing = path_between(
        &world,
        pt(-100.0, -100.0, 0.0),
        pt(-100.0, -30.0, 0.0),
        1.0,
        &default_cost(),
    );
    let corners = complete_corners(crossing);
    let seen = areas(&corners);
    assert!(seen.contains(&SurfaceArea::DeepWater), "{seen:?}");
    assert!(seen.contains(&SurfaceArea::ShallowWater), "{seen:?}");
}

/// The world of the link scene: the low floor in the scene ADT, the high floor in its east neighbour.
fn link_world(links: &[OffMeshLink]) -> NavWorld {
    let (west, east) = testkit::link_scene();
    bake_world(&[(adt(), &west), (EAST_ADT, &east)], links, &settings(10))
}

/// The ends of the link of the link scene, `a` on the low floor and `b` on the high one.
fn standard_link(link_id: u32, b_height: f32) -> OffMeshLink {
    testkit::link(link_id, pt(-70.0, -520.0, 0.0), pt(-70.0, -545.0, b_height))
}

/// The two floors of the link scene to walk between.
fn link_ends_to_walk() -> (WorldPoint, WorldPoint) {
    (pt(-70.0, -450.0, 0.0), pt(-70.0, -600.0, 40.0))
}

/// The path from `from` to `to` for a traveller that may take link 1 in `link_time_s` seconds.
fn link_path(
    world: &NavWorld,
    from: WorldPoint,
    to: WorldPoint,
    link_time_s: f32,
) -> (Vec<PathCorner>, f32) {
    let cost = profile(
        &[SurfaceArea::Fatigue, SurfaceArea::Impassable],
        vec![(1, link_time_s)],
    );
    let outcome = path_between(world, from, to, 1.0, &cost);
    let PathOutcome::Complete { corners, cost, .. } = outcome else {
        panic!("the path is not complete: {outcome:?}");
    };
    (corners, cost)
}

#[test]
fn g10_a_path_takes_the_link_across_the_adt_border_in_both_directions() {
    let world = link_world(&[standard_link(1, 40.0)]);
    let (low, high) = link_ends_to_walk();
    for (from, to) in [(low, high), (high, low)] {
        let (corners, _) = link_path(&world, from, to, 0.0);
        let entered: Vec<&PathCorner> = corners
            .iter()
            .filter(|corner| corner.link_id == Some(1))
            .collect();
        assert_eq!(entered.len(), 1, "{corners:?}");
        assert_eq!(entered[0].area, SurfaceArea::Elevator);
    }
}

#[test]
fn g10_the_time_of_a_link_raises_the_cost_by_the_wait_the_distance_does_not_cover() {
    let world = link_world(&[standard_link(1, 40.0)]);
    let (low, high) = link_ends_to_walk();
    let (corners, free) = link_path(&world, low, high, 0.0);
    let at = corners
        .iter()
        .position(|corner| corner.link_id == Some(1))
        .expect("the path enters the link");
    let ride = length(&corners[at..=at + 1]);
    let (_, waited) = link_path(&world, low, high, 30.0);
    // 30 seconds at 7 yards a second are 210 cost units; the elevator costs 1 per yard.
    let expected = (210.0 - ride).max(0.0);
    assert!(
        (waited - free - expected).abs() < 0.05,
        "{free} {waited} {expected}"
    );
    assert!(expected > 100.0, "{expected}");
}

#[test]
fn g10_a_link_the_traveller_does_not_list_is_refused() {
    let world = link_world(&[standard_link(1, 40.0)]);
    let (low, high) = link_ends_to_walk();
    let mut query = world.query(4_096).unwrap();
    let cost = profile(&[SurfaceArea::Fatigue], vec![(2, 0.0)]);
    let start = query.snap(low, 6.0, 1.0, &cost, None).unwrap().unwrap();
    let end = query.snap(high, 6.0, 1.0, &cost, None).unwrap().unwrap();
    let outcome = query.path(&start, &end, &cost, None).unwrap();
    assert!(matches!(
        outcome,
        PathOutcome::Incomplete {
            out_of_nodes: false,
            ..
        }
    ));
    // The same world, with the link listed, is walkable through that link.
    let (corners, _) = link_path(&world, low, high, 0.0);
    assert!(corners.iter().any(|corner| corner.link_id == Some(1)));
}

#[test]
fn g10_an_end_two_sub_tiles_away_fails_the_bake_with_link_out_of_reach() {
    let (west, _) = testkit::link_scene();
    let far = testkit::link(2, pt(-70.0, -520.0, 0.0), pt(-70.0, -673.0, 40.0));
    let links = [far];
    let source = NavSource::new(&west, &links, &settings(10)).unwrap();
    let result = bake_adt(
        &source,
        None,
        testkit::MAP,
        adt(),
        &settings(10),
        &BakeLimits::default(),
    );
    assert!(
        matches!(result, Err(NavError::LinkOutOfReach { link_id: 2 })),
        "{result:?}"
    );
}

#[test]
fn g10_an_end_two_yards_above_its_floor_is_not_attached() {
    let world = link_world(&[standard_link(1, 40.0), standard_link(3, 42.0)]);
    assert_eq!(audit::link_ends(&world, 1).unwrap(), [true, true]);
    assert_eq!(audit::link_ends(&world, 3).unwrap(), [true, false]);
    assert!(audit::link_ends(&world, 9).is_err());
}

#[test]
fn a_source_pushes_the_links_whose_end_a_lies_in_the_core_half_open() {
    let links = [
        testkit::link(1, pt(-100.0, -100.0, 0.0), pt(-90.0, -90.0, 0.0)),
        testkit::link(2, pt(0.0, -50.0, 0.0), pt(-90.0, -90.0, 0.0)),
        testkit::link(3, pt(-50.0, 0.0, 0.0), pt(-90.0, -90.0, 0.0)),
        testkit::link(4, pt(-100.0, -50.0, 0.0), pt(-90.0, -90.0, 0.0)),
        testkit::link(5, pt(-50.0, -50.0, 0.0), pt(-90.0, -90.0, 0.0)),
        testkit::link(6, pt(10.0, -50.0, 0.0), pt(-90.0, -90.0, 0.0)),
    ];
    let tc = testkit::impassable_scene();
    let source = NavSource::new(&tc, &links, &agent()).unwrap();
    let core = BakeBox {
        min_x: -100.0,
        min_y: -100.0,
        max_x: 0.0,
        max_y: 0.0,
    };
    let mut out = Vec::new();
    source.links(&core, &mut out).unwrap();
    let ids: Vec<u32> = out.iter().map(|link| link.link_id).collect();
    assert_eq!(ids, vec![1, 4, 5]);
}

#[test]
fn g11_no_terrain_polygon_lies_over_the_hole_and_the_tunnel_polygons_lie_below() {
    let tc = testkit::tunnel_scene();
    let probe = probe(&tc, &agent());
    for (x, y) in [(-67.0, -65.0), (-58.0, -66.0), (-77.0, -64.0)] {
        assert!(surface(&probe, x, y, 0.0).is_none(), "({x}, {y})");
    }
    let ramp = surface(&probe, -65.0, -65.0, -7.0).expect("the ramp has a polygon");
    assert_eq!(ramp.0, SurfaceArea::Ground);
    assert!((ramp.1 + 7.0).abs() < 0.5, "{}", ramp.1);
    let tunnel = surface(&probe, -90.0, -65.0, -14.0).expect("the tunnel floor has a polygon");
    assert_eq!(tunnel.0, SurfaceArea::Ground);
    let above =
        surface(&probe, -40.0, -65.0, 0.0).expect("the terrain beside the hole has a polygon");
    assert_eq!(above.0, SurfaceArea::Ground);
}

#[test]
fn g11_a_path_enters_through_the_hole_and_walks_the_tunnel() {
    let tc = testkit::tunnel_scene();
    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let outcome = path_between(
        &world,
        pt(-40.0, -65.0, 0.0),
        pt(-95.0, -65.0, -14.0),
        1.0,
        &default_cost(),
    );
    let PathOutcome::Complete {
        corners, corridor, ..
    } = &outcome
    else {
        panic!("the path is not complete: {outcome:?}");
    };
    let query = world.query(4_096).unwrap();
    let samples = query.sample_heights(corridor, corners, 1.0).unwrap();
    let in_hole = samples
        .iter()
        .any(|sample| sample.point.x > -78.0 && sample.point.x < -57.0 && sample.point.z < -3.0);
    assert!(in_hole, "no sample goes down inside the hole");
    let last = corners.last().unwrap();
    assert!((last.point.z + 14.0).abs() < 0.5, "{last:?}");
}

/// The surface triangle of liquid cell `cell` with the given half (0 or 1) among the items.
fn liquid_triangles(items: &NavInputItems, cell: usize) -> Vec<&InputTriangle> {
    let cell = u32::try_from(cell).unwrap();
    items
        .triangles
        .iter()
        .filter(|triangle| triangle.source == InputSource::Liquid(cell))
        .collect()
}

/// The ids of the paints of liquid cell or chunk `index`, whatever their kind.
fn paint_kinds_of(items: &NavInputItems, index: usize) -> Vec<(u64, SurfaceArea)> {
    let index = u64::try_from(index).unwrap();
    items
        .paints
        .iter()
        .filter(|paint| paint.id & ((1u64 << 40) - 1) == index)
        .map(|paint| (paint.id >> 40, paint.area))
        .collect()
}

#[test]
fn g15_shore_floor_connects_to_the_deep_surface() {
    let tc = testkit::lake_scene();
    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let outcome = path_between(
        &world,
        pt(-108.5, -70.0, 0.0),
        pt(-108.5, -92.0, 0.0),
        0.5,
        &default_cost(),
    );
    let corners = complete_corners(outcome);
    assert_eq!(corners.first().unwrap().area, SurfaceArea::Ground);
    assert_eq!(corners.last().unwrap().area, SurfaceArea::DeepWater);
}

#[test]
fn g15_a_dock_and_slabs_just_above_deep_and_fatigue_surfaces_stay_ground() {
    let tc = testkit::lake_scene();
    let probe = probe(&tc, &agent());
    let dock = surface(&probe, -119.5, -92.0, 0.5).expect("the dock has a polygon");
    assert_eq!(dock.0, SurfaceArea::Ground);
    assert!((dock.1 - 0.5).abs() < 0.3, "{}", dock.1);
    let over_lake = surface(&probe, -114.5, -95.0, 0.2).expect("the slab has a polygon");
    assert_eq!(over_lake.0, SurfaceArea::Ground);
    let over_channel = surface(&probe, -74.0, -68.0, 0.2).expect("the slab has a polygon");
    assert_eq!(over_channel.0, SurfaceArea::Ground);
    let beside = surface(&probe, -114.5, -89.0, 0.0).expect("the lake has a surface");
    assert_eq!(beside.0, SurfaceArea::DeepWater);
    let channel = surface(&probe, -74.0, -100.0, 0.0).expect("the channel has a surface");
    assert_eq!(channel.0, SurfaceArea::Fatigue);
}

#[test]
fn g15_fatigue_water_has_a_fatigue_surface_and_floor_that_a_default_crossing_refuses() {
    let tc = testkit::lake_scene();
    let probe = probe(&tc, &agent());
    let surface_hit = surface(&probe, -74.0, -100.0, 0.0).unwrap();
    assert_eq!(surface_hit.0, SurfaceArea::Fatigue);
    let floor = surface(&probe, -74.0, -100.0, -3.0).expect("the channel bed has a polygon");
    assert_eq!(floor.0, SurfaceArea::Fatigue);

    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let (south, north) = (pt(-90.0, -60.0, 0.0), pt(-58.0, -60.0, 0.0));
    let refused = path_between(&world, south, north, 0.5, &default_cost());
    assert!(
        matches!(refused, PathOutcome::Incomplete { .. }),
        "{refused:?}"
    );
    let allowing = profile(&[SurfaceArea::Impassable], Vec::new());
    let crossing = complete_corners(path_between(&world, south, north, 0.5, &allowing));
    assert!(areas(&crossing).contains(&SurfaceArea::Fatigue));
}

#[test]
fn g15_lava_gives_hazard_floor_polygons_that_no_traveller_may_enter_and_a_tunnel_below_stays_ground()
 {
    let tc = testkit::lake_scene();
    let bake = testkit::bake_one(adt(), &tc, &[], &agent());
    assert!(bake.stats.polys_by_area[SurfaceArea::Hazard as usize] > 0);
    let probe = probe(&tc, &agent());
    let lava = surface(&probe, -95.0, -32.0, -1.0).expect("the lava floor has a polygon");
    assert_eq!(lava.0, SurfaceArea::Hazard);
    let tunnel = surface(&probe, -95.0, -32.0, -20.0).expect("the tunnel floor has a polygon");
    assert_eq!(tunnel.0, SurfaceArea::Ground);
    let beside = surface(&probe, -95.0, -55.0, 0.0).expect("the shore has a polygon");
    assert_eq!(beside.0, SurfaceArea::Ground);

    let refused = navmesh::CostProfile::new(
        [1.0; 9],
        navmesh::AreaSet::default().with(SurfaceArea::Fatigue),
        7.0,
        Vec::new(),
        1.0,
    );
    assert!(matches!(refused, Err(NavError::InvalidCost(_))));
    let world = bake_world(&[(adt(), &tc)], &[], &agent());
    let mut query = world.query(4_096).unwrap();
    let snapped = query
        .snap(pt(-95.0, -32.0, -1.0), 2.0, 0.5, &default_cost(), None)
        .unwrap();
    assert!(snapped.is_none(), "{snapped:?}");
}

#[test]
fn g15_cells_emit_what_their_depth_asks_for() {
    use testkit::lake_cells::{CHANNEL, DRY, LAKE, LAVA, SHALLOW, WADE};
    let tc = testkit::lake_scene();
    let settings = agent();
    let source = source(&tc, &settings);
    let items = source.input_items(&everything()).unwrap();
    // A cell with no depth at any corner emits nothing.
    assert!(liquid_triangles(&items, DRY).is_empty());
    assert!(paint_kinds_of(&items, DRY).is_empty());
    // A shallow cell has no surface and paints ShallowWater.
    assert!(liquid_triangles(&items, SHALLOW).is_empty());
    assert_eq!(
        paint_kinds_of(&items, SHALLOW),
        vec![(0, SurfaceArea::ShallowWater)]
    );
    // A deep cell has a DeepWater surface and a deep floor paint, and is never painted ShallowWater.
    let lake = liquid_triangles(&items, LAKE);
    assert_eq!(lake.len(), 2);
    assert!(
        lake.iter()
            .all(|triangle| triangle.forced == Some(SurfaceArea::DeepWater))
    );
    assert_eq!(
        paint_kinds_of(&items, LAKE),
        vec![(1, SurfaceArea::DeepWater)]
    );
    // A draining cell has a Fatigue surface, a deep floor paint and a Fatigue paint over it.
    let channel = liquid_triangles(&items, CHANNEL);
    assert!(
        channel
            .iter()
            .all(|triangle| triangle.forced == Some(SurfaceArea::Fatigue))
    );
    assert_eq!(
        paint_kinds_of(&items, CHANNEL),
        vec![(1, SurfaceArea::DeepWater), (3, SurfaceArea::Fatigue)]
    );
    // Lava only paints Hazard, from the floor less the climb to the surface plus one cell.
    assert!(liquid_triangles(&items, LAVA).is_empty());
    let hazard = items
        .paints
        .iter()
        .find(|paint| paint.area == SurfaceArea::Hazard)
        .unwrap();
    assert!(
        (hazard.z_min + 1.8).abs() < 1e-5 && (hazard.z_max - 0.2).abs() < 1e-5,
        "{hazard:?}"
    );
    // A cell with a surface that is shallower than a deep floor needs gets a ShallowWater surface and no deep paint.
    let wade = liquid_triangles(&items, WADE);
    assert_eq!(wade.len(), 2);
    assert!(
        wade.iter()
            .all(|triangle| triangle.forced == Some(SurfaceArea::ShallowWater))
    );
    assert!(paint_kinds_of(&items, WADE).is_empty());
}

/// The message of an `Input` error, failing the test for anything else.
fn input_message<T: std::fmt::Debug>(result: Result<T, NavError>) -> String {
    match result {
        Err(NavError::Input(message)) => message,
        other => panic!("expected an Input error, got {other:?}"),
    }
}

#[test]
fn a_gather_that_breaks_the_c1_invariants_is_refused_with_every_problem_listed() {
    let settings = agent();
    let mut fewer_sources = testkit::lake_scene();
    fewer_sources.sources.pop();
    let message = input_message(NavSource::new(&fewer_sources, &[], &settings));
    assert!(message.contains("sources"), "{message}");

    let mut stray_index = testkit::lake_scene();
    stray_index.triangles[0][1] = 9_999_999;
    let message = input_message(NavSource::new(&stray_index, &[], &settings));
    assert!(message.contains("outside"), "{message}");

    let mut both = testkit::lake_scene();
    both.sources.pop();
    both.triangles[0][1] = 9_999_999;
    both.vertices[1][2] = f32::NAN;
    both.liquids[0].surface_z[2] = f32::INFINITY;
    let message = input_message(NavSource::new(&both, &[], &settings));
    for expected in [
        "sources",
        "outside",
        "vertices are not finite",
        "liquid cells",
    ] {
        assert!(message.contains(expected), "{expected}: {message}");
    }
    assert!(NavSource::new(&testkit::lake_scene(), &[], &settings).is_ok());
}

#[test]
fn a_gather_whose_box_cannot_be_binned_is_refused() {
    let mut huge = testkit::impassable_scene();
    huge.bounds.max_x = 1.0e9;
    let message = input_message(NavSource::new(&huge, &[], &agent()));
    assert!(message.contains("bins"), "{message}");
    let mut flipped = testkit::impassable_scene();
    flipped.bounds.min_x = flipped.bounds.max_x + 1.0;
    assert!(NavSource::new(&flipped, &[], &agent()).is_err());
}

#[test]
fn triangles_come_with_strictly_ascending_ids_solids_first_and_liquid_surfaces_after() {
    let tc = testkit::lake_scene();
    let settings = agent();
    let items = source(&tc, &settings).input_items(&everything()).unwrap();
    let ids: Vec<u64> = items.triangles.iter().map(|triangle| triangle.id).collect();
    assert!(ids.windows(2).all(|pair| pair[0] < pair[1]), "{ids:?}");
    let first_liquid = items
        .triangles
        .iter()
        .position(|triangle| matches!(triangle.source, InputSource::Liquid(_)))
        .expect("the lake scene holds liquid surfaces");
    assert!(first_liquid > 0);
    assert!(
        items.triangles[..first_liquid]
            .iter()
            .all(|t| t.id < (1 << 40) && t.forced.is_none())
    );
    assert!(
        items.triangles[first_liquid..]
            .iter()
            .all(|t| t.id >= (1 << 40) && t.forced.is_some())
    );
    let paint_ids: Vec<u64> = items.paints.iter().map(|paint| paint.id).collect();
    assert!(
        paint_ids.windows(2).all(|pair| pair[0] < pair[1]),
        "{paint_ids:?}"
    );
    // The kind of each paint follows the paint order: shallow, deep, impassable, fatigue, hazard.
    let kinds: Vec<u64> = paint_ids.iter().map(|id| id >> 40).collect();
    assert!(kinds.windows(2).all(|pair| pair[0] <= pair[1]), "{kinds:?}");
}

#[test]
fn equal_input_gives_equal_items_and_equal_wnav_bytes() {
    let settings = agent();
    let (first, second) = (testkit::lake_scene(), testkit::lake_scene());
    let items = |tc: &TileCollision| source(tc, &settings).input_items(&everything()).unwrap();
    assert_eq!(items(&first), items(&second));
    // Fixed expectations, so a change in the rules shows up and not only a difference between two runs.
    let built = items(&first);
    let liquid_triangles = built
        .triangles
        .iter()
        .filter(|t| matches!(t.source, InputSource::Liquid(_)))
        .count();
    assert_eq!(liquid_triangles, 6);
    for area in [
        SurfaceArea::ShallowWater,
        SurfaceArea::Hazard,
        SurfaceArea::Fatigue,
    ] {
        assert!(
            built.paints.iter().any(|paint| paint.area == area),
            "{area:?}"
        );
    }
    let bytes = |tc: &TileCollision| testkit::wnav_bytes(&[(adt(), tc)], &[], &settings);
    let (a, b) = (bytes(&first), bytes(&second));
    assert!(!a[0].is_empty());
    assert_eq!(a, b);
}

#[test]
fn z_range_is_none_for_an_empty_box_and_spans_triangles_and_paint_bands_otherwise() {
    let tc = testkit::lake_scene();
    let settings = agent();
    let source = source(&tc, &settings);
    let far = BakeBox {
        min_x: 1_000.0,
        min_y: 1_000.0,
        max_x: 1_100.0,
        max_y: 1_100.0,
    };
    assert_eq!(source.z_range(&far).unwrap(), None);
    // Over the dry cell there is only the floor at height 0.
    assert_eq!(
        source.z_range(&box_of(testkit::DRY)).unwrap(),
        Some((0.0, 0.0))
    );
    // Over the lake: the bed at -3 less the climb below it, and the dock at 0.5 above.
    let (low, high) = source.z_range(&box_of(testkit::LAKE)).unwrap().unwrap();
    assert!((low + 3.8).abs() < 1e-5, "{low}");
    assert!((high - 0.5).abs() < 1e-5, "{high}");
    // Over the lava the tunnel 20 yards down sets the low end.
    let (low, _) = source.z_range(&box_of(testkit::LAVA)).unwrap().unwrap();
    assert!((low + 20.0).abs() < 1e-5, "{low}");
}

#[test]
fn the_items_are_what_the_bake_receives() {
    let tc = testkit::lake_scene();
    let settings = agent();
    let items = source(&tc, &settings).input_items(&everything()).unwrap();
    let probe = probe(&tc, &settings);
    // Every liquid surface triangle gives its forced area to the polygon under its centroid.
    let mut checked = 0;
    for triangle in items
        .triangles
        .iter()
        .filter(|t| matches!(t.source, InputSource::Liquid(_)))
    {
        let [first, second, third] = triangle.v;
        let x = (first.x + second.x + third.x) / 3.0;
        let y = (first.y + second.y + third.y) / 3.0;
        let found = surface(&probe, x, y, first.z).expect("the surface has a polygon");
        assert_eq!(Some(found.0), triangle.forced, "({x}, {y})");
        checked += 1;
    }
    assert_eq!(checked, 6);
    // Every paint gives its area to the floor inside it.
    let floors = [
        (SurfaceArea::ShallowWater, (-54.0, -102.0, -0.3)),
        (SurfaceArea::Hazard, (-95.0, -32.0, -1.0)),
        (SurfaceArea::Fatigue, (-74.0, -100.0, -3.0)),
    ];
    for (area, (x, y, z)) in floors {
        assert!(
            items.paints.iter().any(|paint| paint.area == area),
            "{area:?}"
        );
        assert_eq!(surface(&probe, x, y, z).map(|found| found.0), Some(area));
    }
}

/// The cross product of the first two edges of a triangle in the horizontal plane.
fn signed_area(triangle: &InputTriangle) -> f32 {
    let [a, b, c] = triangle.v;
    (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
}

#[test]
fn liquid_surface_triangles_face_up_whatever_the_winding_of_the_cell() {
    let rect: Rect = (-60.0, -60.0, -50.0, -50.0);
    let wmo = LiquidSource::Wmo {
        placement: 0,
        group: 0,
        tile: 0,
    };
    let mut scene = testkit::Scene::new();
    scene.floor(rect, -3.0);
    let counter_clockwise = testkit::liquid_cell(rect, 0.0, -3.0, LiquidClass::Water, false, wmo);
    let mut clockwise = counter_clockwise.clone();
    clockwise.outline.reverse();
    let mut turned = counter_clockwise.clone();
    turned.outline.rotate_left(1);
    for cell in [counter_clockwise, clockwise, turned] {
        let mut gather = scene.clone();
        gather.liquid(cell);
        let tc = gather.collision(testkit::TILE);
        let items = source(&tc, &agent()).input_items(&box_of(rect)).unwrap();
        let surfaces = liquid_triangles(&items, 0);
        assert_eq!(surfaces.len(), 2);
        for triangle in surfaces {
            assert!(signed_area(triangle) > 0.0, "{triangle:?}");
        }
    }
}

#[test]
fn a_liquid_cell_over_a_terrain_hole_gets_a_deep_surface_even_when_it_is_shallow() {
    let rect: Rect = (-60.0, -60.0, -50.0, -50.0);
    let shallow = |chunk: u8, cell: u8| {
        testkit::liquid_cell(
            rect,
            0.0,
            -0.3,
            LiquidClass::Water,
            false,
            testkit::adt_source(chunk, cell),
        )
    };
    let items_for = |holes: Vec<HoleChunk>, cell| {
        let mut scene = testkit::Scene::new();
        scene.floor(rect, -0.3);
        scene.liquid(cell);
        scene.holes = holes;
        let tc = scene.collision(testkit::TILE);
        source(&tc, &agent()).input_items(&box_of(rect)).unwrap()
    };
    let hole = |chunk: u8, bits: u64| HoleChunk {
        tile: testkit::TILE,
        chunk,
        hole_cells: bits,
    };
    let over = items_for(vec![hole(5, 1 << 9)], shallow(5, 9));
    let surfaces = liquid_triangles(&over, 0);
    assert_eq!(surfaces.len(), 2);
    assert!(
        surfaces
            .iter()
            .all(|t| t.forced == Some(SurfaceArea::DeepWater))
    );
    // The deep floor band runs from -1.1 to -1.5 here, so it is empty and nothing is painted.
    assert!(paint_kinds_of(&over, 0).is_empty());
    // The same cell with the hole bit on a neighbour cell, another chunk or another tile is an ordinary shallow cell.
    for holes in [
        vec![hole(5, 1 << 10)],
        vec![hole(6, 1 << 9)],
        vec![HoleChunk {
            tile: wowread::world_frame::AdtCoord { x: 33, y: 32 },
            ..hole(5, 1 << 9)
        }],
    ] {
        let beside = items_for(holes, shallow(5, 9));
        assert!(liquid_triangles(&beside, 0).is_empty());
        assert_eq!(
            paint_kinds_of(&beside, 0),
            vec![(0, SurfaceArea::ShallowWater)]
        );
    }
}

#[test]
fn a_hazard_cell_over_a_hole_still_only_paints() {
    let rect: Rect = (-60.0, -60.0, -50.0, -50.0);
    let mut scene = testkit::Scene::new();
    scene.floor(rect, -1.0);
    scene.liquid(testkit::liquid_cell(
        rect,
        0.0,
        -1.0,
        LiquidClass::Hazard,
        false,
        testkit::adt_source(5, 9),
    ));
    scene.holes.push(HoleChunk {
        tile: testkit::TILE,
        chunk: 5,
        hole_cells: 1 << 9,
    });
    let tc = scene.collision(testkit::TILE);
    let items = source(&tc, &agent()).input_items(&box_of(rect)).unwrap();
    assert!(liquid_triangles(&items, 0).is_empty());
    assert_eq!(paint_kinds_of(&items, 0), vec![(4, SurfaceArea::Hazard)]);
}

#[test]
fn the_frame_of_the_navmesh_crate_is_the_frame_of_the_gather() {
    assert!((navmesh::TILE_YD - wowread::world_frame::TILE_YD).abs() < f64::EPSILON);
    assert!((navmesh::HALF_MAP_YD - wowread::world_frame::HALF_MAP_YD).abs() < f64::EPSILON);
    let tc = testkit::impassable_scene();
    let source = source(&tc, &agent());
    assert_eq!(source.adt(), AdtKey { ax: 32, ay: 32 });
    // A tile that is not on the diagonal tells the column from the row.
    let mut off_diagonal = testkit::impassable_scene();
    off_diagonal.tile = wowread::world_frame::AdtCoord { x: 33, y: 31 };
    let moved = super::NavSource::new(&off_diagonal, &[], &agent()).unwrap();
    assert_eq!(moved.adt(), AdtKey { ax: 33, ay: 31 });
    let bake_box = super::bake_box(&tc.core);
    assert!((bake_box.min_x - tc.core.min_x).abs() < f64::EPSILON);
    assert!((bake_box.max_y - tc.core.max_y).abs() < f64::EPSILON);
    assert!(source.indoor().is_none());
}

#[test]
fn an_impassable_paint_runs_from_one_climb_below_the_chunk_to_one_cell_above_it() {
    let mut tc = testkit::impassable_scene();
    tc.impassable_chunks[0].min_z = 1.0;
    tc.impassable_chunks[0].max_z = 3.0;
    let items = source(&tc, &agent()).input_items(&everything()).unwrap();
    assert_eq!(items.paints.len(), 1);
    let paint = &items.paints[0];
    assert_eq!(paint.id, 2 << 40);
    assert_eq!(paint.area, SurfaceArea::Impassable);
    assert!(
        (paint.z_min - 0.2).abs() < 1e-5 && (paint.z_max - 3.2).abs() < 1e-5,
        "{paint:?}"
    );
    assert_eq!(paint.outline.len(), 4);
    // A box that does not touch the chunk gets no paint.
    let away = box_of((-20.0, -20.0, -10.0, -10.0));
    assert!(
        source(&tc, &agent())
            .input_items(&away)
            .unwrap()
            .paints
            .is_empty()
    );
}

/// A random height or coordinate in `[low, high)`.
#[allow(clippy::cast_possible_truncation, reason = "test values are small")]
fn random_between(
    rng: &mut crate::collision::test_support::Xorshift64,
    low: f32,
    high: f32,
) -> f32 {
    low + (rng.next_f64() as f32) * (high - low)
}

#[test]
fn random_gathers_never_break_the_ascending_order_and_hostile_values_are_refused() {
    use crate::collision::test_support::Xorshift64;
    let settings = agent();
    let mut rng = Xorshift64::new(0x5eed_1234);
    for round in 0..120 {
        let mut scene = testkit::Scene::new();
        for _ in 0..rng.below(24) {
            let corner = |rng: &mut Xorshift64| {
                [
                    random_between(rng, -125.0, -5.0),
                    random_between(rng, -125.0, -5.0),
                    random_between(rng, -6.0, 6.0),
                ]
            };
            scene.triangle(corner(&mut rng), corner(&mut rng), corner(&mut rng));
        }
        for cell in 0..rng.below(8) {
            let x0 = random_between(&mut rng, -120.0, -20.0);
            let y0 = random_between(&mut rng, -120.0, -20.0);
            let rect = (
                x0,
                y0,
                x0 + random_between(&mut rng, 1.0, 12.0),
                y0 + random_between(&mut rng, 1.0, 12.0),
            );
            let class = if rng.below(4) == 0 {
                LiquidClass::Hazard
            } else {
                LiquidClass::Water
            };
            let mut liquid = testkit::liquid_cell(
                rect,
                random_between(&mut rng, -3.0, 3.0),
                random_between(&mut rng, -3.0, 3.0),
                class,
                rng.below(3) == 0,
                testkit::adt_source(0, u8::try_from(cell).unwrap()),
            );
            liquid.floor_z[1] = random_between(&mut rng, -3.0, 3.0);
            scene.liquid(liquid);
        }
        let mut tc = scene.collision(testkit::TILE);
        let hostile = round % 5 == 0 && !tc.vertices.is_empty();
        if hostile {
            tc.vertices[0][0] = f32::NAN;
        }
        let built = NavSource::new(&tc, &[], &settings);
        if hostile {
            assert!(built.is_err());
            continue;
        }
        let items = built.unwrap().input_items(&everything()).unwrap();
        assert!(
            items
                .triangles
                .windows(2)
                .all(|pair| pair[0].id < pair[1].id)
        );
        assert!(items.paints.windows(2).all(|pair| pair[0].id < pair[1].id));
        assert!(items.paints.iter().all(|paint| paint.z_min <= paint.z_max));
        let finite = |t: &InputTriangle| {
            t.v.iter()
                .all(|p| p.x.is_finite() && p.y.is_finite() && p.z.is_finite())
        };
        assert!(items.triangles.iter().all(finite));
    }
}

/// Builds a [`TileCollision`] from a list of `(rect, z, source)` floors over the scene ADT.
fn sourced_floors(floors: &[(Rect, f32, TriangleSource)]) -> TileCollision {
    let mut scene = testkit::Scene::new();
    let mut sources = Vec::new();
    for &(rect, z, source) in floors {
        scene.floor(rect, z);
        sources.push(source);
        sources.push(source);
    }
    let mut tc = scene.collision(testkit::TILE);
    tc.sources = sources;
    tc
}

/// Reads the 32-bit little-endian `indoor_offset` field at bytes `48..52` of a `WNAV` header.
fn wnav_indoor_offset(bytes: &[u8]) -> u32 {
    u32::from_le_bytes(bytes[48..52].try_into().expect("header has 64 bytes"))
}

/// A WMO interior group triangle source with `WMO_GROUP_FLAG_INTERIOR` (`0x2000`).
fn wmo_interior_source() -> TriangleSource {
    TriangleSource::Wmo {
        placement: 0,
        group: 1,
        group_flags: wowread::wmo_collision::WMO_GROUP_FLAG_INTERIOR,
        face: 0,
    }
}

/// A WMO exterior group triangle source with exterior flag `0x8` only (no `0x2000`).
fn wmo_exterior_source() -> TriangleSource {
    TriangleSource::Wmo {
        placement: 0,
        group: 0,
        group_flags: 0x8,
        face: 0,
    }
}

#[test]
fn g30_wmo_interior_floor_reads_indoor_splits_corners_and_doubles_indoor_cost() {
    let tc = testkit::wmo_indoor_scene();
    let settings = testkit::settings_indoor(8);

    // Probe checks: interior floor reads indoor, exterior floor reads outdoor.
    let probe = probe(&tc, &settings);
    let inside = probe
        .surface_at(-70.0, -60.0, 0.0, 0.5, 0.5)
        .expect("interior floor has a polygon");
    assert!(inside.indoor, "{inside:?}");
    let outside = probe
        .surface_at(-50.0, -60.0, 0.0, 0.5, 0.5)
        .expect("exterior floor has a polygon");
    assert!(!outside.indoor, "{outside:?}");

    // World checks: Snap::indoor, corner split at indoor change, and indoor_factor = 2 cost.
    let world = bake_world(&[(adt(), &tc)], &[], &settings);
    let from = pt(-45.0, -60.0, 0.0);
    let to = pt(-75.0, -60.0, 0.0);
    let base_cost = default_cost();
    let double_indoor = navmesh::CostProfile::new(
        [1.0; 9],
        navmesh::AreaSet::default()
            .with(SurfaceArea::Hazard)
            .with(SurfaceArea::Fatigue)
            .with(SurfaceArea::Impassable),
        7.0,
        Vec::new(),
        2.0,
    )
    .expect("valid profile");

    let mut query = world.query(4_096).unwrap();
    let start = query
        .snap(from, 2.0, 1.0, &base_cost, None)
        .unwrap()
        .unwrap();
    let end = query.snap(to, 2.0, 1.0, &base_cost, None).unwrap().unwrap();
    assert!(!start.indoor, "{start:?}");
    assert!(end.indoor, "{end:?}");

    let PathOutcome::Complete {
        corners: base_corners,
        cost: cost_1,
        ..
    } = query.path(&start, &end, &base_cost, None).unwrap()
    else {
        panic!("base path did not complete");
    };
    let PathOutcome::Complete { cost: cost_2, .. } =
        query.path(&start, &end, &double_indoor, None).unwrap()
    else {
        panic!("indoor_factor=2 path did not complete");
    };

    assert!(!base_corners.first().unwrap().indoor, "{base_corners:?}");
    assert!(base_corners.last().unwrap().indoor, "{base_corners:?}");
    let split = base_corners
        .windows(2)
        .position(|pair| !pair[0].indoor && pair[1].indoor)
        .expect("corners split at the indoor change");
    let indoor_len = length(&base_corners[split + 1..]);
    assert!(
        indoor_len > 10.0,
        "indoor_len={indoor_len} {base_corners:?}"
    );
    // Doubling the indoor factor adds the indoor portion of the path to the total cost.
    let extra_cost = cost_2 - cost_1;
    assert!(
        (extra_cost - indoor_len).abs() < 0.75,
        "cost_1={cost_1} cost_2={cost_2} extra={extra_cost} indoor_len={indoor_len}"
    );
}

#[test]
fn indoor_source_and_wnav_header_follow_settings_indoor_bits() {
    let tc = testkit::wmo_indoor_scene();

    let on_settings = testkit::settings_indoor(8);
    let on_source = source(&tc, &on_settings);
    assert!(on_source.indoor().is_some());
    let on_bytes = &testkit::wnav_bytes(&[(adt(), &tc)], &[], &on_settings)[0];
    let on_header = navmesh::read_wnav_header(on_bytes).unwrap();
    assert!(on_header.has_indoor);
    assert!(wnav_indoor_offset(on_bytes) > 0);

    let off_settings = settings(8);
    let off_source = source(&tc, &off_settings);
    assert!(off_source.indoor().is_none());
    let off_bytes = &testkit::wnav_bytes(&[(adt(), &tc)], &[], &off_settings)[0];
    let off_header = navmesh::read_wnav_header(off_bytes).unwrap();
    assert!(!off_header.has_indoor);
    assert_eq!(wnav_indoor_offset(off_bytes), 0);
}

#[test]
fn wmo_doodad_inside_interior_group_is_indoor_and_m2_outside_is_outdoor() {
    let doodad_rect: Rect = (-90.0, -70.0, -70.0, -50.0);
    let m2_rect: Rect = (-50.0, -70.0, -30.0, -50.0);
    let tc = sourced_floors(&[
        (
            doodad_rect,
            0.0,
            TriangleSource::WmoDoodad {
                placement: 0,
                doodad: 0,
                model_file_id: 500,
                group: 1,
                group_flags: wowread::wmo_collision::WMO_GROUP_FLAG_INTERIOR,
                triangle: 0,
            },
        ),
        (
            m2_rect,
            0.0,
            TriangleSource::M2 {
                placement: 1,
                triangle: 0,
            },
        ),
    ]);
    let settings = testkit::settings_indoor(8);
    let src = source(&tc, &settings);
    let indoor = src.indoor().unwrap();
    assert!(indoor.is_indoor(pt(-80.0, -60.0, 0.0), 0.8).unwrap());
    assert!(!indoor.is_indoor(pt(-40.0, -60.0, 0.0), 0.8).unwrap());

    let probe = probe(&tc, &settings);
    assert!(
        probe
            .surface_at(-80.0, -60.0, 0.0, 0.5, 0.5)
            .unwrap()
            .indoor
    );
    assert!(
        !probe
            .surface_at(-40.0, -60.0, 0.0, 0.5, 0.5)
            .unwrap()
            .indoor
    );
}

#[test]
fn indoor_vertical_boundary_counts_at_climb_and_rejects_beyond_climb() {
    let tc = sourced_floors(&[((-80.0, -80.0, -40.0, -40.0), 0.0, wmo_interior_source())]);
    let settings = testkit::settings_indoor(8);
    let climb = f32::from(settings.climb_cells) * settings.cell_height_yd;
    let src = source(&tc, &settings);
    let indoor = src.indoor().unwrap();

    // Face exactly `climb` below `p` counts; `climb + 0.01` below does not.
    assert!(indoor.is_indoor(pt(-60.0, -60.0, climb), climb).unwrap());
    assert!(
        !indoor
            .is_indoor(pt(-60.0, -60.0, climb + 0.01), climb)
            .unwrap()
    );
    // Symmetric above `p`.
    assert!(indoor.is_indoor(pt(-60.0, -60.0, -climb), climb).unwrap());
    assert!(
        !indoor
            .is_indoor(pt(-60.0, -60.0, -(climb + 0.01)), climb)
            .unwrap()
    );
    // Zero tolerance matches only exact height.
    assert!(indoor.is_indoor(pt(-60.0, -60.0, 0.0), 0.0).unwrap());
    assert!(!indoor.is_indoor(pt(-60.0, -60.0, 0.01), 0.0).unwrap());
}

#[test]
fn nearest_face_in_z_decides_and_ties_go_to_lower_triangle_id() {
    // Outdoor deck 1 yd above an interior floor: point on the deck is outdoor, point on the floor is indoor.
    let rect: Rect = (-80.0, -80.0, -40.0, -40.0);
    let tc = sourced_floors(&[
        (rect, 0.0, wmo_interior_source()),
        (
            rect,
            1.0,
            TriangleSource::M2 {
                placement: 1,
                triangle: 0,
            },
        ),
    ]);
    let settings = testkit::settings_indoor(8);
    let src = source(&tc, &settings);
    let indoor = src.indoor().unwrap();
    assert!(!indoor.is_indoor(pt(-60.0, -60.0, 1.0), 2.0).unwrap());
    assert!(indoor.is_indoor(pt(-60.0, -60.0, 0.0), 2.0).unwrap());

    // Coplanar z-tie: lower C1 triangle id wins.
    let interior_first = sourced_floors(&[
        (rect, 0.0, wmo_interior_source()),
        (rect, 0.0, wmo_exterior_source()),
    ]);
    let outdoor_first = sourced_floors(&[
        (rect, 0.0, wmo_exterior_source()),
        (rect, 0.0, wmo_interior_source()),
    ]);
    assert!(
        source(&interior_first, &settings)
            .indoor()
            .unwrap()
            .is_indoor(pt(-60.0, -60.0, 0.0), 0.8)
            .unwrap()
    );
    assert!(
        !source(&outdoor_first, &settings)
            .indoor()
            .unwrap()
            .is_indoor(pt(-60.0, -60.0, 0.0), 0.8)
            .unwrap()
    );
}

#[test]
fn wmo_group_without_interior_bit_reads_outdoor() {
    let rect: Rect = (-80.0, -80.0, -40.0, -40.0);
    let tc = sourced_floors(&[(rect, 0.0, wmo_exterior_source())]);
    let settings = testkit::settings_indoor(8);
    let src = source(&tc, &settings);
    assert!(
        !src.indoor()
            .unwrap()
            .is_indoor(pt(-60.0, -60.0, 0.0), 0.8)
            .unwrap()
    );
    let probe = probe(&tc, &settings);
    assert!(
        !probe
            .surface_at(-60.0, -60.0, 0.0, 0.5, 0.5)
            .unwrap()
            .indoor
    );
}

#[test]
fn off_mesh_elevator_polygon_inside_interior_group_reads_outdoor() {
    // Two interior floors separated vertically by 10 yards, connected by an elevator link.
    let low_rect: Rect = (-80.0, -80.0, -50.0, -50.0);
    let high_rect: Rect = (-80.0, -45.0, -50.0, -20.0);
    let tc = sourced_floors(&[
        (low_rect, 0.0, wmo_interior_source()),
        (high_rect, 10.0, wmo_interior_source()),
    ]);
    let elevator = testkit::link(1, pt(-65.0, -52.0, 0.0), pt(-65.0, -43.0, 10.0));
    let settings = testkit::settings_indoor(8);
    let world = bake_world(&[(adt(), &tc)], &[elevator], &settings);
    let cost = profile(
        &[SurfaceArea::Fatigue, SurfaceArea::Impassable],
        vec![(1, 0.0)],
    );
    let corners = complete_corners(path_between(
        &world,
        pt(-65.0, -70.0, 0.0),
        pt(-65.0, -30.0, 10.0),
        1.0,
        &cost,
    ));
    let elevator_corner = corners
        .iter()
        .find(|corner| corner.link_id == Some(1))
        .expect("path uses the elevator link");
    assert_eq!(elevator_corner.area, SurfaceArea::Elevator);
    assert!(!elevator_corner.indoor, "{elevator_corner:?}");
    assert!(corners.first().unwrap().indoor, "{corners:?}");
    assert!(corners.last().unwrap().indoor, "{corners:?}");
}

#[test]
fn indoor_query_rejects_non_finite_point_and_negative_or_non_finite_max_dz() {
    let tc = sourced_floors(&[((-80.0, -80.0, -40.0, -40.0), 0.0, wmo_interior_source())]);
    let settings = testkit::settings_indoor(8);
    let src = source(&tc, &settings);
    let indoor = src.indoor().unwrap();

    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        for p in [
            pt(bad, -60.0, 0.0),
            pt(-60.0, bad, 0.0),
            pt(-60.0, -60.0, bad),
        ] {
            let err = indoor.is_indoor(p, 0.8);
            assert!(matches!(err, Err(NavError::Input(_))), "{p:?} -> {err:?}");
        }
        let err = indoor.is_indoor(pt(-60.0, -60.0, 0.0), bad);
        assert!(matches!(err, Err(NavError::Input(_))), "{bad} -> {err:?}");
    }
    let neg = indoor.is_indoor(pt(-60.0, -60.0, 0.0), -0.01);
    assert!(matches!(neg, Err(NavError::Input(_))), "{neg:?}");
}
