//! R5 and the fuzz property of the route snapshot, through the public API.

use routedata::curated::{
    Elevator, EndsSource, Estimated, HubFaction, Names, elevator_geometry_hash,
};
use routedata::settings::LevelSource;
use routedata::snapshot::{
    Area, FactionSource, HubSource, Snapshot, SnapshotErrorCode, SnapshotErrors,
};
use serde_json::{Value, json};

const FIXTURE: &[u8] = include_bytes!("fixtures/snapshot.example.json");

type Problems = Vec<(String, SnapshotErrorCode)>;

fn fixture() -> Snapshot {
    Snapshot::parse(FIXTURE).expect("the fixture parses")
}

fn fixture_value() -> Value {
    serde_json::from_slice(FIXTURE).expect("the fixture is JSON")
}

fn problems_of(errors: &SnapshotErrors) -> Problems {
    errors
        .errors
        .iter()
        .map(|error| (error.pointer.clone(), error.code))
        .collect()
}

/// Applies an edit to the fixture document and returns the problems of the result; panics when it is accepted.
fn problems_after(edit: impl FnOnce(&mut Value)) -> Problems {
    let mut document = fixture_value();
    edit(&mut document);
    let bytes = serde_json::to_vec(&document).expect("serializes");
    let errors = Snapshot::parse(&bytes).expect_err("the edited snapshot must be rejected");
    problems_of(&errors)
}

fn problem(pointer: &str, code: SnapshotErrorCode) -> (String, SnapshotErrorCode) {
    (pointer.to_owned(), code)
}

#[test]
fn the_fixture_parses_and_is_one_line() {
    let snapshot = fixture();
    assert_eq!(snapshot.build, "0.0.0.00000");
    assert_eq!(snapshot.taxi_nodes.len(), 2);
    assert_eq!(snapshot.taxi_paths[0].points.len(), 2);
    assert_eq!(snapshot.dropped_taxi_path_ids, vec![11]);
    assert_eq!(snapshot.encrypted_area_ids, vec![99900]);
    assert_eq!(snapshot.transport_routes.len(), 2);
    assert!(!FIXTURE.contains(&0x0A), "the fixture has a line break");
    assert!(
        !FIXTURE.contains(&0x0D),
        "the fixture has a carriage return"
    );
}

#[test]
fn canonical_bytes_of_the_parsed_fixture_are_the_fixture() {
    assert_eq!(fixture().to_canonical_bytes(), FIXTURE);
}

#[test]
fn the_fixture_covers_every_level_and_hub_source() {
    let snapshot = fixture();
    let sources: Vec<Option<LevelSource>> = snapshot
        .areas
        .iter()
        .map(|area| area.level_source)
        .collect();
    for expected in [
        Some(LevelSource::Curated),
        Some(LevelSource::ContentTuningArea),
        Some(LevelSource::ContentTuningUiMap),
        Some(LevelSource::ExplorationLevel),
        Some(LevelSource::QuestieNpcs),
        None,
    ] {
        assert!(sources.contains(&expected), "{expected:?}");
    }
    let hubs: Vec<HubSource> = snapshot.areas.iter().map(|area| area.hub_source).collect();
    for expected in [HubSource::FactionMask, HubSource::Curated, HubSource::None] {
        assert!(hubs.contains(&expected), "{expected:?}");
    }
    let factions: Vec<FactionSource> = snapshot
        .taxi_nodes
        .iter()
        .map(|node| node.faction_source)
        .collect();
    assert!(factions.contains(&FactionSource::Client));
    assert!(factions.contains(&FactionSource::Curated));
}

#[test]
fn the_summary_of_the_fixture_matches_its_arrays() {
    let snapshot = fixture();
    let summary = &snapshot.summary;
    assert_eq!(
        usize::try_from(summary.taxi_nodes).expect("small"),
        snapshot.taxi_nodes.len()
    );
    assert_eq!(
        usize::try_from(summary.taxi_paths).expect("small"),
        snapshot.taxi_paths.len()
    );
    assert_eq!(
        usize::try_from(summary.taxi_paths_dropped).expect("small"),
        snapshot.dropped_taxi_path_ids.len()
    );
    assert_eq!(
        usize::try_from(summary.areas).expect("small"),
        snapshot.areas.len()
    );
    assert_eq!(
        usize::try_from(summary.areas_encrypted).expect("small"),
        snapshot.encrypted_area_ids.len()
    );
    assert_eq!(
        usize::try_from(summary.transport_routes).expect("small"),
        snapshot.transport_routes.len()
    );
    assert_eq!(
        usize::try_from(summary.elevators).expect("small"),
        snapshot.elevators.len()
    );
    let by_source: u32 = summary.areas_by_level_source.values().sum();
    assert_eq!(by_source, summary.areas);
}

