//! R11 and the builder fuzz property: the snapshot builder, through the public API.

mod common;

use common::{BUILD, Rng, Tables, adt_grid, area_row, empty_curated};
use routedata::curated::{
    AreaHubOverride, AreaLevelOverride, CuratedFile, Elevator, EndsSource, Estimated, HubFaction,
    Names, NodeFaction, RouteFaction, RouteKind, TaxiNodeFactionOverride, TransportHop,
    TransportRoute, TransportStop, elevator_geometry_hash,
};
use routedata::grid::{AreaGrid, NO_ADT};
use routedata::import::{
    AreaIn, BuiltSnapshot, HostileTo, ImportError, ImportWarning, QuestieNpcLevel, TaxiNodeIn,
    TaxiPathIn, TaxiPathNodeIn, build_snapshot,
};
use routedata::settings::{
    LevelSource, TAXI_COST_COPPER_PER_UNIT, TAXI_DELAY_SECONDS_PER_UNIT, TAXI_UNITS_VERIFIED,
};
use routedata::snapshot::{FactionSource, HubSource, Snapshot};

fn names(text: &str) -> Names {
    Names {
        en: text.to_owned(),
        es: text.to_owned(),
    }
}

fn estimated(value: f64) -> Estimated {
    Estimated {
        value,
        is_estimated: true,
    }
}

fn stop(key: &str, map_id: u32, at: [f64; 3], board_radius_yd: f64) -> TransportStop {
    TransportStop {
        key: key.to_owned(),
        names: names(key),
        map_id,
        at,
        board_radius_yd,
    }
}

fn route(key: &str, taxi_path_id: Option<u32>, stops: Vec<TransportStop>) -> TransportRoute {
    let first = stops[0].key.clone();
    let last = stops[stops.len() - 1].key.clone();
    TransportRoute {
        key: key.to_owned(),
        kind: RouteKind::Boat,
        names: names(key),
        faction: RouteFaction::Neutral,
        fare_copper: 10,
        fare_is_estimated: true,
        min_level: None,
        taxi_path_id,
        stops,
        hops: vec![TransportHop {
            from: first,
            to: last,
            ride_s: estimated(60.0),
            wait_s: estimated(30.0),
        }],
    }
}

fn elevator(link_id: u32, key: &str) -> Elevator {
    Elevator {
        link_id,
        key: key.to_owned(),
        names: names(key),
        map_id: 9001,
        bottom: [10.0, 20.0, 1.0],
        top: [10.0, 20.0, 41.0],
        radius_yd: 2.0,
        bidirectional: true,
        ride_s: estimated(12.0),
        wait_s: estimated(5.0),
        ends_source: EndsSource::Estimate,
    }
}

fn node(id: u32, map_id: u32, pos: [f64; 3], flags: u32) -> TaxiNodeIn {
    TaxiNodeIn {
        id,
        name: format!("Node {id}"),
        map_id,
        pos,
        flags,
    }
}

fn path_node(
    id: u32,
    path_id: u32,
    node_index: u32,
    map_id: u32,
    loc: [f64; 3],
    flags: u32,
    delay: u32,
) -> TaxiPathNodeIn {
    TaxiPathNodeIn {
        id,
        path_id,
        node_index,
        map_id,
        loc,
        flags,
        delay,
    }
}

/// Grids: map 9001 with one ADT whose chunk (0, 0) has none; map 9003 with a box that holds no ADT at all.
fn grids() -> Vec<AreaGrid> {
    let with_hole = adt_grid(
        9001,
        |col, row| {
            if col == 0 && row == 0 { NO_ADT } else { 100 }
        },
    );
    let empty_box = AreaGrid::new(9003, 0, 0, 1, 1).expect("box");
    vec![with_hole, empty_box]
}

