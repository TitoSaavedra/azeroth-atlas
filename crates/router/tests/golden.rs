//! Golden route tests RG1 through RG14 on the synthetic 12-ADT world of part 04 section 9.2.
//!
//! Every golden response is validated with the U1 JSON round-trip helper (`support::json::json_eq_f64`)
//! and checked against analytic distances and times computed from world geometry and
//! `routedata::settings`.

mod support;

use std::sync::Arc;

use navmesh::Generation;
use routedata::settings::{MovementMode, STEEP_FACTOR, SWIM_SPEED_YD_S, ground_speed, run_speed};
use router::api::{
    BindPoint, ErrorCode, HearthstoneInput, HubFaction, MovementModeInput, RouteOptions,
    RouteResponseV1, RouterProfile, RouterRouteRequestV1, StopInput, TransportRef, UnavailableCode,
    WarningCode,
};
use router::clock::Deadline;
use router::cost::CostModel;
use router::model::{LegMode, VariantKind};
use router::navoracle::NavOracles;
use router::oracle::{OracleSet, SnapInput, SnapResult, SnapRule, WalkOutcome};
use router::router::Router;
use router::tilecache::{RouterConfig, TileCache};

use support::json::json_eq_f64;
use support::world::{
    BuiltWorld, GOLDEN_BOAT_RIDE_S, GOLDEN_BOAT_WAIT_S, GOLDEN_ELEVATOR_RIDE_S,
    GOLDEN_ELEVATOR_WAIT_S, GOLDEN_MAP_ID, INDOOR_STRIP_MAP_ID, coarse_settings, golden_route_data,
    golden_world, indoor_strip_route_data, indoor_strip_worlds,
};
use support::{ManualClock, default_constants, default_options, default_profile};

/// Creates a ready all-resident [`Router`] over the cached golden world and default golden route data.
fn make_golden_router() -> Router {
    let gw = golden_world();
    let clock = Arc::new(ManualClock::new(1_000));
    let router = Router::new(
        RouterConfig {
            tile_budget_bytes: 128 * 1024 * 1024,
        },
        Arc::new(gw.world.loader()),
        clock,
    );
    router.scan_complete(gw.world.total_file_bytes());
    router.stage_map(gw.to_generation()).expect("stage golden");
    router.install_route_data(golden_route_data("0000000000000001", None));
    router
}

/// Builds a standard Alliance level-60 walk request on the golden world.
fn walk_request(
    stops: Vec<StopInput>,
    variants: Option<Vec<VariantKind>>,
    avoid_steep: bool,
) -> RouterRouteRequestV1 {
    RouterRouteRequestV1 {
        version: 1,
        request_id: "golden-req".to_owned(),
        stops,
        options: Some(RouteOptions {
            variants,
            avoid_steep: Some(avoid_steep),
            use_hearthstone: Some(false),
            densify_yd: Some(4.0),
        }),
        profile: RouterProfile {
            faction: HubFaction::Alliance,
            level: 60,
            movement_mode: MovementModeInput::Walk,
            speed_bonus_pct: 0,
            locked_taxi_node_ids: Vec::new(),
            hearthstone: HearthstoneInput {
                enabled: false,
                npc_id: None,
                bind: None,
            },
            enemy_hub_warnings: true,
        },
    }
}

/// Verifies U1 JSON round-trip equality (`json_eq_f64`) on a `RouteResponseV1`.
fn assert_u1_round_trip(resp: &RouteResponseV1) {
    let serialized = serde_json::to_value(resp).expect("serialize RouteResponseV1");
    let round_tripped: RouteResponseV1 =
        serde_json::from_value(serialized.clone()).expect("deserialize RouteResponseV1");
    let reserialized = serde_json::to_value(&round_tripped).expect("re-serialize RouteResponseV1");
    assert!(
        json_eq_f64(&serialized, &reserialized),
        "RouteResponseV1 failed U1 JSON round-trip"
    );
}

/// Asserts `actual` is within 1% of `expected` (with a 0.1 floor for `round_1` quantization).
fn assert_within_1pct(actual: f64, expected: f64, label: &str) {
    let tol = (expected.abs() * 0.01).max(0.1);
    assert!(
        (actual - expected).abs() <= tol,
        "{label}: actual {actual:.3} vs expected {expected:.3} (tol {tol:.3})"
    );
}

