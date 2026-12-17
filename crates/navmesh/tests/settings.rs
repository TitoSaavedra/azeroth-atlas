//! Settings behavior through the public API.

use navmesh::{NavError, NavSettings, PRODUCT_AGENT, SettingsRule};

fn rules(settings: &NavSettings) -> Vec<SettingsRule> {
    match settings.validate() {
        Ok(()) => Vec::new(),
        Err(NavError::InvalidSettings(list)) => list,
        Err(other) => panic!("unexpected error {other}"),
    }
}

#[test]
fn product_settings_validate() {
    for k in [4u8, 8u8] {
        let s = NavSettings::product(k).unwrap();
        assert!(s.validate().is_ok());
        assert_eq!(s.subtiles_per_adt, k);
        assert_eq!((s.agent_radius_cells, s.agent_height_cells), PRODUCT_AGENT);
        assert!(s.indoor_bits);
    }
}

#[test]
fn product_rejects_other_k() {
    for k in [0u8, 5, 16] {
        assert!(matches!(
            NavSettings::product(k),
            Err(NavError::InvalidSettings(list)) if list == [SettingsRule::SubtilesPerAdt]
        ));
    }
}

#[test]
fn derived_values_follow_the_fields() {
    let s = NavSettings::product(4).unwrap();
    assert!((s.cell_size_yd() - 0.266_666_666).abs() < 1e-6);
    assert!((s.surface_bias_yd() - 0.2).abs() < f32::EPSILON);
}

#[test]
fn router_golden_coarse_settings_validate() {
    let mut s = NavSettings::product(4).unwrap();
    s.cells_per_adt = 400;
    s.cell_height_yd = 0.4;
    s.climb_cells = 9;
    s.agent_radius_cells = 1;
    s.agent_height_cells = 5;
    assert!(s.validate().is_ok());
}

#[test]
fn every_broken_rule_is_reported_together() {
    let mut s = NavSettings::product(4).unwrap();
    s.subtiles_per_adt = 5;
    s.cells_per_adt = 0;
    s.cell_height_yd = 0.0;
    s.steep_from_deg = 95.0;
    s.agent_height_cells = 0;
    s.climb_cells = 0;
    s.max_verts_per_poly = 2;
    s.max_simplification_error = f32::NAN;
    s.detail_sample_dist_cells = -1.0;
    s.surface_min_depth_yd = 2.0;
    s.agent_radius_cells = 1000;
    let got = rules(&s);
    for rule in [
        SettingsRule::SubtilesPerAdt,
        SettingsRule::CellsPerAdt,
        SettingsRule::CellHeight,
        SettingsRule::SlopeAngles,
        SettingsRule::AgentHeight,
        SettingsRule::Climb,
        SettingsRule::VertsPerPoly,
        SettingsRule::Simplification,
        SettingsRule::DetailSample,
        SettingsRule::LiquidDepths,
        SettingsRule::Border,
    ] {
        assert!(got.contains(&rule), "missing {rule:?}");
    }
}

#[test]
fn slope_band_needs_a_tall_enough_climb() {
    let mut s = NavSettings::product(4).unwrap();
    s.climb_cells = 3;
    assert_eq!(rules(&s), [SettingsRule::SlopeBand]);
    // Without a steep band the climb is free.
    s.steep_from_deg = s.max_slope_deg;
    assert!(rules(&s).is_empty());
}

#[test]
#[allow(
    clippy::cast_possible_truncation,
    reason = "a height of a few yards fits f32"
)]
fn slope_band_flips_at_the_needed_climb() {
    let mut s = NavSettings::product(4).unwrap();
    s.climb_cells = 4;
    let needed = 2.0 * s.cell_size_yd() * f64::from(s.max_slope_deg).to_radians().tan();
    let exact = needed / 4.0;
    s.cell_height_yd = (exact * (1.0 + 1e-4)) as f32;
    assert!(rules(&s).is_empty());
    s.cell_height_yd = (exact * (1.0 - 1e-4)) as f32;
    assert_eq!(rules(&s), [SettingsRule::SlopeBand]);
}

#[test]
fn cells_must_divide_by_k() {
    let mut s = NavSettings::product(8).unwrap();
    s.cells_per_adt = 2001;
    assert_eq!(rules(&s), [SettingsRule::CellsPerAdt]);
}

#[test]
fn boundaries_of_single_rules() {
    let base = NavSettings::product(4).unwrap();
    let mut s = base;
    s.agent_height_cells = 8191;
    assert_eq!(rules(&s), [SettingsRule::AgentHeight]);
    s.agent_height_cells = 8190;
    assert!(rules(&s).is_empty());
    s = base;
    s.max_verts_per_poly = 7;
    assert_eq!(rules(&s), [SettingsRule::VertsPerPoly]);
    s.max_verts_per_poly = 3;
    assert!(rules(&s).is_empty());
    s = base;
    s.max_slope_deg = 90.0;
    assert!(rules(&s).contains(&SettingsRule::SlopeAngles));
    s = base;
    s.deep_from_depth_yd = s.surface_min_depth_yd;
    assert_eq!(rules(&s), [SettingsRule::LiquidDepths]);
    s = base;
    s.agent_radius_cells = 247;
    assert_eq!(rules(&s), [SettingsRule::Border]);
    s.agent_radius_cells = 246;
    assert!(rules(&s).is_empty());
}

