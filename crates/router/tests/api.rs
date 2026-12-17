//! Tests of the C5 types and the request parser (U1, U2) against the golden fixtures.

mod support;

use router::api::{
    ErrorBodyV1, ErrorCode, PlanError, RouteOptions, RouteResponseV1, RouterHealthV1,
    RouterRouteRequestV1, UnavailableCode, WarningCode, parse_request,
};
use router::model::{LegMode, VariantKind};
use router::{MapStatus, Residency};
use serde_json::{Value, json};
use support::json::json_eq_f64;

/// Reads one golden fixture of `api/test/fixtures/route/`.
macro_rules! fixture {
    ($name:literal) => {
        include_str!(concat!("../../../api/test/fixtures/route/", $name))
    };
}

const REQUEST_I1_FULL: &str = fixture!("request-i1-full.json");
const REQUEST_P1_FULL: &str = fixture!("request-p1-full.json");
const REQUEST_P1_MINIMAL: &str = fixture!("request-p1-minimal.json");

/// The 200 bodies.
const RESPONSES: [(&str, &str); 7] = [
    ("bench-9-legs", fixture!("bench-9-legs.json")),
    ("danger-safer", fixture!("danger-safer.json")),
    (
        "hearthstone-bind-missing",
        fixture!("hearthstone-bind-missing.json"),
    ),
    (
        "hearthstone-bind-unreachable",
        fixture!("hearthstone-bind-unreachable.json"),
    ),
    (
        "hearthstone-guessed-level",
        fixture!("hearthstone-guessed-level.json"),
    ),
    ("transports", fixture!("transports.json")),
    (
        "two-stops-walk-elevator",
        fixture!("two-stops-walk-elevator.json"),
    ),
];

/// The error bodies, named `error-<status>-<code>`.
const ERRORS: [(&str, &str); 14] = [
    (
        "error-400-invalid_request",
        fixture!("error-400-invalid_request.json"),
    ),
    (
        "error-400-unsupported_version",
        fixture!("error-400-unsupported_version.json"),
    ),
    (
        "error-404-profile_not_found",
        fixture!("error-404-profile_not_found.json"),
    ),
    (
        "error-413-payload_too_large",
        fixture!("error-413-payload_too_large.json"),
    ),
    (
        "error-422-map_not_baked",
        fixture!("error-422-map_not_baked.json"),
    ),
    (
        "error-422-route_too_large",
        fixture!("error-422-route_too_large.json"),
    ),
    (
        "error-422-stop_unwalkable",
        fixture!("error-422-stop_unwalkable.json"),
    ),
    (
        "error-422-unreachable",
        fixture!("error-422-unreachable.json"),
    ),
    (
        "error-500-internal_error",
        fixture!("error-500-internal_error.json"),
    ),
    (
        "error-503-navmesh_incompatible",
        fixture!("error-503-navmesh_incompatible.json"),
    ),
    (
        "error-503-navmesh_unavailable",
        fixture!("error-503-navmesh_unavailable.json"),
    ),
    (
        "error-503-route_data_unavailable",
        fixture!("error-503-route_data_unavailable.json"),
    ),
    (
        "error-503-router_unavailable",
        fixture!("error-503-router_unavailable.json"),
    ),
    (
        "error-504-route_timeout",
        fixture!("error-504-route_timeout.json"),
    ),
];

/// A valid I1 request.
fn valid() -> Value {
    serde_json::from_str(REQUEST_I1_FULL).expect("fixture json")
}

/// Parses a value and returns the error, panicking when it is accepted.
fn error_of(value: &Value) -> PlanError {
    parse_request(value.to_string().as_bytes()).expect_err("request must be rejected")
}

/// The `(path, problem)` pairs of an E1 error.
fn problems(error: &PlanError) -> Vec<(String, String)> {
    assert_eq!(error.body.error, "invalid_request");
    error
        .body
        .details
        .iter()
        .map(|detail| {
            (
                detail["path"].as_str().expect("path").to_owned(),
                detail["problem"].as_str().expect("problem").to_owned(),
            )
        })
        .collect()
}

