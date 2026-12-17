//! Settings of the route data: every constant a lead check can change lives here, never inline in a parser.

/// Source of an area level range, in the strings the snapshot and the migration 006 `CHECK` use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LevelSource {
    /// A range from the curated file.
    Curated,
    /// A range from the content tuning table by area.
    ContentTuningArea,
    /// A range from the content tuning table by UI map.
    ContentTuningUiMap,
    /// A range from the exploration level table.
    ExplorationLevel,
    /// A range inferred from quest giver levels (not part of [`LEVEL_SOURCE_ORDER`]).
    QuestieNpcs,
}

impl LevelSource {
    /// Returns the stored string of the source: `curated`, `content_tuning_area`, `content_tuning_uimap`,
    /// `exploration_level` or `questie_npcs`.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Curated => "curated",
            Self::ContentTuningArea => "content_tuning_area",
            Self::ContentTuningUiMap => "content_tuning_uimap",
            Self::ExplorationLevel => "exploration_level",
            Self::QuestieNpcs => "questie_npcs",
        }
    }
}

/// Order in which the level sources are tried; the first source with a range wins.
pub const LEVEL_SOURCE_ORDER: &[LevelSource] = &[
    LevelSource::Curated,
    LevelSource::ContentTuningArea,
    LevelSource::ContentTuningUiMap,
    LevelSource::ExplorationLevel,
];

/// Whether the sanctuary area flag is verified against the client. Lead check LC16 may set it.
pub const SANCTUARY_FLAG_VERIFIED: bool = false;

/// Whether hub factions derive from the area faction mask. Lead check LC16 may change it.
pub const HUBS_FROM_FACTION_MASK: bool = true;

/// Copper cost of one taxi path cost unit. Lead check LC26 may change it.
pub const TAXI_COST_COPPER_PER_UNIT: u64 = 1;

/// Seconds of delay per taxi path delay unit. Lead check LC26 may change it.
pub const TAXI_DELAY_SECONDS_PER_UNIT: f64 = 1.0;

/// Whether the taxi cost and delay units are verified. Lead check LC26 may set it.
pub const TAXI_UNITS_VERIFIED: bool = false;

/// Base run speed in yards per second.
pub const RUN_SPEED_YD_S: f64 = 7.0;

/// Swim speed in yards per second.
pub const SWIM_SPEED_YD_S: f64 = 4.72;

/// Ground speed factor of a 60 percent mount.
pub const MOUNT60_FACTOR: f64 = 1.6;

/// Ground speed factor of a 100 percent mount.
pub const MOUNT100_FACTOR: f64 = 2.0;

/// Whether the mount factors are verified. Until then mount speeds are estimates.
pub const MOUNT_FACTORS_VERIFIED: bool = false;

/// Cost factor of steep ground.
pub const STEEP_FACTOR: f64 = 1.5;

/// Levels a route may exceed the character level by before it is flagged dangerous.
pub const LEVEL_MARGIN: u16 = 3;

/// Largest horizontal distance in yards between the two ends of an elevator. Lead check LC24 may change it.
pub const ELEVATOR_MAX_HORIZONTAL_YD: f64 = 4.0;

/// Smallest rise in yards between the ends of an elevator.
pub const ELEVATOR_MIN_RISE_YD: f64 = 1.0;

/// How a character moves on the ground.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MovementMode {
    /// On foot.
    Walk,
    /// On a 60 percent mount.
    Mount60,
    /// On a 100 percent mount.
    Mount100,
}

/// Errors of the speed functions.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum SettingsError {
    /// The speed bonus is above 100 percent.
    #[error("speed bonus {0}% is above 100%")]
    BonusOutOfRange(u8),
}

/// Returns the run speed in yards per second: `RUN_SPEED_YD_S * (1 + bonus_pct / 100)`.
///
/// # Errors
/// [`SettingsError::BonusOutOfRange`] when `bonus_pct` is above 100.
pub fn run_speed(bonus_pct: u8) -> Result<f64, SettingsError> {
    if bonus_pct > 100 {
        return Err(SettingsError::BonusOutOfRange(bonus_pct));
    }
    let speed = RUN_SPEED_YD_S * (1.0 + f64::from(bonus_pct) / 100.0);
    Ok(speed)
}

/// Returns the ground speed in yards per second for a movement mode. `Walk` uses [`run_speed`]; a mount uses
/// `RUN_SPEED_YD_S * factor` and ignores the bonus, which is still validated.
///
/// # Errors
/// [`SettingsError::BonusOutOfRange`] when `bonus_pct` is above 100, in every mode.
pub fn ground_speed(mode: MovementMode, bonus_pct: u8) -> Result<f64, SettingsError> {
    let walk_speed = run_speed(bonus_pct)?;
    let speed = match mode {
        MovementMode::Walk => walk_speed,
        MovementMode::Mount60 => RUN_SPEED_YD_S * MOUNT60_FACTOR,
        MovementMode::Mount100 => RUN_SPEED_YD_S * MOUNT100_FACTOR,
    };
    Ok(speed)
}

/// Returns whether the ground speed of a mode is an estimate: true for mounts until [`MOUNT_FACTORS_VERIFIED`].
#[must_use]
pub const fn ground_speed_is_estimated(mode: MovementMode) -> bool {
    match mode {
        MovementMode::Walk => false,
        MovementMode::Mount60 | MovementMode::Mount100 => !MOUNT_FACTORS_VERIFIED,
    }
}
