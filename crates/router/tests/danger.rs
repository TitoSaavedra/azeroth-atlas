//! Unit tests for `router::danger` (U11): finding-to-warning mapping, transport endpoint-only
//! checks (L42), known-danger-only exposure, mask cache keying and LRU eviction, and region rules.

mod support;

use std::sync::Arc;

use navmesh::{RegionCost, RegionRule, WorldPoint};
use routedata::curated::HubFaction as CuratedHubFaction;
use routedata::danger::Faction;
use routedata::data::RouteData;
use routedata::grid::{AreaGrid, CHUNK_YD};
use router::api::{HubFaction, Leg, LegGeometry, PolylinePiece, WarningCode};
use router::danger::{
    DANGER_MASK_CACHE_ENTRIES, DangerRegion, MaskCache, MaskExposure, MaskRegions,
    SAFER_PENALTY_FACTOR, danger_key, danger_profile, evaluate_leg_danger, polyline_danger_s,
};
use router::model::{LegMode, MapPoint, ResolvedProfile};
use router::search::{Exposure, SaferRegions};
use support::{RouteDataBuilder, default_profile, simple_walk_edge};

const MAP_ID: u32 = 9001;
const AREA_SAFE: u32 = 100;
const AREA_HIGH_LEVEL: u32 = 101;
const AREA_ENEMY_HUB: u32 = 102;
const AREA_UNKNOWN_LEVEL: u32 = 103;

/// Center `(x, y)` of cell `(col, row)` inside ADT `(32, 32)`.
fn cell_center(col: u32, row: u32) -> (f64, f64) {
    let x = -(f64::from(row) + 0.5) * CHUNK_YD;
    let y = -(f64::from(col) + 0.5) * CHUNK_YD;
    (x, y)
}

/// Builds a 1-ADT synthetic `RouteData` on `MAP_ID`:
/// - row 0..=3: safe area (`min_level` = 1)
/// - row 4..=7: high-level area (`min_level` = 40, estimated = true)
/// - row 8..=11: enemy Horde hub (`min_level` = 10, `hub_faction` = Horde)
/// - row 12..=15: unknown-level area (`min_level` = None)
fn synthetic_danger_data() -> RouteData {
    let mut cells = [AREA_SAFE; 256];
    for row in 0..16_usize {
        let area = match row {
            0..=3 => AREA_SAFE,
            4..=7 => AREA_HIGH_LEVEL,
            8..=11 => AREA_ENEMY_HUB,
            _ => AREA_UNKNOWN_LEVEL,
        };
        for col in 0..16_usize {
            cells[row * 16 + col] = area;
        }
    }
    let mut grid = AreaGrid::new(MAP_ID, 32, 32, 32, 32).expect("valid grid");
    grid.set_adt(32, 32, &cells).expect("valid adt");

    RouteDataBuilder::new()
        .area(
            AREA_SAFE,
            MAP_ID,
            "Example Meadow",
            Some(1),
            false,
            None,
            false,
        )
        .area(
            AREA_HIGH_LEVEL,
            MAP_ID,
            "Example Dread Peak",
            Some(40),
            true,
            None,
            false,
        )
        .area(
            AREA_ENEMY_HUB,
            MAP_ID,
            "Example Outpost",
            Some(10),
            false,
            Some(CuratedHubFaction::Horde),
            false,
        )
        .area(
            AREA_UNKNOWN_LEVEL,
            MAP_ID,
            "Example Uncharted",
            None,
            false,
            None,
            false,
        )
        .custom_grid(grid)
        .build()
}

fn alliance_low_profile() -> ResolvedProfile {
    let mut profile = default_profile();
    profile.faction = Faction::Alliance;
    profile.level = 12;
    profile.enemy_hub_warnings = true;
    profile
}

fn make_leg(mode: LegMode, pts: &[(f64, f64, f64)], duration_sec: f64) -> Leg {
    let mut coords = Vec::with_capacity(pts.len() * 3);
    for &(x, y, z) in pts {
        coords.push(x);
        coords.push(y);
        coords.push(z);
    }
    let first = pts[0];
    let last = pts[pts.len() - 1];
    Leg {
        mode,
        segment: 0,
        from: MapPoint {
            map_id: MAP_ID,
            x: first.0,
            y: first.1,
            z: first.2,
        },
        to: MapPoint {
            map_id: MAP_ID,
            x: last.0,
            y: last.1,
            z: last.2,
        },
        geometry: LegGeometry::Path,
        polyline3d: vec![PolylinePiece {
            map_id: MAP_ID,
            coords,
        }],
        duration_sec,
        distance_yd: 100.0,
        fare_copper: 0,
        is_estimated: false,
        transport: None,
        warnings: Vec::new(),
    }
}

