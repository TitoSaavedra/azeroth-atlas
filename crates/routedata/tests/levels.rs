//! R8 and the parent-graph property of the zone level sources, through the public API.

mod common;

use common::{Rng, area_row};
use routedata::curated::AreaLevelOverride;
use routedata::import::{
    AreaIn, ContentTuningIn, HostileTo, ImportError, QuestieNpcLevel, UiMapAssignmentIn, UiMapIn,
};
use routedata::levels::{
    LEVEL_SOURCE_ORDER, LevelInputs, LevelSource, ResolvedLevel, resolve_levels,
};

const TUNING_ONLY: &[LevelSource] = &[LevelSource::ContentTuningArea];
const UIMAP_ONLY: &[LevelSource] = &[LevelSource::ContentTuningUiMap];
const EXPLORATION_ONLY: &[LevelSource] = &[LevelSource::ExplorationLevel];
const QUESTIE_ONLY: &[LevelSource] = &[LevelSource::QuestieNpcs];

fn empty() -> LevelInputs<'static> {
    LevelInputs {
        curated: &[],
        content_tuning: &[],
        ui_maps: &[],
        ui_map_assignments: &[],
        questie_npcs: None,
    }
}

fn tuning(id: u32, min: i32, max: i32) -> ContentTuningIn {
    ContentTuningIn {
        id,
        flags: 0,
        min_level_squish: min,
        max_level_squish: max,
        min_level_scaling_offset: 0,
        max_level_scaling_offset: 0,
    }
}

fn with_tuning(id: u32, tuning_id: u32) -> AreaIn {
    let mut area = area_row(id, 0);
    area.content_tuning_id = tuning_id;
    area
}

fn resolve_one(area: &AreaIn, inputs: &LevelInputs<'_>, order: &[LevelSource]) -> ResolvedLevel {
    let resolved = resolve_levels(std::slice::from_ref(area), inputs, order).expect("resolves");
    resolved[&area.id]
}

fn no_level() -> ResolvedLevel {
    ResolvedLevel {
        min_level: None,
        max_level: None,
        source: None,
        is_estimated: false,
        from_area_id: None,
    }
}

fn npc(min_level: u8, max_level: u8, zone_ids: &[u32]) -> QuestieNpcLevel {
    QuestieNpcLevel {
        min_level,
        max_level,
        hostile_to: HostileTo::Both,
        elite: false,
        zone_ids: zone_ids.to_vec(),
    }
}

#[test]
fn curated_source_alone_gives_the_range_as_written() {
    let curated = [AreaLevelOverride {
        area_id: 1,
        min_level: 12,
        max_level: Some(18),
        is_estimated: true,
    }];
    let inputs = LevelInputs {
        curated: &curated,
        ..empty()
    };
    let level = resolve_one(&area_row(1, 0), &inputs, &[]);
    assert_eq!(
        level,
        ResolvedLevel {
            min_level: Some(12),
            max_level: Some(18),
            source: Some(LevelSource::Curated),
            is_estimated: true,
            from_area_id: None,
        }
    );
}

#[test]
fn curated_wins_over_every_client_source_whatever_the_order() {
    let curated = [AreaLevelOverride {
        area_id: 1,
        min_level: 40,
        max_level: None,
        is_estimated: false,
    }];
    let rows = [tuning(7, 10, 20)];
    let inputs = LevelInputs {
        curated: &curated,
        content_tuning: &rows,
        ..empty()
    };
    let mut area = with_tuning(1, 7);
    area.exploration_level = 30;
    let level = resolve_one(&area, &inputs, EXPLORATION_ONLY);
    assert_eq!(level.min_level, Some(40));
    assert_eq!(level.source, Some(LevelSource::Curated));
}

#[test]
fn content_tuning_area_source_alone_gives_the_raw_squish_values() {
    let rows = [tuning(7, 10, 20)];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ..empty()
    };
    let level = resolve_one(&with_tuning(1, 7), &inputs, TUNING_ONLY);
    assert_eq!(
        level,
        ResolvedLevel {
            min_level: Some(10),
            max_level: Some(20),
            source: Some(LevelSource::ContentTuningArea),
            is_estimated: false,
            from_area_id: None,
        }
    );
}