fn tables() -> Tables {
    let mut tables = Tables {
        taxi_nodes: vec![
            node(15, 9001, [140.0, 140.0, 0.0], 0x1),
            node(10, 9001, [100.0, 100.0, 5.0], 0x1),
            node(11, 9001, [510.0, 510.0, 0.0], 0),
            node(12, 9001, [120.0, 120.0, 0.0], 0x3),
            node(13, 9001, [130.0, 130.0, 0.0], 0),
            node(14, 9999, [0.0, 0.0, 0.0], 0x2),
        ],
        ..Tables::default()
    };
    tables.taxi_paths = vec![
        TaxiPathIn {
            id: 104,
            from_node: 11,
            to_node: 12,
            cost: 7,
        },
        TaxiPathIn {
            id: 100,
            from_node: 10,
            to_node: 12,
            cost: 250,
        },
        TaxiPathIn {
            id: 101,
            from_node: 10,
            to_node: 77,
            cost: 1,
        },
        TaxiPathIn {
            id: 102,
            from_node: 10,
            to_node: 12,
            cost: 1,
        },
        TaxiPathIn {
            id: 103,
            from_node: 10,
            to_node: 11,
            cost: 1,
        },
    ];
    tables.taxi_path_nodes = vec![
        path_node(5, 100, 3, 9001, [103.0, 104.0, 0.0], 0, 1),
        path_node(1, 100, 0, 9001, [0.0, 0.0, 0.0], 0, 2),
        path_node(4, 100, 2, 9001, [100.0, 100.0, 0.0], 0x1, 0),
        path_node(2, 100, 1, 9001, [3.0, 4.0, 0.0], 0x2, 5),
        path_node(6, 100, 4, 9002, [1000.0, 0.0, 0.0], 0, 0),
        path_node(7, 101, 0, 9001, [0.0, 0.0, 0.0], 0, 0),
        path_node(8, 101, 1, 9001, [1.0, 0.0, 0.0], 0, 0),
        path_node(9, 102, 0, 9001, [0.0, 0.0, 0.0], 0, 0),
        path_node(10, 104, 0, 9001, [0.0, 0.0, 0.0], 0, 0),
        path_node(11, 104, 1, 9001, [0.0, 0.0, 12.0], 0, 0),
    ];
    let mut region = area_row(1, 0);
    region.faction_group_mask = 0x2;
    let mut explored = area_row(3, 0);
    explored.exploration_level = 30;
    tables.areas = vec![area_row(4, 0), area_row(2, 1), explored, region];
    tables.encrypted_area_ids = vec![9, 5, 9];
    tables
}

fn curated() -> CuratedFile {
    let mut file = empty_curated();
    file.area_levels = vec![AreaLevelOverride {
        area_id: 1,
        min_level: 10,
        max_level: Some(20),
        is_estimated: true,
    }];
    file.area_hubs = vec![AreaHubOverride {
        area_id: 3,
        hub_faction: Some(HubFaction::Horde),
    }];
    file.taxi_node_faction = vec![
        TaxiNodeFactionOverride {
            node_id: 13,
            faction: NodeFaction::Horde,
        },
        TaxiNodeFactionOverride {
            node_id: 15,
            faction: NodeFaction::None,
        },
    ];
    file.routes = vec![
        route(
            "ferry",
            Some(100),
            vec![
                stop("dock-a", 9001, [3.0, 4.0, 0.0], 5.0),
                stop("dock-b", 9001, [300.0, 300.0, 0.0], 5.0),
                stop("dock-c", 9003, [10.0, 10.0, 0.0], 5.0),
            ],
        ),
        route(
            "a-tram",
            None,
            vec![
                stop("north", 9001, [100.0, 100.0, 0.0], 5.0),
                stop("south", 9001, [200.0, 200.0, 0.0], 5.0),
            ],
        ),
    ];
    file.elevators = vec![elevator(5, "lift-b"), elevator(2, "lift-a")];
    file
}

fn build() -> BuiltSnapshot {
    let tables = tables();
    build_snapshot(&tables.view(), &curated(), &grids(), None, 3).expect("builds")
}

#[test]
fn the_snapshot_parses_and_reserializes_to_the_same_bytes() {
    let bytes = build().snapshot.to_canonical_bytes();
    let parsed = Snapshot::parse(&bytes).expect("the builder writes what the parser accepts");
    assert_eq!(parsed.to_canonical_bytes(), bytes);
}

