//! `EdgeCache` unit tests: LRU entry and byte bounds, corner retrieval, generation drop and stop/bind exclusion.

mod support;

use std::cell::RefCell;
use std::collections::BTreeMap;

use navmesh::{Generation, WorldPoint};
use router::clock::Deadline;
use router::cost::{CostModel, RegionKey};
use router::edgecache::{EdgeCache, EdgeCacheKey, RequestEdges};
use router::model::{PlanStats, TerminalId, VariantKind};
use router::oracle::WalkOutcome;
use router::search::{EvalBudget, SearchContext, SegmentRequest, search_segment};
use router::terminals::TerminalTable;

use support::{
    FakeOracle, FakeOracleSet, ManualClock, RouteDataBuilder, ZeroExposure, default_constants,
    default_options, default_profile, simple_walk_edge, snapped,
};

fn cache_key(
    map_id: u32,
    nav_gen: u64,
    route_gen: &str,
    from: u32,
    to: u32,
    cost_key: router::cost::CostKey,
) -> EdgeCacheKey {
    EdgeCacheKey {
        map_id,
        nav_generation: Generation(nav_gen),
        route_data_generation: route_gen.to_owned(),
        from: TerminalId::TaxiNode(from),
        to: TerminalId::TaxiNode(to),
        cost_key,
    }
}

#[test]
fn lru_enforces_entry_limit_and_refreshes_on_hit() {
    let constants = default_constants();
    let model = CostModel::for_terminals(&constants, &[]).unwrap();
    let ck = model.key(RegionKey::None);
    let cache = EdgeCache::with_limits(2, 1024 * 1024);

    let k1 = cache_key(0, 1, "gen1", 1, 2, ck);
    let k2 = cache_key(0, 1, "gen1", 2, 3, ck);
    let k3 = cache_key(0, 1, "gen1", 3, 4, ck);

    let e1 = simple_walk_edge(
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
        2.0,
    );
    let e2 = simple_walk_edge(
        WorldPoint {
            x: 10.0,
            y: 0.0,
            z: 0.0,
        },
        WorldPoint {
            x: 20.0,
            y: 0.0,
            z: 0.0,
        },
        3.0,
    );
    let e3 = simple_walk_edge(
        WorldPoint {
            x: 20.0,
            y: 0.0,
            z: 0.0,
        },
        WorldPoint {
            x: 30.0,
            y: 0.0,
            z: 0.0,
        },
        4.0,
    );

    cache.insert(k1.clone(), e1.clone());
    cache.insert(k2.clone(), e2.clone());
    assert_eq!(cache.len(), 2);

    // Hit k1 so k2 becomes the least recently used.
    let hit = cache.get(&k1).expect("k1 present");
    assert_eq!(hit.corners, e1.corners);
    assert!((hit.duration_s - 2.0).abs() < f64::EPSILON);

    // Inserting k3 evicts k2, keeping k1 and k3.
    cache.insert(k3.clone(), e3);
    assert_eq!(cache.len(), 2);
    assert!(cache.get(&k1).is_some());
    assert!(cache.get(&k2).is_none());
    assert!(cache.get(&k3).is_some());
}

#[test]
fn lru_enforces_byte_limit() {
    let constants = default_constants();
    let model = CostModel::for_terminals(&constants, &[]).unwrap();
    let ck = model.key(RegionKey::None);
    let probe_cache = EdgeCache::with_limits(10, 1024 * 1024);
    let k1 = cache_key(0, 1, "gen1", 1, 2, ck);
    let e1 = simple_walk_edge(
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
        2.0,
    );
    probe_cache.insert(k1.clone(), e1.clone());
    let one_entry_bytes = probe_cache.bytes();
    assert!(one_entry_bytes > 0);

    // Cap bytes to hold at most 1 entry even though max_entries is 10.
    let tight = EdgeCache::with_limits(10, one_entry_bytes + 1);
    let k2 = cache_key(0, 1, "gen1", 2, 3, ck);
    tight.insert(k1.clone(), e1.clone());
    tight.insert(k2.clone(), e1);
    assert_eq!(tight.len(), 1);
    assert!(tight.bytes() <= one_entry_bytes + 1);
    assert!(tight.get(&k1).is_none());
    assert!(tight.get(&k2).is_some());
}