#[test]
fn content_tuning_area_source_gives_nothing_without_a_row() {
    let rows = [tuning(7, 10, 20)];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ..empty()
    };
    assert_eq!(
        resolve_one(&with_tuning(1, 8), &inputs, TUNING_ONLY),
        no_level()
    );
    assert_eq!(
        resolve_one(&with_tuning(1, 0), &inputs, TUNING_ONLY),
        no_level()
    );
}

#[test]
fn content_tuning_with_the_scaling_flag_or_an_offset_gives_no_value() {
    let mut flagged = tuning(1, 10, 20);
    flagged.flags = 0x2;
    let mut min_offset = tuning(2, 10, 20);
    min_offset.min_level_scaling_offset = -1;
    let mut max_offset = tuning(3, 10, 20);
    max_offset.max_level_scaling_offset = 2;
    let mut other_flag = tuning(4, 10, 20);
    other_flag.flags = 0x5;
    let rows = [flagged, min_offset, max_offset, other_flag];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ..empty()
    };
    for id in 1..=3 {
        assert_eq!(
            resolve_one(&with_tuning(10, id), &inputs, TUNING_ONLY),
            no_level()
        );
    }
    let kept = resolve_one(&with_tuning(10, 4), &inputs, TUNING_ONLY);
    assert_eq!(kept.min_level, Some(10));
}

#[test]
fn content_tuning_levels_outside_1_to_255_give_no_value() {
    let rows = [
        tuning(1, 0, 20),
        tuning(2, 256, 300),
        tuning(3, -5, 20),
        tuning(4, 1, 20),
        tuning(5, 255, 255),
    ];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ..empty()
    };
    for id in 1..=3 {
        assert_eq!(
            resolve_one(&with_tuning(10, id), &inputs, TUNING_ONLY),
            no_level()
        );
    }
    assert_eq!(
        resolve_one(&with_tuning(10, 4), &inputs, TUNING_ONLY).min_level,
        Some(1)
    );
    assert_eq!(
        resolve_one(&with_tuning(10, 5), &inputs, TUNING_ONLY).min_level,
        Some(255)
    );
}

#[test]
fn content_tuning_max_is_none_when_zero_below_the_min_or_out_of_range() {
    let rows = [
        tuning(1, 10, 0),
        tuning(2, 10, 9),
        tuning(3, 10, 10),
        tuning(4, 10, 256),
        tuning(5, 10, -1),
    ];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ..empty()
    };
    let max_of = |id| resolve_one(&with_tuning(20, id), &inputs, TUNING_ONLY);
    assert_eq!(max_of(1).max_level, None);
    assert_eq!(max_of(2).max_level, None);
    assert_eq!(max_of(3).max_level, Some(10));
    assert_eq!(max_of(4).max_level, None);
    assert_eq!(max_of(5).max_level, None);
    assert_eq!(max_of(1).min_level, Some(10));
}

#[test]
fn content_tuning_uimap_source_takes_the_lowest_order_index() {
    let rows = [tuning(1, 10, 20), tuning(2, 30, 40)];
    let ui_maps = [
        UiMapIn {
            id: 100,
            content_tuning_id: 1,
        },
        UiMapIn {
            id: 200,
            content_tuning_id: 2,
        },
    ];
    let assignments = [
        UiMapAssignmentIn {
            id: 1,
            ui_map_id: 100,
            order_index: 5,
            map_id: 0,
            area_id: 9,
        },
        UiMapAssignmentIn {
            id: 2,
            ui_map_id: 200,
            order_index: 2,
            map_id: 0,
            area_id: 9,
        },
    ];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ui_maps: &ui_maps,
        ui_map_assignments: &assignments,
        ..empty()
    };
    let level = resolve_one(&area_row(9, 0), &inputs, UIMAP_ONLY);
    assert_eq!(level.min_level, Some(30));
    assert_eq!(level.max_level, Some(40));
    assert_eq!(level.source, Some(LevelSource::ContentTuningUiMap));
    assert!(!level.is_estimated);
}