/// Asserts that a changed request gives exactly one problem.
fn assert_single(value: &Value, path: &str, problem: &str) {
    let found = problems(&error_of(value));
    assert_eq!(found, vec![(path.to_owned(), problem.to_owned())]);
}

#[test]
fn i1_full_fixture_parses() {
    let request = parse_request(REQUEST_I1_FULL.as_bytes()).expect("valid");
    assert_eq!(request.request_id, "6f1c2d3e-0000-4000-8000-000000000001");
    assert_eq!(request.stops.len(), 2);
    assert_eq!(request.stops[0].z, None);
    assert_eq!(request.stops[1].z, Some(-50.0));
    assert_eq!(request.profile.level, 12);
}

#[test]
fn p1_fixtures_report_required_request_id_and_profile() {
    for text in [REQUEST_P1_FULL, REQUEST_P1_MINIMAL] {
        let error = parse_request(text.as_bytes()).expect_err("p1 body is not an I1 body");
        assert_eq!(error.status, 400);
        assert_eq!(
            problems(&error),
            vec![
                ("requestId".to_owned(), "required".to_owned()),
                ("profile".to_owned(), "required".to_owned()),
            ]
        );
    }
}

#[test]
fn response_fixtures_round_trip() {
    for (name, text) in RESPONSES {
        let original: Value = serde_json::from_str(text).expect("json");
        let typed: RouteResponseV1 =
            serde_json::from_str(text).unwrap_or_else(|e| panic!("{name}: {e}"));
        let back = serde_json::to_value(&typed).expect("serialize");
        assert!(json_eq_f64(&original, &back), "{name} does not round-trip");
    }
}

#[test]
fn error_fixtures_match_their_code() {
    for (name, text) in ERRORS {
        let mut parts = name.splitn(3, '-');
        assert_eq!(parts.next(), Some("error"));
        let status: u16 = parts.next().expect("status").parse().expect("number");
        let code = parts.next().expect("code");
        let body: ErrorBodyV1 = serde_json::from_str(text).expect("error body");
        assert_eq!(body.error, code, "{name}");
        let known = ErrorCode::from_code(code).expect("known code");
        assert_eq!(known.status(), status, "{name}");
        assert_eq!(body.message, known.message(), "{name}");
        let original: Value = serde_json::from_str(text).expect("json");
        let back = serde_json::to_value(&body).expect("serialize");
        assert!(json_eq_f64(&original, &back), "{name} does not round-trip");
    }
}

#[test]
fn plan_error_new_builds_the_fixed_body() {
    for code in ErrorCode::ALL {
        let error = PlanError::new(code, Some("abc".to_owned()), vec![json!({ "k": 1 })]);
        assert_eq!(error.status, code.status());
        assert_eq!(error.body.version, 1);
        assert_eq!(error.body.error, code.as_str());
        assert_eq!(error.body.message, code.message());
        assert_eq!(error.body.request_id.as_deref(), Some("abc"));
        assert_eq!(error.body.details.len(), 1);
        assert_eq!(ErrorCode::from_code(code.as_str()), Some(code));
        assert!(!error.to_string().is_empty());
    }
    assert_eq!(ErrorCode::NotFound.message(), "No such endpoint.");
    assert_eq!(ErrorCode::NotFound.status(), 404);
    assert_eq!(ErrorCode::MethodNotAllowed.message(), "Method not allowed.");
    assert_eq!(ErrorCode::MethodNotAllowed.status(), 405);
    assert_eq!(ErrorCode::from_code("nope"), None);
}