#[test]
fn the_header_comes_from_the_tables_and_the_curated_file() {
    let snapshot = build().snapshot;
    assert_eq!(snapshot.build, BUILD);
    assert_eq!(snapshot.curated_version, 1);
    assert_eq!(snapshot.curated_revision, 1);
    assert_eq!(snapshot.constants, curated().constants);
}

#[test]
fn taxi_nodes_are_sorted_and_read_their_faction_from_the_flags() {
    let nodes = build().snapshot.taxi_nodes;
    let ids: Vec<u32> = nodes.iter().map(|found| found.id).collect();
    assert_eq!(ids, vec![10, 11, 12, 13, 14, 15]);
    let mask_of = |id: u32| {
        let found = nodes
            .iter()
            .find(|candidate| candidate.id == id)
            .expect("node");
        (found.faction_mask, found.faction_source)
    };
    assert_eq!(mask_of(10), (1, FactionSource::Client));
    assert_eq!(mask_of(12), (3, FactionSource::Client));
    assert_eq!(mask_of(14), (2, FactionSource::Client));
    let first = &nodes[0];
    assert_eq!((first.x, first.y, first.z), (100.0, 100.0, 5.0));
    assert_eq!(first.raw_flags, 0x1);
    assert_eq!(first.name, "Node 10");
}

#[test]
fn a_node_with_neither_bit_has_mask_zero_unless_overridden() {
    let nodes = build().snapshot.taxi_nodes;
    let found = |id: u32| {
        nodes
            .iter()
            .find(|candidate| candidate.id == id)
            .expect("node")
            .clone()
    };
    let bare = found(11);
    assert_eq!(
        (bare.faction_mask, bare.faction_source),
        (0, FactionSource::None)
    );
    let overridden = found(13);
    assert_eq!(
        (overridden.faction_mask, overridden.faction_source),
        (2, FactionSource::Curated)
    );
    let removed = found(15);
    assert_eq!(
        (removed.faction_mask, removed.faction_source),
        (0, FactionSource::Curated)
    );
}

#[test]
fn every_curated_node_faction_maps_to_its_mask() {
    let tables = Tables {
        taxi_nodes: (1..=4)
            .map(|id| node(id, 9001, [100.0, 100.0, 0.0], 0))
            .collect(),
        ..Tables::default()
    };
    let mut file = empty_curated();
    file.taxi_node_faction = [
        NodeFaction::Alliance,
        NodeFaction::Horde,
        NodeFaction::Both,
        NodeFaction::None,
    ]
    .into_iter()
    .zip(1..=4)
    .map(|(faction, node_id)| TaxiNodeFactionOverride { node_id, faction })
    .collect();
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    let masks: Vec<u8> = built
        .snapshot
        .taxi_nodes
        .iter()
        .map(|found| found.faction_mask)
        .collect();
    assert_eq!(masks, vec![1, 2, 3, 0]);
}

#[test]
fn a_curated_override_wins_over_the_client_flags() {
    let tables = Tables {
        taxi_nodes: vec![node(1, 9001, [100.0, 100.0, 0.0], 0x1)],
        ..Tables::default()
    };
    let mut file = empty_curated();
    file.taxi_node_faction = vec![TaxiNodeFactionOverride {
        node_id: 1,
        faction: NodeFaction::Both,
    }];
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    let only = &built.snapshot.taxi_nodes[0];
    assert_eq!(
        (only.faction_mask, only.faction_source),
        (3, FactionSource::Curated)
    );
}

#[test]
fn paths_with_a_missing_node_or_fewer_than_two_points_are_dropped_and_counted() {
    let snapshot = build().snapshot;
    let kept: Vec<u32> = snapshot.taxi_paths.iter().map(|path| path.id).collect();
    assert_eq!(kept, vec![100, 104]);
    assert_eq!(snapshot.dropped_taxi_path_ids, vec![101, 102, 103]);
    assert_eq!(snapshot.summary.taxi_paths, 2);
    assert_eq!(snapshot.summary.taxi_paths_dropped, 3);
}