#[test]
fn golden_settings_validate() {
    coarse_settings()
        .validate()
        .expect("coarse golden NavSettings must pass validate()");
}

#[test]
fn rg01_walk_across_flat_ground() {
    let router = make_golden_router();
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -150.0,
                y: -120.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -150.0,
                y: -320.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    let (resp, _) = router.plan(&req).expect("RG1 plan");
    assert_u1_round_trip(&resp);

    let fastest = &resp.variants[0];
    assert_eq!(fastest.kind, VariantKind::Fastest);
    assert_eq!(fastest.legs.len(), 1);
    let leg = &fastest.legs[0];
    assert_eq!(leg.mode, LegMode::Walk);

    let straight = 200.0;
    assert!(
        (leg.distance_yd - straight).abs() <= straight * 0.05,
        "RG1 length {:.2} not within 5% of {straight}",
        leg.distance_yd
    );
    let speed = ground_speed(MovementMode::Walk, 0).expect("walk speed");
    let expected_s = leg.distance_yd / speed;
    assert_within_1pct(leg.duration_sec, expected_s, "RG1 walk time");
}

#[test]
fn rg02_river_crossing() {
    let router = make_golden_router();
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -310.0,
                y: -250.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -490.0,
                y: -250.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    let (resp, _) = router.plan(&req).expect("RG2 plan");
    assert_u1_round_trip(&resp);

    let fastest = &resp.variants[0];
    let modes: Vec<LegMode> = fastest.legs.iter().map(|l| l.mode).collect();
    assert_eq!(modes, vec![LegMode::Walk, LegMode::Swim, LegMode::Walk]);

    let walk_speed = ground_speed(MovementMode::Walk, 0).expect("walk speed");
    let swim_factor = (walk_speed / SWIM_SPEED_YD_S).max(1.0);
    let swim_leg = &fastest.legs[1];
    let expected_swim_s = swim_leg.distance_yd * swim_factor / walk_speed;
    assert_within_1pct(swim_leg.duration_sec, expected_swim_s, "RG2 swim time");
}

#[test]
fn rg03_steep_ramp_and_avoid_steep() {
    let router = make_golden_router();
    let stops = vec![
        StopInput {
            map_id: GOLDEN_MAP_ID,
            x: -630.0,
            y: -250.0,
            z: Some(0.0),
        },
        StopInput {
            map_id: GOLDEN_MAP_ID,
            x: -700.0,
            y: -250.0,
            z: Some(10.0),
        },
    ];

    // Default (avoidSteep = false): climbs the 48-degree ramp with a steep leg, isEstimated = true.
    let (resp_steep, _) = router
        .plan(&walk_request(
            stops.clone(),
            Some(vec![VariantKind::Fastest]),
            false,
        ))
        .expect("RG3 steep plan");
    assert_u1_round_trip(&resp_steep);
    let fastest_steep = &resp_steep.variants[0];
    let steep_leg = fastest_steep
        .legs
        .iter()
        .find(|l| l.mode == LegMode::Steep)
        .expect("RG3 must produce a steep leg by default");
    assert!(steep_leg.is_estimated);
    let walk_speed = ground_speed(MovementMode::Walk, 0).expect("walk speed");
    let expected_steep_s = steep_leg.distance_yd * STEEP_FACTOR / walk_speed;
    assert_within_1pct(steep_leg.duration_sec, expected_steep_s, "RG3 steep time");

    // With avoidSteep = true: routes around via the gentle west ramp, no steep leg.
    let (resp_avoid, _) = router
        .plan(&walk_request(stops, Some(vec![VariantKind::Fastest]), true))
        .expect("RG3 avoidSteep plan");
    assert_u1_round_trip(&resp_avoid);
    let fastest_avoid = &resp_avoid.variants[0];
    assert!(
        fastest_avoid.legs.iter().all(|l| l.mode != LegMode::Steep),
        "RG3 avoidSteep must not use a steep leg"
    );
    assert!(
        fastest_avoid.summary.distance_yd > fastest_steep.summary.distance_yd,
        "RG3 detour around steep ramp must be longer than climbing it"
    );
}