#[test]
fn content_tuning_uimap_ties_on_order_index_take_the_lowest_assignment_id() {
    let rows = [tuning(1, 10, 20), tuning(2, 30, 40)];
    let ui_maps = [
        UiMapIn {
            id: 100,
            content_tuning_id: 1,
        },
        UiMapIn {
            id: 200,
            content_tuning_id: 2,
        },
    ];
    let assignments = [
        UiMapAssignmentIn {
            id: 8,
            ui_map_id: 200,
            order_index: 0,
            map_id: 0,
            area_id: 9,
        },
        UiMapAssignmentIn {
            id: 3,
            ui_map_id: 100,
            order_index: 0,
            map_id: 0,
            area_id: 9,
        },
    ];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ui_maps: &ui_maps,
        ui_map_assignments: &assignments,
        ..empty()
    };
    let level = resolve_one(&area_row(9, 0), &inputs, UIMAP_ONLY);
    assert_eq!(level.min_level, Some(10));
}

#[test]
fn content_tuning_uimap_ignores_other_areas_negative_ids_and_missing_rows() {
    let rows = [tuning(1, 10, 20)];
    let ui_maps = [UiMapIn {
        id: 100,
        content_tuning_id: 1,
    }];
    let assignments = [
        UiMapAssignmentIn {
            id: 1,
            ui_map_id: 100,
            order_index: 0,
            map_id: 0,
            area_id: 8,
        },
        UiMapAssignmentIn {
            id: 2,
            ui_map_id: 100,
            order_index: 0,
            map_id: 0,
            area_id: -1,
        },
        UiMapAssignmentIn {
            id: 3,
            ui_map_id: 555,
            order_index: 0,
            map_id: 0,
            area_id: 9,
        },
    ];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ui_maps: &ui_maps,
        ui_map_assignments: &assignments,
        ..empty()
    };
    assert_eq!(
        resolve_one(&area_row(9, 0), &inputs, UIMAP_ONLY),
        no_level()
    );
    assert_eq!(
        resolve_one(&area_row(8, 0), &inputs, UIMAP_ONLY).min_level,
        Some(10)
    );
}

#[test]
fn exploration_level_source_gives_a_min_with_no_max() {
    let mut area = area_row(1, 0);
    area.exploration_level = 25;
    let level = resolve_one(&area, &empty(), EXPLORATION_ONLY);
    assert_eq!(
        level,
        ResolvedLevel {
            min_level: Some(25),
            max_level: None,
            source: Some(LevelSource::ExplorationLevel),
            is_estimated: false,
            from_area_id: None,
        }
    );
}

#[test]
fn exploration_level_zero_and_above_255_give_no_value() {
    let mut zero = area_row(1, 0);
    zero.exploration_level = 0;
    let mut huge = area_row(2, 0);
    huge.exploration_level = 256;
    assert_eq!(resolve_one(&zero, &empty(), EXPLORATION_ONLY), no_level());
    assert_eq!(resolve_one(&huge, &empty(), EXPLORATION_ONLY), no_level());
}

#[test]
fn the_order_picks_the_first_source_that_gives_a_value() {
    let rows = [tuning(7, 10, 20)];
    let inputs = LevelInputs {
        content_tuning: &rows,
        ..empty()
    };
    let mut area = with_tuning(1, 7);
    area.exploration_level = 30;
    let tuning_first = [
        LevelSource::ContentTuningArea,
        LevelSource::ExplorationLevel,
    ];
    let exploration_first = [
        LevelSource::ExplorationLevel,
        LevelSource::ContentTuningArea,
    ];
    assert_eq!(
        resolve_one(&area, &inputs, &tuning_first).min_level,
        Some(10)
    );
    assert_eq!(
        resolve_one(&area, &inputs, &exploration_first).min_level,
        Some(30)
    );
    let skips_empty_source = [
        LevelSource::ContentTuningUiMap,
        LevelSource::ExplorationLevel,
    ];
    let level = resolve_one(&area, &inputs, &skips_empty_source);
    assert_eq!(level.source, Some(LevelSource::ExplorationLevel));
}

#[test]
fn the_settings_order_runs_curated_then_tuning_then_uimap_then_exploration() {
    assert_eq!(
        LEVEL_SOURCE_ORDER,
        &[
            LevelSource::Curated,
            LevelSource::ContentTuningArea,
            LevelSource::ContentTuningUiMap,
            LevelSource::ExplorationLevel
        ]
    );
}

