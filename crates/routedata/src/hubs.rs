//! Enemy hubs and sanctuaries of the areas.
//!
//! An area is a hub of a faction when its faction group mask holds that faction's bit and not the other's. The
//! curated file adds or removes a hub. An area with a mask of 0 and no curated entry takes the hub of its nearest
//! ancestor that has an answer. A sanctuary is never a hub.

use std::collections::BTreeMap;

use crate::curated::{AreaHubOverride, HubFaction};
use crate::import::AreaIn;
use crate::levels::{ancestors, index_areas};
use crate::settings::{HUBS_FROM_FACTION_MASK, SANCTUARY_FLAG_VERIFIED};
use crate::snapshot::HubSource;

/// Faction group mask bit of the Alliance.
const ALLIANCE_BIT: u32 = 0x2;

/// Faction group mask bit of the Horde.
const HORDE_BIT: u32 = 0x4;

/// Bit of the first area flag word that marks a sanctuary.
const SANCTUARY_FLAG: u32 = 0x800;

/// The hub constants as a value, so a test can run both positions of each switch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HubRules {
    /// Whether hubs derive from the faction group mask. When `false` every mask reads as 0 and hubs come from the
    /// curated entries only.
    pub from_faction_mask: bool,
    /// Whether the sanctuary flag is verified. When `false` the flag is ignored and no area is a sanctuary.
    pub sanctuary_flag_verified: bool,
}

impl HubRules {
    /// Returns the rules of the settings: [`HUBS_FROM_FACTION_MASK`] and [`SANCTUARY_FLAG_VERIFIED`].
    #[must_use]
    pub const fn from_settings() -> Self {
        Self {
            from_faction_mask: HUBS_FROM_FACTION_MASK,
            sanctuary_flag_verified: SANCTUARY_FLAG_VERIFIED,
        }
    }
}

/// The hub and sanctuary data of one area.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedHub {
    /// Faction the area is a hub of; `None` for no hub and always for a sanctuary.
    pub hub_faction: Option<HubFaction>,
    /// Where the hub comes from; [`HubSource::None`] when the area is no hub.
    pub hub_source: HubSource,
    /// The ancestor that gave an inherited hub; `None` otherwise.
    pub hub_from_area_id: Option<u32>,
    /// Whether the area is a sanctuary.
    pub is_sanctuary: bool,
}

/// What the mask or the curated file says about one area.
#[derive(Debug, Clone, Copy)]
enum Answer {
    /// The area is no hub, and its children inherit that.
    NotHub,
    /// The area is a hub of a faction.
    Hub(HubFaction, HubSource),
}

/// Returns whether an area is a sanctuary under the rules.
fn is_sanctuary(area: &AreaIn, rules: HubRules) -> bool {
    let has_flag = area.flags[0] & SANCTUARY_FLAG != 0;
    has_flag && rules.sanctuary_flag_verified
}

/// Returns the answer of an area itself: a sanctuary says no hub, then the curated entry, then a non-zero mask.
/// `None` when the area says nothing and inherits.
fn own_answer(
    area: &AreaIn,
    curated: &BTreeMap<u32, Option<HubFaction>>,
    rules: HubRules,
) -> Option<Answer> {
    if is_sanctuary(area, rules) {
        return Some(Answer::NotHub);
    }
    if let Some(entry) = curated.get(&area.id) {
        let answer = match entry {
            Some(faction) => Answer::Hub(*faction, HubSource::Curated),
            None => Answer::NotHub,
        };
        return Some(answer);
    }
    if !rules.from_faction_mask || area.faction_group_mask == 0 {
        return None;
    }
    let sides = area.faction_group_mask & (ALLIANCE_BIT | HORDE_BIT);
    let answer = if sides == ALLIANCE_BIT {
        Answer::Hub(HubFaction::Alliance, HubSource::FactionMask)
    } else if sides == HORDE_BIT {
        Answer::Hub(HubFaction::Horde, HubSource::FactionMask)
    } else {
        Answer::NotHub
    };
    Some(answer)
}

/// Returns the hub data of an area with no hub.
const fn no_hub(is_sanctuary: bool) -> ResolvedHub {
    ResolvedHub {
        hub_faction: None,
        hub_source: HubSource::None,
        hub_from_area_id: None,
        is_sanctuary,
    }
}

/// Resolves the hub and the sanctuary flag of every area. Never fails: a parent walk that cycles or passes 8
/// steps inherits nothing (`resolve_levels` reports those errors). A curated entry with `hub_faction: None`
/// removes a mask hub. A sanctuary has no hub, even under a curated entry. When two rows share an id, the first
/// wins; when two curated entries share an id, the last wins.
#[must_use]
pub fn resolve_hubs(
    areas: &[AreaIn],
    curated: &[AreaHubOverride],
    rules: HubRules,
) -> BTreeMap<u32, ResolvedHub> {
    let by_id = index_areas(areas);
    let curated_by_area: BTreeMap<u32, Option<HubFaction>> = curated
        .iter()
        .map(|entry| (entry.area_id, entry.hub_faction))
        .collect();
    let mut resolved = BTreeMap::new();
    for (id, area) in &by_id {
        let sanctuary = is_sanctuary(area, rules);
        let hub = match own_answer(area, &curated_by_area, rules) {
            Some(Answer::Hub(faction, source)) => ResolvedHub {
                hub_faction: Some(faction),
                hub_source: source,
                hub_from_area_id: None,
                is_sanctuary: sanctuary,
            },
            Some(Answer::NotHub) => no_hub(sanctuary),
            None => inherited_hub(&by_id, area, &curated_by_area, rules),
        };
        resolved.insert(*id, hub);
    }
    resolved
}

/// Returns the hub an area takes from the nearest ancestor that has an answer; no hub when none has one or the
/// walk fails.
fn inherited_hub(
    by_id: &BTreeMap<u32, &AreaIn>,
    area: &AreaIn,
    curated: &BTreeMap<u32, Option<HubFaction>>,
    rules: HubRules,
) -> ResolvedHub {
    let Ok(chain) = ancestors(by_id, area) else {
        return no_hub(false);
    };
    for ancestor_id in chain {
        let Some(ancestor) = by_id.get(&ancestor_id) else {
            continue;
        };
        match own_answer(ancestor, curated, rules) {
            Some(Answer::Hub(faction, source)) => {
                return ResolvedHub {
                    hub_faction: Some(faction),
                    hub_source: source,
                    hub_from_area_id: Some(ancestor_id),
                    is_sanctuary: false,
                };
            }
            Some(Answer::NotHub) => return no_hub(false),
            None => {}
        }
    }
    no_hub(false)
}