#[test]
fn rg04_building_with_elevator_and_stale_fallback() {
    let router = make_golden_router();
    let stops = vec![
        StopInput {
            map_id: GOLDEN_MAP_ID,
            x: -250.0,
            y: -700.0,
            z: Some(0.0),
        },
        StopInput {
            map_id: GOLDEN_MAP_ID,
            x: -250.0,
            y: -740.0,
            z: Some(12.0),
        },
    ];
    let req = walk_request(stops, Some(vec![VariantKind::Fastest]), false);

    // Matching hash: uses elevator with durationSec = waitS + rideS and record's isEstimated.
    let (resp_ok, _) = router.plan(&req).expect("RG4 elevator plan");
    assert_u1_round_trip(&resp_ok);
    let elev_leg = resp_ok.variants[0]
        .legs
        .iter()
        .find(|l| l.mode == LegMode::Elevator)
        .expect("RG4 must take the elevator");
    assert_within_1pct(
        elev_leg.duration_sec,
        GOLDEN_ELEVATOR_WAIT_S + GOLDEN_ELEVATOR_RIDE_S,
        "RG4 elevator duration",
    );
    assert!(elev_leg.is_estimated);
    assert!(
        !resp_ok
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::TransportDataMissing)
    );

    // Changed snapshot geometryHash: link excluded, route uses the ramp, carries transport_data_missing.
    router.install_route_data(golden_route_data(
        "0000000000000002",
        Some("deadbeefcafebabe"),
    ));
    let (resp_stale, _) = router.plan(&req).expect("RG4 fallback via ramp");
    assert_u1_round_trip(&resp_stale);
    assert!(
        resp_stale.variants[0]
            .legs
            .iter()
            .all(|l| l.mode != LegMode::Elevator),
        "RG4 stale elevator must not be used"
    );
    assert!(
        resp_stale
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::TransportDataMissing && w.map_id == Some(GOLDEN_MAP_ID))
    );
}