#[test]
fn a_child_without_a_value_takes_the_nearest_ancestor_with_one() {
    let curated = [AreaLevelOverride {
        area_id: 1,
        min_level: 20,
        max_level: Some(30),
        is_estimated: true,
    }];
    let inputs = LevelInputs {
        curated: &curated,
        ..empty()
    };
    let areas = [area_row(1, 0), area_row(2, 1), area_row(3, 2)];
    let resolved = resolve_levels(&areas, &inputs, LEVEL_SOURCE_ORDER).expect("resolves");
    let inherited = ResolvedLevel {
        min_level: Some(20),
        max_level: Some(30),
        source: Some(LevelSource::Curated),
        is_estimated: true,
        from_area_id: Some(1),
    };
    assert_eq!(resolved[&2], inherited);
    assert_eq!(resolved[&3], inherited);
    assert_eq!(resolved[&1].from_area_id, None);
}

#[test]
fn a_child_with_its_own_value_does_not_inherit() {
    let mut child = area_row(2, 1);
    child.exploration_level = 5;
    let mut parent = area_row(1, 0);
    parent.exploration_level = 50;
    let resolved =
        resolve_levels(&[parent, child], &empty(), LEVEL_SOURCE_ORDER).expect("resolves");
    assert_eq!(resolved[&2].min_level, Some(5));
    assert_eq!(resolved[&2].from_area_id, None);
}

#[test]
fn the_walk_ends_at_parent_zero_and_at_an_unknown_parent() {
    let mut zero = area_row(0, 0);
    zero.exploration_level = 33;
    let areas = [zero, area_row(1, 0), area_row(2, 777), area_row(3, 2)];
    let resolved = resolve_levels(&areas, &empty(), LEVEL_SOURCE_ORDER).expect("resolves");
    assert_eq!(resolved[&0].min_level, Some(33));
    for id in 1..=3 {
        assert_eq!(resolved[&id], no_level());
    }
}

#[test]
fn a_chain_of_8_parent_steps_resolves() {
    let mut areas: Vec<AreaIn> = (1..=8).map(|id| area_row(id, id + 1)).collect();
    let mut root = area_row(9, 0);
    root.exploration_level = 44;
    areas.push(root);
    let resolved = resolve_levels(&areas, &empty(), LEVEL_SOURCE_ORDER).expect("nine areas fit");
    assert_eq!(resolved[&1].min_level, Some(44));
    assert_eq!(resolved[&1].from_area_id, Some(9));
}

#[test]
fn a_chain_of_9_parent_steps_is_too_deep() {
    let mut areas: Vec<AreaIn> = (1..=9).map(|id| area_row(id, id + 1)).collect();
    let mut root = area_row(10, 0);
    root.exploration_level = 44;
    areas.push(root);
    let errors = resolve_levels(&areas, &empty(), LEVEL_SOURCE_ORDER).expect_err("too deep");
    assert_eq!(errors, vec![ImportError::AreaParentTooDeep { area_id: 1 }]);
}

#[test]
fn every_cycle_and_depth_error_is_collected_in_area_order() {
    let mut areas = vec![
        area_row(1, 2),
        area_row(2, 1),
        area_row(3, 3),
        area_row(4, 1),
        area_row(5, 0),
    ];
    areas.extend((20..=29).map(|id| area_row(id, id + 1)));
    areas.push(area_row(30, 0));
    let errors = resolve_levels(&areas, &empty(), LEVEL_SOURCE_ORDER).expect_err("rejected");
    assert_eq!(
        errors,
        vec![
            ImportError::AreaParentCycle { area_id: 1 },
            ImportError::AreaParentCycle { area_id: 2 },
            ImportError::AreaParentCycle { area_id: 3 },
            ImportError::AreaParentCycle { area_id: 4 },
            ImportError::AreaParentTooDeep { area_id: 20 },
            ImportError::AreaParentTooDeep { area_id: 21 },
        ]
    );
}

