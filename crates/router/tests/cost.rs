//! U3 tests: cost model area table, exclusions, corner walk durations, remounts, links and keys.

mod support;

use navmesh::{SurfaceArea, WorldPoint};
use routedata::settings::{MovementMode, STEEP_FACTOR, SWIM_SPEED_YD_S, ground_speed};
use router::cost::{
    CostError, CostModel, DangerKey, INCLUDE_IMPASSABLE, RegionKey, UsableLink, excluded_areas,
};
use router::oracle::Corner;

use support::{default_constants, default_options, default_profile};

#[test]
fn u3_area_table_matches_rule_for_every_mode_bonus_and_avoid_steep() {
    let modes = [
        MovementMode::Walk,
        MovementMode::Mount60,
        MovementMode::Mount100,
    ];
    let bonuses = [0_u8, 50, 100];
    let avoid_steep_values = [false, true];
    let constants = default_constants();

    for mode in modes {
        for bonus in bonuses {
            let expected_g = ground_speed(mode, bonus).expect("valid bonus");
            #[allow(
                clippy::cast_possible_truncation,
                reason = "expected area factor fits in f32"
            )]
            let expected_swim_factor = (expected_g / SWIM_SPEED_YD_S).max(1.0) as f32;
            #[allow(clippy::cast_possible_truncation, reason = "STEEP_FACTOR fits in f32")]
            let expected_steep = STEEP_FACTOR as f32;

            for avoid_steep in avoid_steep_values {
                let mut profile = default_profile();
                profile.movement_mode = mode;
                profile.speed_bonus_pct = bonus;
                let mut options = default_options();
                options.avoid_steep = avoid_steep;

                let cost_model =
                    CostModel::new(&profile, &options, &constants, &[]).expect("valid cost model");
                let costs = cost_model.area_cost();
                let excluded = cost_model.excluded();

                for cost in costs {
                    assert!(
                        cost >= 1.0,
                        "every area_cost must be >= 1.0, got {cost} for {mode:?} +{bonus}%"
                    );
                }
                assert!((costs[0] - 1.0).abs() < f32::EPSILON);
                assert!((costs[1] - expected_swim_factor).abs() < 1e-5);
                assert!((costs[2] - expected_swim_factor).abs() < 1e-5);
                assert!((costs[3] - 1.0).abs() < f32::EPSILON);
                assert!((costs[4] - 1.0).abs() < f32::EPSILON);
                assert!((costs[5] - 1.0).abs() < f32::EPSILON);
                assert!((costs[6] - 1.0).abs() < f32::EPSILON);
                assert!((costs[7] - expected_steep).abs() < f32::EPSILON);
                assert!((costs[8] - 1.0).abs() < f32::EPSILON);

                assert!(excluded.contains(SurfaceArea::Fatigue));
                assert!(!excluded.contains(SurfaceArea::DeepWater));
                assert!(!excluded.contains(SurfaceArea::ShallowWater));
                assert!(excluded.contains(SurfaceArea::Hazard));
                assert_eq!(
                    excluded.contains(SurfaceArea::Impassable),
                    !INCLUDE_IMPASSABLE
                );
                assert!(!excluded.contains(SurfaceArea::Elevator));
                assert_eq!(excluded.contains(SurfaceArea::Steep), avoid_steep);
                assert!(!excluded.contains(SurfaceArea::Ground));
            }
        }
    }
}

#[test]
fn u3_excluded_areas_flips_impassable_and_steep_and_never_drops_hazard_or_fatigue() {
    let default_set = excluded_areas(false, false);
    assert!(default_set.contains(SurfaceArea::Hazard));
    assert!(default_set.contains(SurfaceArea::Fatigue));
    assert!(default_set.contains(SurfaceArea::Impassable));
    assert!(!default_set.contains(SurfaceArea::Steep));

    let include_impassable = excluded_areas(false, true);
    assert!(include_impassable.contains(SurfaceArea::Hazard));
    assert!(include_impassable.contains(SurfaceArea::Fatigue));
    assert!(!include_impassable.contains(SurfaceArea::Impassable));
    assert!(!include_impassable.contains(SurfaceArea::Steep));

    let avoid_steep = excluded_areas(true, true);
    assert!(avoid_steep.contains(SurfaceArea::Steep));
    assert!(!avoid_steep.contains(SurfaceArea::Impassable));
    assert!(avoid_steep.contains(SurfaceArea::Hazard));
    assert!(avoid_steep.contains(SurfaceArea::Fatigue));
}

