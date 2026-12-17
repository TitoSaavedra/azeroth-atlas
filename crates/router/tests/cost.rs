//! U3 tests: cost model area table, exclusions, corner walk durations, remounts, links and keys.

mod support;

use navmesh::{SurfaceArea, WorldPoint};
use routedata::settings::{MovementMode, STEEP_FACTOR, SWIM_SPEED_YD_S, ground_speed, run_speed};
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

#[test]
fn u4_indoor_factor_for_walk_and_mounted_profiles_and_clamp() {
    let constants = default_constants();
    let options = default_options();

    // Walk stays at 1.0 regardless of speed bonus, and for_terminals stays at 1.0.
    let term = CostModel::for_terminals(&constants, &[]).expect("terminal model");
    assert!((term.indoor_factor() - 1.0).abs() < f32::EPSILON);

    for bonus in [0_u8, 100] {
        let mut profile = default_profile();
        profile.movement_mode = MovementMode::Walk;
        profile.speed_bonus_pct = bonus;
        let model = CostModel::new(&profile, &options, &constants, &[]).expect("walk model");
        assert!(
            (model.indoor_factor() - 1.0).abs() < f32::EPSILON,
            "walk +{bonus}% indoor_factor must be 1.0, got {}",
            model.indoor_factor()
        );
    }

    // Mounted profiles use max(1.0, groundSpeed / runSpeed): > 1 at bonus 0, clamped to 1.0 at bonus 100.
    for mode in [MovementMode::Mount60, MovementMode::Mount100] {
        for bonus in [0_u8, 100] {
            let mut profile = default_profile();
            profile.movement_mode = mode;
            profile.speed_bonus_pct = bonus;
            let model = CostModel::new(&profile, &options, &constants, &[])
                .expect("mounted CostModel::new must succeed");

            let g = ground_speed(mode, bonus).expect("ground speed");
            let r = run_speed(bonus).expect("run speed");
            #[allow(
                clippy::cast_possible_truncation,
                reason = "expected indoor factor is a small ratio that fits in f32"
            )]
            let expected = (g / r).max(1.0) as f32;

            assert!(
                (model.indoor_factor() - expected).abs() < f32::EPSILON,
                "{mode:?} +{bonus}% indoor_factor={} expected={expected}",
                model.indoor_factor()
            );
            if bonus == 0 {
                assert!(
                    model.indoor_factor() > 1.0,
                    "{mode:?} +0% indoor_factor must be > 1.0"
                );
            } else {
                assert!(
                    (model.indoor_factor() - 1.0).abs() < f32::EPSILON,
                    "{mode:?} +{bonus}% indoor_factor must clamp to 1.0"
                );
            }
        }

        // Invalid bonus > 100 still maps to CostError::Settings.
        let mut bad_profile = default_profile();
        bad_profile.movement_mode = mode;
        bad_profile.speed_bonus_pct = 101;
        let err = CostModel::new(&bad_profile, &options, &constants, &[]).unwrap_err();
        assert!(matches!(err, CostError::Settings(_)));
    }
}

#[test]
fn u4_walk_duration_applies_indoor_factor_and_ignores_it_on_links() {
    let constants = default_constants();
    let options = default_options();
    let link_time_s = 9.5_f64;
    let links = [UsableLink {
        link_id: 77,
        time_s: link_time_s,
        is_estimated: false,
    }];

    // Two-segment Ground path: outdoor length l1 = 28 yd, indoor length l2 = 42 yd.
    let l1 = 28.0_f64;
    let l2 = 42.0_f64;
    let two_seg_corners = [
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
                x: 28.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::Ground,
            indoor: true,
            link_id: None,
        },
        Corner {
            point: WorldPoint {
                x: 70.0,
                y: 0.0,
                z: 0.0,
            },
            area: SurfaceArea::Ground,
            indoor: false,
            link_id: None,
        },
    ];

    for (mode, bonus) in [
        (MovementMode::Walk, 0_u8),
        (MovementMode::Mount60, 0_u8),
        (MovementMode::Mount60, 100_u8),
        (MovementMode::Mount100, 0_u8),
    ] {
        let mut profile = default_profile();
        profile.movement_mode = mode;
        profile.speed_bonus_pct = bonus;
        let model = CostModel::new(&profile, &options, &constants, &links).expect("valid model");

        let g = ground_speed(mode, bonus).expect("ground speed");
        let r = run_speed(bonus).expect("run speed");
        #[allow(
            clippy::cast_possible_truncation,
            reason = "expected indoor factor matches CostModel f32 storage"
        )]
        let factor_f32 = match mode {
            MovementMode::Walk => 1.0_f32,
            MovementMode::Mount60 | MovementMode::Mount100 => (g / r).max(1.0) as f32,
        };
        let factor = f64::from(factor_f32);
        let expected = l1 / g + l2 * factor / g;
        let (dur, _) = model.walk_duration(&two_seg_corners);
        assert!(
            (dur - expected).abs() < 1e-9,
            "{mode:?} +{bonus}%: dur={dur} expected={expected}"
        );

        // Link segment marked indoor: true must ignore the indoor factor and take link_time_s.
        let link_corners = [
            Corner {
                point: WorldPoint {
                    x: 0.0,
                    y: 0.0,
                    z: 0.0,
                },
                area: SurfaceArea::Elevator,
                indoor: true,
                link_id: Some(77),
            },
            Corner {
                point: WorldPoint {
                    x: 0.0,
                    y: 0.0,
                    z: 12.0,
                },
                area: SurfaceArea::Ground,
                indoor: true,
                link_id: None,
            },
        ];
        let (link_dur, _) = model.walk_duration(&link_corners);
        assert!(
            (link_dur - link_time_s).abs() < 1e-9,
            "{mode:?} +{bonus}% link ignored indoor_factor: got {link_dur}, expected {link_time_s}"
        );
    }
}

#[test]
fn u4_cost_keys_differ_when_only_movement_mode_differs() {
    let constants = default_constants();
    let options = default_options();

    let mut walk_p = default_profile();
    walk_p.movement_mode = MovementMode::Walk;
    let mut m60_p = default_profile();
    m60_p.movement_mode = MovementMode::Mount60;
    let mut m100_p = default_profile();
    m100_p.movement_mode = MovementMode::Mount100;

    let walk_key = CostModel::new(&walk_p, &options, &constants, &[])
        .expect("walk")
        .key(RegionKey::None);
    let m60_key = CostModel::new(&m60_p, &options, &constants, &[])
        .expect("mount60")
        .key(RegionKey::None);
    let m100_key = CostModel::new(&m100_p, &options, &constants, &[])
        .expect("mount100")
        .key(RegionKey::None);

    assert_ne!(walk_key, m60_key);
    assert_ne!(walk_key, m100_key);
    assert_ne!(m60_key, m100_key);

    // Walk +100% and Mount100 +0% share groundSpeed = 14.0 yd/s, differing only in indoor_factor.
    let mut fast_walk_p = default_profile();
    fast_walk_p.movement_mode = MovementMode::Walk;
    fast_walk_p.speed_bonus_pct = 100;
    let fast_walk_key = CostModel::new(&fast_walk_p, &options, &constants, &[])
        .expect("fast walk")
        .key(RegionKey::None);
    assert_ne!(fast_walk_key, m100_key);
}