#[test]
fn path_points_follow_node_index_and_carry_flags_and_delays() {
    let snapshot = build().snapshot;
    let path = &snapshot.taxi_paths[0];
    let indexes: Vec<(u32, f64, u32)> = path
        .points
        .iter()
        .map(|point| (point.map_id, point.x, point.flags))
        .collect();
    assert_eq!(
        indexes,
        vec![
            (9001, 0.0, 0),
            (9001, 3.0, 0x2),
            (9001, 100.0, 0x1),
            (9001, 103.0, 0),
            (9002, 1000.0, 0)
        ]
    );
    assert_eq!((path.from, path.to), (10, 12));
}

#[test]
fn a_teleport_point_and_a_map_change_leave_their_segments_out_of_the_length() {
    let snapshot = build().snapshot;
    let path = &snapshot.taxi_paths[0];
    assert!(
        (path.length_yd - 10.0).abs() < 1e-9,
        "length {}",
        path.length_yd
    );
    let flat = &snapshot.taxi_paths[1];
    assert!((flat.length_yd - 12.0).abs() < 1e-9);
}

#[test]
fn units_are_applied_to_cost_and_delay() {
    let snapshot = build().snapshot;
    let path = &snapshot.taxi_paths[0];
    assert_eq!(path.cost_copper, 250 * TAXI_COST_COPPER_PER_UNIT);
    assert_eq!(path.fare_is_estimated, !TAXI_UNITS_VERIFIED);
    assert_eq!(path.delay_is_estimated, !TAXI_UNITS_VERIFIED);
    assert!((path.stop_delay_s - 8.0 * TAXI_DELAY_SECONDS_PER_UNIT).abs() < 1e-9);
    assert!((path.points[1].delay_s - 5.0 * TAXI_DELAY_SECONDS_PER_UNIT).abs() < 1e-9);
    assert_eq!(
        snapshot.units.cost_copper_per_unit,
        TAXI_COST_COPPER_PER_UNIT
    );
    assert!((snapshot.units.delay_seconds_per_unit - TAXI_DELAY_SECONDS_PER_UNIT).abs() < 1e-12);
    assert_eq!(snapshot.units.units_verified, TAXI_UNITS_VERIFIED);
}

#[test]
fn on_grid_is_false_without_a_grid_and_over_a_cell_with_no_adt() {
    let snapshot = build().snapshot;
    let on_grid = |id: u32| {
        snapshot
            .taxi_nodes
            .iter()
            .find(|candidate| candidate.id == id)
            .expect("node")
            .on_grid
    };
    assert!(on_grid(10));
    assert!(!on_grid(11));
    assert!(!on_grid(14));
    let ferry = snapshot
        .transport_routes
        .iter()
        .find(|r| r.key == "ferry")
        .expect("route");
    let stops: Vec<bool> = ferry.stops.iter().map(|found| found.on_grid).collect();
    assert_eq!(stops, vec![true, true, false]);
}

#[test]
fn routes_sort_by_key_and_elevators_by_link_id_with_their_geometry_hash() {
    let snapshot = build().snapshot;
    let keys: Vec<&str> = snapshot
        .transport_routes
        .iter()
        .map(|r| r.key.as_str())
        .collect();
    assert_eq!(keys, vec!["a-tram", "ferry"]);
    let links: Vec<u32> = snapshot
        .elevators
        .iter()
        .map(|found| found.link_id)
        .collect();
    assert_eq!(links, vec![2, 5]);
    assert_eq!(
        snapshot.elevators[0].geometry_hash,
        elevator_geometry_hash(&elevator(2, "lift-a"))
    );
    let ferry = &snapshot.transport_routes[1];
    assert_eq!(ferry.taxi_path_id, Some(100));
    assert!((ferry.hops[0].ride_s - 60.0).abs() < 1e-9);
    assert!(ferry.hops[0].wait_is_estimated);
}