#[test]
fn health_serializes_in_the_documented_shape() {
    let text = r#"{
        "version": 1, "status": "degraded",
        "routeData": { "status": "ok", "generation": "0123456789abcdef", "build": null },
        "maps": [ { "mapId": 9001, "status": "settings_mismatch", "generation": null, "adtsKnown": 120,
                    "adtsResident": 18, "residentBytes": 2621440, "residency": "all_resident" } ],
        "tileBudgetBytes": 402653184, "elevatorsStale": 0, "elevatorsUnbaked": 1, "terminalsUnusable": 2 }"#;
    let health: RouterHealthV1 = serde_json::from_str(text).expect("health");
    assert_eq!(health.maps[0].status, MapStatus::SettingsMismatch);
    assert_eq!(health.maps[0].residency, Residency::AllResident);
    let original: Value = serde_json::from_str(text).expect("json");
    assert!(json_eq_f64(
        &original,
        &serde_json::to_value(&health).expect("serialize")
    ));
}

#[test]
fn version_other_than_one_gives_e2_before_other_problems() {
    let mut body = json!({ "version": 2, "requestId": "abc", "stops": 5 });
    let error = error_of(&body);
    assert_eq!(error.status, 400);
    assert_eq!(error.body.error, "unsupported_version");
    assert_eq!(error.body.request_id.as_deref(), Some("abc"));
    assert!(error.body.details.is_empty());
    body["requestId"] = json!(7);
    assert_eq!(error_of(&body).body.request_id, None);
}

#[test]
fn non_object_bodies_give_one_type_problem_at_the_root() {
    for bytes in [&b"[1]"[..], b"7", b"null", b"not json", b""] {
        let error = parse_request(bytes).expect_err("rejected");
        assert_eq!(problems(&error), vec![(String::new(), "type".to_owned())]);
        assert_eq!(error.body.request_id, None);
    }
}

#[test]
fn every_problem_is_reported_at_once_with_dotted_paths() {
    let mut body = valid();
    body["stops"][1]["x"] = json!(30000);
    body["options"]["variants"] = json!(["fastest", "nope"]);
    body["profile"]["level"] = json!(0);
    body["profile"]["lockedTaxiNodeIds"] = json!([5, 0]);
    assert_eq!(
        problems(&error_of(&body)),
        vec![
            ("stops.1.x".to_owned(), "range".to_owned()),
            ("options.variants.1".to_owned(), "enum".to_owned()),
            ("profile.level".to_owned(), "range".to_owned()),
            ("profile.lockedTaxiNodeIds.1".to_owned(), "range".to_owned()),
        ]
    );
}

#[test]
fn required_problems() {
    for (path, problem) in [
        ("version", "required"),
        ("requestId", "required"),
        ("stops", "required"),
        ("profile", "required"),
    ] {
        let mut body = valid();
        body.as_object_mut().expect("object").remove(path);
        assert_single(&body, path, problem);
    }
    for key in [
        "faction",
        "level",
        "movementMode",
        "speedBonusPct",
        "lockedTaxiNodeIds",
        "hearthstone",
        "enemyHubWarnings",
    ] {
        let mut body = valid();
        body["profile"].as_object_mut().expect("object").remove(key);
        assert_single(&body, &format!("profile.{key}"), "required");
    }
    for key in ["enabled", "npcId", "bind"] {
        let mut body = valid();
        body["profile"]["hearthstone"]
            .as_object_mut()
            .expect("object")
            .remove(key);
        assert_single(&body, &format!("profile.hearthstone.{key}"), "required");
    }
}

#[test]
fn type_problems() {
    let cases: [(&str, Value); 14] = [
        ("version", json!("1")),
        ("requestId", json!(5)),
        ("stops", json!({})),
        ("stops.0", json!(5)),
        ("stops.0.mapId", json!(1.5)),
        ("stops.0.x", json!("a")),
        ("stops.1.z", json!("a")),
        ("options", json!([])),
        ("options.avoidSteep", json!("yes")),
        ("options.densifyYd", json!("4")),
        ("profile", json!(1)),
        ("profile.level", json!("12")),
        ("profile.hearthstone.bind.x", json!("a")),
        ("profile.enemyHubWarnings", json!(1)),
    ];
    for (path, replacement) in cases {
        let mut body = valid();
        *body
            .pointer_mut(&format!("/{}", path.replace('.', "/")))
            .expect("path") = replacement;
        let found = problems(&error_of(&body));
        assert_eq!(found, vec![(path.to_owned(), "type".to_owned())], "{path}");
    }
}