#[test]
fn rg05_xy_stop_over_hill_above_cave() {
    let router = make_golden_router();
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -850.0,
                y: -850.0,
                z: None,
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -810.0,
                y: -850.0,
                z: Some(10.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    let (resp, _) = router.plan(&req).expect("RG5 plan");
    assert_u1_round_trip(&resp);

    let stop0 = &resp.stops[0];
    assert!(stop0.level_guessed, "RG5 must set levelGuessed = true");
    assert!(
        (stop0.snapped.z - 10.0).abs() < 1.0,
        "RG5 must choose surface level (~10), got {}",
        stop0.snapped.z
    );
    assert!(
        stop0.alternatives.iter().any(|alt| alt.z.abs() < 1.0),
        "RG5 must list cave (~0) in alternatives: {:?}",
        stop0.alternatives
    );
}

#[test]
fn rg06_stop_45_yd_from_walkable_ground() {
    let router = make_golden_router();
    // Mainland ends at x = -50.0; agent radius is 1 cell (~1.33 yd), so walkable edge is ~ -51.33.
    // A stop at x = -6.33 is 45.0 yd from the walkable edge.
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -6.33,
                y: -250.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -150.0,
                y: -250.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    let err = router.plan(&req).expect_err("RG6 must return E8");
    assert_eq!(err.status, 422);
    assert_eq!(err.body.error, ErrorCode::StopUnwalkable.as_str());
    let nearest = err.body.details[0]["nearestYd"]
        .as_f64()
        .expect("nearestYd number");
    assert!(
        (nearest - 45.0).abs() <= 1.0,
        "RG6 nearestYd {nearest} must be within 45 +- 1"
    );
}

#[test]
fn rg07_lava_pool_hazard_avoided_and_snapped_off() {
    let router = make_golden_router();

    // 1. Route across the lava pool goes around it; no leg point enters [-620, -580] x [-720, -680].
    let req_around = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -600.0,
                y: -630.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -600.0,
                y: -770.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    let (resp_around, _) = router.plan(&req_around).expect("RG7 route around lava");
    assert_u1_round_trip(&resp_around);
    for leg in &resp_around.variants[0].legs {
        for piece in &leg.polyline3d {
            for pt in piece.coords.chunks_exact(3) {
                let in_lava =
                    (-618.0..=-582.0).contains(&pt[0]) && (-718.0..=-682.0).contains(&pt[1]);
                assert!(
                    !in_lava,
                    "RG7 path crossed lava pool at ({:.2}, {:.2})",
                    pt[0], pt[1]
                );
            }
        }
    }

    // 2. Stop placed on the lava pool center snaps off it onto walkable ground outside.
    let req_on_lava = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -600.0,
                y: -700.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -600.0,
                y: -630.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    let (resp_snap, _) = router.plan(&req_on_lava).expect("RG7 snap off lava");
    assert_u1_round_trip(&resp_snap);
    let snapped = resp_snap.stops[0].snapped;
    let still_in_lava =
        (-618.0..=-582.0).contains(&snapped.x) && (-718.0..=-682.0).contains(&snapped.y);
    assert!(
        !still_in_lava,
        "RG7 stop on lava pool must snap off it, got ({:.2}, {:.2})",
        snapped.x, snapped.y
    );
    assert!(resp_snap.stops[0].moved_yd >= 18.0);
}

#[test]
fn rg08_fatigue_sea_never_crossed() {
    let router = make_golden_router();
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -300.0,
                y: -1380.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -300.0,
                y: -1720.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest, VariantKind::GroundOnly]),
        false,
    );
    let (resp, _) = router.plan(&req).expect("RG8 plan");
    assert_u1_round_trip(&resp);

    assert!(
        resp.unavailable.iter().any(|u| {
            u.kind == VariantKind::GroundOnly && u.code == UnavailableCode::UnreachableByGround
        }),
        "RG8 GroundOnly must be unavailable with unreachable_by_ground: {:?}",
        resp.unavailable
    );

    let fastest = resp
        .variants
        .iter()
        .find(|v| v.kind == VariantKind::Fastest)
        .expect("fastest variant");
    assert!(
        fastest.legs.iter().any(|l| l.mode == LegMode::Boat),
        "RG8 Fastest must take the boat"
    );

    // No walk/swim leg crosses the fatigue sea strip y in [-1648, -1452].
    for leg in &fastest.legs {
        if leg.mode == LegMode::Boat {
            continue;
        }
        for piece in &leg.polyline3d {
            for pt in piece.coords.chunks_exact(3) {
                assert!(
                    !(-1648.0..=-1452.0).contains(&pt[1]),
                    "RG8 non-boat leg entered fatigue sea at y={:.2}",
                    pt[1]
                );
            }
        }
    }
}

#[test]
fn rg09_island_to_island_boat() {
    let router = make_golden_router();
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -300.0,
                y: -1380.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -300.0,
                y: -1720.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest, VariantKind::GroundOnly]),
        false,
    );
    let (resp, _) = router.plan(&req).expect("RG9 plan");
    assert_u1_round_trip(&resp);

    assert!(
        resp.unavailable
            .iter()
            .any(|u| u.kind == VariantKind::GroundOnly),
        "RG9 GroundOnly must be unavailable"
    );
    let fastest = resp
        .variants
        .iter()
        .find(|v| v.kind == VariantKind::Fastest)
        .expect("fastest variant");
    let boat_leg = fastest
        .legs
        .iter()
        .find(|l| l.mode == LegMode::Boat)
        .expect("RG9 Fastest must take boat");
    assert!(boat_leg.is_estimated);
    let c = default_constants();
    let expected_boat_s =
        c.board_s.value + GOLDEN_BOAT_WAIT_S + GOLDEN_BOAT_RIDE_S + c.alight_s.value;
    assert_within_1pct(boat_leg.duration_sec, expected_boat_s, "RG9 boat duration");
}