#[test]
fn the_summary_counts_without_faction_and_per_level_source_match_the_arrays() {
    let snapshot = fixture();
    let summary = &snapshot.summary;
    let without_faction = snapshot
        .taxi_nodes
        .iter()
        .filter(|node| node.faction_source == FactionSource::None)
        .count();
    assert_eq!(
        usize::try_from(summary.taxi_nodes_without_faction).expect("small"),
        without_faction
    );
    let mut expected: std::collections::BTreeMap<String, u32> = std::collections::BTreeMap::new();
    for area in &snapshot.areas {
        let key = area.level_source.map_or("none", |source| source.as_str());
        *expected.entry(key.to_owned()).or_insert(0) += 1;
    }
    assert_eq!(summary.areas_by_level_source, expected);
    let hubs_of = |faction: HubFaction| {
        snapshot
            .areas
            .iter()
            .filter(|area| area.hub_faction == Some(faction))
            .count()
    };
    assert_eq!(
        usize::try_from(summary.hubs_alliance).expect("small"),
        hubs_of(HubFaction::Alliance)
    );
    assert_eq!(
        usize::try_from(summary.hubs_horde).expect("small"),
        hubs_of(HubFaction::Horde)
    );
}

#[test]
fn the_fixture_elevator_hash_is_the_real_geometry_hash() {
    let record = &fixture().elevators[0];
    let estimated = |value| Estimated {
        value,
        is_estimated: true,
    };
    let elevator = Elevator {
        link_id: record.link_id,
        key: record.key.clone(),
        names: Names {
            en: record.names.en.clone(),
            es: record.names.es.clone(),
        },
        map_id: record.map_id,
        bottom: record.bottom,
        top: record.top,
        radius_yd: record.radius_yd,
        bidirectional: record.bidirectional,
        ride_s: estimated(record.ride_s),
        wait_s: estimated(record.wait_s),
        ends_source: EndsSource::Estimate,
    };
    assert_eq!(elevator_geometry_hash(&elevator), record.geometry_hash);
}

#[test]
fn equal_content_in_another_order_gives_equal_bytes() {
    let mut shuffled = fixture();
    shuffled.taxi_nodes.reverse();
    shuffled.areas.reverse();
    shuffled.transport_routes.reverse();
    shuffled.dropped_taxi_path_ids.reverse();
    shuffled.encrypted_area_ids.reverse();
    shuffled.elevators.reverse();
    assert_eq!(shuffled.to_canonical_bytes(), FIXTURE);
}

#[test]
fn numbers_are_rounded_to_a_thousandth() {
    let mut snapshot = fixture();
    snapshot.taxi_nodes[0].x = 1.23456;
    snapshot.taxi_nodes[0].y = 0.0004;
    snapshot.taxi_nodes[0].z = -0.0001;
    let text = String::from_utf8(snapshot.to_canonical_bytes()).expect("UTF-8");
    assert!(text.contains("\"x\":1.235,"), "{text}");
    assert!(text.contains("\"y\":0.0,"), "{text}");
    assert!(text.contains("\"z\":0.0}"), "{text}");
}

#[test]
fn a_missing_level_source_writes_none() {
    let mut snapshot = fixture();
    let area: &mut Area = &mut snapshot.areas[0];
    area.level_source = None;
    let text = String::from_utf8(snapshot.to_canonical_bytes()).expect("UTF-8");
    assert!(text.contains("\"levelSource\":\"none\""));
    let again = Snapshot::parse(text.as_bytes()).expect("parses");
    assert_eq!(again.areas[0].level_source, None);
}

#[test]
fn a_reference_to_a_missing_node_or_stop_is_reported_with_its_pointer() {
    let problems = problems_after(|document| {
        document["taxiPaths"][0]["to"] = json!(777);
        document["transportRoutes"][0]["hops"][0]["to"] = json!("nowhere");
    });
    assert_eq!(
        problems,
        vec![
            problem("/taxiPaths/0/to", SnapshotErrorCode::UnknownReference),
            problem(
                "/transportRoutes/0/hops/0/to",
                SnapshotErrorCode::UnknownReference
            ),
        ]
    );
}

