//! Zone level sources and parent inheritance.
//!
//! Each area takes the first source of an order that gives it a level range; an area with none takes the range of
//! its nearest ancestor that has one. The curated file always comes first. The sources are `curated`,
//! `content_tuning_area`, `content_tuning_uimap`, `exploration_level` and `questie_npcs`.

use std::collections::{BTreeMap, BTreeSet};

use crate::curated::AreaLevelOverride;
use crate::import::{
    AreaIn, ContentTuningIn, HostileTo, ImportError, QuestieNpcLevel, UiMapAssignmentIn, UiMapIn,
};
pub use crate::settings::{LEVEL_SOURCE_ORDER, LevelSource};

/// Most parent steps a walk up the area tree may take.
const MAX_PARENT_STEPS: usize = 8;

/// Content tuning flag: the range scales with the player, so it holds no fixed level.
const SCALING_FLAG: u32 = 0x2;

/// Fewest NPCs the `questie_npcs` source needs in an area.
const MIN_QUESTIE_NPCS: usize = 5;

/// Percentile of the lowest levels the `questie_npcs` source reports as `min_level`.
const QUESTIE_MIN_PERCENT: usize = 10;

/// Percentile of the highest levels the `questie_npcs` source reports as `max_level`.
const QUESTIE_MAX_PERCENT: usize = 90;

/// The tables the level sources read.
#[derive(Debug, Clone, Copy)]
pub struct LevelInputs<'a> {
    /// Curated level ranges.
    pub curated: &'a [AreaLevelOverride],
    /// Content tuning rows.
    pub content_tuning: &'a [ContentTuningIn],
    /// UI map rows.
    pub ui_maps: &'a [UiMapIn],
    /// UI map assignment rows.
    pub ui_map_assignments: &'a [UiMapAssignmentIn],
    /// NPC levels of the quest database; `None` unless the fallback is built.
    pub questie_npcs: Option<&'a [QuestieNpcLevel]>,
}

/// The level range of one area after the sources and the inheritance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedLevel {
    /// Lowest level, `None` when no source and no ancestor gave a range.
    pub min_level: Option<u8>,
    /// Highest level, `None` when unbounded or unknown.
    pub max_level: Option<u8>,
    /// Source of the range, `None` when there is none.
    pub source: Option<LevelSource>,
    /// Whether the range is an estimate. An inherited range keeps the flag of the area it came from.
    pub is_estimated: bool,
    /// The ancestor that gave an inherited range; `None` for an own range and for no range.
    pub from_area_id: Option<u32>,
}

/// A range from one source, before inheritance.
#[derive(Debug, Clone, Copy)]
struct SourceLevel {
    /// Lowest level.
    min_level: u8,
    /// Highest level, if bounded.
    max_level: Option<u8>,
    /// Whether the range is an estimate.
    is_estimated: bool,
}

/// Why a walk up the area tree failed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ParentWalkError {
    /// The walk reached an area it had already passed.
    Cycle,
    /// The walk needs more than [`MAX_PARENT_STEPS`] steps.
    TooDeep,
}

/// Indexes the areas by id; the first row of an id wins.
pub(crate) fn index_areas(areas: &[AreaIn]) -> BTreeMap<u32, &AreaIn> {
    let mut by_id = BTreeMap::new();
    for area in areas {
        by_id.entry(area.id).or_insert(area);
    }
    by_id
}

/// Returns the ancestors of `start`, nearest first. The walk ends at a `parent_id` of 0 or at an id that is not in
/// `by_id`.
///
/// # Errors
/// [`ParentWalkError::Cycle`] when the chain reaches an area it already passed (including `start`);
/// [`ParentWalkError::TooDeep`] when it has more than 8 ancestors.
pub(crate) fn ancestors(
    by_id: &BTreeMap<u32, &AreaIn>,
    start: &AreaIn,
) -> Result<Vec<u32>, ParentWalkError> {
    let mut chain = Vec::new();
    let mut seen = BTreeSet::from([start.id]);
    let mut parent_id = start.parent_id;
    while parent_id != 0 {
        let Some(parent) = by_id.get(&parent_id) else {
            break;
        };
        if !seen.insert(parent_id) {
            return Err(ParentWalkError::Cycle);
        }
        if chain.len() >= MAX_PARENT_STEPS {
            return Err(ParentWalkError::TooDeep);
        }
        chain.push(parent_id);
        parent_id = parent.parent_id;
    }
    Ok(chain)
}