#[test]
fn rg10_chained_flights_and_cheapest_walks() {
    let router = make_golden_router();
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -150.0,
                y: -1180.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -1450.0,
                y: -1180.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest, VariantKind::Cheapest]),
        false,
    );
    let (resp, _) = router.plan(&req).expect("RG10 plan");
    assert_u1_round_trip(&resp);

    // Fastest: chained flight merged into one leg with every node [101, 102, 103].
    let fastest = resp
        .variants
        .iter()
        .find(|v| v.kind == VariantKind::Fastest)
        .expect("fastest");
    let flight_legs: Vec<_> = fastest
        .legs
        .iter()
        .filter(|l| l.mode == LegMode::Flight)
        .collect();
    assert_eq!(
        flight_legs.len(),
        1,
        "RG10 chained flight must merge into 1 leg"
    );
    let flight_leg = flight_legs[0];
    match flight_leg.transport.as_ref().expect("flight transport") {
        TransportRef::Flight {
            taxi_path_ids,
            nodes,
        } => {
            assert_eq!(taxi_path_ids, &vec![201, 202]);
            let ids: Vec<u32> = nodes.iter().map(|n| n.id).collect();
            assert_eq!(ids, vec![101, 102, 103]);
        }
        other => panic!("expected Flight transport, got {other:?}"),
    }
    let c = default_constants();
    let expected_flight_s = c.board_s.value
        + (600.0 + 700.0) / c.flight_speed_yd_s.value
        + c.flight_connect_s.value
        + c.alight_s.value;
    assert_within_1pct(
        flight_leg.duration_sec,
        expected_flight_s,
        "RG10 merged flight time",
    );
    assert_eq!(flight_leg.fare_copper, 1_000);

    // Cheapest: walks (0 copper) because flights cost copper.
    let cheapest = resp
        .variants
        .iter()
        .find(|v| v.kind == VariantKind::Cheapest)
        .expect("cheapest");
    assert_eq!(cheapest.summary.fare_copper, 0);
    assert!(
        cheapest.legs.iter().all(|l| l.mode != LegMode::Flight),
        "RG10 Cheapest must walk when flights cost copper"
    );
}

#[test]
fn rg11_danger_fastest_vs_safer() {
    let router = make_golden_router();
    let mut req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -1050.0,
                y: -400.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -1350.0,
                y: -400.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest, VariantKind::Safer]),
        false,
    );
    // Level 10 player: Area 2 (min_level 50) is high-level danger.
    req.profile.level = 10;

    let (resp, _) = router.plan(&req).expect("RG11 plan");
    assert_u1_round_trip(&resp);

    let fastest = resp
        .variants
        .iter()
        .find(|v| v.kind == VariantKind::Fastest)
        .expect("fastest");
    let hl_warning = fastest
        .legs
        .iter()
        .flat_map(|l| &l.warnings)
        .find(|w| w.code == WarningCode::HighLevelZone)
        .expect("RG11 Fastest must carry high_level_zone warning");
    assert!(hl_warning.from_index.is_some());
    assert!(hl_warning.to_index.is_some());
    assert_eq!(hl_warning.area_id, Some(2));

    let safer = resp
        .variants
        .iter()
        .find(|v| v.kind == VariantKind::Safer)
        .expect("RG11 Safer variant must be present");
    assert_eq!(safer.fully_avoids_danger, Some(true));
    assert!(
        safer
            .legs
            .iter()
            .flat_map(|l| &l.warnings)
            .all(|w| w.code != WarningCode::HighLevelZone),
        "RG11 Safer must avoid high_level_zone"
    );
}

#[test]
fn rg12_three_stops_with_hearthstone() {
    let router = make_golden_router();
    let mut req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -150.0,
                y: -150.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -150.0,
                y: -300.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -1450.0,
                y: -150.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    req.options.as_mut().expect("opts").use_hearthstone = Some(true);
    req.profile.hearthstone = HearthstoneInput {
        enabled: true,
        npc_id: Some(9001),
        bind: Some(BindPoint {
            map_id: GOLDEN_MAP_ID,
            x: -1440.0,
            y: -150.0,
        }),
    };

    let (resp, _) = router.plan(&req).expect("RG12 plan");
    assert_u1_round_trip(&resp);

    let fastest = &resp.variants[0];
    let hearth_legs: Vec<_> = fastest
        .legs
        .iter()
        .filter(|l| l.mode == LegMode::Hearthstone)
        .collect();
    assert_eq!(
        hearth_legs.len(),
        1,
        "RG12 hearthstone must be used exactly once"
    );
    assert_eq!(
        hearth_legs[0].segment, 1,
        "RG12 hearthstone must be used in segment 1 (largest saving)"
    );
    let c = default_constants();
    assert_within_1pct(
        hearth_legs[0].duration_sec,
        c.hearthstone_cast_s.value,
        "RG12 hearthstone cast time",
    );
}

