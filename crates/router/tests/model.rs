//! Tests of the resolved profile and options.

use routedata::danger::Faction;
use routedata::settings::MovementMode;
use router::api::{RouterRouteRequestV1, parse_request};
use router::model::{ResolvedOptions, ResolvedProfile, VariantKind};
use serde_json::{Value, json};

/// A valid request body that the caller may change before parsing.
fn base() -> Value {
    json!({
        "version": 1,
        "requestId": "req-1",
        "stops": [
            { "mapId": 1, "x": 0, "y": 0, "z": null },
            { "mapId": 1, "x": 10, "y": 10 }
        ],
        "profile": {
            "faction": "alliance",
            "level": 20,
            "movementMode": "mount100",
            "speedBonusPct": 10,
            "lockedTaxiNodeIds": [7, 3, 7],
            "hearthstone": { "enabled": true, "npcId": 99, "bind": { "mapId": 2, "x": 1.5, "y": -2.5 } },
            "enemyHubWarnings": true
        }
    })
}

/// Parses a JSON value as a request.
fn parse(value: &Value) -> RouterRouteRequestV1 {
    parse_request(value.to_string().as_bytes()).expect("valid request")
}

#[test]
fn options_default_when_absent() {
    let options = ResolvedOptions::from_request(&parse(&base()));
    assert_eq!(options.variants, VariantKind::ALL.to_vec());
    assert!(!options.avoid_steep);
    assert!(options.use_hearthstone);
    assert!((options.densify_yd - 4.0).abs() < f64::EPSILON);
}

#[test]
fn duplicate_variants_collapse_in_variant_order() {
    let mut body = base();
    body["options"] = json!({ "variants": ["groundOnly", "fastest", "groundOnly", "fastest"], "avoidSteep": true, "densifyYd": 0 });
    let options = ResolvedOptions::from_request(&parse(&body));
    assert_eq!(
        options.variants,
        vec![VariantKind::Fastest, VariantKind::GroundOnly]
    );
    assert!(options.avoid_steep);
    assert!(options.densify_yd.abs() < f64::EPSILON);
}

#[test]
fn profile_resolves_every_field() {
    let profile = ResolvedProfile::from_request(&parse(&base()));
    assert_eq!(profile.faction, Faction::Alliance);
    assert_eq!(profile.level, 20);
    assert_eq!(profile.movement_mode, MovementMode::Mount100);
    assert_eq!(profile.speed_bonus_pct, 10);
    assert_eq!(
        profile
            .locked_taxi_node_ids
            .iter()
            .copied()
            .collect::<Vec<_>>(),
        vec![3, 7]
    );
    assert!(profile.enemy_hub_warnings);
    let hearth = profile.hearthstone.expect("hearthstone");
    assert_eq!(hearth.npc_id, Some(99));
    assert_eq!(hearth.bind, Some((2, 1.5, -2.5)));
}

#[test]
fn hearthstone_is_none_when_disabled() {
    let mut body = base();
    body["profile"]["hearthstone"]["enabled"] = json!(false);
    assert!(
        ResolvedProfile::from_request(&parse(&body))
            .hearthstone
            .is_none()
    );
}

#[test]
fn hearthstone_is_none_when_option_is_false() {
    let mut body = base();
    body["options"] = json!({ "useHearthstone": false });
    let request = parse(&body);
    assert!(
        ResolvedProfile::from_request(&request)
            .hearthstone
            .is_none()
    );
    assert!(!ResolvedOptions::from_request(&request).use_hearthstone);
}

#[test]
fn null_npc_id_keeps_a_hearthstone_without_npc_or_bind() {
    let mut body = base();
    body["profile"]["hearthstone"] = json!({ "enabled": true, "npcId": null, "bind": null });
    let hearth = ResolvedProfile::from_request(&parse(&body))
        .hearthstone
        .expect("hearthstone");
    assert_eq!(hearth.npc_id, None);
    assert_eq!(hearth.bind, None);
}

#[test]
fn walk_and_horde_resolve() {
    let mut body = base();
    body["profile"]["faction"] = json!("horde");
    body["profile"]["movementMode"] = json!("walk");
    let profile = ResolvedProfile::from_request(&parse(&body));
    assert_eq!(profile.faction, Faction::Horde);
    assert_eq!(profile.movement_mode, MovementMode::Walk);
    let mut body = base();
    body["profile"]["movementMode"] = json!("mount60");
    assert_eq!(
        ResolvedProfile::from_request(&parse(&body)).movement_mode,
        MovementMode::Mount60
    );
}