#[test]
fn settings_hash_changes_with_every_field() {
    let base = NavSettings::product(4).unwrap();
    let h = base.settings_hash();
    assert_eq!(h, NavSettings::product(4).unwrap().settings_hash());
    let variants: Vec<NavSettings> = vec![
        NavSettings {
            cells_per_adt: 2004,
            ..base
        },
        NavSettings {
            subtiles_per_adt: 8,
            ..base
        },
        NavSettings {
            cell_height_yd: 0.25,
            ..base
        },
        NavSettings {
            agent_radius_cells: 2,
            ..base
        },
        NavSettings {
            agent_height_cells: 11,
            ..base
        },
        NavSettings {
            climb_cells: 5,
            ..base
        },
        NavSettings {
            max_slope_deg: 51.0,
            ..base
        },
        NavSettings {
            steep_from_deg: 45.0,
            ..base
        },
        NavSettings {
            max_edge_len_cells: 49,
            ..base
        },
        NavSettings {
            max_simplification_error: 1.4,
            ..base
        },
        NavSettings {
            min_region_area_cells: 65,
            ..base
        },
        NavSettings {
            merge_region_area_cells: 401,
            ..base
        },
        NavSettings {
            max_verts_per_poly: 5,
            ..base
        },
        NavSettings {
            detail_sample_dist_cells: 7.0,
            ..base
        },
        NavSettings {
            detail_sample_max_error_yd: 0.3,
            ..base
        },
        NavSettings {
            surface_min_depth_yd: 0.7,
            ..base
        },
        NavSettings {
            deep_from_depth_yd: 1.6,
            ..base
        },
        NavSettings {
            indoor_bits: false,
            ..base
        },
    ];
    for v in variants {
        assert_ne!(v.settings_hash(), h, "{v:?}");
    }
}

#[test]
fn canonical_bytes_start_with_the_tag() {
    let bytes = NavSettings::product(4).unwrap().canonical_bytes();
    assert!(bytes.starts_with(b"wnav-settings-v1"));
    assert!(bytes.windows(7).any(|w| w == b"Fatigue"));
    assert_eq!(bytes.last(), Some(&8));
}

#[test]
fn product_with_hash_finds_both_k_and_rejects_unknown() {
    for k in [4u8, 8u8] {
        let s = NavSettings::product(k).unwrap();
        assert_eq!(NavSettings::product_with_hash(s.settings_hash()), Some(s));
    }
    assert_eq!(NavSettings::product_with_hash(0), None);
}

#[test]
fn canonical_bytes_match_the_golden_layout() {
    let mut expected: Vec<u8> = Vec::new();
    expected.extend_from_slice(b"wnav-settings-v1");
    expected.extend_from_slice(&2000u16.to_le_bytes());
    expected.push(4);
    expected.extend_from_slice(&0.2f32.to_bits().to_le_bytes());
    expected.extend_from_slice(&1u16.to_le_bytes());
    expected.extend_from_slice(&10u16.to_le_bytes());
    expected.extend_from_slice(&4u16.to_le_bytes());
    expected.extend_from_slice(&50.0f32.to_bits().to_le_bytes());
    expected.extend_from_slice(&46.0f32.to_bits().to_le_bytes());
    expected.extend_from_slice(&48u16.to_le_bytes());
    expected.extend_from_slice(&1.3f32.to_bits().to_le_bytes());
    expected.extend_from_slice(&64u32.to_le_bytes());
    expected.extend_from_slice(&400u32.to_le_bytes());
    expected.push(6);
    expected.extend_from_slice(&6.0f32.to_bits().to_le_bytes());
    expected.extend_from_slice(&0.2f32.to_bits().to_le_bytes());
    expected.extend_from_slice(&0.6f32.to_bits().to_le_bytes());
    expected.extend_from_slice(&1.5f32.to_bits().to_le_bytes());
    expected.push(1);
    expected.extend_from_slice(&0x0002_0006u32.to_le_bytes());
    let rows: [(u8, &str, u16, &str); 8] = [
        (1, "Fatigue", 0x0003, "liquid-surface-fatigue;paint-fatigue"),
        (
            2,
            "DeepWater",
            0x0005,
            "liquid-surface-deep;paint-deep-floor",
        ),
        (
            3,
            "ShallowWater",
            0x0009,
            "liquid-surface-shallow;paint-shallow-floor",
        ),
        (4, "Hazard", 0x0011, "paint-hazard"),
        (5, "Impassable", 0x0021, "paint-impassable"),
        (6, "Elevator", 0x0041, "offmesh-elevator"),
        (7, "Steep", 0x0081, "solid-slope-46-50"),
        (8, "Ground", 0x0101, "solid-slope-0-46"),
    ];
    for (id, name, flag, producer) in rows {
        expected.push(id);
        expected.extend_from_slice(name.as_bytes());
        expected.extend_from_slice(&flag.to_le_bytes());
        expected.extend_from_slice(producer.as_bytes());
    }
    expected.extend_from_slice(&[3, 2, 5, 1, 4]);
    expected.extend_from_slice(&[1, 2, 3, 7, 8]);

    let settings = NavSettings::product(4).unwrap();
    assert_eq!(settings.canonical_bytes(), expected);
    assert_eq!(settings.settings_hash(), navmesh::fnv1a64(&expected));
}