#[test]
fn rg13_two_level_bind_and_one_level_bind() {
    let router = make_golden_router();

    // 1. Two-level bind over the building (-250, -800): both z=0 and z=12 escape.
    let mut req_two = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -1450.0,
                y: -150.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -250.0,
                y: -780.0,
                z: Some(0.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );
    req_two.options.as_mut().expect("opts").use_hearthstone = Some(true);
    req_two.profile.hearthstone = HearthstoneInput {
        enabled: true,
        npc_id: Some(9002),
        bind: Some(BindPoint {
            map_id: GOLDEN_MAP_ID,
            x: -250.0,
            y: -800.0,
        }),
    };
    let (resp_two, _) = router.plan(&req_two).expect("RG13 two-level plan");
    assert_u1_round_trip(&resp_two);
    let hs_two = resp_two
        .hearthstone
        .as_ref()
        .expect("RG13 hearthstone info");
    assert!(
        hs_two.level_guessed,
        "RG13 two-level bind must set levelGuessed"
    );
    assert!(
        hs_two.bind.z.abs() < 1.0,
        "RG13 must choose lower floor (~0), got {}",
        hs_two.bind.z
    );
    assert!(
        hs_two
            .alternatives
            .iter()
            .any(|alt| (alt.z - 12.0).abs() < 1.0),
        "RG13 must list upper floor (~12) in alternatives: {:?}",
        hs_two.alternatives
    );
    let hs_leg = resp_two.variants[0]
        .legs
        .iter()
        .find(|l| l.mode == LegMode::Hearthstone)
        .expect("RG13 must use hearthstone leg");
    assert!(
        hs_leg.is_estimated,
        "RG13 hearthstone leg with guessed level must be isEstimated"
    );

    // 2. One-level bind over flat ground (-150, -200): levelGuessed = false.
    let mut req_one = req_two;
    req_one.profile.hearthstone.bind = Some(BindPoint {
        map_id: GOLDEN_MAP_ID,
        x: -150.0,
        y: -200.0,
    });
    let (resp_one, _) = router.plan(&req_one).expect("RG13 one-level plan");
    assert_u1_round_trip(&resp_one);
    let hs_one = resp_one
        .hearthstone
        .as_ref()
        .expect("RG13 one-level hearthstone info");
    assert!(
        !hs_one.level_guessed,
        "RG13 one-level bind must have levelGuessed = false"
    );
    assert!(hs_one.alternatives.is_empty());
}

#[test]
fn rg14_stale_elevator_under_changed_nav_generation() {
    let gw = golden_world();
    let router = make_golden_router();
    let req = walk_request(
        vec![
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -250.0,
                y: -700.0,
                z: Some(0.0),
            },
            StopInput {
                map_id: GOLDEN_MAP_ID,
                x: -250.0,
                y: -740.0,
                z: Some(12.0),
            },
        ],
        Some(vec![VariantKind::Fastest]),
        false,
    );

    // Initially generation 1 matches -> uses elevator.
    let (resp1, _) = router.plan(&req).expect("RG14 initial plan");
    assert_u1_round_trip(&resp1);
    assert!(
        resp1.variants[0]
            .legs
            .iter()
            .any(|l| l.mode == LegMode::Elevator)
    );

    // Re-stage map with generation 2 and a new elevator geometryHash -> excluded until route data matches.
    let new_hash = "1122334455667788";
    let stage = router
        .stage_map(gw.generation_with_hash(Generation(2), new_hash))
        .expect("RG14 re-stage gen 2");
    assert_eq!(
        stage.elevators_stale,
        vec![support::world::GOLDEN_ELEVATOR_LINK_ID]
    );

    let (resp2, _) = router.plan(&req).expect("RG14 stale gen 2 plan");
    assert_u1_round_trip(&resp2);
    assert!(
        resp2.variants[0]
            .legs
            .iter()
            .all(|l| l.mode != LegMode::Elevator),
        "RG14 stale nav link must be excluded"
    );
    assert!(
        resp2
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::TransportDataMissing)
    );

    // Update route data to match new_hash -> elevator becomes usable again.
    let rd_rep = router.install_route_data(golden_route_data("0000000000000003", Some(new_hash)));
    assert!(rd_rep.elevators_stale.is_empty());
    assert!(rd_rep.elevators_unbaked.is_empty());

    let (resp3, _) = router.plan(&req).expect("RG14 matching gen 2 plan");
    assert_u1_round_trip(&resp3);
    assert!(
        resp3.variants[0]
            .legs
            .iter()
            .any(|l| l.mode == LegMode::Elevator),
        "RG14 elevator must be usable once route data matches"
    );
    assert!(
        !resp3
            .warnings
            .iter()
            .any(|w| w.code == WarningCode::TransportDataMissing)
    );
}