#[test]
fn dropping_generation_removes_only_matching_entries() {
    let constants = default_constants();
    let model = CostModel::for_terminals(&constants, &[]).unwrap();
    let ck = model.key(RegionKey::None);
    let cache = EdgeCache::new();
    let edge = simple_walk_edge(
        WorldPoint {
            x: 0.0,
            y: 0.0,
            z: 0.0,
        },
        WorldPoint {
            x: 7.0,
            y: 0.0,
            z: 0.0,
        },
        1.0,
    );

    let k_m0_g1_r1 = cache_key(0, 1, "r1", 1, 2, ck);
    let k_m0_g2_r1 = cache_key(0, 2, "r1", 1, 2, ck);
    let k_m1_g1_r2 = cache_key(1, 1, "r2", 1, 2, ck);

    cache.insert(k_m0_g1_r1.clone(), edge.clone());
    cache.insert(k_m0_g2_r1.clone(), edge.clone());
    cache.insert(k_m1_g1_r2.clone(), edge);
    assert_eq!(cache.len(), 3);

    cache.drop_nav_generation(0, Generation(1));
    assert_eq!(cache.len(), 2);
    assert!(cache.get(&k_m0_g1_r1).is_none());
    assert!(cache.get(&k_m0_g2_r1).is_some());
    assert!(cache.get(&k_m1_g1_r2).is_some());

    cache.drop_route_data_generation("r1");
    assert_eq!(cache.len(), 1);
    assert!(cache.get(&k_m0_g2_r1).is_none());
    assert!(cache.get(&k_m1_g1_r2).is_some());

    // Also test drop_other_* and updating an existing RouteStop key in place.
    let rs_key = EdgeCacheKey {
        map_id: 1,
        nav_generation: Generation(2),
        route_data_generation: "r3".to_owned(),
        from: TerminalId::RouteStop {
            route_key: "boat".to_owned(),
            stop_key: "a".to_owned(),
        },
        to: TerminalId::RouteStop {
            route_key: "boat".to_owned(),
            stop_key: "b".to_owned(),
        },
        cost_key: ck,
    };
    let e_a = simple_walk_edge(
        WorldPoint {
            x: 0.0,
            y: 0.0,
            z: 0.0,
        },
        WorldPoint {
            x: 7.0,
            y: 0.0,
            z: 0.0,
        },
        1.0,
    );
    let e_b = simple_walk_edge(
        WorldPoint {
            x: 0.0,
            y: 0.0,
            z: 0.0,
        },
        WorldPoint {
            x: 14.0,
            y: 0.0,
            z: 0.0,
        },
        2.0,
    );
    cache.insert(rs_key.clone(), e_a);
    cache.insert(rs_key.clone(), e_b);
    assert!((cache.get(&rs_key).unwrap().duration_s - 2.0).abs() < f64::EPSILON);

    cache.drop_other_nav_generations(1, Generation(2));
    assert!(cache.get(&k_m1_g1_r2).is_none());
    assert!(cache.get(&rs_key).is_some());

    cache.drop_other_route_data_generations("r99");
    assert!(cache.is_empty());
}

#[test]
fn stop_and_bind_edges_are_never_inserted_into_edge_cache() {
    let data = RouteDataBuilder::new()
        .taxi_node(1, 0, 50.0, 0.0, 0.0, 0x1)
        .taxi_node(2, 0, 150.0, 0.0, 0.0, 0x1)
        .build();
    let constants = default_constants();
    let model = CostModel::new(&default_profile(), &default_options(), &constants, &[]).unwrap();

    let mut oracle = FakeOracle::new(0);
    let (table, _) = TerminalTable::build(&data, 0, &mut oracle, &model).unwrap();
    let t1 = table.get(&TerminalId::TaxiNode(1)).unwrap().at.clone();
    let t2 = table.get(&TerminalId::TaxiNode(2)).unwrap().at.clone();
    let start = snapped(0, 0.0, 0.0, 0.0, 1);
    let end = snapped(0, 200.0, 0.0, 0.0, 2);
    let bind = snapped(0, 100.0, 0.0, 0.0, 3);

    // Direct walk start->end is absent; route goes start->t1->t2->end (terminal-to-terminal edge t1->t2).
    oracle.set_walk(
        start.handle,
        t1.handle,
        WalkOutcome::Found(simple_walk_edge(start.point, t1.point, 10.0)),
    );
    oracle.set_walk(
        t1.handle,
        t2.handle,
        WalkOutcome::Found(simple_walk_edge(t1.point, t2.point, 20.0)),
    );
    oracle.set_walk(
        t2.handle,
        end.handle,
        WalkOutcome::Found(simple_walk_edge(t2.point, end.point, 10.0)),
    );
    oracle.set_walk(
        bind.handle,
        end.handle,
        WalkOutcome::Found(simple_walk_edge(bind.point, end.point, 200.0)),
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
    let profile = default_profile();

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
    let req = SegmentRequest {
        index: 0,
        from: &start,
        to: &end,
        hearth: Some(&bind),
        objective: VariantKind::Fastest,
    };
    let mut budget = EvalBudget::default();
    let mut stats = PlanStats::default();
    let route = search_segment(&ctx, &mut oracles, &mut budget, &mut stats, &req).unwrap();
    assert_eq!(route.edges.len(), 3);

    // Only the terminal-to-terminal edge (t1 -> t2) is in EdgeCache; stop/bind edges live in RequestEdges.
    assert_eq!(edge_cache.len(), 1);
    let t1_t2_key = EdgeCacheKey {
        map_id: 0,
        nav_generation: Generation(1),
        route_data_generation: data.generation().to_owned(),
        from: TerminalId::TaxiNode(1),
        to: TerminalId::TaxiNode(2),
        cost_key: model.key(RegionKey::None),
    };
    assert!(edge_cache.get(&t1_t2_key).is_some());
    assert!(!request_edges.borrow().is_empty());
}