#[test]
fn u11_findings_map_to_three_warning_codes_with_fields_and_index_ranges() {
    let data = synthetic_danger_data();
    let masks = MaskCache::new();
    let profile = alliance_low_profile();
    let dp = danger_profile(&profile);

    let p0 = cell_center(2, 1); // safe (idx 0)
    let p1 = cell_center(2, 5); // high-level (idx 1)
    let p2 = cell_center(2, 6); // high-level (idx 2)
    let p3 = cell_center(2, 9); // enemy hub (idx 3)
    let p4 = cell_center(2, 13); // unknown level (idx 4)

    let leg = make_leg(
        LegMode::Walk,
        &[
            (p0.0, p0.1, 0.0),
            (p1.0, p1.1, 0.0),
            (p2.0, p2.1, 0.0),
            (p3.0, p3.1, 0.0),
            (p4.0, p4.1, 0.0),
        ],
        60.0,
    );

    let (warnings, danger_s, danger_stops) = evaluate_leg_danger(&data, &masks, &dp, &leg);
    assert_eq!(danger_stops, 0);
    assert!(danger_s > 0.0);
    assert_eq!(warnings.len(), 3);

    assert_eq!(warnings[0].code, WarningCode::HighLevelZone);
    assert_eq!(warnings[0].from_index, Some(1));
    assert_eq!(warnings[0].to_index, Some(2));
    assert_eq!(warnings[0].area_id, Some(AREA_HIGH_LEVEL));
    assert_eq!(warnings[0].area_name.as_deref(), Some("Example Dread Peak"));
    assert_eq!(warnings[0].zone_min_level, Some(40));
    assert_eq!(warnings[0].player_level, Some(12));
    assert_eq!(warnings[0].level_is_estimated, Some(true));
    assert_eq!(warnings[0].hub_faction, None);

    assert_eq!(warnings[1].code, WarningCode::EnemyHub);
    assert_eq!(warnings[1].from_index, Some(3));
    assert_eq!(warnings[1].to_index, Some(3));
    assert_eq!(warnings[1].area_id, Some(AREA_ENEMY_HUB));
    assert_eq!(warnings[1].area_name.as_deref(), Some("Example Outpost"));
    assert_eq!(warnings[1].hub_faction, Some(HubFaction::Horde));
    assert_eq!(warnings[1].zone_min_level, None);

    assert_eq!(warnings[2].code, WarningCode::ZoneLevelUnknown);
    assert_eq!(warnings[2].from_index, Some(4));
    assert_eq!(warnings[2].to_index, Some(4));
    assert_eq!(warnings[2].area_id, Some(AREA_UNKNOWN_LEVEL));
    assert_eq!(warnings[2].area_name.as_deref(), Some("Example Uncharted"));
}

#[test]
fn u11_transport_legs_checked_at_endpoints_only() {
    let data = synthetic_danger_data();
    let masks = MaskCache::new();
    let profile = alliance_low_profile();
    let dp = danger_profile(&profile);

    let safe_a = cell_center(2, 1);
    let danger_mid = cell_center(2, 5);
    let safe_b = cell_center(4, 2);

    // Flight passes over high-level danger_mid, but both endpoints are safe -> no warning, 0 danger_stops.
    let flight_safe_ends = make_leg(
        LegMode::Flight,
        &[
            (safe_a.0, safe_a.1, 100.0),
            (danger_mid.0, danger_mid.1, 100.0),
            (safe_b.0, safe_b.1, 100.0),
        ],
        45.0,
    );
    let (warnings, danger_s, danger_stops) =
        evaluate_leg_danger(&data, &masks, &dp, &flight_safe_ends);
    assert!(warnings.is_empty());
    assert!((danger_s - 0.0).abs() < f64::EPSILON);
    assert_eq!(danger_stops, 0);

    // Boat starts in safe cell and arrives in enemy hub -> 1 warning (from/to_index None), 1 danger_stop.
    let hub_end = cell_center(2, 9);
    let boat_danger_end = make_leg(
        LegMode::Boat,
        &[(safe_a.0, safe_a.1, 0.0), (hub_end.0, hub_end.1, 0.0)],
        30.0,
    );
    let (warnings, danger_s, danger_stops) =
        evaluate_leg_danger(&data, &masks, &dp, &boat_danger_end);
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0].code, WarningCode::EnemyHub);
    assert_eq!(warnings[0].from_index, None);
    assert_eq!(warnings[0].to_index, None);
    assert!((danger_s - 0.0).abs() < f64::EPSILON);
    assert_eq!(danger_stops, 1);

    // Hearthstone starts in high-level zone and arrives in safe cell -> arrival only checked -> 0 warnings, 0 stops.
    let hearth_safe_arrival = make_leg(
        LegMode::Hearthstone,
        &[(danger_mid.0, danger_mid.1, 0.0), (safe_a.0, safe_a.1, 0.0)],
        10.0,
    );
    let (warnings, _, danger_stops) = evaluate_leg_danger(&data, &masks, &dp, &hearth_safe_arrival);
    assert!(warnings.is_empty());
    assert_eq!(danger_stops, 0);

    // Hearthstone arriving in enemy hub -> 1 warning, 1 danger_stop.
    let hearth_danger_arrival = make_leg(
        LegMode::Hearthstone,
        &[(safe_a.0, safe_a.1, 0.0), (hub_end.0, hub_end.1, 0.0)],
        10.0,
    );
    let (warnings, _, danger_stops) =
        evaluate_leg_danger(&data, &masks, &dp, &hearth_danger_arrival);
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0].code, WarningCode::EnemyHub);
    assert_eq!(danger_stops, 1);
}