#[test]
fn float_version_one_is_a_type_problem_not_an_empty_path_error() {
    let mut body = valid();
    body["version"] = serde_json::from_str("1.0").expect("float");
    assert_single(&body, "version", "type");
}

#[test]
fn map_id_maximum_is_accepted() {
    let mut body = valid();
    body["stops"][0]["mapId"] = json!(2_147_483_647_u64);
    assert!(parse_request(body.to_string().as_bytes()).is_ok());
}

#[test]
fn non_printable_request_id_is_a_type_problem() {
    let mut body = valid();
    body["requestId"] = json!("ab\ncd");
    assert_single(&body, "requestId", "type");
}

#[test]
fn range_problems() {
    let cases: [(&str, Value); 8] = [
        ("stops.0.mapId", json!(-1)),
        ("stops.0.mapId", json!(2_147_483_648_u64)),
        ("stops.1.y", json!(-20000.5)),
        ("options.densifyYd", json!(1)),
        ("profile.speedBonusPct", json!(101)),
        ("profile.level", json!(256)),
        ("profile.hearthstone.npcId", json!(-3)),
        ("profile.hearthstone.bind.mapId", json!(-1)),
    ];
    for (path, replacement) in cases {
        let mut body = valid();
        *body
            .pointer_mut(&format!("/{}", path.replace('.', "/")))
            .expect("path") = replacement;
        assert_single(&body, path, "range");
    }
}

#[test]
fn length_problems() {
    let mut body = valid();
    body["stops"] = json!([{ "mapId": 1, "x": 0, "y": 0 }]);
    assert_single(&body, "stops", "length");
    let mut body = valid();
    body["options"]["variants"] = json!([]);
    assert_single(&body, "options.variants", "length");
    let mut body = valid();
    body["requestId"] = json!("");
    assert_single(&body, "requestId", "length");
}

#[test]
fn enum_problems() {
    for (path, replacement) in [
        ("options.variants.0", json!("slowest")),
        ("options.variants.0", json!(3)),
        ("profile.faction", json!("neutral")),
        ("profile.movementMode", json!("fly")),
    ] {
        let mut body = valid();
        *body
            .pointer_mut(&format!("/{}", path.replace('.', "/")))
            .expect("path") = replacement;
        assert_single(&body, path, "enum");
    }
}

#[test]
fn stop_count_boundaries() {
    for (count, ok) in [(1_usize, false), (2, true), (8, true), (9, false)] {
        let mut body = valid();
        body["stops"] = Value::Array(vec![
            json!({ "mapId": 1, "x": 0, "y": 0, "z": null });
            count
        ]);
        assert_eq!(
            parse_request(body.to_string().as_bytes()).is_ok(),
            ok,
            "{count} stops"
        );
    }
}

#[test]
fn coordinate_boundaries() {
    for (x, ok) in [(20000.0, true), (-20000.0, true), (20000.5, false)] {
        let mut body = valid();
        body["stops"][0]["x"] = json!(x);
        assert_eq!(
            parse_request(body.to_string().as_bytes()).is_ok(),
            ok,
            "x {x}"
        );
    }
}

#[test]
fn densify_boundaries() {
    for (step, ok) in [(0, true), (2, true), (50, true), (1, false), (51, false)] {
        let mut body = valid();
        body["options"]["densifyYd"] = json!(step);
        assert_eq!(
            parse_request(body.to_string().as_bytes()).is_ok(),
            ok,
            "densify {step}"
        );
    }
}

#[test]
fn request_id_boundaries() {
    for (id, ok) in [
        ("a".repeat(64), true),
        ("a".repeat(65), false),
        ("a b~".to_owned(), true),
        ("\u{e9}".to_owned(), false),
    ] {
        let mut body = valid();
        body["requestId"] = json!(id);
        assert_eq!(
            parse_request(body.to_string().as_bytes()).is_ok(),
            ok,
            "id {id:?}"
        );
    }
}