#[test]
#[allow(
    clippy::too_many_lines,
    reason = "integration test covering ground, swim, link, steep, remount and edge cases"
)]
fn walk_duration_sums_ground_steep_swim_links_and_mounted_remount() {
    let constants = default_constants();
    let links = [UsableLink {
        link_id: 42,
        time_s: 12.0,
        is_estimated: true,
    }];
    let mut profile = default_profile();
    profile.movement_mode = MovementMode::Mount100;
    let options = default_options();
    let model = CostModel::new(&profile, &options, &constants, &links).expect("valid model");

    let g = model.ground_speed();
    let corners = vec![
        Corner {
            point: WorldPoint {
                x: 0.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::Ground,
            indoor: false,
            link_id: None,
        },
        Corner {
            point: WorldPoint {
                x: 14.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::DeepWater,
            indoor: false,
            link_id: None,
        },
        Corner {
            point: WorldPoint {
                x: 28.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::Ground,
            indoor: false,
            link_id: Some(42),
        },
        Corner {
            point: WorldPoint {
                x: 28.0,
                y: 0.0,
                z: 20.0,
            },
            area: SurfaceArea::Steep,
            indoor: false,
            link_id: None,
        },
        Corner {
            point: WorldPoint {
                x: 42.0,
                y: 0.0,
                z: 20.0,
            },
            area: SurfaceArea::Ground,
            indoor: false,
            link_id: None,
        },
    ];

    let (dur, est) = model.walk_duration(&corners);
    let swim_factor = f64::from(model.area_cost()[SurfaceArea::DeepWater as usize]);
    let expected = (14.0 / g)
        + (14.0 * swim_factor / g)
        + constants.remount_s.value
        + 12.0
        + (14.0 * STEEP_FACTOR / g);
    assert!(
        (dur - expected).abs() < 1e-6,
        "dur={dur} expected={expected}"
    );
    assert!(est);

    // Unmounted walk should not add remount_s and should not be estimated on plain ground.
    let walk_model = CostModel::for_terminals(&constants, &[]).expect("terminal model");
    let ground_only = vec![
        Corner {
            point: WorldPoint {
                x: 0.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::Ground,
            indoor: false,
            link_id: None,
        },
        Corner {
            point: WorldPoint {
                x: 7.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::Ground,
            indoor: false,
            link_id: None,
        },
    ];
    let (walk_dur, walk_est) = walk_model.walk_duration(&ground_only);
    assert!((walk_dur - 1.0).abs() < 1e-6);
    assert!(!walk_est);

    // Ending in water does not add remount_s.
    let end_in_water = vec![
        Corner {
            point: WorldPoint {
                x: 0.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::DeepWater,
            indoor: false,
            link_id: None,
        },
        Corner {
            point: WorldPoint {
                x: 14.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::DeepWater,
            indoor: false,
            link_id: None,
        },
    ];
    let (water_dur, _) = model.walk_duration(&end_in_water);
    let expected_water = 14.0 * swim_factor / g;
    assert!((water_dur - expected_water).abs() < 1e-6);

    // Empty / single-corner path has zero duration.
    assert_eq!(model.walk_duration(&[]), (0.0, false));
    assert_eq!(model.walk_duration(&ground_only[..1]), (0.0, false));
}

#[test]
fn cost_model_rejects_invalid_speed_bonus_and_duplicate_links() {
    let constants = default_constants();
    let mut bad_profile = default_profile();
    bad_profile.speed_bonus_pct = 101;
    let err = CostModel::new(&bad_profile, &default_options(), &constants, &[]).unwrap_err();
    assert!(matches!(err, CostError::Settings(_)));

    let dup_links = [
        UsableLink {
            link_id: 7,
            time_s: 5.0,
            is_estimated: false,
        },
        UsableLink {
            link_id: 7,
            time_s: 6.0,
            is_estimated: false,
        },
    ];
    let err = CostModel::for_terminals(&constants, &dup_links).unwrap_err();
    assert!(matches!(err, CostError::Nav(_)));
}

#[test]
fn cost_key_and_lower_bound_reflect_speed_exclusions_and_region() {
    let constants = default_constants();
    let m1 = CostModel::new(&default_profile(), &default_options(), &constants, &[]).unwrap();
    let mut opt_steep = default_options();
    opt_steep.avoid_steep = true;
    let m2 = CostModel::new(&default_profile(), &opt_steep, &constants, &[]).unwrap();

    assert_eq!(m1.key(RegionKey::None), m1.key(RegionKey::None));
    assert_ne!(m1.key(RegionKey::None), m2.key(RegionKey::None));
    let dk = DangerKey {
        faction_mask: 0x1,
        level: 20,
        enemy_hub_warnings: true,
    };
    assert_ne!(
        m1.key(RegionKey::Blocked(dk)),
        m1.key(RegionKey::Penalty(dk))
    );

    let lb = m1.lower_bound_s(
        WorldPoint {
            x: 0.0,
            y: 0.0,
            z: 0.0,
        },
        WorldPoint {
            x: 21.0,
            y: 28.0,
            z: 100.0,
        },
    );
    // Horizontal distance is 35 yd; walk speed is 7 yd/s -> 5.0 s (z is ignored in lower bound).
    assert!((lb - 5.0).abs() < 1e-6);
}