#[test]
fn areas_carry_their_level_and_hub() {
    let snapshot = build().snapshot;
    let by_id = |id: u32| {
        snapshot
            .areas
            .iter()
            .find(|a| a.id == id)
            .expect("area")
            .clone()
    };
    let ids: Vec<u32> = snapshot.areas.iter().map(|a| a.id).collect();
    assert_eq!(ids, vec![1, 2, 3, 4]);
    let own = by_id(1);
    assert_eq!((own.min_level, own.max_level), (Some(10), Some(20)));
    assert_eq!(own.level_source, Some(LevelSource::Curated));
    assert!(own.level_is_estimated);
    assert_eq!(own.hub_source, HubSource::FactionMask);
    let child = by_id(2);
    assert_eq!(child.min_level, Some(10));
    assert_eq!(child.level_from_area_id, Some(1));
    assert_eq!(child.hub_from_area_id, Some(1));
    let explored = by_id(3);
    assert_eq!(explored.level_source, Some(LevelSource::ExplorationLevel));
    assert_eq!(explored.hub_source, HubSource::Curated);
    let bare = by_id(4);
    assert_eq!(
        (bare.min_level, bare.level_source, bare.hub_faction),
        (None, None, None)
    );
    assert_eq!(snapshot.encrypted_area_ids, vec![5, 9]);
}

#[test]
fn the_summary_counts_what_the_snapshot_holds() {
    let summary = build().snapshot.summary;
    assert_eq!(summary.taxi_nodes, 6);
    assert_eq!(summary.taxi_nodes_without_faction, 1);
    assert_eq!(summary.areas, 4);
    assert_eq!(summary.areas_encrypted, 2);
    assert_eq!(summary.hubs_alliance, 2);
    assert_eq!(summary.hubs_horde, 1);
    assert_eq!(summary.transport_routes, 2);
    assert_eq!(summary.elevators, 2);
    assert_eq!(summary.adts_gridded, 1);
    assert_eq!(summary.adts_unreadable, 3);
    let sources: Vec<(&str, u32)> = summary
        .areas_by_level_source
        .iter()
        .map(|(name, count)| (name.as_str(), *count))
        .collect();
    assert_eq!(
        sources,
        vec![("curated", 2), ("exploration_level", 1), ("none", 1)]
    );
}

#[test]
fn the_input_order_does_not_change_the_snapshot() {
    let straight = tables();
    let mut shuffled = tables();
    shuffled.taxi_nodes.reverse();
    shuffled.taxi_paths.reverse();
    shuffled.taxi_path_nodes.reverse();
    shuffled.areas.reverse();
    let first = build_snapshot(&straight.view(), &curated(), &grids(), None, 3).expect("builds");
    let second = build_snapshot(&shuffled.view(), &curated(), &grids(), None, 3).expect("builds");
    assert_eq!(first, second);
}

#[test]
fn the_quest_database_is_unused_until_the_order_names_it() {
    let npcs: Vec<QuestieNpcLevel> = (1..=10)
        .map(|level| QuestieNpcLevel {
            min_level: level,
            max_level: level,
            hostile_to: HostileTo::Both,
            elite: false,
            zone_ids: vec![4],
        })
        .collect();
    let tables = tables();
    let built =
        build_snapshot(&tables.view(), &curated(), &grids(), Some(&npcs), 3).expect("builds");
    assert_eq!(built, build());
}

#[test]
fn curated_unknown_ids_are_errors_and_all_of_them_are_collected() {
    let tables = tables();
    let mut file = curated();
    file.area_levels.push(AreaLevelOverride {
        area_id: 4040,
        min_level: 1,
        max_level: None,
        is_estimated: false,
    });
    file.area_hubs.push(AreaHubOverride {
        area_id: 4041,
        hub_faction: None,
    });
    file.taxi_node_faction.push(TaxiNodeFactionOverride {
        node_id: 4042,
        faction: NodeFaction::Both,
    });
    file.routes[0].taxi_path_id = Some(4043);
    let errors = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect_err("rejected");
    assert_eq!(
        errors,
        vec![
            ImportError::CuratedUnknownId {
                pointer: "/areaLevels/1/areaId".to_owned(),
                id: 4040
            },
            ImportError::CuratedUnknownId {
                pointer: "/areaHubs/1/areaId".to_owned(),
                id: 4041
            },
            ImportError::CuratedUnknownId {
                pointer: "/taxiNodeFaction/2/nodeId".to_owned(),
                id: 4042
            },
            ImportError::CuratedUnknownTaxiPath {
                pointer: "/routes/0/taxiPathId".to_owned(),
                id: 4043
            },
        ]
    );
}