/// The lookups the sources need, built once per run.
struct Sources<'a> {
    /// Curated ranges by area.
    curated: BTreeMap<u32, &'a AreaLevelOverride>,
    /// Content tuning rows by id.
    tuning: BTreeMap<u32, &'a ContentTuningIn>,
    /// UI map rows by id.
    ui_maps: BTreeMap<u32, &'a UiMapIn>,
    /// The assignment of each area with the lowest order index, then the lowest id.
    best_assignment: BTreeMap<u32, &'a UiMapAssignmentIn>,
    /// The `(min, max)` levels of the zone monsters of each area.
    questie: BTreeMap<u32, Vec<(u8, u8)>>,
}

impl<'a> Sources<'a> {
    /// Indexes the inputs: first row wins per id, the best assignment per area, the eligible NPCs per zone.
    fn new(inputs: &LevelInputs<'a>) -> Self {
        let mut curated = BTreeMap::new();
        for entry in inputs.curated {
            curated.entry(entry.area_id).or_insert(entry);
        }
        let mut tuning = BTreeMap::new();
        for row in inputs.content_tuning {
            tuning.entry(row.id).or_insert(row);
        }
        let mut ui_maps = BTreeMap::new();
        for row in inputs.ui_maps {
            ui_maps.entry(row.id).or_insert(row);
        }
        let mut best_assignment: BTreeMap<u32, &UiMapAssignmentIn> = BTreeMap::new();
        for row in inputs.ui_map_assignments {
            let Ok(area_id) = u32::try_from(row.area_id) else {
                continue;
            };
            let best = best_assignment.entry(area_id).or_insert(row);
            if (row.order_index, row.id) < (best.order_index, best.id) {
                *best = row;
            }
        }
        let mut questie: BTreeMap<u32, Vec<(u8, u8)>> = BTreeMap::new();
        for npc in inputs.questie_npcs.unwrap_or(&[]) {
            let is_zone_monster = npc.hostile_to == HostileTo::Both && !npc.elite;
            if !is_zone_monster {
                continue;
            }
            let zones: BTreeSet<u32> = npc.zone_ids.iter().copied().collect();
            for zone_id in zones {
                questie
                    .entry(zone_id)
                    .or_default()
                    .push((npc.min_level, npc.max_level));
            }
        }
        Self {
            curated,
            tuning,
            ui_maps,
            best_assignment,
            questie,
        }
    }

    /// The range of the first source that gives one; the curated file is always tried first.
    fn own_level(
        &self,
        area: &AreaIn,
        order: &[LevelSource],
    ) -> Option<(SourceLevel, LevelSource)> {
        if let Some(level) = self.curated_level(area.id) {
            return Some((level, LevelSource::Curated));
        }
        for source in order {
            let level = match source {
                LevelSource::Curated => None,
                LevelSource::ContentTuningArea => self.content_tuning_area_level(area),
                LevelSource::ContentTuningUiMap => self.content_tuning_uimap_level(area.id),
                LevelSource::ExplorationLevel => exploration_level(area),
                LevelSource::QuestieNpcs => self.questie_npcs_level(area.id),
            };
            if let Some(found) = level {
                return Some((found, *source));
            }
        }
        None
    }

    /// The range of the curated entry of an area, as written.
    fn curated_level(&self, area_id: u32) -> Option<SourceLevel> {
        let entry = self.curated.get(&area_id)?;
        Some(SourceLevel {
            min_level: entry.min_level,
            max_level: entry.max_level,
            is_estimated: entry.is_estimated,
        })
    }

    /// The range of the content tuning row an area names.
    fn content_tuning_area_level(&self, area: &AreaIn) -> Option<SourceLevel> {
        let row = self.tuning.get(&area.content_tuning_id)?;
        tuning_level(row)
    }

    /// The range of the content tuning row of the UI map of the first assignment of an area.
    fn content_tuning_uimap_level(&self, area_id: u32) -> Option<SourceLevel> {
        let assignment = self.best_assignment.get(&area_id)?;
        let ui_map = self.ui_maps.get(&assignment.ui_map_id)?;
        let row = self.tuning.get(&ui_map.content_tuning_id)?;
        tuning_level(row)
    }

    /// The estimated range from the NPCs that spawn in an area, `None` below 5 NPCs.
    fn questie_npcs_level(&self, area_id: u32) -> Option<SourceLevel> {
        let npcs = self.questie.get(&area_id)?;
        if npcs.len() < MIN_QUESTIE_NPCS {
            return None;
        }
        let mut mins: Vec<u8> = npcs.iter().map(|npc| npc.0).collect();
        let mut maxes: Vec<u8> = npcs.iter().map(|npc| npc.1).collect();
        mins.sort_unstable();
        maxes.sort_unstable();
        let min_level = nearest_rank(&mins, QUESTIE_MIN_PERCENT);
        let max_level = nearest_rank(&maxes, QUESTIE_MAX_PERCENT);
        Some(SourceLevel {
            min_level,
            max_level: max_or_none(min_level, max_level),
            is_estimated: true,
        })
    }
}