#[test]
fn level_boundaries() {
    for (level, ok) in [(0, false), (1, true), (255, true), (256, false)] {
        let mut body = valid();
        body["profile"]["level"] = json!(level);
        assert_eq!(
            parse_request(body.to_string().as_bytes()).is_ok(),
            ok,
            "level {level}"
        );
    }
}

#[test]
fn unknown_keys_are_ignored_and_absent_z_is_null() {
    let mut body = valid();
    body["extra"] = json!({ "deep": [1] });
    body["profileId"] = json!(3);
    body["overrides"] = json!({ "level": 99 });
    body["stops"][0]
        .as_object_mut()
        .expect("object")
        .remove("z");
    body["stops"][0]["bonus"] = json!(true);
    let request = parse_request(body.to_string().as_bytes()).expect("valid");
    assert_eq!(request.stops[0].z, None);
}

#[test]
fn leg_modes_serialize_to_the_eleven_strings() {
    let modes = [
        LegMode::Walk,
        LegMode::Swim,
        LegMode::Steep,
        LegMode::Flight,
        LegMode::Boat,
        LegMode::Zeppelin,
        LegMode::Tram,
        LegMode::Elevator,
        LegMode::Portal,
        LegMode::Crossing,
        LegMode::Hearthstone,
    ];
    let names = [
        "walk",
        "swim",
        "steep",
        "flight",
        "boat",
        "zeppelin",
        "tram",
        "elevator",
        "portal",
        "crossing",
        "hearthstone",
    ];
    assert_eq!(
        serde_json::to_value(modes).expect("serialize"),
        json!(names)
    );
}

#[test]
fn warning_codes_serialize_to_the_documented_list() {
    let codes = [
        WarningCode::HighLevelZone,
        WarningCode::EnemyHub,
        WarningCode::ZoneLevelUnknown,
        WarningCode::ApproximateLongRoute,
        WarningCode::TransportDataMissing,
        WarningCode::TilesMissing,
        WarningCode::SearchCapped,
        WarningCode::HearthstoneBindMissing,
        WarningCode::HearthstoneBindUnreachable,
    ];
    let names = [
        "high_level_zone",
        "enemy_hub",
        "zone_level_unknown",
        "approximate_long_route",
        "transport_data_missing",
        "tiles_missing",
        "search_capped",
        "hearthstone_bind_missing",
        "hearthstone_bind_unreachable",
    ];
    assert_eq!(
        serde_json::to_value(codes).expect("serialize"),
        json!(names)
    );
}

#[test]
fn unavailable_codes_and_variants_serialize_to_the_documented_lists() {
    let codes = [
        UnavailableCode::UnreachableByGround,
        UnavailableCode::NoDangerOnFastest,
        UnavailableCode::NoSaferRoute,
        UnavailableCode::NotRequested,
    ];
    assert_eq!(
        serde_json::to_value(codes).expect("serialize"),
        json!([
            "unreachable_by_ground",
            "no_danger_on_fastest",
            "no_safer_route",
            "not_requested"
        ])
    );
    assert_eq!(
        serde_json::to_value(VariantKind::ALL).expect("serialize"),
        json!(["fastest", "safer", "cheapest", "groundOnly"])
    );
    assert!(
        VariantKind::Fastest < VariantKind::Safer
            && VariantKind::Cheapest < VariantKind::GroundOnly
    );
}

/// Documented string of a leg mode; no wildcard arm, so a new variant fails to compile.
fn leg_mode_name(mode: LegMode) -> &'static str {
    match mode {
        LegMode::Walk => "walk",
        LegMode::Swim => "swim",
        LegMode::Steep => "steep",
        LegMode::Flight => "flight",
        LegMode::Boat => "boat",
        LegMode::Zeppelin => "zeppelin",
        LegMode::Tram => "tram",
        LegMode::Elevator => "elevator",
        LegMode::Portal => "portal",
        LegMode::Crossing => "crossing",
        LegMode::Hearthstone => "hearthstone",
    }
}