#[test]
fn a_cycle_is_reported_even_when_the_areas_have_their_own_values() {
    let mut first = area_row(1, 2);
    first.exploration_level = 10;
    let mut second = area_row(2, 1);
    second.exploration_level = 10;
    let errors =
        resolve_levels(&[first, second], &empty(), LEVEL_SOURCE_ORDER).expect_err("rejected");
    assert_eq!(
        errors,
        vec![
            ImportError::AreaParentCycle { area_id: 1 },
            ImportError::AreaParentCycle { area_id: 2 },
        ]
    );
}

#[test]
fn the_first_row_of_a_repeated_area_id_wins() {
    let mut first = area_row(1, 0);
    first.exploration_level = 10;
    let mut second = area_row(1, 0);
    second.exploration_level = 99;
    let resolved =
        resolve_levels(&[first, second], &empty(), LEVEL_SOURCE_ORDER).expect("resolves");
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[&1].min_level, Some(10));
}

#[test]
fn questie_npcs_with_4_npcs_give_nothing() {
    let npcs: Vec<QuestieNpcLevel> = (1..=4).map(|level| npc(level, level + 5, &[1])).collect();
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    assert_eq!(
        resolve_one(&area_row(1, 0), &inputs, QUESTIE_ONLY),
        no_level()
    );
}

#[test]
fn questie_npcs_with_5_npcs_are_enough() {
    let npcs: Vec<QuestieNpcLevel> = (1..=5).map(|level| npc(level, level + 5, &[1])).collect();
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    assert_eq!(
        resolve_one(&area_row(1, 0), &inputs, QUESTIE_ONLY).min_level,
        Some(1)
    );
}

#[test]
fn questie_npcs_with_10_npcs_give_nearest_rank_percentiles_and_are_estimated() {
    let npcs: Vec<QuestieNpcLevel> = (1..=10).map(|level| npc(level, level + 10, &[1])).collect();
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    let level = resolve_one(&area_row(1, 0), &inputs, QUESTIE_ONLY);
    assert_eq!(
        level,
        ResolvedLevel {
            min_level: Some(1),
            max_level: Some(19),
            source: Some(LevelSource::QuestieNpcs),
            is_estimated: true,
            from_area_id: None,
        }
    );
}

#[test]
fn questie_npcs_percentiles_sort_their_values_first() {
    let mut npcs: Vec<QuestieNpcLevel> =
        (1..=20).map(|level| npc(level, level + 20, &[1])).collect();
    npcs.reverse();
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    let level = resolve_one(&area_row(1, 0), &inputs, QUESTIE_ONLY);
    assert_eq!(level.min_level, Some(2));
    assert_eq!(level.max_level, Some(38));
}

#[test]
fn questie_npcs_ignore_elites_friendly_npcs_and_other_zones() {
    let mut npcs: Vec<QuestieNpcLevel> =
        (10..=19).map(|level| npc(level, level + 1, &[1])).collect();
    let mut elite = npc(1, 99, &[1]);
    elite.elite = true;
    let mut alliance_only = npc(1, 99, &[1]);
    alliance_only.hostile_to = HostileTo::Alliance;
    let mut horde_only = npc(1, 99, &[1]);
    horde_only.hostile_to = HostileTo::Horde;
    let mut neutral = npc(1, 99, &[1]);
    neutral.hostile_to = HostileTo::Neither;
    npcs.extend([elite, alliance_only, horde_only, neutral, npc(1, 99, &[2])]);
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    let level = resolve_one(&area_row(1, 0), &inputs, QUESTIE_ONLY);
    assert_eq!(level.min_level, Some(10));
    assert_eq!(level.max_level, Some(19));
}

#[test]
fn questie_npcs_count_once_per_area_and_spread_over_their_zones() {
    let mut npcs: Vec<QuestieNpcLevel> =
        (1..=4).map(|level| npc(level, level, &[1, 1, 2])).collect();
    npcs.push(npc(5, 5, &[2]));
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    let areas = [area_row(1, 0), area_row(2, 0)];
    let resolved = resolve_levels(&areas, &inputs, QUESTIE_ONLY).expect("resolves");
    assert_eq!(resolved[&1], no_level());
    assert_eq!(resolved[&2].min_level, Some(1));
}

