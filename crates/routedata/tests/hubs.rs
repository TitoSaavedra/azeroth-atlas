//! R9: enemy hubs and sanctuaries, through the public API.

mod common;

use common::{Rng, area_row};
use routedata::curated::{AreaHubOverride, HubFaction};
use routedata::hubs::{HubRules, ResolvedHub, resolve_hubs};
use routedata::import::AreaIn;
use routedata::settings::{HUBS_FROM_FACTION_MASK, SANCTUARY_FLAG_VERIFIED};
use routedata::snapshot::HubSource;

const RULES: HubRules = HubRules {
    from_faction_mask: true,
    sanctuary_flag_verified: true,
};

fn masked(id: u32, parent_id: u32, mask: u32) -> AreaIn {
    let mut area = area_row(id, parent_id);
    area.faction_group_mask = mask;
    area
}

fn sanctuary(id: u32, parent_id: u32, mask: u32) -> AreaIn {
    let mut area = masked(id, parent_id, mask);
    area.flags = [0x800 | 0x1, 0];
    area
}

fn hub(faction: HubFaction, source: HubSource, from: Option<u32>) -> ResolvedHub {
    ResolvedHub {
        hub_faction: Some(faction),
        hub_source: source,
        hub_from_area_id: from,
        is_sanctuary: false,
    }
}

fn not_hub() -> ResolvedHub {
    ResolvedHub {
        hub_faction: None,
        hub_source: HubSource::None,
        hub_from_area_id: None,
        is_sanctuary: false,
    }
}

#[test]
fn from_settings_returns_the_constants() {
    let rules = HubRules::from_settings();
    assert_eq!(rules.from_faction_mask, HUBS_FROM_FACTION_MASK);
    assert_eq!(rules.sanctuary_flag_verified, SANCTUARY_FLAG_VERIFIED);
}

#[test]
fn a_mask_with_one_faction_bit_makes_a_hub_of_that_faction() {
    let areas = [
        masked(1, 0, 0x2),
        masked(2, 0, 0x4),
        masked(3, 0, 0xA),
        masked(4, 0, 0xC),
    ];
    let hubs = resolve_hubs(&areas, &[], RULES);
    assert_eq!(
        hubs[&1],
        hub(HubFaction::Alliance, HubSource::FactionMask, None)
    );
    assert_eq!(
        hubs[&2],
        hub(HubFaction::Horde, HubSource::FactionMask, None)
    );
    assert_eq!(
        hubs[&3],
        hub(HubFaction::Alliance, HubSource::FactionMask, None)
    );
    assert_eq!(
        hubs[&4],
        hub(HubFaction::Horde, HubSource::FactionMask, None)
    );
}

#[test]
fn the_mask_6_and_the_mask_0_are_not_hubs() {
    let areas = [masked(1, 0, 0x6), masked(2, 0, 0)];
    let hubs = resolve_hubs(&areas, &[], RULES);
    assert_eq!(hubs[&1], not_hub());
    assert_eq!(hubs[&2], not_hub());
}

#[test]
fn a_mask_with_neither_faction_bit_is_a_non_hub_answer_of_its_own() {
    let areas = [masked(1, 0, 0x4), masked(2, 1, 0x1), masked(3, 2, 0)];
    let hubs = resolve_hubs(&areas, &[], RULES);
    assert_eq!(hubs[&2], not_hub());
    assert_eq!(hubs[&3], not_hub());
}

#[test]
fn a_zero_mask_takes_the_hub_of_the_nearest_ancestor_with_an_answer() {
    let areas = [masked(1, 0, 0x4), masked(2, 1, 0), masked(3, 2, 0)];
    let hubs = resolve_hubs(&areas, &[], RULES);
    let inherited = hub(HubFaction::Horde, HubSource::FactionMask, Some(1));
    assert_eq!(hubs[&2], inherited);
    assert_eq!(hubs[&3], inherited);
}

#[test]
fn a_non_zero_mask_including_6_is_the_areas_own_answer() {
    let areas = [
        masked(1, 0, 0x4),
        masked(2, 1, 0x6),
        masked(3, 2, 0),
        masked(4, 1, 0x2),
    ];
    let hubs = resolve_hubs(&areas, &[], RULES);
    assert_eq!(hubs[&2], not_hub());
    assert_eq!(hubs[&3], not_hub());
    assert_eq!(
        hubs[&4],
        hub(HubFaction::Alliance, HubSource::FactionMask, None)
    );
}

#[test]
fn a_curated_entry_adds_a_hub_to_an_area_with_no_mask() {
    let curated = [AreaHubOverride {
        area_id: 1,
        hub_faction: Some(HubFaction::Horde),
    }];
    let hubs = resolve_hubs(&[masked(1, 0, 0)], &curated, RULES);
    assert_eq!(hubs[&1], hub(HubFaction::Horde, HubSource::Curated, None));
}

#[test]
fn a_curated_entry_replaces_the_mask_answer() {
    let curated = [AreaHubOverride {
        area_id: 1,
        hub_faction: Some(HubFaction::Horde),
    }];
    let hubs = resolve_hubs(&[masked(1, 0, 0x2)], &curated, RULES);
    assert_eq!(hubs[&1], hub(HubFaction::Horde, HubSource::Curated, None));
}

#[test]
fn a_curated_null_removes_a_mask_hub_and_stops_the_inheritance() {
    let curated = [AreaHubOverride {
        area_id: 2,
        hub_faction: None,
    }];
    let areas = [masked(1, 0, 0x4), masked(2, 1, 0x4), masked(3, 2, 0)];
    let hubs = resolve_hubs(&areas, &curated, RULES);
    assert_eq!(
        hubs[&1],
        hub(HubFaction::Horde, HubSource::FactionMask, None)
    );
    assert_eq!(hubs[&2], not_hub());
    assert_eq!(hubs[&3], not_hub());
}