/// Documented string of a warning code; no wildcard arm.
fn warning_code_name(code: WarningCode) -> &'static str {
    match code {
        WarningCode::HighLevelZone => "high_level_zone",
        WarningCode::EnemyHub => "enemy_hub",
        WarningCode::ZoneLevelUnknown => "zone_level_unknown",
        WarningCode::ApproximateLongRoute => "approximate_long_route",
        WarningCode::TransportDataMissing => "transport_data_missing",
        WarningCode::TilesMissing => "tiles_missing",
        WarningCode::SearchCapped => "search_capped",
        WarningCode::HearthstoneBindMissing => "hearthstone_bind_missing",
        WarningCode::HearthstoneBindUnreachable => "hearthstone_bind_unreachable",
    }
}

/// Documented string of an unavailable code; no wildcard arm.
fn unavailable_code_name(code: UnavailableCode) -> &'static str {
    match code {
        UnavailableCode::UnreachableByGround => "unreachable_by_ground",
        UnavailableCode::NoDangerOnFastest => "no_danger_on_fastest",
        UnavailableCode::NoSaferRoute => "no_safer_route",
        UnavailableCode::NotRequested => "not_requested",
    }
}

/// Documented string of a variant kind; no wildcard arm.
fn variant_kind_name(kind: VariantKind) -> &'static str {
    match kind {
        VariantKind::Fastest => "fastest",
        VariantKind::Safer => "safer",
        VariantKind::Cheapest => "cheapest",
        VariantKind::GroundOnly => "groundOnly",
    }
}

/// Serializes `value` and returns the JSON string it becomes.
fn serialized_name<T: serde::Serialize>(value: &T) -> String {
    let json = serde_json::to_value(value).expect("serialize");
    json.as_str().expect("a string").to_owned()
}

#[test]
fn every_enum_variant_serializes_to_its_documented_string() {
    let leg_modes = [
        LegMode::Walk,
        LegMode::Swim,
        LegMode::Steep,
        LegMode::Flight,
        LegMode::Boat,
        LegMode::Zeppelin,
        LegMode::Tram,
        LegMode::Elevator,
        LegMode::Portal,
        LegMode::Crossing,
        LegMode::Hearthstone,
    ];
    for mode in leg_modes {
        assert_eq!(serialized_name(&mode), leg_mode_name(mode));
    }
    let warnings = [
        WarningCode::HighLevelZone,
        WarningCode::EnemyHub,
        WarningCode::ZoneLevelUnknown,
        WarningCode::ApproximateLongRoute,
        WarningCode::TransportDataMissing,
        WarningCode::TilesMissing,
        WarningCode::SearchCapped,
        WarningCode::HearthstoneBindMissing,
        WarningCode::HearthstoneBindUnreachable,
    ];
    for code in warnings {
        assert_eq!(serialized_name(&code), warning_code_name(code));
    }
    let unavailable = [
        UnavailableCode::UnreachableByGround,
        UnavailableCode::NoDangerOnFastest,
        UnavailableCode::NoSaferRoute,
        UnavailableCode::NotRequested,
    ];
    for code in unavailable {
        assert_eq!(serialized_name(&code), unavailable_code_name(code));
    }
    // ALL must list every variant: its length and mapped names match the documented four.
    let all_names: Vec<&str> = VariantKind::ALL
        .into_iter()
        .map(variant_kind_name)
        .collect();
    assert_eq!(all_names, ["fastest", "safer", "cheapest", "groundOnly"]);
    for kind in VariantKind::ALL {
        assert_eq!(serialized_name(&kind), variant_kind_name(kind));
    }
}

/// `SplitMix64` generator, seeded.
struct SplitMix(u64);

impl SplitMix {
    /// Next value.
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Index below `len`.
    #[allow(
        clippy::cast_possible_truncation,
        reason = "the value is reduced below len first"
    )]
    fn below(&mut self, len: usize) -> usize {
        (self.next() % len as u64) as usize
    }
}

