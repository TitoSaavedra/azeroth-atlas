//! R1, R2, R3 and the fuzz property of the curated file, through the public API.

use routedata::curated::{
    AreaHubOverride, AreaLevelOverride, Check, CuratedConstants, CuratedErrorCode, CuratedErrors,
    CuratedFile, Elevator, EndsSource, Estimated, FIELD_RULES, HubFaction, Names, NodeFaction,
    RouteFaction, RouteKind, TaxiNodeFactionOverride, TransportHop, TransportRoute, TransportStop,
    elevator_geometry_hash, parse,
};
use serde_json::{Value, json};

const FIXTURE: &str = include_str!("fixtures/transports.example.json");
const SCHEMA: &str = include_str!("../../../docs/schemas/transports.v1.schema.json");

type Problems = Vec<(String, CuratedErrorCode)>;

fn fixture() -> Value {
    serde_json::from_str(FIXTURE).expect("the fixture is JSON")
}

fn problems_of(errors: &CuratedErrors) -> Problems {
    errors
        .errors
        .iter()
        .map(|error| (error.pointer.clone(), error.code))
        .collect()
}

/// Applies an edit to the fixture and returns the problems `parse` reports; panics when the file is accepted.
fn problems_after(edit: impl FnOnce(&mut Value)) -> Problems {
    let mut document = fixture();
    edit(&mut document);
    let bytes = serde_json::to_vec(&document).expect("serializes");
    let errors = parse(&bytes).expect_err("the edited file must be rejected");
    problems_of(&errors)
}

/// Applies an edit to the fixture and returns the parsed file; panics when the file is rejected.
fn accepted_after(edit: impl FnOnce(&mut Value)) -> CuratedFile {
    let mut document = fixture();
    edit(&mut document);
    let bytes = serde_json::to_vec(&document).expect("serializes");
    parse(&bytes).expect("the edited file must be accepted")
}

fn set(document: &mut Value, pointer: &str, value: Value) {
    if let Some(slot) = document.pointer_mut(pointer) {
        *slot = value;
        return;
    }
    let (parent, name) = pointer.rsplit_once('/').expect("has a parent");
    let parent = if parent.is_empty() {
        Some(&mut *document)
    } else {
        document.pointer_mut(parent)
    };
    parent
        .expect("parent exists")
        .as_object_mut()
        .expect("object")
        .insert(name.to_owned(), value);
}

fn remove(document: &mut Value, pointer: &str) {
    let (parent, name) = pointer.rsplit_once('/').expect("has a parent");
    document
        .pointer_mut(parent)
        .expect("parent exists")
        .as_object_mut()
        .expect("object")
        .remove(name);
}

fn problem(pointer: &str, code: CuratedErrorCode) -> (String, CuratedErrorCode) {
    (pointer.to_owned(), code)
}

fn estimated(value: f64) -> Estimated {
    Estimated {
        value,
        is_estimated: true,
    }
}

fn names(en: &str, es: &str) -> Names {
    Names {
        en: en.to_owned(),
        es: es.to_owned(),
    }
}

fn stop(key: &str, en: &str, es: &str, map_id: u32, at: [f64; 3], radius: f64) -> TransportStop {
    TransportStop {
        key: key.to_owned(),
        names: names(en, es),
        map_id,
        at,
        board_radius_yd: radius,
    }
}

fn hop(from: &str, to: &str, ride: f64, wait: f64) -> TransportHop {
    TransportHop {
        from: from.to_owned(),
        to: to.to_owned(),
        ride_s: estimated(ride),
        wait_s: estimated(wait),
    }
}

fn expected_zeppelin() -> TransportRoute {
    TransportRoute {
        key: "example-zeppelin-a-b".to_owned(),
        kind: RouteKind::Zeppelin,
        names: names("Example Zeppelin", "Zepelin de ejemplo"),
        faction: RouteFaction::Horde,
        fare_copper: 0,
        fare_is_estimated: false,
        min_level: None,
        taxi_path_id: None,
        stops: vec![
            stop("a", "Tower A", "Torre A", 9001, [100.0, 200.0, 50.0], 8.0),
            stop("b", "Tower B", "Torre B", 9002, [-300.0, 40.0, 12.5], 8.0),
        ],
        hops: vec![hop("a", "b", 120.0, 90.0), hop("b", "a", 120.0, 90.0)],
    }
}

fn expected_tram() -> TransportRoute {
    TransportRoute {
        key: "example-tram".to_owned(),
        kind: RouteKind::Tram,
        names: names("Example Tram", "Tranvia de ejemplo"),
        faction: RouteFaction::Neutral,
        fare_copper: 0,
        fare_is_estimated: false,
        min_level: None,
        taxi_path_id: None,
        stops: vec![
            stop(
                "north",
                "North Station",
                "Estacion norte",
                9001,
                [400.0, -120.0, 30.0],
                6.0,
            ),
            stop(
                "south",
                "South Station",
                "Estacion sur",
                9001,
                [-900.0, -60.0, 28.0],
                6.0,
            ),
        ],
        hops: vec![
            hop("north", "south", 60.0, 30.0),
            hop("south", "north", 60.0, 30.0),
        ],
    }
}

fn expected_elevator() -> Elevator {
    Elevator {
        link_id: 1,
        key: "example-lift".to_owned(),
        names: names("Example Lift", "Ascensor de ejemplo"),
        map_id: 9001,
        bottom: [10.0, 20.0, 5.3],
        top: [10.0, 20.0, 45.3],
        radius_yd: 2.0,
        bidirectional: true,
        ride_s: estimated(12.0),
        wait_s: estimated(15.0),
        ends_source: EndsSource::Estimate,
    }
}