#[test]
fn curated_entries_for_encrypted_areas_and_dropped_paths_are_known_ids() {
    let tables = tables();
    let mut file = curated();
    file.area_levels.push(AreaLevelOverride {
        area_id: 9,
        min_level: 1,
        max_level: None,
        is_estimated: false,
    });
    file.routes[1].taxi_path_id = Some(103);
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    assert_eq!(built.snapshot.dropped_taxi_path_ids, vec![101, 102, 103]);
}

#[test]
fn a_route_path_with_no_point_rows_warns_off_path_for_every_stop_with_the_largest_distance() {
    let tables = tables();
    let mut file = curated();
    file.routes = vec![route(
        "ghost",
        Some(103),
        vec![
            stop("a", 9001, [3.0, 4.0, 0.0], 5.0),
            stop("b", 9001, [100.0, 100.0, 0.0], 5.0),
        ],
    )];
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    let off_path = |stop_key: &str| ImportWarning::StopOffPath {
        route: "ghost".to_owned(),
        stop: stop_key.to_owned(),
        distance_yd: f64::MAX,
    };
    assert_eq!(built.warnings, vec![off_path("a"), off_path("b")]);
}

#[test]
fn the_distance_of_a_stop_to_the_path_is_measured_in_3d() {
    let tables = tables();
    let mut file = curated();
    file.routes = vec![route(
        "tower",
        Some(100),
        vec![
            stop("level", 9001, [3.0, 4.0, 0.0], 5.0),
            stop("high", 9001, [3.0, 4.0, 12.0], 5.0),
        ],
    )];
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    assert_eq!(built.warnings.len(), 1);
    let ImportWarning::StopOffPath {
        stop, distance_yd, ..
    } = &built.warnings[0]
    else {
        panic!("expected stop_off_path, got {:?}", built.warnings[0]);
    };
    assert_eq!(stop, "high");
    assert!((distance_yd - 12.0).abs() < 1e-9);
}

#[test]
fn the_first_row_of_a_repeated_taxi_node_id_wins() {
    let tables = Tables {
        taxi_nodes: vec![
            node(1, 9001, [100.0, 100.0, 0.0], 0x1),
            node(1, 9001, [200.0, 200.0, 0.0], 0x2),
        ],
        ..Tables::default()
    };
    let built =
        build_snapshot(&tables.view(), &empty_curated(), &grids(), None, 0).expect("builds");
    assert_eq!(built.snapshot.taxi_nodes.len(), 1);
    assert_eq!(built.snapshot.taxi_nodes[0].faction_mask, 1);
    let bytes = built.snapshot.to_canonical_bytes();
    assert!(Snapshot::parse(&bytes).is_ok());
}

#[test]
fn the_first_row_of_a_repeated_taxi_path_id_wins() {
    let tables = Tables {
        taxi_nodes: vec![
            node(10, 9001, [100.0, 100.0, 0.0], 0x1),
            node(11, 9001, [200.0, 200.0, 0.0], 0x1),
            node(12, 9001, [300.0, 300.0, 0.0], 0x1),
        ],
        taxi_paths: vec![
            TaxiPathIn {
                id: 100,
                from_node: 10,
                to_node: 12,
                cost: 250,
            },
            TaxiPathIn {
                id: 100,
                from_node: 10,
                to_node: 11,
                cost: 9,
            },
        ],
        taxi_path_nodes: vec![
            path_node(1, 100, 0, 9001, [0.0, 0.0, 0.0], 0, 0),
            path_node(2, 100, 1, 9001, [3.0, 4.0, 0.0], 0, 0),
        ],
        ..Tables::default()
    };
    let built =
        build_snapshot(&tables.view(), &empty_curated(), &grids(), None, 0).expect("builds");
    let snapshot = &built.snapshot;
    assert_eq!(snapshot.taxi_paths.len(), 1);
    assert_eq!(snapshot.taxi_paths[0].to, 12);
    assert_eq!(
        snapshot.taxi_paths[0].cost_copper,
        250 * TAXI_COST_COPPER_PER_UNIT
    );
    assert!(snapshot.dropped_taxi_path_ids.is_empty());
    assert_eq!(snapshot.summary.taxi_paths_dropped, 0);
}

