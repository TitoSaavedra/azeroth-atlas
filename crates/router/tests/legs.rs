//! Unit and property tests for `router::legs` (U13): run splitting, 3 yd short-run merge,
//! elevator non-merge, chained flight merging, cross-map pieces, transport geometry, durations
//! from corners with `remount_s`, rounding, densification and seeded 300-case property check.

mod support;

use navmesh::{SurfaceArea, WorldPoint};
use routedata::curated::{RouteFaction, RouteKind as CuratedRouteKind};
use routedata::settings::MovementMode;
use routedata::snapshot::TaxiPoint;
use router::api::{LegGeometry, RouteHearthstone, RouteStop, StopInput, TransportRef, WarningCode};
use router::clock::Deadline;
use router::cost::{CostModel, UsableLink};
use router::danger::MaskCache;
use router::legs::{LEG_MERGE_MIN_YD, LegContext, build_legs};
use router::model::{LegMode, MapPoint};
use router::oracle::{Corner, WalkEdge};
use router::search::{RouteEdge, SegmentRoute};
use support::{
    FakeOracle, FakeOracleSet, ManualClock, RouteDataBuilder, SplitMix64, default_constants,
    default_options, default_profile, make_hop, make_stop,
};

const MAP_A: u32 = 9001;
const MAP_B: u32 = 9002;

fn corner(x: f32, y: f32, z: f32, area: SurfaceArea, link_id: Option<u32>) -> Corner {
    Corner {
        point: WorldPoint { x, y, z },
        area,
        indoor: false,
        link_id,
    }
}

fn edge_from_corners(corners: Vec<Corner>, cost: &CostModel) -> WalkEdge {
    let mut length_yd = 0.0_f64;
    for pair in corners.windows(2) {
        let dx = f64::from(pair[1].point.x) - f64::from(pair[0].point.x);
        let dy = f64::from(pair[1].point.y) - f64::from(pair[0].point.y);
        let dz = f64::from(pair[1].point.z) - f64::from(pair[0].point.z);
        length_yd += (dx * dx + dy * dy + dz * dz).sqrt();
    }
    let (duration_s, _) = cost.walk_duration(&corners);
    WalkEdge {
        corners,
        duration_s,
        length_yd,
        approximate: None,
        tiles_missing: false,
    }
}

#[test]
fn u13_runs_to_legs_3yd_merge_and_elevator_never_merged() {
    assert!((LEG_MERGE_MIN_YD - 3.0).abs() < f64::EPSILON);

    let data = RouteDataBuilder::new()
        .elevator(77, MAP_A, "Example Lift", 4.0, 6.0, true)
        .build();
    let profile = default_profile();
    let mut options = default_options();
    options.densify_yd = 0.0;
    let usable = vec![UsableLink {
        link_id: 77,
        time_s: 10.0,
        is_estimated: true,
    }];
    let cost = CostModel::new(&profile, &options, &data.snapshot().constants, &usable)
        .expect("cost model");
    let masks = MaskCache::new();
    let clock = ManualClock::new(0);
    let deadline = Deadline::after(&clock, 1_500);
    let mut oracles = FakeOracleSet::default();
    oracles.insert(FakeOracle::new(MAP_A));

    // Walk(10) -> Swim(2, < 3yd, merges!) -> Walk(10) -> Elevator(1.5, < 3yd, NEVER merges!) -> Walk(10) -> Steep(10)
    let corners = vec![
        corner(0.0, 0.0, 0.0, SurfaceArea::Ground, None),
        corner(10.0, 0.0, 0.0, SurfaceArea::DeepWater, None),
        corner(12.0, 0.0, 0.0, SurfaceArea::Ground, None),
        corner(22.0, 0.0, 0.0, SurfaceArea::Elevator, Some(77)),
        corner(22.0, 0.0, 1.5, SurfaceArea::Ground, None),
        corner(32.0, 0.0, 1.5, SurfaceArea::Steep, None),
        corner(42.0, 0.0, 1.5, SurfaceArea::Ground, None),
    ];
    let edge = edge_from_corners(corners, &cost);
    let expected_dur = edge.duration_s;

    let route = SegmentRoute {
        edges: vec![RouteEdge::Walk {
            map_id: MAP_A,
            edge,
        }],
        duration_s: expected_dur,
        fare_copper: 0,
        danger_s: 0.0,
        danger_stops: 0,
        capped: false,
    };

    let ctx = LegContext {
        data: &data,
        profile: &profile,
        cost: &cost,
        options: &options,
        masks: &masks,
        clock: &clock,
        deadline,
        stops: &[],
        hearthstone: None,
    };

    let outcome = build_legs(0, &route, &ctx, &mut oracles).expect("build_legs");
    let modes: Vec<LegMode> = outcome.legs.iter().map(|l| l.mode).collect();
    assert_eq!(
        modes,
        vec![
            LegMode::Walk,
            LegMode::Elevator,
            LegMode::Walk,
            LegMode::Steep,
        ]
    );
    // First walk leg merged the 2 yd swim and kept its 22 yd length and original swim time!
    assert!((outcome.legs[0].distance_yd - 22.0).abs() < 0.05);
    // Elevator kept its link_id and names.
    assert!(matches!(
        outcome.legs[1].transport,
        Some(TransportRef::Elevator { link_id: 77, .. })
    ));
    assert!((outcome.legs[1].duration_sec - 10.0).abs() < 0.05);
    assert!(outcome.legs[1].is_estimated);
    // Steep leg is estimated.
    assert!(outcome.legs[3].is_estimated);

    let total_dur: f64 = outcome.legs.iter().map(|l| l.duration_sec).sum();
    assert!(
        (total_dur - expected_dur).abs() <= 0.05,
        "total_dur={total_dur} expected={expected_dur}"
    );
}