#[test]
fn unsorted_and_duplicate_ids_and_keys_are_reported() {
    let problems = problems_after(|document| {
        document["taxiNodes"]
            .as_array_mut()
            .expect("array")
            .reverse();
        document["areas"][1]["id"] = json!(99001);
        document["droppedTaxiPathIds"] = json!([11, 11, 5]);
        document["transportRoutes"][1]["key"] = json!("example-tram");
        document["transportRoutes"][0]["stops"][1]["key"] = json!("north");
    });
    assert_eq!(
        problems,
        vec![
            problem("/taxiNodes/1/id", SnapshotErrorCode::Unsorted),
            problem("/droppedTaxiPathIds/1", SnapshotErrorCode::Duplicate),
            problem("/droppedTaxiPathIds/2", SnapshotErrorCode::Unsorted),
            problem("/areas/1/id", SnapshotErrorCode::Duplicate),
            problem(
                "/transportRoutes/0/stops/1/key",
                SnapshotErrorCode::Duplicate
            ),
            problem(
                "/transportRoutes/0/hops/0/to",
                SnapshotErrorCode::UnknownReference
            ),
            problem(
                "/transportRoutes/0/hops/1/from",
                SnapshotErrorCode::UnknownReference
            ),
            problem("/transportRoutes/1/key", SnapshotErrorCode::Duplicate),
        ]
    );
}

#[test]
fn unknown_fields_are_reported_at_every_level() {
    let problems = problems_after(|document| {
        document["extra"] = json!(1);
        document["taxiNodes"][0]["colour"] = json!("red");
        document["constants"]["boardS"]["note"] = json!(true);
        document["transportRoutes"][0]["hops"][0]["speed"] = json!(1);
    });
    assert_eq!(
        problems,
        vec![
            problem("/extra", SnapshotErrorCode::UnknownField),
            problem("/constants/boardS/note", SnapshotErrorCode::UnknownField),
            problem("/taxiNodes/0/colour", SnapshotErrorCode::UnknownField),
            problem(
                "/transportRoutes/0/hops/0/speed",
                SnapshotErrorCode::UnknownField
            ),
        ]
    );
}

#[test]
fn wrong_format_and_version_are_reported() {
    let problems = problems_after(|document| {
        document["version"] = json!(2);
        document["format"] = json!("other");
    });
    assert_eq!(
        problems,
        vec![
            problem("/format", SnapshotErrorCode::UnknownFormat),
            problem(
                "/version",
                SnapshotErrorCode::UnsupportedVersion { found: 2 }
            ),
        ]
    );
    let wrong_types = problems_after(|document| {
        document["version"] = json!("1");
        document["format"] = json!(1);
    });
    assert_eq!(
        wrong_types,
        vec![
            problem("/format", SnapshotErrorCode::WrongType),
            problem("/version", SnapshotErrorCode::WrongType),
        ]
    );
}

#[test]
fn missing_and_mistyped_fields_are_reported() {
    let problems = problems_after(|document| {
        let root = document.as_object_mut().expect("object");
        root.remove("build");
        root.remove("format");
        root.remove("version");
        document["curatedVersion"] = json!("one");
        document["units"]["unitsVerified"] = json!(0);
        document["taxiNodes"][0]["onGrid"] = json!("yes");
        document["taxiNodes"][0]["x"] = json!("far");
        document["areas"][0]["flags"] = json!([1]);
        document["areas"][0]["minLevel"] = json!(-1);
        document["areas"][1]["name"] = json!(5);
        document["elevators"][0]["bottom"] = json!([1, 2]);
    });
    assert_eq!(
        problems,
        vec![
            problem("/format", SnapshotErrorCode::Missing),
            problem("/version", SnapshotErrorCode::Missing),
            problem("/build", SnapshotErrorCode::Missing),
            problem("/curatedVersion", SnapshotErrorCode::WrongType),
            problem("/units/unitsVerified", SnapshotErrorCode::WrongType),
            problem("/taxiNodes/0/x", SnapshotErrorCode::WrongType),
            problem("/taxiNodes/0/onGrid", SnapshotErrorCode::WrongType),
            problem("/areas/0/flags", SnapshotErrorCode::OutOfRange),
            problem("/areas/0/minLevel", SnapshotErrorCode::OutOfRange),
            problem("/areas/1/name", SnapshotErrorCode::WrongType),
            problem("/elevators/0/bottom", SnapshotErrorCode::OutOfRange),
        ]
    );
}

