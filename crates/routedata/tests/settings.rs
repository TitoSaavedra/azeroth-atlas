//! R7: the speed settings through the public API.

use routedata::settings::{
    LEVEL_SOURCE_ORDER, LevelSource, MovementMode, SettingsError, ground_speed,
    ground_speed_is_estimated, run_speed,
};

fn close(a: f64, b: f64) -> bool {
    (a - b).abs() < 1e-9
}

#[test]
fn run_speed_scales_with_the_bonus() {
    assert!(close(run_speed(0).unwrap(), 7.0));
    assert!(close(run_speed(100).unwrap(), 14.0));
}

#[test]
fn run_speed_rejects_a_bonus_above_100() {
    assert_eq!(run_speed(101), Err(SettingsError::BonusOutOfRange(101)));
}

#[test]
fn error_message_names_the_bonus() {
    let message = run_speed(150).unwrap_err().to_string();
    assert_eq!(message, "speed bonus 150% is above 100%");
}

#[test]
fn ground_speed_walk_uses_the_bonus() {
    assert!(close(ground_speed(MovementMode::Walk, 100).unwrap(), 14.0));
}

#[test]
fn ground_speed_mounts_ignore_the_bonus() {
    assert!(close(
        ground_speed(MovementMode::Mount60, 40).unwrap(),
        11.2
    ));
    assert!(close(
        ground_speed(MovementMode::Mount100, 0).unwrap(),
        14.0
    ));
}

#[test]
fn ground_speed_validates_the_bonus_in_every_mode() {
    assert_eq!(
        ground_speed(MovementMode::Mount100, 101),
        Err(SettingsError::BonusOutOfRange(101))
    );
}

#[test]
fn only_mounts_are_estimated() {
    assert!(!ground_speed_is_estimated(MovementMode::Walk));
    assert!(ground_speed_is_estimated(MovementMode::Mount60));
    assert!(ground_speed_is_estimated(MovementMode::Mount100));
}

#[test]
fn level_sources_use_the_check_strings() {
    let names: Vec<&str> = LEVEL_SOURCE_ORDER.iter().map(|s| s.as_str()).collect();
    assert_eq!(
        names,
        [
            "curated",
            "content_tuning_area",
            "content_tuning_uimap",
            "exploration_level"
        ]
    );
    assert_eq!(LevelSource::QuestieNpcs.as_str(), "questie_npcs");
}