#[test]
fn a_curated_hub_passes_to_its_children() {
    let curated = [AreaHubOverride {
        area_id: 1,
        hub_faction: Some(HubFaction::Alliance),
    }];
    let areas = [masked(1, 0, 0), masked(2, 1, 0)];
    let hubs = resolve_hubs(&areas, &curated, RULES);
    assert_eq!(
        hubs[&2],
        hub(HubFaction::Alliance, HubSource::Curated, Some(1))
    );
}

#[test]
fn a_sanctuary_is_never_a_hub_even_with_a_mask_or_a_curated_entry() {
    let curated = [AreaHubOverride {
        area_id: 2,
        hub_faction: Some(HubFaction::Alliance),
    }];
    let areas = [sanctuary(1, 0, 0x4), sanctuary(2, 0, 0)];
    let hubs = resolve_hubs(&areas, &curated, RULES);
    let expected = ResolvedHub {
        hub_faction: None,
        hub_source: HubSource::None,
        hub_from_area_id: None,
        is_sanctuary: true,
    };
    assert_eq!(hubs[&1], expected);
    assert_eq!(hubs[&2], expected);
}

#[test]
fn a_sanctuary_stops_the_inheritance_of_its_children() {
    let areas = [masked(1, 0, 0x4), sanctuary(2, 1, 0), masked(3, 2, 0)];
    let hubs = resolve_hubs(&areas, &[], RULES);
    assert_eq!(hubs[&3], not_hub());
}

#[test]
fn the_sanctuary_flag_is_ignored_when_not_verified() {
    let rules = HubRules {
        from_faction_mask: true,
        sanctuary_flag_verified: false,
    };
    let hubs = resolve_hubs(&[sanctuary(1, 0, 0x4)], &[], rules);
    assert_eq!(
        hubs[&1],
        hub(HubFaction::Horde, HubSource::FactionMask, None)
    );
}

#[test]
fn another_flag_bit_is_not_a_sanctuary() {
    let mut area = masked(1, 0, 0x4);
    area.flags = [0x400 | 0x1000, 0x800];
    let hubs = resolve_hubs(&[area], &[], RULES);
    assert!(!hubs[&1].is_sanctuary);
    assert_eq!(hubs[&1].hub_faction, Some(HubFaction::Horde));
}

#[test]
fn with_the_mask_switch_off_only_curated_entries_make_hubs() {
    let rules = HubRules {
        from_faction_mask: false,
        sanctuary_flag_verified: true,
    };
    let curated = [AreaHubOverride {
        area_id: 3,
        hub_faction: Some(HubFaction::Alliance),
    }];
    let areas = [
        masked(1, 0, 0x4),
        masked(2, 1, 0),
        masked(3, 0, 0x4),
        masked(4, 3, 0x4),
    ];
    let hubs = resolve_hubs(&areas, &curated, rules);
    assert_eq!(hubs[&1], not_hub());
    assert_eq!(hubs[&2], not_hub());
    assert_eq!(
        hubs[&3],
        hub(HubFaction::Alliance, HubSource::Curated, None)
    );
    assert_eq!(
        hubs[&4],
        hub(HubFaction::Alliance, HubSource::Curated, Some(3))
    );
}

#[test]
fn a_parent_cycle_inherits_nothing_and_does_not_fail() {
    let curated = [AreaHubOverride {
        area_id: 2,
        hub_faction: Some(HubFaction::Horde),
    }];
    let areas = [masked(1, 2, 0), masked(2, 1, 0), masked(3, 3, 0)];
    let hubs = resolve_hubs(&areas, &curated, RULES);
    assert_eq!(hubs[&1], not_hub());
    assert_eq!(hubs[&2], hub(HubFaction::Horde, HubSource::Curated, None));
    assert_eq!(hubs[&3], not_hub());
}

#[test]
fn a_chain_deeper_than_8_steps_inherits_nothing() {
    let mut areas: Vec<AreaIn> = (1..=9).map(|id| masked(id, id + 1, 0)).collect();
    areas.push(masked(10, 0, 0x4));
    let hubs = resolve_hubs(&areas, &[], RULES);
    assert_eq!(hubs[&1], not_hub());
    assert_eq!(
        hubs[&2],
        hub(HubFaction::Horde, HubSource::FactionMask, Some(10))
    );
}

#[test]
fn random_parent_graphs_never_panic_and_name_a_real_source() {
    let mut rng = Rng(0xD1B5_4A32_D192_ED03);
    for _ in 0..200 {
        let count = 1 + rng.below(20);
        let areas: Vec<AreaIn> = (1..=count)
            .map(|id| {
                masked(
                    id,
                    rng.below(count + 3),
                    [0, 0x2, 0x4, 0x6][rng.below(4) as usize],
                )
            })
            .collect();
        let hubs = resolve_hubs(&areas, &[], RULES);
        assert_eq!(hubs.len(), areas.len());
        for resolved in hubs.values() {
            assert_eq!(
                resolved.hub_faction.is_some(),
                resolved.hub_source != HubSource::None
            );
            if let Some(from) = resolved.hub_from_area_id {
                assert_eq!(hubs[&from].hub_faction, resolved.hub_faction);
                assert_eq!(hubs[&from].hub_from_area_id, None);
            }
        }
    }
}