#[test]
fn u13_mounted_swim_adds_remount_s_to_swim_leg() {
    let data = RouteDataBuilder::new().build();
    let mut profile = default_profile();
    profile.movement_mode = MovementMode::Mount100;
    let mut options = default_options();
    options.densify_yd = 0.0;
    let cost =
        CostModel::new(&profile, &options, &data.snapshot().constants, &[]).expect("cost model");
    let masks = MaskCache::new();
    let clock = ManualClock::new(0);
    let deadline = Deadline::after(&clock, 1_500);
    let mut oracles = FakeOracleSet::default();
    oracles.insert(FakeOracle::new(MAP_A));

    // Walk(14) -> Swim(10, >= 3yd, stays separate) -> Walk(14)
    let corners = vec![
        corner(0.0, 0.0, 0.0, SurfaceArea::Ground, None),
        corner(14.0, 0.0, 0.0, SurfaceArea::DeepWater, None),
        corner(24.0, 0.0, 0.0, SurfaceArea::Ground, None),
        corner(38.0, 0.0, 0.0, SurfaceArea::Ground, None),
    ];
    let edge = edge_from_corners(corners, &cost);
    let route = SegmentRoute {
        edges: vec![RouteEdge::Walk {
            map_id: MAP_A,
            edge: edge.clone(),
        }],
        duration_s: edge.duration_s,
        fare_copper: 0,
        danger_s: 0.0,
        danger_stops: 0,
        capped: false,
    };

    let ctx = LegContext {
        data: &data,
        profile: &profile,
        cost: &cost,
        options: &options,
        masks: &masks,
        clock: &clock,
        deadline,
        stops: &[],
        hearthstone: None,
    };

    let outcome = build_legs(0, &route, &ctx, &mut oracles).expect("build_legs");
    assert_eq!(outcome.legs.len(), 3);
    assert_eq!(outcome.legs[1].mode, LegMode::Swim);
    // Swim time = 10.0 / 4.722222... + 1.5 (remount_s) ~= 3.6 s
    let raw_swim_without_remount = 10.0 / routedata::settings::SWIM_SPEED_YD_S;
    let expected_swim = raw_swim_without_remount + default_constants().remount_s.value;
    assert!((outcome.legs[1].duration_sec - expected_swim).abs() <= 0.1);
    assert!(outcome.legs[1].is_estimated);

    let total_dur: f64 = outcome.legs.iter().map(|l| l.duration_sec).sum();
    assert!((total_dur - edge.duration_s).abs() <= 0.05);
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "integration test covering chained flights and piece splits"
)]
fn u13_chained_flights_merge_with_nodes_and_split_pieces_on_flag_and_map_change() {
    let data = RouteDataBuilder::new()
        .taxi_node(1, MAP_A, 0.0, 0.0, 10.0, 0x3)
        .taxi_node(2, MAP_A, 100.0, 0.0, 20.0, 0x3)
        .taxi_node(3, MAP_B, 200.0, 0.0, 30.0, 0x3)
        .taxi_path_with_points(
            10,
            1,
            2,
            500,
            300.0,
            0.0,
            vec![
                TaxiPoint {
                    map_id: MAP_A,
                    x: 0.0,
                    y: 0.0,
                    z: 10.0,
                    flags: 0,
                    delay_s: 0.0,
                },
                TaxiPoint {
                    map_id: MAP_A,
                    x: 100.0,
                    y: 0.0,
                    z: 20.0,
                    flags: 0x1, // split after this point
                    delay_s: 0.0,
                },
            ],
        )
        .taxi_path_with_points(
            11,
            2,
            3,
            700,
            600.0,
            2.0,
            vec![
                TaxiPoint {
                    map_id: MAP_A,
                    x: 100.0,
                    y: 0.0,
                    z: 20.0,
                    flags: 0,
                    delay_s: 0.0,
                },
                TaxiPoint {
                    map_id: MAP_B,
                    x: 200.0,
                    y: 0.0,
                    z: 30.0,
                    flags: 0,
                    delay_s: 0.0,
                },
            ],
        )
        .build();

    let profile = default_profile();
    let options = default_options();
    let cost =
        CostModel::new(&profile, &options, &data.snapshot().constants, &[]).expect("cost model");
    let masks = MaskCache::new();
    let clock = ManualClock::new(0);
    let deadline = Deadline::after(&clock, 1_500);
    let mut oracles = FakeOracleSet::default();

    let route = SegmentRoute {
        edges: vec![
            RouteEdge::Flight { path_id: 10 },
            RouteEdge::Flight { path_id: 11 },
        ],
        duration_s: 36.5, // board(3) + 300/30(10) + connect(1.5) + 600/30+2(22)
        fare_copper: 1200,
        danger_s: 0.0,
        danger_stops: 0,
        capped: true,
    };

    let ctx = LegContext {
        data: &data,
        profile: &profile,
        cost: &cost,
        options: &options,
        masks: &masks,
        clock: &clock,
        deadline,
        stops: &[],
        hearthstone: None,
    };

    let outcome = build_legs(0, &route, &ctx, &mut oracles).expect("build_legs");
    assert_eq!(outcome.legs.len(), 1);
    let leg = &outcome.legs[0];
    assert_eq!(leg.mode, LegMode::Flight);
    assert_eq!(leg.geometry, LegGeometry::Path);
    assert_eq!(leg.fare_copper, 1200);
    assert!((leg.duration_sec - 36.5).abs() <= 0.05);
    // Piece 0: path 10 (MAP_A, split by flag 0x1), Piece 1: path 11 pt 0 (MAP_A), Piece 2: path 11 pt 1 (MAP_B)
    assert_eq!(leg.polyline3d.len(), 3);
    assert_eq!(leg.polyline3d[0].map_id, MAP_A);
    assert_eq!(leg.polyline3d[1].map_id, MAP_A);
    assert_eq!(leg.polyline3d[2].map_id, MAP_B);

    match &leg.transport {
        Some(TransportRef::Flight {
            taxi_path_ids,
            nodes,
        }) => {
            assert_eq!(taxi_path_ids, &vec![10, 11]);
            let node_ids: Vec<u32> = nodes.iter().map(|n| n.id).collect();
            assert_eq!(node_ids, vec![1, 2, 3]);
        }
        other => panic!("expected Flight transport, got {other:?}"),
    }
    assert!(
        leg.warnings
            .iter()
            .any(|w| w.code == WarningCode::SearchCapped)
    );
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "integration test covering all transport geometry modes and hearthstone"
)]
fn u13_transport_geometry_per_mode_and_hearthstone() {
    let data = RouteDataBuilder::new()
        .transport_route(
            "same-map-tram",
            CuratedRouteKind::Tram,
            RouteFaction::Neutral,
            0,
            None,
            vec![
                make_stop("a", MAP_A, 0.0, 0.0, 0.0, 10.0),
                make_stop("b", MAP_A, 30.0, 40.0, 0.0, 10.0),
            ],
            vec![make_hop("a", "b", 5.0, 20.0)],
        )
        .transport_route(
            "cross-map-boat",
            CuratedRouteKind::Boat,
            RouteFaction::Neutral,
            0,
            None,
            vec![
                make_stop("p1", MAP_A, 30.0, 40.0, 0.0, 10.0),
                make_stop("p2", MAP_B, 100.0, 200.0, 5.0, 10.0),
            ],
            vec![make_hop("p1", "p2", 10.0, 50.0)],
        )
        .transport_route(
            "same-map-portal",
            CuratedRouteKind::Portal,
            RouteFaction::Neutral,
            0,
            None,
            vec![
                make_stop("in", MAP_B, 100.0, 200.0, 5.0, 10.0),
                make_stop("out", MAP_B, 500.0, 600.0, 10.0, 10.0),
            ],
            vec![make_hop("in", "out", 0.0, 5.0)],
        )
        .build();

    let profile = default_profile();
    let options = default_options();
    let cost =
        CostModel::new(&profile, &options, &data.snapshot().constants, &[]).expect("cost model");
    let masks = MaskCache::new();
    let clock = ManualClock::new(0);
    let deadline = Deadline::after(&clock, 1_500);
    let mut oracles = FakeOracleSet::default();

    let stops = vec![RouteStop {
        index: 0,
        input: StopInput {
            map_id: MAP_A,
            x: 1.0,
            y: 2.0,
            z: Some(3.0),
        },
        snapped: MapPoint {
            map_id: MAP_A,
            x: 1.0,
            y: 2.0,
            z: 3.0,
        },
        moved_yd: 0.0,
        stub: None,
        level_guessed: false,
        alternatives: Vec::new(),
    }];
    let hs = RouteHearthstone {
        npc_id: 4242,
        bind: MapPoint {
            map_id: MAP_A,
            x: 0.0,
            y: 0.0,
            z: 0.0,
        },
        level_guessed: true,
        alternatives: Vec::new(),
    };

    let route = SegmentRoute {
        edges: vec![
            RouteEdge::Hearth,
            RouteEdge::Ride {
                route_key: "same-map-tram".to_owned(),
                hop: 0,
            },
            RouteEdge::Ride {
                route_key: "cross-map-boat".to_owned(),
                hop: 0,
            },
            RouteEdge::Ride {
                route_key: "same-map-portal".to_owned(),
                hop: 0,
            },
        ],
        duration_s: 112.0,
        fare_copper: 0,
        danger_s: 0.0,
        danger_stops: 0,
        capped: true,
    };

    let ctx = LegContext {
        data: &data,
        profile: &profile,
        cost: &cost,
        options: &options,
        masks: &masks,
        clock: &clock,
        deadline,
        stops: &stops,
        hearthstone: Some(&hs),
    };

    let outcome = build_legs(0, &route, &ctx, &mut oracles).expect("build_legs");
    assert_eq!(outcome.legs.len(), 4);

    // Hearthstone -> Points, distance 0, is_estimated true because level_guessed is true.
    assert_eq!(outcome.legs[0].mode, LegMode::Hearthstone);
    assert_eq!(outcome.legs[0].geometry, LegGeometry::Points);
    assert!((outcome.legs[0].distance_yd - 0.0).abs() < f64::EPSILON);
    assert!(outcome.legs[0].is_estimated);
    // search_capped ONLY on legs[0]
    assert!(
        outcome.legs[0]
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::SearchCapped)
    );
    assert!(
        !outcome.legs[1]
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::SearchCapped)
    );

    // Same-map tram -> Straight, distance 50.0.
    assert_eq!(outcome.legs[1].mode, LegMode::Tram);
    assert_eq!(outcome.legs[1].geometry, LegGeometry::Straight);
    assert!((outcome.legs[1].distance_yd - 50.0).abs() < 0.05);
    assert_eq!(outcome.legs[1].polyline3d.len(), 1);

    // Cross-map boat -> Points, distance 0.0, two 1-point pieces.
    assert_eq!(outcome.legs[2].mode, LegMode::Boat);
    assert_eq!(outcome.legs[2].geometry, LegGeometry::Points);
    assert!((outcome.legs[2].distance_yd - 0.0).abs() < f64::EPSILON);
    assert_eq!(outcome.legs[2].polyline3d.len(), 2);

    // Same-map portal -> Points, distance 0.0.
    assert_eq!(outcome.legs[3].mode, LegMode::Portal);
    assert_eq!(outcome.legs[3].geometry, LegGeometry::Points);
    assert!((outcome.legs[3].distance_yd - 0.0).abs() < f64::EPSILON);
}