fn expected_file() -> CuratedFile {
    CuratedFile {
        version: 1,
        revision: 1,
        build: Some("0.0.0.00000".to_owned()),
        constants: CuratedConstants {
            flight_speed_yd_s: estimated(30.0),
            hearthstone_cast_s: estimated(10.0),
            board_s: estimated(2.0),
            alight_s: estimated(2.0),
            flight_connect_s: estimated(1.0),
            remount_s: estimated(1.5),
        },
        routes: vec![expected_zeppelin(), expected_tram()],
        elevators: vec![expected_elevator()],
        retired_link_ids: Vec::new(),
        taxi_node_faction: vec![TaxiNodeFactionOverride {
            node_id: 9999,
            faction: NodeFaction::Both,
        }],
        area_levels: vec![AreaLevelOverride {
            area_id: 99001,
            min_level: 10,
            max_level: Some(20),
            is_estimated: true,
        }],
        area_hubs: vec![
            AreaHubOverride {
                area_id: 99002,
                hub_faction: Some(HubFaction::Horde),
            },
            AreaHubOverride {
                area_id: 99003,
                hub_faction: None,
            },
        ],
    }
}

#[test]
fn fixture_parses_to_the_documented_values() {
    let parsed = parse(FIXTURE.as_bytes()).expect("the fixture parses");
    assert_eq!(parsed, expected_file());
}

#[test]
fn not_json_is_reported_at_the_root() {
    let errors = parse(b"{ not json").expect_err("rejected");
    assert_eq!(
        problems_of(&errors),
        vec![problem("", CuratedErrorCode::NotJson)]
    );
}

#[test]
fn a_root_that_is_not_an_object_is_a_wrong_type() {
    let errors = parse(b"[1, 2]").expect_err("rejected");
    assert_eq!(
        problems_of(&errors),
        vec![problem("", CuratedErrorCode::WrongType)]
    );
}

#[test]
fn unknown_format_is_reported() {
    let found = problems_after(|doc| set(doc, "/format", json!("other-format")));
    assert_eq!(
        found,
        vec![problem("/format", CuratedErrorCode::UnknownFormat)]
    );
}

#[test]
fn version_two_is_unsupported() {
    let found = problems_after(|doc| set(doc, "/version", json!(2)));
    assert_eq!(
        found,
        vec![problem(
            "/version",
            CuratedErrorCode::UnsupportedVersion { found: 2 }
        )]
    );
}

#[test]
fn a_missing_required_field_is_reported_at_its_pointer() {
    let found = problems_after(|doc| remove(doc, "/revision"));
    assert_eq!(found, vec![problem("/revision", CuratedErrorCode::Missing)]);
}

#[test]
fn a_missing_is_estimated_is_missing() {
    let found = problems_after(|doc| remove(doc, "/constants/boardS/isEstimated"));
    assert_eq!(
        found,
        vec![problem(
            "/constants/boardS/isEstimated",
            CuratedErrorCode::Missing
        )]
    );
}

#[test]
fn a_wrong_json_type_is_reported() {
    let found = problems_after(|doc| set(doc, "/revision", json!("1")));
    assert_eq!(
        found,
        vec![problem("/revision", CuratedErrorCode::WrongType)]
    );
}

#[test]
fn null_in_a_non_nullable_field_is_a_wrong_type() {
    let found = problems_after(|doc| set(doc, "/routes/0/key", Value::Null));
    assert_eq!(
        found,
        vec![problem("/routes/0/key", CuratedErrorCode::WrongType)]
    );
}

#[test]
fn a_distance_that_overflows_is_not_finite() {
    let found = problems_after(|doc| {
        set(doc, "/elevators/0/bottom", json!([0.0, 0.0, -1.0e308]));
        set(doc, "/elevators/0/top", json!([0.0, 0.0, 1.0e308]));
    });
    assert_eq!(
        found,
        vec![problem("/elevators/0/top", CuratedErrorCode::NotFinite)]
    );
}