#[test]
fn curated_errors_and_area_parent_errors_come_back_together() {
    let mut tables = tables();
    tables.areas.push(area_row(50, 51));
    tables.areas.push(area_row(51, 50));
    let mut file = curated();
    file.area_hubs.push(AreaHubOverride {
        area_id: 4041,
        hub_faction: None,
    });
    let errors = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect_err("rejected");
    assert_eq!(
        errors,
        vec![
            ImportError::CuratedUnknownId {
                pointer: "/areaHubs/1/areaId".to_owned(),
                id: 4041
            },
            ImportError::AreaParentCycle { area_id: 50 },
            ImportError::AreaParentCycle { area_id: 51 },
        ]
    );
}

#[test]
fn the_warnings_come_in_a_fixed_order_with_their_kinds() {
    let tables = tables();
    let mut file = curated();
    file.build = Some("9.9.9.99999".to_owned());
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    let warnings = built.warnings;
    assert_eq!(warnings.len(), 4);
    assert_eq!(
        warnings[0],
        ImportWarning::CuratedBuildMismatch {
            curated: "9.9.9.99999".to_owned(),
            client: BUILD.to_owned(),
        }
    );
    let ImportWarning::StopOffPath {
        route,
        stop,
        distance_yd,
    } = &warnings[1]
    else {
        panic!("expected stop_off_path, got {:?}", warnings[1]);
    };
    assert_eq!((route.as_str(), stop.as_str()), ("ferry", "dock-b"));
    assert!((distance_yd - 297.0_f64.hypot(296.0)).abs() < 1e-9);
    assert_eq!(
        warnings[2],
        ImportWarning::StopOffPath {
            route: "ferry".to_owned(),
            stop: "dock-c".to_owned(),
            distance_yd: f64::MAX,
        }
    );
    assert_eq!(
        warnings[3],
        ImportWarning::StopOffGrid {
            route: "ferry".to_owned(),
            stop: "dock-c".to_owned(),
        }
    );
    let kinds: Vec<&str> = warnings.iter().map(ImportWarning::kind).collect();
    assert_eq!(
        kinds,
        vec![
            "curated_build_mismatch",
            "stop_off_path",
            "stop_off_path",
            "stop_off_grid"
        ]
    );
}

#[test]
fn a_matching_or_missing_curated_build_and_stops_within_their_radius_warn_nothing() {
    let tables = tables();
    let mut file = curated();
    file.build = Some(BUILD.to_owned());
    file.routes.retain(|found| found.key == "a-tram");
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    assert!(built.warnings.is_empty());
    let mut near = curated();
    near.routes = vec![route(
        "near",
        Some(100),
        vec![
            stop("on-point", 9001, [3.0, 4.0, 0.0], 5.0),
            stop("at-radius", 9001, [3.0, 9.0, 0.0], 5.0),
        ],
    )];
    let built = build_snapshot(&tables.view(), &near, &grids(), None, 0).expect("builds");
    assert!(built.warnings.is_empty());
}

#[test]
fn a_stop_just_beyond_its_radius_warns_off_path() {
    let tables = tables();
    let mut file = curated();
    file.routes = vec![route(
        "far",
        Some(100),
        vec![
            stop("a", 9001, [3.0, 4.0, 0.0], 5.0),
            stop("b", 9001, [3.0, 9.5, 0.0], 5.0),
        ],
    )];
    let built = build_snapshot(&tables.view(), &file, &grids(), None, 0).expect("builds");
    assert_eq!(built.warnings.len(), 1);
    assert_eq!(built.warnings[0].kind(), "stop_off_path");
}