#[test]
fn random_mutations_never_panic_and_always_fail_with_e1_or_e2() {
    let removable = [
        "version",
        "requestId",
        "stops",
        "stops/0/mapId",
        "stops/0/x",
        "stops/1/y",
        "profile",
        "profile/faction",
        "profile/level",
        "profile/movementMode",
        "profile/speedBonusPct",
        "profile/lockedTaxiNodeIds",
        "profile/hearthstone",
        "profile/hearthstone/enabled",
        "profile/hearthstone/npcId",
        "profile/hearthstone/bind",
        "profile/enemyHubWarnings",
    ];
    let wrong_type = [
        "version",
        "stops",
        "stops/0",
        "stops/0/mapId",
        "stops/0/x",
        "stops/1/y",
        "stops/1/z",
        "options/variants",
        "options/avoidSteep",
        "options/useHearthstone",
        "options/densifyYd",
        "profile",
        "profile/faction",
        "profile/level",
        "profile/movementMode",
        "profile/speedBonusPct",
        "profile/lockedTaxiNodeIds",
        "profile/hearthstone",
        "profile/hearthstone/enabled",
        "profile/hearthstone/npcId",
        "profile/hearthstone/bind",
        "profile/hearthstone/bind/mapId",
        "profile/hearthstone/bind/x",
        "profile/enemyHubWarnings",
    ];
    let out_of_range = [
        "stops/0/mapId",
        "stops/0/x",
        "stops/1/y",
        "options/densifyYd",
        "profile/level",
        "profile/speedBonusPct",
        "profile/lockedTaxiNodeIds/0",
        "profile/hearthstone/npcId",
        "profile/hearthstone/bind/mapId",
    ];
    let mut base = valid();
    base["profile"]["lockedTaxiNodeIds"] = json!([4]);
    let mut rng = SplitMix(0x5EED_1234);
    for round in 0..300 {
        let mut body = base.clone();
        match rng.below(3) {
            0 => {
                let path = removable[rng.below(removable.len())];
                let (parent, key) = path.rsplit_once('/').unwrap_or(("", path));
                let target = if parent.is_empty() {
                    Some(&mut body)
                } else {
                    body.pointer_mut(&format!("/{parent}"))
                };
                target
                    .and_then(Value::as_object_mut)
                    .expect("parent object")
                    .remove(key);
            }
            1 => {
                let path = wrong_type[rng.below(wrong_type.len())];
                *body.pointer_mut(&format!("/{path}")).expect("path") = json!({ "a": 1 });
            }
            _ => {
                let path = out_of_range[rng.below(out_of_range.len())];
                *body.pointer_mut(&format!("/{path}")).expect("path") = json!(-1_000_000_000);
            }
        }
        let error = parse_request(body.to_string().as_bytes())
            .expect_err(&format!("round {round} accepted {body}"));
        let is_e1_or_e2 = matches!(
            error.body.error.as_str(),
            "invalid_request" | "unsupported_version"
        );
        assert!(is_e1_or_e2, "round {round}");
    }
}

#[test]
fn u1_serialized_request_with_none_options_round_trips_through_parse_request() {
    let base: RouterRouteRequestV1 =
        serde_json::from_str(REQUEST_I1_FULL).expect("deserialize valid request");

    let mut without_options = base.clone();
    without_options.options = None;
    let bytes_none = serde_json::to_vec(&without_options).expect("serialize without options");
    let reparsed_none = parse_request(&bytes_none).expect("parse request without options");
    assert_eq!(reparsed_none.options, None);

    let mut default_options = base;
    default_options.options = Some(RouteOptions::default());
    let bytes_default =
        serde_json::to_vec(&default_options).expect("serialize with default options");
    let reparsed_default =
        parse_request(&bytes_default).expect("parse request with empty options object");
    assert_eq!(reparsed_default.options, Some(RouteOptions::default()));
}