/// Returns `max_level` unless it is 0 or below `min_level`.
fn max_or_none(min_level: u8, max_level: u8) -> Option<u8> {
    let is_usable = max_level != 0 && max_level >= min_level;
    is_usable.then_some(max_level)
}

/// Returns the value at nearest rank `ceil(percent * n / 100)` of an ascending list; 0 for an empty list.
fn nearest_rank(sorted: &[u8], percent: usize) -> u8 {
    let rank = (percent * sorted.len()).div_ceil(100);
    sorted.get(rank.saturating_sub(1)).copied().unwrap_or(0)
}

/// Returns a content tuning level as a `u8` in `1..=255`.
fn tuning_value(level: i32) -> Option<u8> {
    u8::try_from(level).ok().filter(|found| *found != 0)
}

/// Returns the range of a content tuning row: none when it scales with the player, has a scaling offset, or its
/// lowest level is outside `1..=255`; the highest level is `None` when outside `1..=255` or below the lowest.
fn tuning_level(row: &ContentTuningIn) -> Option<SourceLevel> {
    let is_scaling = row.flags & SCALING_FLAG != 0
        || row.min_level_scaling_offset != 0
        || row.max_level_scaling_offset != 0;
    if is_scaling {
        return None;
    }
    let min_level = tuning_value(row.min_level_squish)?;
    let max_level = tuning_value(row.max_level_squish).and_then(|max| max_or_none(min_level, max));
    Some(SourceLevel {
        min_level,
        max_level,
        is_estimated: false,
    })
}

/// Returns the exploration level of an area as a range with no maximum; none for 0 and for a value above 255.
fn exploration_level(area: &AreaIn) -> Option<SourceLevel> {
    let min_level = u8::try_from(area.exploration_level)
        .ok()
        .filter(|found| *found != 0)?;
    Some(SourceLevel {
        min_level,
        max_level: None,
        is_estimated: false,
    })
}

/// Resolves the level range of every area: the first source of `order` that gives one, else the range of the
/// nearest ancestor that has one (`from_area_id` names it). The curated file is always tried first, whatever
/// `order` says; `QuestieNpcs` runs only when `order` names it and `inputs.questie_npcs` is `Some`. An area
/// with no range has `min_level: None` and `source: None`. When two rows share an id, the first wins.
///
/// The walk up the tree stops at a `parent_id` of 0 or at an id that is not among `areas`, and takes at most 8
/// steps. Every area is checked, whether or not it needs its parent.
///
/// # Errors
/// [`ImportError::AreaParentCycle`] and [`ImportError::AreaParentTooDeep`], one per offending area in id order,
/// all collected.
pub fn resolve_levels(
    areas: &[AreaIn],
    inputs: &LevelInputs<'_>,
    order: &[LevelSource],
) -> Result<BTreeMap<u32, ResolvedLevel>, Vec<ImportError>> {
    let by_id = index_areas(areas);
    let sources = Sources::new(inputs);
    let own: BTreeMap<u32, (SourceLevel, LevelSource)> = by_id
        .iter()
        .filter_map(|(id, area)| Some((*id, sources.own_level(area, order)?)))
        .collect();
    let mut errors = Vec::new();
    let mut resolved = BTreeMap::new();
    for (id, area) in &by_id {
        let chain = match ancestors(&by_id, area) {
            Ok(found) => found,
            Err(ParentWalkError::Cycle) => {
                errors.push(ImportError::AreaParentCycle { area_id: *id });
                continue;
            }
            Err(ParentWalkError::TooDeep) => {
                errors.push(ImportError::AreaParentTooDeep { area_id: *id });
                continue;
            }
        };
        let level = if let Some((level, source)) = own.get(id) {
            from_source(*level, *source, None)
        } else if let Some((ancestor_id, (level, source))) = chain
            .iter()
            .find_map(|ancestor_id| own.get(ancestor_id).map(|found| (*ancestor_id, found)))
        {
            from_source(*level, *source, Some(ancestor_id))
        } else {
            ResolvedLevel {
                min_level: None,
                max_level: None,
                source: None,
                is_estimated: false,
                from_area_id: None,
            }
        };
        resolved.insert(*id, level);
    }
    if errors.is_empty() {
        Ok(resolved)
    } else {
        Err(errors)
    }
}

/// Wraps a source range as a resolved level.
fn from_source(
    level: SourceLevel,
    source: LevelSource,
    from_area_id: Option<u32>,
) -> ResolvedLevel {
    ResolvedLevel {
        min_level: Some(level.min_level),
        max_level: level.max_level,
        source: Some(source),
        is_estimated: level.is_estimated,
        from_area_id,
    }
}