#[test]
fn a_build_without_any_input_gives_an_empty_valid_snapshot() {
    let tables = Tables::default();
    let built = build_snapshot(&tables.view(), &empty_curated(), &[], None, 0).expect("builds");
    assert!(built.warnings.is_empty());
    let bytes = built.snapshot.to_canonical_bytes();
    assert!(Snapshot::parse(&bytes).is_ok());
}

#[test]
fn random_tables_never_panic_and_every_success_round_trips() {
    let mut rng = Rng(0x2545_F491_4F6C_DD1D);
    let mut built_count = 0;
    for _ in 0..100 {
        let mut tables = Tables::default();
        let node_count = rng.below(6);
        tables.taxi_nodes = (1..=node_count)
            .map(|id| {
                let pos = [
                    rng.float(-100.0, 700.0),
                    rng.float(-100.0, 700.0),
                    rng.float(0.0, 90.0),
                ];
                node(id, 9001 + rng.below(3), pos, rng.below(8))
            })
            .collect();
        let path_count = rng.below(5);
        tables.taxi_paths = (1..=path_count)
            .map(|id| TaxiPathIn {
                id,
                from_node: rng.below(node_count + 2),
                to_node: rng.below(node_count + 2),
                cost: rng.below(100_000),
            })
            .collect();
        tables.taxi_path_nodes = (1..=rng.below(20))
            .map(|id| {
                let loc = [
                    rng.float(-100.0, 700.0),
                    rng.float(-100.0, 700.0),
                    rng.float(0.0, 90.0),
                ];
                path_node(
                    id,
                    rng.below(path_count + 2),
                    rng.below(6),
                    9001 + rng.below(2),
                    loc,
                    rng.below(4),
                    rng.below(30),
                )
            })
            .collect();
        let area_count = rng.below(12);
        tables.areas = (1..=area_count)
            .map(|id| {
                let mut area: AreaIn = area_row(id, rng.below(area_count + 3));
                area.exploration_level = rng.below(80);
                area.faction_group_mask = [0, 0x2, 0x4, 0x6][rng.below(4) as usize];
                area
            })
            .collect();
        let mut file = curated();
        file.routes.retain(|_| rng.below(2) == 0);
        file.taxi_node_faction.clear();
        file.area_levels.clear();
        file.area_hubs.clear();
        file.routes
            .iter_mut()
            .for_each(|found| found.taxi_path_id = None);
        let result = build_snapshot(&tables.view(), &file, &grids(), None, rng.below(5));
        if let Ok(built) = result {
            built_count += 1;
            let bytes = built.snapshot.to_canonical_bytes();
            let parsed = Snapshot::parse(&bytes).expect("a built snapshot parses");
            assert_eq!(parsed.to_canonical_bytes(), bytes);
        }
    }
    // Without this the round trip could pass while no case builds.
    assert!(built_count >= 10, "only {built_count} of 100 cases built");
}

#[test]
fn every_import_error_names_its_id_in_its_message() {
    let cases = [
        (
            ImportError::CuratedUnknownId {
                pointer: "/areaLevels/0/areaId".to_owned(),
                id: 41,
            },
            "/areaLevels/0/areaId",
            "41",
        ),
        (
            ImportError::CuratedUnknownTaxiPath {
                pointer: "/routes/2/taxiPathId".to_owned(),
                id: 42,
            },
            "/routes/2/taxiPathId",
            "42",
        ),
        (ImportError::AreaParentCycle { area_id: 43 }, "cycle", "43"),
        (
            ImportError::AreaParentTooDeep { area_id: 44 },
            "ancestors",
            "44",
        ),
    ];
    for (error, word, id) in cases {
        let message = error.to_string();
        assert!(message.contains(word), "{message}");
        assert!(message.contains(id), "{message}");
    }
}
