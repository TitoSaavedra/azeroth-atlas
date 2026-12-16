//! U10 tests: variant selection, ground-only without transport, cheapest free boat vs paid flight,
//! safer gating, `fullyAvoidsDanger`, `sameAs` dedupe and response order.

mod support;

use std::cell::RefCell;
use std::collections::BTreeMap;

use navmesh::{Generation, WorldPoint};
use routedata::curated::{RouteFaction, RouteKind};
use router::api::UnavailableCode;
use router::clock::Deadline;
use router::cost::CostModel;
use router::edgecache::{EdgeCache, RequestEdges};
use router::model::{PlanStats, TerminalId, VariantKind};
use router::oracle::WalkOutcome;
use router::search::{
    EvalBudget, RouteEdge, SearchContext, SegmentRequest, SegmentRoute, search_segment,
};
use router::terminals::TerminalTable;
use router::variants::{VariantOutcome, VariantOutcomes, select_variants};

use support::{
    FakeOracle, FakeOracleSet, ManualClock, RouteDataBuilder, ZeroExposure, default_constants,
    default_options, default_profile, make_hop, make_stop, simple_walk_edge, snapped,
};

fn dummy_segment(tag: f64, fare: u64, danger_s: f64, danger_stops: u32) -> SegmentRoute {
    SegmentRoute {
        edges: vec![RouteEdge::Walk {
            map_id: 0,
            edge: simple_walk_edge(
                WorldPoint {
                    x: 0.0,
                    y: 0.0,
                    z: 0.0,
                },
                WorldPoint {
                    x: 10.0,
                    y: 0.0,
                    z: 0.0,
                },
                tag,
            ),
        }],
        duration_s: tag,
        fare_copper: fare,
        danger_s,
        danger_stops,
        capped: false,
    }
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "integration test exercising fastest, cheapest, groundOnly and select_variants together"
)]
fn u10_ground_only_uses_no_transport_and_cheapest_prefers_free_boat_over_paid_flight() {
    let constants = default_constants();
    let data = RouteDataBuilder::new()
        .constants(constants.clone())
        .taxi_node(1, 0, 10.0, 0.0, 0.0, 0x1)
        .taxi_node(2, 0, 200.0, 0.0, 0.0, 0x1)
        .taxi_path(1, 1, 2, 100, 180.0, 0.0) // 6s flight, 100c
        .transport_route(
            "free-boat",
            RouteKind::Boat,
            RouteFaction::Neutral,
            0,
            None,
            vec![
                make_stop("dock-1", 0, 15.0, 0.0, 0.0, 15.0),
                make_stop("dock-2", 0, 195.0, 0.0, 0.0, 15.0),
            ],
            vec![make_hop("dock-1", "dock-2", 5.0, 15.0)], // 20s boat, 0c
        )
        .build();

    let profile = default_profile();
    let model = CostModel::new(&profile, &default_options(), &constants, &[]).unwrap();
    let mut oracle = FakeOracle::new(0);
    let (table, _) = TerminalTable::build(&data, 0, &mut oracle, &model).unwrap();

    let start = snapped(0, 0.0, 0.0, 0.0, 1);
    let end = snapped(0, 210.0, 0.0, 0.0, 2);
    let t1 = table.get(&TerminalId::TaxiNode(1)).unwrap().at.clone();
    let t2 = table.get(&TerminalId::TaxiNode(2)).unwrap().at.clone();
    let d1 = table
        .get(&TerminalId::RouteStop {
            route_key: "free-boat".to_owned(),
            stop_key: "dock-1".to_owned(),
        })
        .unwrap()
        .at
        .clone();
    let d2 = table
        .get(&TerminalId::RouteStop {
            route_key: "free-boat".to_owned(),
            stop_key: "dock-2".to_owned(),
        })
        .unwrap()
        .at
        .clone();

    oracle.set_walk(
        start.handle,
        end.handle,
        WalkOutcome::Found(simple_walk_edge(start.point, end.point, 60.0)),
    );
    oracle.set_walk(
        start.handle,
        t1.handle,
        WalkOutcome::Found(simple_walk_edge(start.point, t1.point, 2.0)),
    );
    oracle.set_walk(
        t2.handle,
        end.handle,
        WalkOutcome::Found(simple_walk_edge(t2.point, end.point, 2.0)),
    );
    oracle.set_walk(
        start.handle,
        d1.handle,
        WalkOutcome::Found(simple_walk_edge(start.point, d1.point, 3.0)),
    );
    oracle.set_walk(
        d2.handle,
        end.handle,
        WalkOutcome::Found(simple_walk_edge(d2.point, end.point, 3.0)),
    );

    let mut oracles = FakeOracleSet::default();
    oracles.insert(oracle);
    let mut terminals = BTreeMap::new();
    terminals.insert(0, table);
    let mut nav_gens = BTreeMap::new();
    nav_gens.insert(0, Generation(1));
    let edge_cache = EdgeCache::new();
    let request_edges = RefCell::new(RequestEdges::new());
    let clock = ManualClock::new(0);
    let exposure = ZeroExposure;

    let ctx = SearchContext {
        data: &data,
        terminals: &terminals,
        nav_generations: &nav_gens,
        profile: &profile,
        cost: &model,
        safer_regions: None,
        exposure: &exposure,
        edge_cache: &edge_cache,
        request_edges: &request_edges,
        clock: &clock,
        deadline: Deadline::after(&clock, 5_000),
    };
    let mut budget = EvalBudget::default();
    let mut stats = PlanStats::default();

    let fastest = search_segment(
        &ctx,
        &mut oracles,
        &mut budget,
        &mut stats,
        &SegmentRequest {
            index: 0,
            from: &start,
            to: &end,
            hearth: None,
            objective: VariantKind::Fastest,
        },
    )
    .unwrap();
    let cheapest = search_segment(
        &ctx,
        &mut oracles,
        &mut budget,
        &mut stats,
        &SegmentRequest {
            index: 0,
            from: &start,
            to: &end,
            hearth: None,
            objective: VariantKind::Cheapest,
        },
    )
    .unwrap();
    let ground_only = search_segment(
        &ctx,
        &mut oracles,
        &mut budget,
        &mut stats,
        &SegmentRequest {
            index: 0,
            from: &start,
            to: &end,
            hearth: None,
            objective: VariantKind::GroundOnly,
        },
    )
    .unwrap();

    // GroundOnly uses no transport edges at all.
    assert!(
        ground_only
            .edges
            .iter()
            .all(|e| matches!(e, RouteEdge::Walk { .. }))
    );
    assert!((ground_only.duration_s - 60.0).abs() < 1e-6);

    // Cheapest prefers free boat over paid flight.
    assert_eq!(cheapest.fare_copper, 0);
    assert!(
        cheapest
            .edges
            .iter()
            .any(|e| matches!(e, RouteEdge::Ride { .. }))
    );

    // Fastest uses paid flight.
    assert_eq!(fastest.fare_copper, 100);
    assert!(
        fastest
            .edges
            .iter()
            .any(|e| matches!(e, RouteEdge::Flight { .. }))
    );

    let selection = select_variants(
        &VariantKind::ALL,
        VariantOutcomes {
            fastest: VariantOutcome::Planned(vec![fastest]),
            safer: VariantOutcome::NoRoute,
            cheapest: VariantOutcome::Planned(vec![cheapest]),
            ground_only: VariantOutcome::Planned(vec![ground_only]),
        },
    );
    assert_eq!(
        selection.shown.iter().map(|v| v.kind).collect::<Vec<_>>(),
        vec![
            VariantKind::Fastest,
            VariantKind::Cheapest,
            VariantKind::GroundOnly,
        ]
    );
    assert!(selection.shown.iter().all(|v| v.same_as.is_none()));
    assert!(
        selection
            .shown
            .iter()
            .all(|v| v.fully_avoids_danger.is_none())
    );
    assert_eq!(
        selection.unavailable,
        vec![(VariantKind::Safer, UnavailableCode::NoDangerOnFastest)]
    );
}