#[test]
fn values_outside_their_range_are_reported() {
    let problems = problems_after(|document| {
        document["taxiNodes"][0]["factionMask"] = json!(4);
        document["taxiNodes"][0]["factionSource"] = json!("guess");
        document["taxiPaths"][0]["points"] = json!([[9001, 1.0, 2.0, 3.0, 0, 0.0]]);
        document["taxiPaths"][0]["lengthYd"] = json!(-1.0);
        document["areas"][0]["levelSource"] = json!("rumour");
        document["areas"][0]["hubFaction"] = json!("neutral");
        document["transportRoutes"][0]["kind"] = json!("rocket");
        document["transportRoutes"][0]["faction"] = json!("both");
        document["elevators"][0]["geometryHash"] = json!("ABCDEF0123456789");
        document["summary"]["areasByLevelSource"]["rumour"] = json!(1);
        document["taxiNodes"][1]["id"] = json!(4_294_967_296_u64);
    });
    assert_eq!(
        problems,
        vec![
            problem("/taxiNodes/0/factionMask", SnapshotErrorCode::OutOfRange),
            problem("/taxiNodes/0/factionSource", SnapshotErrorCode::OutOfRange),
            problem("/taxiNodes/1/id", SnapshotErrorCode::OutOfRange),
            problem("/taxiPaths/0/to", SnapshotErrorCode::UnknownReference),
            problem("/taxiPaths/0/lengthYd", SnapshotErrorCode::OutOfRange),
            problem("/taxiPaths/0/points", SnapshotErrorCode::OutOfRange),
            problem("/areas/0/levelSource", SnapshotErrorCode::OutOfRange),
            problem("/areas/0/hubFaction", SnapshotErrorCode::OutOfRange),
            problem("/transportRoutes/0/kind", SnapshotErrorCode::OutOfRange),
            problem("/transportRoutes/0/faction", SnapshotErrorCode::OutOfRange),
            problem("/elevators/0/geometryHash", SnapshotErrorCode::OutOfRange),
            problem(
                "/summary/areasByLevelSource/rumour",
                SnapshotErrorCode::UnknownField
            ),
        ]
    );
}

#[test]
fn bytes_that_are_not_a_snapshot_are_rejected() {
    let not_json = Snapshot::parse(b"{").expect_err("not JSON");
    assert_eq!(
        problems_of(&not_json),
        vec![problem("", SnapshotErrorCode::NotJson)]
    );
    let not_object = Snapshot::parse(b"[]").expect_err("not an object");
    assert_eq!(
        problems_of(&not_object),
        vec![problem("", SnapshotErrorCode::WrongType)]
    );
    assert_eq!(not_object.to_string(), "1 snapshot problem(s)");
}

/// A seeded generator (xorshift64*), so a failure replays.
struct Seeded(u64);

impl Seeded {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, limit: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(limit).expect("small")).expect("small")
    }
}

#[test]
fn parse_never_panics_on_mutated_bytes() {
    let mut random = Seeded(0x1234_5678_9ABC_DEF1);
    let alphabet = b"{}[]\",:0123456789-.eE tfnul\\/\x00\xff";
    for _ in 0..2000 {
        let mut bytes = FIXTURE.to_vec();
        for _ in 0..=random.below(5) {
            let at = random.below(bytes.len());
            match random.below(3) {
                0 => bytes[at] = alphabet[random.below(alphabet.len())],
                1 => {
                    bytes.remove(at);
                }
                _ => bytes.insert(at, alphabet[random.below(alphabet.len())]),
            }
        }
        if random.below(8) == 0 {
            bytes.truncate(random.below(bytes.len() + 1));
        }
        let _ = Snapshot::parse(&bytes);
    }
}

#[test]
fn unsorted_taxi_paths_encrypted_areas_and_elevators_are_reported() {
    let problems = problems_after(|document| {
        let mut earlier = document["taxiPaths"][0].clone();
        earlier["id"] = json!(9);
        document["taxiPaths"]
            .as_array_mut()
            .expect("array")
            .push(earlier);
        document["encryptedAreaIds"] = json!([99900, 99800]);
        let mut earlier_lift = document["elevators"][0].clone();
        earlier_lift["linkId"] = json!(0);
        document["elevators"]
            .as_array_mut()
            .expect("array")
            .push(earlier_lift);
    });
    assert_eq!(
        problems,
        vec![
            problem("/taxiPaths/1/id", SnapshotErrorCode::Unsorted),
            problem("/encryptedAreaIds/1", SnapshotErrorCode::Unsorted),
            problem("/elevators/1/linkId", SnapshotErrorCode::Unsorted),
            problem("/elevators/1/key", SnapshotErrorCode::Duplicate),
        ]
    );
}

#[test]
fn duplicate_taxi_path_ids_and_encrypted_areas_are_reported() {
    let problems = problems_after(|document| {
        let same = document["taxiPaths"][0].clone();
        document["taxiPaths"]
            .as_array_mut()
            .expect("array")
            .push(same);
        document["encryptedAreaIds"] = json!([99900, 99900]);
    });
    assert_eq!(
        problems,
        vec![
            problem("/taxiPaths/1/id", SnapshotErrorCode::Duplicate),
            problem("/encryptedAreaIds/1", SnapshotErrorCode::Duplicate),
        ]
    );
}