#[test]
fn u13_densify_zero_corners_only_and_densify_nonzero_and_missing_tiles_and_rounding() {
    let data = RouteDataBuilder::new().build();
    let profile = default_profile();
    let mut options = default_options();
    options.densify_yd = 0.0;
    let cost =
        CostModel::new(&profile, &options, &data.snapshot().constants, &[]).expect("cost model");
    let masks = MaskCache::new();
    let clock = ManualClock::new(0);
    let deadline = Deadline::after(&clock, 1_500);

    let mut oracle = FakeOracle::new(MAP_A);
    oracle.densify_interpolate = true;
    let mut oracles = FakeOracleSet::default();
    oracles.insert(oracle);

    let corners = vec![
        corner(0.126, 1.234, 2.345, SurfaceArea::Ground, None),
        corner(20.567, 1.234, 2.345, SurfaceArea::Ground, None),
    ];
    let mut edge = edge_from_corners(corners, &cost);
    edge.approximate = Some(1.84);
    let route = SegmentRoute {
        edges: vec![RouteEdge::Walk {
            map_id: MAP_A,
            edge: edge.clone(),
        }],
        duration_s: edge.duration_s,
        fare_copper: 0,
        danger_s: 0.0,
        danger_stops: 0,
        capped: false,
    };

    // densify_yd = 0 -> corners only (2 points = 6 coords), oracle.densify not called.
    let ctx_zero = LegContext {
        data: &data,
        profile: &profile,
        cost: &cost,
        options: &options,
        masks: &masks,
        clock: &clock,
        deadline,
        stops: &[],
        hearthstone: None,
    };
    let out_zero = build_legs(0, &route, &ctx_zero, &mut oracles).expect("build_legs");
    assert_eq!(oracles.oracles[&MAP_A].densify_calls, 0);
    assert_eq!(out_zero.legs[0].polyline3d[0].coords.len(), 6);
    // Rounding to 0.01 for coords: 0.126 -> 0.13, 1.234 -> 1.23
    assert!((out_zero.legs[0].from.x - 0.13).abs() < 1e-9);
    assert!((out_zero.legs[0].from.y - 1.23).abs() < 1e-9);
    // Rounding to 0.1 for distance_yd (20.441 -> 20.4) and duration_sec (20.441 / 7.0 -> 2.9).
    assert!((out_zero.legs[0].distance_yd - 20.4).abs() < 1e-9);
    assert!((out_zero.legs[0].duration_sec - 2.9).abs() < 1e-9);
    assert!(
        out_zero.legs[0]
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::ApproximateLongRoute && w.gap_ratio == Some(1.8))
    );

    // densify_yd = 4.0 -> oracle.densify called, intermediate points inserted.
    let mut options_densify = default_options();
    options_densify.densify_yd = 4.0;
    let ctx_densify = LegContext {
        data: &data,
        profile: &profile,
        cost: &cost,
        options: &options_densify,
        masks: &masks,
        clock: &clock,
        deadline,
        stops: &[],
        hearthstone: None,
    };
    let out_densify = build_legs(0, &route, &ctx_densify, &mut oracles).expect("build_legs");
    assert_eq!(oracles.oracles[&MAP_A].densify_calls, 1);
    assert!(out_densify.legs[0].polyline3d[0].coords.len() > 6);
    assert!(!out_densify.densify_tiles_missing);

    // Missing densify tiles -> falls back to corners only and sets tiles_missing.
    oracles
        .oracles
        .get_mut(&MAP_A)
        .expect("oracle")
        .densify_drop_corners = true;
    let out_missing = build_legs(0, &route, &ctx_densify, &mut oracles).expect("build_legs");
    assert!(out_missing.densify_tiles_missing);
    assert_eq!(out_missing.legs[0].polyline3d[0].coords.len(), 6);
    assert!(
        out_missing.legs[0]
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::TilesMissing)
    );
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "300-case seeded property test over random corner lists"
)]
fn u13_property_300_random_corner_lists_preserve_distance_and_duration() {
    let data = RouteDataBuilder::new()
        .elevator(1, MAP_A, "Lift A", 2.5, 4.0, true)
        .build();
    let usable = vec![UsableLink {
        link_id: 1,
        time_s: 6.5,
        is_estimated: true,
    }];
    let masks = MaskCache::new();
    let clock = ManualClock::new(0);
    let deadline = Deadline::after(&clock, 10_000);
    let mut options = default_options();
    options.densify_yd = 0.0;
    let mut oracles = FakeOracleSet::default();
    oracles.insert(FakeOracle::new(MAP_A));

    let mut rng = SplitMix64::new(0xD3A7_CAFE_1234_5678);
    let modes = [
        MovementMode::Walk,
        MovementMode::Mount60,
        MovementMode::Mount100,
    ];
    let areas = [
        SurfaceArea::Ground,
        SurfaceArea::ShallowWater,
        SurfaceArea::DeepWater,
        SurfaceArea::Steep,
    ];

    for case in 0..300_usize {
        let mut profile = default_profile();
        profile.movement_mode = modes[rng.next_usize(modes.len())];
        let cost = CostModel::new(&profile, &options, &data.snapshot().constants, &usable)
            .expect("cost model");

        let count = 2 + rng.next_usize(18);
        let mut corners = Vec::with_capacity(count);
        let mut x = 0.0_f32;
        let mut y = 0.0_f32;
        let mut z = 0.0_f32;
        for idx in 0..count {
            let is_link = idx + 1 < count && rng.next_usize(10) == 0;
            let (area, link_id) = if is_link {
                (SurfaceArea::Elevator, Some(1))
            } else {
                (areas[rng.next_usize(areas.len())], None)
            };
            corners.push(corner(x, y, z, area, link_id));
            #[allow(
                clippy::cast_possible_truncation,
                reason = "small random step fits in f32"
            )]
            let step_x = (0.5 + rng.next_f64() * 25.0) as f32;
            #[allow(
                clippy::cast_possible_truncation,
                reason = "small random step fits in f32"
            )]
            let step_y = ((rng.next_f64() - 0.5) * 10.0) as f32;
            #[allow(
                clippy::cast_possible_truncation,
                reason = "small random step fits in f32"
            )]
            let step_z = ((rng.next_f64() - 0.5) * 4.0) as f32;
            x += step_x;
            y += step_y;
            z += step_z;
        }

        let edge = edge_from_corners(corners, &cost);
        let route = SegmentRoute {
            edges: vec![RouteEdge::Walk {
                map_id: MAP_A,
                edge: edge.clone(),
            }],
            duration_s: edge.duration_s,
            fare_copper: 0,
            danger_s: 0.0,
            danger_stops: 0,
            capped: false,
        };
        let ctx = LegContext {
            data: &data,
            profile: &profile,
            cost: &cost,
            options: &options,
            masks: &masks,
            clock: &clock,
            deadline,
            stops: &[],
            hearthstone: None,
        };

        let outcome = build_legs(0, &route, &ctx, &mut oracles).expect("build_legs");
        let sum_dist: f64 = outcome.legs.iter().map(|l| l.distance_yd).sum();
        let sum_dur: f64 = outcome.legs.iter().map(|l| l.duration_sec).sum();

        assert!(
            (sum_dist - edge.length_yd).abs() <= 0.1,
            "case {case}: sum_dist={sum_dist} edge_len={}",
            edge.length_yd
        );
        assert!(
            (sum_dur - edge.duration_s).abs() <= 0.05,
            "case {case}: sum_dur={sum_dur} edge_dur={}",
            edge.duration_s
        );
    }
}