#[test]
fn questie_npcs_run_only_when_the_order_names_them_and_the_data_is_there() {
    let npcs: Vec<QuestieNpcLevel> = (1..=10).map(|level| npc(level, level, &[1])).collect();
    let with_data = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    let area = area_row(1, 0);
    assert_eq!(
        resolve_one(&area, &with_data, LEVEL_SOURCE_ORDER),
        no_level()
    );
    assert_eq!(resolve_one(&area, &empty(), QUESTIE_ONLY), no_level());
}

#[test]
fn questie_npcs_max_is_none_when_below_the_min() {
    let npcs: Vec<QuestieNpcLevel> = (0..6).map(|_| npc(30, 10, &[1])).collect();
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    let level = resolve_one(&area_row(1, 0), &inputs, QUESTIE_ONLY);
    assert_eq!(level.min_level, Some(30));
    assert_eq!(level.max_level, None);
}

#[test]
fn an_area_inherits_a_questie_range_with_its_estimate_flag() {
    let npcs: Vec<QuestieNpcLevel> = (1..=10).map(|level| npc(level, level, &[1])).collect();
    let inputs = LevelInputs {
        questie_npcs: Some(&npcs),
        ..empty()
    };
    let areas = [area_row(1, 0), area_row(2, 1)];
    let resolved = resolve_levels(&areas, &inputs, QUESTIE_ONLY).expect("resolves");
    assert!(resolved[&2].is_estimated);
    assert_eq!(resolved[&2].from_area_id, Some(1));
    assert_eq!(resolved[&2].source, Some(LevelSource::QuestieNpcs));
}

#[test]
fn random_parent_graphs_never_panic_and_keep_their_invariants() {
    let mut rng = Rng(0x9E37_79B9_7F4A_7C15);
    let mut ok_count = 0;
    let mut cycle_count = 0;
    for _ in 0..200 {
        let count = 1 + rng.below(20);
        let areas: Vec<AreaIn> = (1..=count)
            .map(|id| {
                let mut area = area_row(id, rng.below(count + 3));
                if rng.below(3) == 0 {
                    area.exploration_level = 1 + rng.below(60);
                }
                area
            })
            .collect();
        match resolve_levels(&areas, &empty(), LEVEL_SOURCE_ORDER) {
            Ok(resolved) => {
                ok_count += 1;
                assert_eq!(resolved.len(), areas.len());
                for level in resolved.values() {
                    let Some(from) = level.from_area_id else {
                        continue;
                    };
                    let origin = resolved[&from];
                    assert_eq!(origin.from_area_id, None);
                    assert_eq!(origin.min_level, level.min_level);
                }
            }
            Err(errors) => {
                assert!(!errors.is_empty());
                for error in errors {
                    let (ImportError::AreaParentCycle { area_id }
                    | ImportError::AreaParentTooDeep { area_id }) = error
                    else {
                        panic!("unexpected error {error:?}");
                    };
                    assert!((1..=count).contains(&area_id));
                    // Walk the parent pointers: at most 9 hops reach a root or an unknown parent.
                    let mut current = area_id;
                    let mut visited = vec![current];
                    let mut revisits = false;
                    while let Some(row) = areas.iter().find(|row| row.id == current) {
                        if row.parent_id == 0 || row.parent_id > count {
                            break;
                        }
                        current = row.parent_id;
                        if visited.contains(&current) {
                            revisits = true;
                            break;
                        }
                        visited.push(current);
                    }
                    if matches!(error, ImportError::AreaParentCycle { .. }) {
                        cycle_count += 1;
                        assert!(revisits, "area {area_id} does not cycle");
                    } else {
                        // Hops to a root or an unknown parent, cycles included, capped at 20.
                        let mut hops = 0;
                        let mut at = area_id;
                        while hops < 20 {
                            let parent = areas[at as usize - 1].parent_id;
                            if parent == 0 || parent > count {
                                break;
                            }
                            at = parent;
                            hops += 1;
                        }
                        assert!(hops > 8, "area {area_id} is not too deep");
                    }
                }
            }
        }
    }
    assert!(ok_count >= 1, "no case resolved");
    assert!(cycle_count >= 1, "no case reported a cycle");
}