/// Creates a ready all-resident [`Router`] over one of the RG15 indoor-strip worlds.
fn make_indoor_strip_router(world: &BuiltWorld) -> Router {
    let clock = Arc::new(ManualClock::new(1_000));
    let router = Router::new(
        RouterConfig {
            tile_budget_bytes: 32 * 1024 * 1024,
        },
        Arc::new(world.loader()),
        clock,
    );
    router.scan_complete(world.total_file_bytes());
    router
        .stage_map(world.to_generation())
        .expect("stage indoor strip");
    router.install_route_data(indoor_strip_route_data());
    router
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "RG15 verifies NavOracles indoor corners plus mount100, walk and indoor_bits=false durations"
)]
fn rg15_indoor_strip_uses_run_speed_for_mounted_and_leaves_walk_and_unbaked_unchanged() {
    let worlds = indoor_strip_worlds();
    let start_x = -50.0_f64;
    let end_x = -350.0_f64;
    let strip_y = -200.0_f64;

    // 1. Walk the same stops through the public NavOracles walk and assert Corner.indoor flags
    //    match the middle sub-tile indoor box before checking durations.
    let cache = TileCache::new(
        RouterConfig {
            tile_budget_bytes: 32 * 1024 * 1024,
        },
        Arc::new(worlds.with_indoor.loader()),
    );
    cache.set_residency(worlds.with_indoor.total_file_bytes());
    let (slot, report) = cache
        .build_slot(worlds.with_indoor.to_generation())
        .expect("build indoor slot");
    assert!(report.load_failures.is_empty());
    cache.swap(slot);

    let mut mount_profile = default_profile();
    mount_profile.movement_mode = MovementMode::Mount100;
    let mount_cost = CostModel::new(
        &mount_profile,
        &default_options(),
        &default_constants(),
        &[],
    )
    .expect("mount100 cost model");
    let clock = ManualClock::new(1_000);
    let deadline = Deadline::after(&clock, 10_000);
    let mut oracles = NavOracles::new(&cache, &mount_cost, &clock, deadline);
    let oracle = oracles
        .oracle(INDOOR_STRIP_MAP_ID)
        .expect("indoor strip oracle");

    let SnapResult::Snapped { at: start_snap, .. } = oracle
        .snap(
            SnapInput {
                map_id: INDOOR_STRIP_MAP_ID,
                x: start_x,
                y: strip_y,
                z: Some(0.0),
                radius_yd: 30.0,
                rule: SnapRule::UserStop,
            },
            mount_cost.cost_profile(),
        )
        .expect("snap start")
    else {
        panic!("RG15 start stop must snap");
    };
    let SnapResult::Snapped { at: end_snap, .. } = oracle
        .snap(
            SnapInput {
                map_id: INDOOR_STRIP_MAP_ID,
                x: end_x,
                y: strip_y,
                z: Some(0.0),
                radius_yd: 30.0,
                rule: SnapRule::UserStop,
            },
            mount_cost.cost_profile(),
        )
        .expect("snap end")
    else {
        panic!("RG15 end stop must snap");
    };

    let WalkOutcome::Found(edge) = oracle
        .walk(&start_snap, &end_snap, mount_cost.cost_profile(), None)
        .expect("RG15 NavOracles walk")
    else {
        panic!("RG15 NavOracles walk must find a path");
    };

    let mut saw_indoor = false;
    let mut saw_outdoor = false;
    for pair in edge.corners.windows(2) {
        let mid_x = 0.5 * (f64::from(pair[0].point.x) + f64::from(pair[1].point.x));
        let in_box = mid_x >= worlds.indoor_box.min_x && mid_x <= worlds.indoor_box.max_x;
        assert_eq!(
            pair[0].indoor, in_box,
            "RG15 segment midpoint x={mid_x:.2} (box [{:.2}, {:.2}]) expected indoor={in_box}, got {}",
            worlds.indoor_box.min_x, worlds.indoor_box.max_x, pair[0].indoor
        );
        if in_box {
            saw_indoor = true;
        } else {
            saw_outdoor = true;
        }
    }
    assert!(saw_indoor, "RG15 path must cross an indoor corner");
    assert!(saw_outdoor, "RG15 path must include outdoor corners");

    // 2. Compute analytic lengths and speeds from stop positions, sub-tile edges and routedata::settings.
    let total_len = (start_x - end_x).abs();
    let indoor_len = (worlds.indoor_box.max_x - worlds.indoor_box.min_x).abs();
    let outdoor_len = total_len - indoor_len;
    let mount100_speed = ground_speed(MovementMode::Mount100, 0).expect("mount100 speed");
    let on_foot_speed = run_speed(0).expect("run speed");

    let stops = vec![
        StopInput {
            map_id: INDOOR_STRIP_MAP_ID,
            x: start_x,
            y: strip_y,
            z: Some(0.0),
        },
        StopInput {
            map_id: INDOOR_STRIP_MAP_ID,
            x: end_x,
            y: strip_y,
            z: Some(0.0),
        },
    ];

    // 3. Mount100 on indoor_bits=true: one Walk leg (bit splits no leg), indoor crossed at run speed.
    let indoor_router = make_indoor_strip_router(&worlds.with_indoor);
    let mut mount_req = walk_request(stops.clone(), Some(vec![VariantKind::Fastest]), false);
    mount_req.profile.movement_mode = MovementModeInput::Mount100;
    let (mount_resp, _) = indoor_router
        .plan(&mount_req)
        .expect("RG15 mount100 indoor_bits=true");
    assert_u1_round_trip(&mount_resp);
    let mount_legs = &mount_resp.variants[0].legs;
    assert_eq!(
        mount_legs.len(),
        1,
        "RG15 indoor bit must not split the walk leg"
    );
    assert_eq!(mount_legs[0].mode, LegMode::Walk);
    let expected_mounted_indoor = outdoor_len / mount100_speed + indoor_len / on_foot_speed;
    assert_within_1pct(
        mount_legs[0].duration_sec,
        expected_mounted_indoor,
        "RG15 mount100 indoor_bits=true",
    );

    // 4. Walk on indoor_bits=true: duration equals totalLen / run within 1%.
    let walk_req = walk_request(stops, Some(vec![VariantKind::Fastest]), false);
    let (walk_resp, _) = indoor_router
        .plan(&walk_req)
        .expect("RG15 walk indoor_bits=true");
    assert_u1_round_trip(&walk_resp);
    let walk_legs = &walk_resp.variants[0].legs;
    assert_eq!(walk_legs.len(), 1);
    assert_eq!(walk_legs[0].mode, LegMode::Walk);
    let expected_walk = total_len / on_foot_speed;
    assert_within_1pct(
        walk_legs[0].duration_sec,
        expected_walk,
        "RG15 walk indoor_bits=true",
    );

    // 5. Same mount100 request on indoor_bits=false (indoor: None): duration equals totalLen / ground within 1%.
    let outdoor_router = make_indoor_strip_router(&worlds.without_indoor);
    let (outdoor_resp, _) = outdoor_router
        .plan(&mount_req)
        .expect("RG15 mount100 indoor_bits=false");
    assert_u1_round_trip(&outdoor_resp);
    let outdoor_legs = &outdoor_resp.variants[0].legs;
    assert_eq!(outdoor_legs.len(), 1);
    assert_eq!(outdoor_legs[0].mode, LegMode::Walk);
    let expected_mounted_outdoor = total_len / mount100_speed;
    assert_within_1pct(
        outdoor_legs[0].duration_sec,
        expected_mounted_outdoor,
        "RG15 mount100 indoor_bits=false",
    );
}