#[test]
fn a_number_literal_beyond_f64_is_not_json() {
    let errors = parse(br#"{"revision": 1e999}"#).expect_err("rejected");
    assert_eq!(
        problems_of(&errors),
        vec![problem("", CuratedErrorCode::NotJson)]
    );
}

#[test]
fn a_value_out_of_range_is_reported() {
    let found = problems_after(|doc| set(doc, "/revision", json!(0)));
    assert_eq!(
        found,
        vec![problem("/revision", CuratedErrorCode::OutOfRange)]
    );
}

#[test]
fn an_enum_value_outside_the_list_is_out_of_range() {
    let found = problems_after(|doc| set(doc, "/routes/0/kind", json!("ship")));
    assert_eq!(
        found,
        vec![problem("/routes/0/kind", CuratedErrorCode::OutOfRange)]
    );
}

#[test]
fn a_name_of_81_characters_is_out_of_range() {
    let found = problems_after(|doc| set(doc, "/routes/0/names/en", json!("n".repeat(81))));
    assert_eq!(
        found,
        vec![problem("/routes/0/names/en", CuratedErrorCode::OutOfRange)]
    );
}

#[test]
fn a_vector_of_two_numbers_is_out_of_range() {
    let found = problems_after(|doc| set(doc, "/elevators/0/top", json!([1.0, 2.0])));
    assert_eq!(
        found,
        vec![problem("/elevators/0/top", CuratedErrorCode::OutOfRange)]
    );
}

#[test]
fn a_bad_key_is_reported() {
    for bad in ["Bad Key", "", "-a", "a-", "a--b", "a_b", &"k".repeat(65)] {
        let found = problems_after(|doc| set(doc, "/routes/0/key", json!(bad)));
        assert_eq!(
            found,
            vec![problem("/routes/0/key", CuratedErrorCode::BadKey)],
            "key {bad:?}"
        );
    }
}

#[test]
fn a_key_of_64_characters_is_accepted() {
    let long_key = "k".repeat(64);
    let parsed = accepted_after(|doc| set(doc, "/routes/0/key", json!(long_key)));
    assert_eq!(parsed.routes[0].key, long_key);
}

#[test]
fn bounded_fields_reject_one_invalid_value_each() {
    let cases: [(&str, Value, CuratedErrorCode); 13] = [
        (
            "/revision",
            json!(2_147_483_648_u64),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/fare/copper",
            json!(-1),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/fare/copper",
            json!("1"),
            CuratedErrorCode::WrongType,
        ),
        ("/routes/0/minLevel", json!(0), CuratedErrorCode::OutOfRange),
        (
            "/routes/0/minLevel",
            json!(256),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/stops/0/mapId",
            json!("9001"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/routes/0/stops/0/mapId",
            json!(4_294_967_296_u64),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/hops/0/rideS/value",
            json!(-1.0),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/hops/0/waitS/value",
            json!(-0.5),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/linkId",
            json!(0),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/linkId",
            json!(2_147_483_648_u64),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/taxiNodeFaction/0/nodeId",
            json!("9999"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/areaLevels/0/minLevel",
            json!(0),
            CuratedErrorCode::OutOfRange,
        ),
    ];
    for (pointer, value, code) in cases {
        let found = problems_after(|doc| set(doc, pointer, value.clone()));
        assert_eq!(found, vec![problem(pointer, code)], "{pointer} = {value}");
    }
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "one flat table of invalid values, one row per field class"
)]
fn every_field_class_rejects_one_invalid_value() {
    let long_name = "n".repeat(81);
    let cases: Vec<(&str, Value, CuratedErrorCode)> = vec![
        (
            "/routes/0/faction",
            json!("ship"),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/endsSource",
            json!("ship"),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/taxiNodeFaction/0/faction",
            json!("ship"),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/areaHubs/0/hubFaction",
            json!("both"),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/constants/boardS/value",
            json!(-1.0),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/constants/boardS/isEstimated",
            json!("yes"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/routes/0/fare/isEstimated",
            json!("x"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/elevators/0/bidirectional",
            json!("yes"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/routes/0/taxiPathId",
            json!(4_294_967_296_u64),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/areaLevels/0/maxLevel",
            json!(256),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/key",
            json!("Bad Key"),
            CuratedErrorCode::BadKey,
        ),
        ("/build", json!(""), CuratedErrorCode::OutOfRange),
        ("/$schema", json!(""), CuratedErrorCode::OutOfRange),
        (
            "/routes/0/names/es",
            json!(long_name),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/rideS/value",
            json!(-1.0),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/waitS/value",
            json!(-1.0),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/taxiNodeFaction/0/nodeId",
            json!(4_294_967_296_u64),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/stops/0/mapId",
            json!(-1),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/names/en",
            json!(""),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/stops/0/names/es",
            json!(""),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/names/en",
            json!(""),
            CuratedErrorCode::OutOfRange,
        ),
        ("/constants", json!(5), CuratedErrorCode::WrongType),
        ("/routes", json!("x"), CuratedErrorCode::WrongType),
        ("/elevators", json!("x"), CuratedErrorCode::WrongType),
        (
            "/routes/0/hops/0/rideS/isEstimated",
            json!("yes"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/elevators/0/waitS/isEstimated",
            json!("yes"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/areaHubs/0/areaId",
            json!(4_294_967_296_u64),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/areaLevels/0/areaId",
            json!(4_294_967_296_u64),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/areaLevels/0/isEstimated",
            json!("yes"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/elevators/0/mapId",
            json!(-1),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/elevators/0/bottom",
            json!([1.0, 2.0]),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/constants/remountS/value",
            json!(-1.0),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/constants/flightSpeedYdS/isEstimated",
            json!("yes"),
            CuratedErrorCode::WrongType,
        ),
        (
            "/build",
            json!("b".repeat(65)),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/$schema",
            json!("s".repeat(257)),
            CuratedErrorCode::OutOfRange,
        ),
        (
            "/routes/0/stops/0/at/0",
            json!("x"),
            CuratedErrorCode::WrongType,
        ),
    ];
    for (pointer, value, code) in cases {
        let found = problems_after(|doc| set(doc, pointer, value.clone()));
        assert_eq!(found, vec![problem(pointer, code)], "{pointer} = {value}");
    }
}

#[test]
fn a_fractional_number_in_an_integer_field_is_a_wrong_type() {
    let pointer = "/routes/0/stops/0/mapId";
    let found = problems_after(|doc| set(doc, pointer, json!(1.5)));
    assert_eq!(found, vec![problem(pointer, CuratedErrorCode::WrongType)]);
}

#[test]
fn a_hop_endpoint_outside_the_key_pattern_is_a_bad_key() {
    for pointer in ["/routes/0/hops/0/from", "/routes/0/hops/0/to"] {
        let found = problems_after(|doc| set(doc, pointer, json!("Bad Key")));
        assert!(
            found.contains(&problem(pointer, CuratedErrorCode::BadKey)),
            "{pointer}: {found:?}"
        );
    }
}

#[test]
fn a_retired_link_id_of_zero_is_out_of_range() {
    let found = problems_after(|doc| set(doc, "/retiredLinkIds", json!([0])));
    assert_eq!(
        found,
        vec![problem("/retiredLinkIds/0", CuratedErrorCode::OutOfRange)]
    );
}

#[test]
fn a_stop_key_outside_the_pattern_is_a_bad_key() {
    let found = problems_after(|doc| set(doc, "/routes/0/stops/0/key", json!("Bad Key")));
    assert!(
        found.contains(&problem("/routes/0/stops/0/key", CuratedErrorCode::BadKey)),
        "{found:?}"
    );
}

#[test]
fn a_stop_position_with_two_numbers_is_rejected() {
    let found = problems_after(|doc| set(doc, "/routes/0/stops/0/at", json!([1.0, 2.0])));
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].0, "/routes/0/stops/0/at");
}

#[test]
fn bounded_fields_accept_their_limits() {
    let parsed = accepted_after(|doc| {
        set(doc, "/revision", json!(2_147_483_647));
        set(doc, "/routes/0/minLevel", json!(255));
        set(doc, "/elevators/0/linkId", json!(2_147_483_647));
        set(doc, "/routes/0/hops/0/rideS/value", json!(0.0));
    });
    assert_eq!(parsed.revision, 2_147_483_647);
    assert_eq!(parsed.routes[0].min_level, Some(255));
}

#[test]
fn a_duplicate_route_key_is_reported_at_the_later_route() {
    let found = problems_after(|doc| set(doc, "/routes/1/key", json!("example-zeppelin-a-b")));
    assert_eq!(
        found,
        vec![problem("/routes/1/key", CuratedErrorCode::DuplicateKey)]
    );
}

#[test]
fn a_duplicate_stop_key_is_reported_in_its_route_only() {
    // Renaming stop 1 to "a" also leaves the hops that named "b" without a stop.
    let found = problems_after(|doc| set(doc, "/routes/0/stops/1/key", json!("a")));
    assert_eq!(
        found,
        vec![
            problem("/routes/0/stops/1/key", CuratedErrorCode::DuplicateKey),
            problem("/routes/0/hops/0/to", CuratedErrorCode::UnknownStop),
            problem("/routes/0/hops/1/from", CuratedErrorCode::UnknownStop),
        ]
    );
}

#[test]
fn the_same_stop_key_in_two_routes_is_accepted() {
    let parsed = accepted_after(|doc| {
        set(doc, "/routes/1/stops/0/key", json!("a"));
        set(doc, "/routes/1/hops/0/from", json!("a"));
        set(doc, "/routes/1/hops/1/to", json!("a"));
    });
    assert_eq!(parsed.routes[1].stops[0].key, "a");
}

fn add_second_elevator(doc: &mut Value, link_id: u64, key: &str) {
    let mut second = doc["elevators"][0].clone();
    second["linkId"] = json!(link_id);
    second["key"] = json!(key);
    doc["elevators"].as_array_mut().expect("array").push(second);
}

#[test]
fn a_duplicate_link_id_is_reported() {
    let found = problems_after(|doc| add_second_elevator(doc, 1, "second-lift"));
    assert_eq!(
        found,
        vec![problem(
            "/elevators/1/linkId",
            CuratedErrorCode::DuplicateLinkId
        )]
    );
}

#[test]
fn a_duplicate_elevator_key_is_reported() {
    let found = problems_after(|doc| add_second_elevator(doc, 2, "example-lift"));
    assert_eq!(
        found,
        vec![problem("/elevators/1/key", CuratedErrorCode::DuplicateKey)]
    );
}

#[test]
fn a_retired_link_id_is_reported_even_when_listed_after_the_elevator() {
    let found = problems_after(|doc| set(doc, "/retiredLinkIds", json!([1])));
    assert_eq!(
        found,
        vec![problem(
            "/elevators/0/linkId",
            CuratedErrorCode::RetiredLinkId
        )]
    );
}

#[test]
fn a_retired_link_id_that_no_elevator_uses_is_accepted() {
    let parsed = accepted_after(|doc| set(doc, "/retiredLinkIds", json!([7, 8])));
    assert_eq!(parsed.retired_link_ids, vec![7, 8]);
}

#[test]
fn a_duplicate_retired_link_id_is_reported() {
    let found = problems_after(|doc| set(doc, "/retiredLinkIds", json!([7, 7])));
    assert_eq!(
        found,
        vec![problem("/retiredLinkIds/1", CuratedErrorCode::DuplicateKey)]
    );
}

#[test]
fn a_hop_to_an_unknown_stop_is_reported() {
    let found = problems_after(|doc| set(doc, "/routes/0/hops/0/to", json!("zzz")));
    assert_eq!(
        found,
        vec![problem(
            "/routes/0/hops/0/to",
            CuratedErrorCode::UnknownStop
        )]
    );
}

#[test]
fn a_hop_from_an_unknown_stop_is_reported() {
    let found = problems_after(|doc| set(doc, "/routes/0/hops/0/from", json!("zzz")));
    assert_eq!(
        found,
        vec![problem(
            "/routes/0/hops/0/from",
            CuratedErrorCode::UnknownStop
        )]
    );
}

#[test]
fn a_hop_to_itself_is_reported() {
    let found = problems_after(|doc| set(doc, "/routes/0/hops/0/to", json!("a")));
    assert_eq!(
        found,
        vec![problem("/routes/0/hops/0/to", CuratedErrorCode::HopToSelf)]
    );
}

#[test]
fn a_repeated_hop_pair_is_reported() {
    let found = problems_after(|doc| {
        set(doc, "/routes/0/hops/1/from", json!("a"));
        set(doc, "/routes/0/hops/1/to", json!("b"));
    });
    assert_eq!(
        found,
        vec![problem("/routes/0/hops/1", CuratedErrorCode::DuplicateHop)]
    );
}

#[test]
fn the_same_hop_pair_in_another_route_is_accepted() {
    let parsed = accepted_after(|doc| {
        set(doc, "/routes/1/stops/0/key", json!("a"));
        set(doc, "/routes/1/stops/1/key", json!("b"));
        set(doc, "/routes/1/hops/0/from", json!("a"));
        set(doc, "/routes/1/hops/0/to", json!("b"));
        set(doc, "/routes/1/hops/1/from", json!("b"));
        set(doc, "/routes/1/hops/1/to", json!("a"));
    });
    assert_eq!(parsed.routes[1].hops[0].from, "a");
}

#[test]
fn a_route_with_one_stop_has_too_few_stops() {
    let found = problems_after(|doc| {
        doc["routes"][0]["stops"]
            .as_array_mut()
            .expect("array")
            .truncate(1);
        set(doc, "/routes/0/hops", json!([]));
    });
    assert_eq!(
        found,
        vec![
            problem("/routes/0/stops", CuratedErrorCode::TooFewStops),
            problem("/routes/0/hops", CuratedErrorCode::NoHops),
        ]
    );
}

#[test]
fn a_route_without_hops_has_no_hops() {
    let found = problems_after(|doc| set(doc, "/routes/0/hops", json!([])));
    assert_eq!(
        found,
        vec![problem("/routes/0/hops", CuratedErrorCode::NoHops)]
    );
}

#[test]
fn a_flat_elevator_is_reported() {
    let found = problems_after(|doc| set(doc, "/elevators/0/top", json!([10.0, 20.0, 5.3])));
    assert_eq!(
        found,
        vec![problem("/elevators/0/top", CuratedErrorCode::ElevatorFlat)]
    );
}

#[test]
fn an_elevator_with_far_apart_ends_is_reported() {
    let found = problems_after(|doc| set(doc, "/elevators/0/top", json!([14.5, 20.0, 45.3])));
    assert_eq!(
        found,
        vec![problem(
            "/elevators/0/top",
            CuratedErrorCode::ElevatorTooFar
        )]
    );
}

#[test]
fn a_flat_and_far_elevator_reports_both() {
    let found = problems_after(|doc| set(doc, "/elevators/0/top", json!([20.0, 20.0, 5.3])));
    assert_eq!(
        found,
        vec![
            problem("/elevators/0/top", CuratedErrorCode::ElevatorFlat),
            problem("/elevators/0/top", CuratedErrorCode::ElevatorTooFar),
        ]
    );
}

#[test]
fn an_unknown_field_is_reported() {
    let found = problems_after(|doc| set(doc, "/extra", json!(1)));
    assert_eq!(
        found,
        vec![problem("/extra", CuratedErrorCode::UnknownField)]
    );
}

#[test]
fn unknown_keys_are_reported_in_ascending_order_with_escaped_pointers() {
    let found = problems_after(|doc| {
        set(doc, "/zeta", json!(1));
        let root = doc.as_object_mut().expect("object");
        root.insert("a/b".to_owned(), json!(1));
        root.insert("alpha~".to_owned(), json!(1));
    });
    assert_eq!(
        found,
        vec![
            problem("/a~1b", CuratedErrorCode::UnknownField),
            problem("/alpha~0", CuratedErrorCode::UnknownField),
            problem("/zeta", CuratedErrorCode::UnknownField),
        ]
    );
}

#[test]
fn the_schema_key_is_allowed_only_at_the_root() {
    let parsed = accepted_after(|doc| set(doc, "/$schema", json!("any/path.json")));
    assert_eq!(parsed.version, 1);
    let found = problems_after(|doc| set(doc, "/routes/0/$schema", json!("x")));
    assert_eq!(
        found,
        vec![problem("/routes/0/$schema", CuratedErrorCode::UnknownField)]
    );
}

#[test]
fn a_file_without_build_or_schema_is_accepted() {
    let parsed = accepted_after(|doc| {
        remove(doc, "/build");
        remove(doc, "/$schema");
    });
    assert_eq!(parsed.build, None);
}

#[test]
fn five_faults_are_all_reported_in_visiting_order() {
    let found = problems_after(|doc| {
        set(doc, "/extra", json!(1));
        remove(doc, "/elevators/0/bidirectional");
        set(doc, "/routes/0/hops/0/to", json!("zzz"));
        set(doc, "/routes/0/kind", json!("ship"));
        set(doc, "/revision", json!(0));
    });
    assert_eq!(
        found,
        vec![
            problem("/revision", CuratedErrorCode::OutOfRange),
            problem("/routes/0/kind", CuratedErrorCode::OutOfRange),
            problem("/routes/0/hops/0/to", CuratedErrorCode::UnknownStop),
            problem("/elevators/0/bidirectional", CuratedErrorCode::Missing),
            problem("/extra", CuratedErrorCode::UnknownField),
        ]
    );
}

#[test]
fn a_cross_record_problem_follows_the_own_problems_of_its_element() {
    let found = problems_after(|doc| {
        set(doc, "/routes/1/key", json!("example-zeppelin-a-b"));
        set(doc, "/routes/1/names/en", json!(""));
    });
    assert_eq!(
        found,
        vec![
            problem("/routes/1/names/en", CuratedErrorCode::OutOfRange),
            problem("/routes/1/key", CuratedErrorCode::DuplicateKey),
        ]
    );
}

#[test]
fn the_same_input_gives_the_same_list() {
    let first = problems_after(|doc| set(doc, "/extra", json!(1)));
    let second = problems_after(|doc| set(doc, "/extra", json!(1)));
    assert_eq!(first, second);
}

#[test]
fn board_radius_boundaries() {
    let ok = accepted_after(|doc| set(doc, "/routes/0/stops/0/boardRadiusYd", json!(40.0)));
    assert!((ok.routes[0].stops[0].board_radius_yd - 40.0).abs() < 1e-12);
    for bad in [40.0001, 0.0, -1.0] {
        let found = problems_after(|doc| set(doc, "/routes/0/stops/0/boardRadiusYd", json!(bad)));
        assert_eq!(
            found,
            vec![problem(
                "/routes/0/stops/0/boardRadiusYd",
                CuratedErrorCode::OutOfRange
            )]
        );
    }
}

#[test]
fn elevator_radius_boundaries() {
    let ok = accepted_after(|doc| set(doc, "/elevators/0/radiusYd", json!(10.0)));
    assert!((ok.elevators[0].radius_yd - 10.0).abs() < 1e-12);
    for bad in [10.0001, 0.0] {
        let found = problems_after(|doc| set(doc, "/elevators/0/radiusYd", json!(bad)));
        assert_eq!(
            found,
            vec![problem(
                "/elevators/0/radiusYd",
                CuratedErrorCode::OutOfRange
            )]
        );
    }
}

#[test]
fn elevator_rise_of_exactly_one_yard_is_accepted() {
    let parsed = accepted_after(|doc| {
        set(doc, "/elevators/0/bottom", json!([10.0, 20.0, 5.0]));
        set(doc, "/elevators/0/top", json!([10.0, 20.0, 6.0]));
    });
    assert!((parsed.elevators[0].top[2] - 6.0).abs() < 1e-12);
}

#[test]
fn elevator_horizontal_distance_of_exactly_four_yards_is_accepted() {
    let parsed = accepted_after(|doc| set(doc, "/elevators/0/top", json!([14.0, 20.0, 45.3])));
    assert!((parsed.elevators[0].top[0] - 14.0).abs() < 1e-12);
}

#[test]
fn area_level_range_must_not_be_inverted() {
    let found = problems_after(|doc| set(doc, "/areaLevels/0/maxLevel", json!(9)));
    assert_eq!(
        found,
        vec![problem(
            "/areaLevels/0/maxLevel",
            CuratedErrorCode::OutOfRange
        )]
    );
    let unbounded = accepted_after(|doc| set(doc, "/areaLevels/0/maxLevel", Value::Null));
    assert_eq!(unbounded.area_levels[0].max_level, None);
}

#[test]
fn duplicate_override_ids_are_reported() {
    let nodes = problems_after(|doc| {
        doc["taxiNodeFaction"] =
            json!([{ "nodeId": 1, "faction": "none" }, { "nodeId": 1, "faction": "horde" }]);
    });
    assert_eq!(
        nodes,
        vec![problem(
            "/taxiNodeFaction/1/nodeId",
            CuratedErrorCode::DuplicateKey
        )]
    );
    let levels = problems_after(|doc| {
        let first = doc["areaLevels"][0].clone();
        doc["areaLevels"].as_array_mut().expect("array").push(first);
    });
    assert_eq!(
        levels,
        vec![problem(
            "/areaLevels/1/areaId",
            CuratedErrorCode::DuplicateKey
        )]
    );
    let hubs = problems_after(|doc| set(doc, "/areaHubs/1/areaId", json!(99002)));
    assert_eq!(
        hubs,
        vec![problem(
            "/areaHubs/1/areaId",
            CuratedErrorCode::DuplicateKey
        )]
    );
}

#[test]
fn every_override_enum_value_is_parsed() {
    let parsed = accepted_after(|doc| {
        doc["taxiNodeFaction"] = json!([
            { "nodeId": 1, "faction": "alliance" },
            { "nodeId": 2, "faction": "horde" },
            { "nodeId": 3, "faction": "none" }
        ]);
        set(doc, "/areaHubs/0/hubFaction", json!("alliance"));
        set(doc, "/routes/0/kind", json!("boat"));
        set(doc, "/routes/0/faction", json!("alliance"));
        set(doc, "/routes/0/minLevel", json!(20));
        set(doc, "/routes/0/taxiPathId", json!(77));
        set(doc, "/routes/1/kind", json!("portal"));
        set(doc, "/elevators/0/endsSource", json!("collision"));
    });
    let factions: Vec<NodeFaction> = parsed
        .taxi_node_faction
        .iter()
        .map(|item| item.faction)
        .collect();
    assert_eq!(
        factions,
        [NodeFaction::Alliance, NodeFaction::Horde, NodeFaction::None]
    );
    assert_eq!(parsed.area_hubs[0].hub_faction, Some(HubFaction::Alliance));
    assert_eq!(parsed.routes[0].kind, RouteKind::Boat);
    assert_eq!(parsed.routes[0].faction, RouteFaction::Alliance);
    assert_eq!(parsed.routes[0].min_level, Some(20));
    assert_eq!(parsed.routes[0].taxi_path_id, Some(77));
    assert_eq!(parsed.routes[1].kind, RouteKind::Portal);
    assert_eq!(parsed.elevators[0].ends_source, EndsSource::Collision);
    let crossing = accepted_after(|doc| set(doc, "/routes/0/kind", json!("crossing")));
    assert_eq!(crossing.routes[0].kind, RouteKind::Crossing);
    let in_game = accepted_after(|doc| set(doc, "/elevators/0/endsSource", json!("in_game")));
    assert_eq!(in_game.elevators[0].ends_source, EndsSource::InGame);
}

#[test]
fn errors_display_the_problem_count() {
    let errors = parse(b"{").expect_err("rejected");
    assert_eq!(errors.to_string(), "1 curated file problem(s)");
}

// R2: the schema and FIELD_RULES describe the same table.

fn schema() -> Value {
    serde_json::from_str(SCHEMA).expect("the schema is JSON")
}

fn node_at<'a>(root: &'a Value, path: &str) -> &'a Value {
    let mut node = root;
    for segment in path.split('/').skip(1) {
        node = if segment == "*" {
            node.get("items")
                .unwrap_or_else(|| panic!("no items for {path}"))
        } else {
            node.get("properties")
                .and_then(|properties| properties.get(segment))
                .unwrap_or_else(|| panic!("no schema node for {path}"))
        };
    }
    node
}

fn type_names(node: &Value) -> Vec<String> {
    match &node["type"] {
        Value::String(name) => vec![name.clone()],
        Value::Array(names) => names
            .iter()
            .filter_map(|name| name.as_str().map(str::to_owned))
            .collect(),
        _ => Vec::new(),
    }
}

fn assert_type(node: &Value, expected: &str, nullable: bool, path: &str) {
    let mut wanted = vec![expected.to_owned()];
    if nullable {
        wanted.push("null".to_owned());
    }
    let mut found = type_names(node);
    found.sort();
    wanted.sort();
    assert_eq!(found, wanted, "type of {path}");
}

fn assert_check(node: &Value, check: Check, nullable: bool, path: &str) {
    match check {
        Check::ConstStr(expected) => assert_eq!(node["const"], json!(expected), "const of {path}"),
        Check::ConstInt(expected) => assert_eq!(node["const"], json!(expected), "const of {path}"),
        Check::Enum(allowed) => {
            assert_type(node, "string", nullable, path);
            let listed: Vec<&str> = node["enum"]
                .as_array()
                .expect("enum")
                .iter()
                .filter_map(Value::as_str)
                .collect();
            assert_eq!(listed, allowed, "enum of {path}");
            let allows_null = node["enum"]
                .as_array()
                .expect("enum")
                .contains(&Value::Null);
            assert_eq!(allows_null, nullable, "enum null of {path}");
        }
        Check::Int { min, max } => {
            assert_type(node, "integer", nullable, path);
            assert_eq!(node["minimum"], json!(min), "minimum of {path}");
            assert_eq!(node["maximum"], json!(max), "maximum of {path}");
        }
        Check::Num {
            min,
            min_exclusive,
            max,
        } => {
            assert_type(node, "number", nullable, path);
            let (bound, other) = if min_exclusive {
                ("exclusiveMinimum", "minimum")
            } else {
                ("minimum", "exclusiveMinimum")
            };
            assert_eq!(node[bound].as_f64(), Some(min), "{bound} of {path}");
            assert!(node.get(other).is_none(), "{other} of {path}");
            assert_eq!(
                node.get("maximum").and_then(Value::as_f64),
                max,
                "maximum of {path}"
            );
        }
        Check::Bool => assert_type(node, "boolean", nullable, path),
        Check::Str {
            min_len,
            max_len,
            pattern,
        } => {
            assert_type(node, "string", nullable, path);
            assert_eq!(node["minLength"], json!(min_len), "minLength of {path}");
            assert_eq!(node["maxLength"], json!(max_len), "maxLength of {path}");
            assert_eq!(
                node.get("pattern").and_then(Value::as_str),
                pattern,
                "pattern of {path}"
            );
        }
        Check::Vec3 => {
            assert_type(node, "array", nullable, path);
            assert_eq!(node["minItems"], json!(3), "minItems of {path}");
            assert_eq!(node["maxItems"], json!(3), "maxItems of {path}");
            assert_eq!(node["items"]["type"], json!("number"), "items of {path}");
        }
        Check::Object => {
            assert_type(node, "object", nullable, path);
            assert_eq!(
                node["additionalProperties"],
                json!(false),
                "additionalProperties of {path}"
            );
        }
        Check::Array { min_items } => {
            assert_type(node, "array", nullable, path);
            assert_eq!(
                node.get("minItems").and_then(Value::as_u64).unwrap_or(0),
                u64::from(min_items),
                "minItems of {path}"
            );
            assert!(node.get("items").is_some(), "items of {path}");
        }
    }
}

fn schema_paths(node: &Value, path: &str, out: &mut Vec<String>) {
    if let Some(properties) = node.get("properties").and_then(Value::as_object) {
        for (name, child) in properties {
            let child_path = format!("{path}/{name}");
            out.push(child_path.clone());
            schema_paths(child, &child_path, out);
        }
    }
    if let Some(items) = node.get("items") {
        if items.is_object() && (items.get("properties").is_some() || items.get("type").is_some()) {
            let child_path = format!("{path}/*");
            if !path.ends_with("/at") && !path.ends_with("/bottom") && !path.ends_with("/top") {
                out.push(child_path.clone());
                schema_paths(items, &child_path, out);
            }
        }
    }
}

#[test]
fn curated_schema_parity() {
    let root = schema();
    assert_eq!(
        root["$schema"],
        json!("https://json-schema.org/draft/2020-12/schema")
    );
    assert_eq!(root["additionalProperties"], json!(false));
    for rule in FIELD_RULES {
        let node = node_at(&root, rule.path);
        assert_check(node, rule.check, rule.nullable, rule.path);
        let (parent_path, name) = rule.path.rsplit_once('/').expect("has a parent");
        if name != "*" {
            let parent = node_at(&root, parent_path);
            let required = parent["required"].as_array().expect("required list");
            let is_listed = required.iter().any(|entry| entry == name);
            assert_eq!(
                is_listed, rule.required,
                "required membership of {}",
                rule.path
            );
        }
    }
    let mut found = Vec::new();
    schema_paths(&root, "", &mut found);
    for path in &found {
        assert!(
            FIELD_RULES.iter().any(|rule| rule.path == path),
            "schema node {path} has no row"
        );
    }
    for rule in FIELD_RULES {
        assert!(
            found.iter().any(|path| path == rule.path),
            "row {} is not reached by the walker",
            rule.path
        );
    }
}

#[test]
fn every_required_schema_entry_is_a_property() {
    fn walk(node: &Value, path: &str) {
        let properties = node.get("properties").and_then(Value::as_object);
        if let Some(required) = node.get("required").and_then(Value::as_array) {
            for entry in required {
                let name = entry.as_str().expect("string");
                assert!(
                    properties.is_some_and(|map| map.contains_key(name)),
                    "{path} requires unknown {name}"
                );
            }
        }
        if let Some(properties) = properties {
            for (name, child) in properties {
                walk(child, &format!("{path}/{name}"));
            }
        }
        if let Some(items) = node.get("items") {
            walk(items, &format!("{path}/*"));
        }
    }
    walk(&schema(), "");
}

// R3: the elevator geometry hash.

const GOLDEN_HASH: &str = "95d8e7f23c09459c";

type HashedEdit = (&'static str, Box<dyn Fn(&mut Elevator)>);

fn hash_after(edit: impl FnOnce(&mut Elevator)) -> String {
    let mut elevator = expected_elevator();
    edit(&mut elevator);
    elevator_geometry_hash(&elevator)
}

#[test]
fn geometry_hash_of_the_fixture_elevator_is_pinned() {
    let parsed = parse(FIXTURE.as_bytes()).expect("parses");
    assert_eq!(elevator_geometry_hash(&parsed.elevators[0]), GOLDEN_HASH);
}

#[test]
fn geometry_hash_is_16_lowercase_hex_characters() {
    let hash = hash_after(|_| {});
    assert_eq!(hash.len(), 16);
    assert!(
        hash.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
    );
}

#[test]
fn every_hashed_field_changes_the_hash() {
    let base = hash_after(|_| {});
    let edits: Vec<HashedEdit> = vec![
        ("link_id", Box::new(|e| e.link_id = 2)),
        ("map_id", Box::new(|e| e.map_id = 9002)),
        ("bottom x", Box::new(|e| e.bottom[0] += 1.0)),
        ("bottom y", Box::new(|e| e.bottom[1] += 1.0)),
        ("bottom z", Box::new(|e| e.bottom[2] += 1.0)),
        ("top x", Box::new(|e| e.top[0] += 1.0)),
        ("top y", Box::new(|e| e.top[1] += 1.0)),
        ("top z", Box::new(|e| e.top[2] += 1.0)),
        ("radius", Box::new(|e| e.radius_yd = 3.0)),
        ("bidirectional", Box::new(|e| e.bidirectional = false)),
    ];
    for (label, edit) in &edits {
        assert_ne!(
            hash_after(|e| edit(e)),
            base,
            "{label} must change the hash"
        );
    }
}

#[test]
fn names_times_and_ends_source_do_not_change_the_hash() {
    let base = hash_after(|_| {});
    assert_eq!(hash_after(|e| e.names = names("Other", "Otro")), base);
    assert_eq!(hash_after(|e| e.key = "other-key".to_owned()), base);
    assert_eq!(hash_after(|e| e.ride_s = estimated(99.0)), base);
    assert_eq!(
        hash_after(|e| e.wait_s = Estimated {
            value: 1.0,
            is_estimated: false
        }),
        base
    );
    assert_eq!(hash_after(|e| e.ends_source = EndsSource::Collision), base);
}

#[test]
fn a_move_below_half_a_hundredth_does_not_change_the_hash_and_one_above_does() {
    let base = hash_after(|_| {});
    assert_eq!(hash_after(|e| e.bottom[0] += 0.004), base);
    assert_ne!(hash_after(|e| e.bottom[0] += 0.006), base);
}

// Fuzz property: parse never panics on mutated bytes.

struct Xorshift64(u64);

impl Xorshift64 {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn below(&mut self, bound: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(bound).expect("fits")).expect("fits")
    }
}

#[test]
fn parse_never_panics_on_mutated_bytes() {
    let original = FIXTURE.as_bytes();
    let interesting: &[u8] = b"{}[]\",:-0123456789.eE\\ \n\0\xff\x80tfn";
    let mut rng = Xorshift64(0x9e37_79b9_7f4a_7c15);
    for _ in 0..2000 {
        let mut bytes = original.to_vec();
        for _ in 0..=rng.below(3) {
            let at = rng.below(bytes.len());
            match rng.below(3) {
                0 => bytes[at] = interesting[rng.below(interesting.len())],
                1 => bytes[at] = u8::try_from(rng.next() & 0xff).expect("byte"),
                _ => {
                    bytes.remove(at);
                }
            }
        }
        if rng.below(10) == 0 {
            let keep = rng.below(bytes.len());
            bytes.truncate(keep);
        }
        match parse(&bytes) {
            Ok(_) => {}
            Err(errors) => assert!(!errors.errors.is_empty()),
        }
    }
}
