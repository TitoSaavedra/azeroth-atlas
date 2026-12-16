//! U5 tests: terminal table snapping, faction masks, locked taxi ids, route faction and `min_level`.

mod support;

use std::collections::BTreeSet;

use routedata::curated::{RouteFaction, RouteKind};
use routedata::danger::Faction;
use router::cost::CostModel;
use router::model::TerminalId;
use router::oracle::SnapResult;
use router::terminals::TerminalTable;

use support::{
    FakeOracle, RouteDataBuilder, default_constants, default_profile, make_hop, make_stop,
};

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "integration test covering taxi nodes, route stops, factions, locks and min_level"
)]
fn u5_terminal_table_filters_by_faction_locks_min_level_and_counts_unsnappable() {
    let data = RouteDataBuilder::new()
        .taxi_node(1, 0, 10.0, 0.0, 0.0, 0x1) // Alliance only
        .taxi_node(2, 0, 20.0, 0.0, 0.0, 0x2) // Horde only
        .taxi_node(3, 0, 30.0, 0.0, 0.0, 0x3) // Both factions
        .taxi_node(4, 0, 40.0, 0.0, 0.0, 0x1) // Unsnappable
        .taxi_node(5, 1, 50.0, 0.0, 0.0, 0x3) // Different map (ignored for map 0)
        .transport_route(
            "neutral-boat",
            RouteKind::Boat,
            RouteFaction::Neutral,
            0,
            Some(20),
            vec![
                make_stop("dock-a", 0, 100.0, 0.0, 0.0, 15.0),
                make_stop("dock-b", 1, 200.0, 0.0, 0.0, 15.0),
            ],
            vec![make_hop("dock-a", "dock-b", 30.0, 60.0)],
        )
        .transport_route(
            "horde-zep",
            RouteKind::Zeppelin,
            RouteFaction::Horde,
            0,
            None,
            vec![
                make_stop("tower-a", 0, 110.0, 0.0, 0.0, 15.0),
                make_stop("tower-b", 0, 120.0, 0.0, 0.0, 15.0),
            ],
            vec![make_hop("tower-a", "tower-b", 20.0, 40.0)],
        )
        .transport_route(
            "alliance-tram",
            RouteKind::Tram,
            RouteFaction::Alliance,
            0,
            None,
            vec![
                make_stop("station-a", 0, 130.0, 0.0, 0.0, 15.0),
                make_stop("station-b", 0, 140.0, 0.0, 0.0, 15.0),
            ],
            vec![make_hop("station-a", "station-b", 10.0, 30.0)],
        )
        .build();

    let mut oracle = FakeOracle::new(0);
    oracle.set_snap_override(
        40.0,
        0.0,
        SnapResult::TooFar {
            nearest_yd: Some(75.0),
            tiles_missing: false,
        },
    );
    oracle.set_snap_override(
        140.0,
        0.0,
        SnapResult::TooFar {
            nearest_yd: None,
            tiles_missing: true,
        },
    );

    let model = CostModel::for_terminals(&default_constants(), &[]).expect("terminal model");
    let (table, unusable) = TerminalTable::build(&data, 0, &mut oracle, &model).expect("build");

    assert_eq!(table.map_id(), 0);
    assert_eq!(
        unusable,
        vec![
            TerminalId::TaxiNode(4),
            TerminalId::RouteStop {
                route_key: "alliance-tram".to_owned(),
                stop_key: "station-b".to_owned(),
            },
        ]
    );
    assert!(table.get(&TerminalId::TaxiNode(1)).is_some());
    assert!(table.get(&TerminalId::TaxiNode(4)).is_none());
    assert!(table.get(&TerminalId::TaxiNode(5)).is_none());

    // Alliance level 25 with node 3 locked and stale id 9999 locked (ignored).
    let mut alliance = default_profile();
    alliance.faction = Faction::Alliance;
    alliance.level = 25;
    alliance.locked_taxi_node_ids = BTreeSet::from([3, 9999]);
    let alliance_ids: BTreeSet<TerminalId> = table
        .usable(&alliance)
        .into_iter()
        .map(|t| t.id.clone())
        .collect();
    assert_eq!(
        alliance_ids,
        BTreeSet::from([
            TerminalId::TaxiNode(1),
            TerminalId::RouteStop {
                route_key: "neutral-boat".to_owned(),
                stop_key: "dock-a".to_owned(),
            },
            TerminalId::RouteStop {
                route_key: "alliance-tram".to_owned(),
                stop_key: "station-a".to_owned(),
            },
        ])
    );

    // Horde level 10 cannot use min_level 20 neutral boat, can use Horde taxi 2, both-faction 3, and horde-zep.
    let mut horde = default_profile();
    horde.faction = Faction::Horde;
    horde.level = 10;
    let horde_ids: BTreeSet<TerminalId> = table
        .usable(&horde)
        .into_iter()
        .map(|t| t.id.clone())
        .collect();
    assert_eq!(
        horde_ids,
        BTreeSet::from([
            TerminalId::TaxiNode(2),
            TerminalId::TaxiNode(3),
            TerminalId::RouteStop {
                route_key: "horde-zep".to_owned(),
                stop_key: "tower-a".to_owned(),
            },
            TerminalId::RouteStop {
                route_key: "horde-zep".to_owned(),
                stop_key: "tower-b".to_owned(),
            },
        ])
    );
}