#[test]
fn u11_exposure_counts_known_danger_only_and_ignores_unknown_zones() {
    let data = synthetic_danger_data();
    let masks = MaskCache::new();
    let profile = alliance_low_profile();
    let dp = danger_profile(&profile);

    // Walk strictly inside unknown-level area -> zone_level_unknown warning, 0 danger_sec.
    let u0 = cell_center(2, 13);
    let u1 = cell_center(2, 14);
    let unknown_leg = make_leg(LegMode::Walk, &[(u0.0, u0.1, 0.0), (u1.0, u1.1, 0.0)], 25.0);
    let (warnings, danger_s, danger_stops) = evaluate_leg_danger(&data, &masks, &dp, &unknown_leg);
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0].code, WarningCode::ZoneLevelUnknown);
    assert!((danger_s - 0.0).abs() < f64::EPSILON);
    assert_eq!(danger_stops, 0);

    // Walk strictly inside high-level area -> full duration counted in danger_sec.
    let d0 = cell_center(2, 5);
    let d1 = cell_center(2, 6);
    let danger_leg = make_leg(LegMode::Walk, &[(d0.0, d0.1, 0.0), (d1.0, d1.1, 0.0)], 20.0);
    let (_, danger_s, _) = evaluate_leg_danger(&data, &masks, &dp, &danger_leg);
    assert!((danger_s - 20.0).abs() < 1e-6);

    // Map with no grid -> zone_level_unknown with area_id None, 0 danger_sec.
    let no_grid_data = RouteDataBuilder::new().build();
    let no_grid_masks = MaskCache::new();
    let (warnings, danger_s, danger_stops) =
        evaluate_leg_danger(&no_grid_data, &no_grid_masks, &dp, &danger_leg);
    assert_eq!(warnings.len(), 1);
    assert_eq!(warnings[0].code, WarningCode::ZoneLevelUnknown);
    assert_eq!(warnings[0].area_id, None);
    assert_eq!(warnings[0].from_index, None);
    assert_eq!(warnings[0].to_index, None);
    assert!((danger_s - 0.0).abs() < f64::EPSILON);
    assert_eq!(danger_stops, 0);

    // polyline_danger_s with zero duration returns 0.0.
    let mask = masks.mask(&data, MAP_ID, &dp).expect("mask present");
    assert!(
        (polyline_danger_s(&mask, &[[d0.0, d0.1, 0.0], [d1.0, d1.1, 0.0]], 0.0)).abs()
            < f64::EPSILON
    );
}