#[test]
fn u10_safer_gating_fully_avoids_danger_and_same_as_dedupe_order() {
    let fast_exposed = dummy_segment(20.0, 0, 15.0, 1);
    let safer_clean = dummy_segment(35.0, 0, 0.0, 0);
    let safer_partial = dummy_segment(28.0, 0, 5.0, 0);

    // Case 1: safer fully avoids danger -> fullyAvoidsDanger = Some(true); cheapest & groundOnly match fastest -> sameAs = Fastest.
    let sel = select_variants(
        &VariantKind::ALL,
        VariantOutcomes {
            fastest: VariantOutcome::Planned(vec![fast_exposed.clone()]),
            safer: VariantOutcome::Planned(vec![safer_clean]),
            cheapest: VariantOutcome::Planned(vec![fast_exposed.clone()]),
            ground_only: VariantOutcome::Planned(vec![fast_exposed.clone()]),
        },
    );
    assert_eq!(sel.shown.len(), 4);
    assert_eq!(sel.shown[0].kind, VariantKind::Fastest);
    assert_eq!(sel.shown[0].same_as, None);
    assert_eq!(sel.shown[0].fully_avoids_danger, None);

    assert_eq!(sel.shown[1].kind, VariantKind::Safer);
    assert_eq!(sel.shown[1].same_as, None);
    assert_eq!(sel.shown[1].fully_avoids_danger, Some(true));

    assert_eq!(sel.shown[2].kind, VariantKind::Cheapest);
    assert_eq!(sel.shown[2].same_as, Some(VariantKind::Fastest));
    assert_eq!(sel.shown[2].fully_avoids_danger, None);

    assert_eq!(sel.shown[3].kind, VariantKind::GroundOnly);
    assert_eq!(sel.shown[3].same_as, Some(VariantKind::Fastest));
    assert_eq!(sel.shown[3].fully_avoids_danger, None);
    assert!(sel.unavailable.is_empty());

    // Case 2: safer reduces danger but still has 5s -> fullyAvoidsDanger = Some(false).
    let sel2 = select_variants(
        &[VariantKind::Fastest, VariantKind::Safer],
        VariantOutcomes {
            fastest: VariantOutcome::Planned(vec![fast_exposed.clone()]),
            safer: VariantOutcome::Planned(vec![safer_partial]),
            cheapest: VariantOutcome::NotRequested,
            ground_only: VariantOutcome::NotRequested,
        },
    );
    assert_eq!(sel2.shown[1].kind, VariantKind::Safer);
    assert_eq!(sel2.shown[1].fully_avoids_danger, Some(false));
    assert_eq!(
        sel2.unavailable,
        vec![
            (VariantKind::Cheapest, UnavailableCode::NotRequested),
            (VariantKind::GroundOnly, UnavailableCode::NotRequested),
        ]
    );

    // Case 3: safer has equal or higher danger than fastest -> NoSaferRoute; groundOnly has NoRoute -> UnreachableByGround.
    let sel3 = select_variants(
        &VariantKind::ALL,
        VariantOutcomes {
            fastest: VariantOutcome::Planned(vec![fast_exposed.clone()]),
            safer: VariantOutcome::Planned(vec![fast_exposed.clone()]),
            cheapest: VariantOutcome::Planned(vec![fast_exposed]),
            ground_only: VariantOutcome::NoRoute,
        },
    );
    assert_eq!(
        sel3.unavailable,
        vec![
            (VariantKind::Safer, UnavailableCode::NoSaferRoute),
            (
                VariantKind::GroundOnly,
                UnavailableCode::UnreachableByGround
            ),
        ]
    );
}