#[test]
fn u11_mask_cache_keys_by_profile_and_evicts_lru() {
    let data = synthetic_danger_data();
    let cache = MaskCache::new();
    assert!(cache.is_empty());

    let p_low = alliance_low_profile();
    let mut p_high = alliance_low_profile();
    p_high.level = 60;

    let dp_low = danger_profile(&p_low);
    let dp_high = danger_profile(&p_high);
    assert_ne!(danger_key(&p_low), danger_key(&p_high));

    let m_low_1 = cache.mask(&data, MAP_ID, &dp_low).expect("mask for low");
    let m_low_2 = cache
        .mask(&data, MAP_ID, &dp_low)
        .expect("cached mask for low");
    assert!(Arc::ptr_eq(&m_low_1, &m_low_2));

    let m_high = cache.mask(&data, MAP_ID, &dp_high).expect("mask for high");
    assert!(!Arc::ptr_eq(&m_low_1, &m_high));

    let high_pt = cell_center(2, 5);
    assert!(m_low_1.is_dangerous_at(high_pt.0, high_pt.1));
    assert!(!m_high.is_dangerous_at(high_pt.0, high_pt.1));
    assert_eq!(cache.len(), 2);

    // Bounded capacity (DANGER_MASK_CACHE_ENTRIES = 32): verify true LRU eviction order.
    assert_eq!(DANGER_MASK_CACHE_ENTRIES, 32);
    let lru_cache = MaskCache::new();
    let mut first_masks = Vec::new();
    for lvl in 1..=32_u8 {
        let mut p = alliance_low_profile();
        p.level = lvl;
        let m = lru_cache
            .mask(&data, MAP_ID, &danger_profile(&p))
            .expect("mask");
        first_masks.push(m);
    }
    assert_eq!(lru_cache.len(), DANGER_MASK_CACHE_ENTRIES);

    // Touch level 1 so it becomes MRU and level 2 becomes LRU.
    let mut p_lvl1 = alliance_low_profile();
    p_lvl1.level = 1;
    let m1_touched = lru_cache
        .mask(&data, MAP_ID, &danger_profile(&p_lvl1))
        .expect("touched lvl 1");
    assert!(Arc::ptr_eq(&first_masks[0], &m1_touched));

    // Insert level 33 -> evicts LRU (level 2), keeping level 1 cached.
    let mut p_lvl33 = alliance_low_profile();
    p_lvl33.level = 33;
    let _ = lru_cache
        .mask(&data, MAP_ID, &danger_profile(&p_lvl33))
        .expect("lvl 33");
    assert_eq!(lru_cache.len(), DANGER_MASK_CACHE_ENTRIES);

    let m1_after = lru_cache
        .mask(&data, MAP_ID, &danger_profile(&p_lvl1))
        .expect("lvl 1 still cached");
    assert!(
        Arc::ptr_eq(&first_masks[0], &m1_after),
        "level 1 was promoted by touch and must stay cached"
    );

    let mut p_lvl2 = alliance_low_profile();
    p_lvl2.level = 2;
    let m2_after = lru_cache
        .mask(&data, MAP_ID, &danger_profile(&p_lvl2))
        .expect("lvl 2 recomputed");
    assert!(
        !Arc::ptr_eq(&first_masks[1], &m2_after),
        "level 2 was least recently used and must have been evicted"
    );
}

#[test]
fn u11_danger_region_mask_regions_and_mask_exposure() {
    let data = synthetic_danger_data();
    let cache = MaskCache::new();
    let profile = alliance_low_profile();
    let dp = danger_profile(&profile);

    let mask = cache.mask(&data, MAP_ID, &dp).expect("mask");
    let blocked = DangerRegion::blocked(Arc::clone(&mask));
    let penalty = DangerRegion::penalty(mask);

    let safe = cell_center(2, 1);
    let danger = cell_center(2, 5);

    #[allow(
        clippy::cast_possible_truncation,
        reason = "synthetic coordinates fit in f32"
    )]
    let safe_pt = WorldPoint {
        x: safe.0 as f32,
        y: safe.1 as f32,
        z: 0.0,
    };
    #[allow(
        clippy::cast_possible_truncation,
        reason = "synthetic coordinates fit in f32"
    )]
    let danger_pt = WorldPoint {
        x: danger.0 as f32,
        y: danger.1 as f32,
        z: 0.0,
    };

    assert_eq!(blocked.rule(safe_pt), RegionCost::Free);
    assert_eq!(blocked.rule(danger_pt), RegionCost::Blocked);
    assert_eq!(penalty.rule(safe_pt), RegionCost::Free);
    match penalty.rule(danger_pt) {
        RegionCost::Penalty(factor) => {
            assert!((factor.get() - SAFER_PENALTY_FACTOR).abs() < f32::EPSILON);
        }
        other => panic!("expected Penalty(20.0), got {other:?}"),
    }

    let regions = MaskRegions::new(&data, &cache, &profile, [MAP_ID, 9999]);
    assert_eq!(regions.key(), danger_key(&profile));
    assert!(regions.blocked(MAP_ID).is_some());
    assert!(regions.penalty(MAP_ID).is_some());
    assert!(regions.blocked(9999).is_none());
    assert!(regions.penalty(9999).is_none());

    let exposure = MaskExposure::new(&data, &cache, &profile);
    assert_eq!(exposure.point_danger(MAP_ID, [safe.0, safe.1, 0.0]), 0);
    assert_eq!(exposure.point_danger(MAP_ID, [danger.0, danger.1, 0.0]), 1);
    assert_eq!(exposure.point_danger(9999, [danger.0, danger.1, 0.0]), 0);

    let d0 = cell_center(2, 5);
    let d1 = cell_center(2, 6);
    #[allow(
        clippy::cast_possible_truncation,
        reason = "synthetic coordinates fit in f32"
    )]
    let edge = simple_walk_edge(
        WorldPoint {
            x: d0.0 as f32,
            y: d0.1 as f32,
            z: 0.0,
        },
        WorldPoint {
            x: d1.0 as f32,
            y: d1.1 as f32,
            z: 0.0,
        },
        15.0,
    );
    let walk_danger = exposure.walk_danger_s(MAP_ID, &edge);
    assert!((walk_danger - 15.0).abs() < 1e-6);
}
