//! R10 and the polyline property: danger checks on the route data, through the public API.

mod common;

use std::collections::BTreeSet;

use common::{Rng, Tables, adt_grid, area_row, assemble, center, empty_curated};
use routedata::curated::AreaLevelOverride;
use routedata::danger::{DangerFinding, DangerProfile, Faction};
use routedata::data::RouteData;
use routedata::grid::{AreaGrid, NO_ADT};
use routedata::import::build_snapshot;

const MAP: u32 = 9001;

const LOW: u32 = 100;
const HUB_HORDE: u32 = 101;
const NO_LEVEL: u32 = 102;
const HUB_ALLIANCE: u32 = 103;
const SANCTUARY: u32 = 104;
const UNKNOWN: u32 = 999;

/// Row 0 of the grid, by column: a level 20 zone, a level 15 Horde hub, an area with no level, no ADT, area 0, an
/// area the snapshot lacks, a level 5 Alliance hub, a level 4 sanctuary that still names a Horde hub.
fn row_zero(col: u32) -> u32 {
    match col {
        0 => LOW,
        1 => HUB_HORDE,
        2 => NO_LEVEL,
        4 => 0,
        5 => UNKNOWN,
        6 => HUB_ALLIANCE,
        7 => SANCTUARY,
        _ => NO_ADT,
    }
}

fn grid() -> AreaGrid {
    adt_grid(
        MAP,
        |col, row| if row == 0 { row_zero(col) } else { NO_ADT },
    )
}

fn level(area_id: u32, min_level: u8, is_estimated: bool) -> AreaLevelOverride {
    AreaLevelOverride {
        area_id,
        min_level,
        max_level: None,
        is_estimated,
    }
}

fn data() -> RouteData {
    let mut tables = Tables::default();
    let mut horde_hub = area_row(HUB_HORDE, 0);
    horde_hub.faction_group_mask = 0x4;
    let mut alliance_hub = area_row(HUB_ALLIANCE, 0);
    alliance_hub.faction_group_mask = 0x2;
    tables.areas = vec![
        area_row(0, 0),
        area_row(LOW, 0),
        horde_hub,
        area_row(NO_LEVEL, 0),
        alliance_hub,
        area_row(SANCTUARY, 0),
    ];
    let mut file = empty_curated();
    file.area_levels = vec![
        level(0, 50, false),
        level(LOW, 20, true),
        level(HUB_HORDE, 15, false),
        level(HUB_ALLIANCE, 5, false),
        level(SANCTUARY, 4, false),
    ];
    let mut snapshot = build_snapshot(&tables.view(), &file, &[], None, 0)
        .expect("builds")
        .snapshot;
    // The settings do not verify the sanctuary flag yet, so the sanctuary is set on the record.
    let sanctuary = snapshot
        .areas
        .iter_mut()
        .find(|area| area.id == SANCTUARY)
        .expect("area");
    sanctuary.is_sanctuary = true;
    sanctuary.hub_faction = Some(routedata::curated::HubFaction::Horde);
    assemble(snapshot, vec![grid()])
}

fn profile(faction: Faction, level: u16) -> DangerProfile {
    DangerProfile {
        faction,
        level,
        enemy_hub_warnings: true,
    }
}

fn cell_point(col: u32) -> [f64; 3] {
    let [x, y] = center(&grid(), col, 0);
    [x, y, 0.0]
}

fn at(data: &RouteData, col: u32, profile: DangerProfile) -> Vec<DangerFinding> {
    data.danger_at(MAP, cell_point(col), &profile)
}

fn zone_level(
    area_id: u32,
    zone_min_level: u8,
    player_level: u16,
    level_is_estimated: bool,
) -> DangerFinding {
    DangerFinding::ZoneLevel {
        area_id,
        zone_min_level,
        player_level,
        level_is_estimated,
    }
}

const UNKNOWN_NONE: DangerFinding = DangerFinding::ZoneLevelUnknown { area_id: None };

#[test]
fn a_zone_at_the_level_plus_3_gives_no_finding_and_at_plus_4_a_zone_level() {
    let data = data();
    assert_eq!(at(&data, 0, profile(Faction::Alliance, 17)), vec![]);
    assert_eq!(
        at(&data, 0, profile(Faction::Alliance, 16)),
        vec![zone_level(LOW, 20, 16, true)]
    );
    assert_eq!(at(&data, 0, profile(Faction::Alliance, 60)), vec![]);
}

#[test]
fn the_zone_level_finding_carries_the_estimate_flag_of_the_area() {
    let data = data();
    let findings = at(&data, 1, profile(Faction::Horde, 1));
    assert_eq!(findings, vec![zone_level(HUB_HORDE, 15, 1, false)]);
}

#[test]
fn a_level_of_u16_max_does_not_overflow() {
    let data = data();
    assert_eq!(at(&data, 0, profile(Faction::Alliance, u16::MAX)), vec![]);
}

#[test]
fn an_enemy_hub_is_reported_only_for_the_opposed_faction() {
    let data = data();
    let alliance = at(&data, 1, profile(Faction::Alliance, 60));
    assert_eq!(
        alliance,
        vec![DangerFinding::EnemyHub {
            area_id: HUB_HORDE,
            hub_faction: Faction::Horde,
        }]
    );
    assert_eq!(at(&data, 1, profile(Faction::Horde, 60)), vec![]);
    let horde = at(&data, 6, profile(Faction::Horde, 60));
    assert_eq!(
        horde,
        vec![DangerFinding::EnemyHub {
            area_id: HUB_ALLIANCE,
            hub_faction: Faction::Alliance,
        }]
    );
}

#[test]
fn an_enemy_hub_is_not_reported_when_the_warnings_are_off() {
    let data = data();
    let quiet = DangerProfile {
        enemy_hub_warnings: false,
        ..profile(Faction::Alliance, 60)
    };
    assert_eq!(at(&data, 1, quiet), vec![]);
}

#[test]
fn a_zone_level_and_an_enemy_hub_of_one_area_are_two_findings() {
    let data = data();
    let findings = at(&data, 1, profile(Faction::Alliance, 1));
    assert_eq!(findings.len(), 2);
    assert_eq!(findings[0], zone_level(HUB_HORDE, 15, 1, false));
    assert!(matches!(findings[1], DangerFinding::EnemyHub { .. }));
}

#[test]
fn a_sanctuary_is_never_an_enemy_hub() {
    let data = data();
    assert_eq!(at(&data, 7, profile(Faction::Alliance, 60)), vec![]);
}

#[test]
fn a_cell_with_no_adt_gives_an_unknown_level_with_no_area() {
    let data = data();
    assert_eq!(
        at(&data, 3, profile(Faction::Alliance, 60)),
        vec![UNKNOWN_NONE]
    );
}

#[test]
fn area_0_and_an_area_the_snapshot_lacks_give_an_unknown_level_with_their_id() {
    let data = data();
    let player = profile(Faction::Alliance, 60);
    assert_eq!(
        at(&data, 4, player),
        vec![DangerFinding::ZoneLevelUnknown { area_id: Some(0) }]
    );
    assert_eq!(
        at(&data, 5, player),
        vec![DangerFinding::ZoneLevelUnknown {
            area_id: Some(UNKNOWN)
        }]
    );
}

#[test]
fn a_known_area_with_no_level_gives_an_unknown_level_with_its_id() {
    let data = data();
    assert_eq!(
        at(&data, 2, profile(Faction::Alliance, 60)),
        vec![DangerFinding::ZoneLevelUnknown {
            area_id: Some(NO_LEVEL)
        }]
    );
}

#[test]
fn a_point_outside_the_box_and_a_map_without_a_grid_give_an_unknown_level_with_no_area() {
    let data = data();
    let player = profile(Faction::Alliance, 60);
    assert_eq!(
        data.danger_at(MAP, [-5000.0, 0.0, 0.0], &player),
        vec![UNKNOWN_NONE]
    );
    assert_eq!(
        data.danger_at(MAP, [f64::NAN, 0.0, 0.0], &player),
        vec![UNKNOWN_NONE]
    );
    assert_eq!(
        data.danger_at(1234, cell_point(0), &player),
        vec![UNKNOWN_NONE]
    );
}

#[test]
fn the_z_coordinate_is_ignored() {
    let data = data();
    let player = profile(Faction::Alliance, 1);
    let [x, y, _] = cell_point(0);
    assert_eq!(
        data.danger_at(MAP, [x, y, 9999.0], &player),
        data.danger_at(MAP, [x, y, -9999.0], &player)
    );
}

#[test]
fn danger_along_gives_one_finding_per_kind_and_area_in_path_order() {
    let data = data();
    let player = profile(Faction::Alliance, 1);
    let path = [cell_point(1), cell_point(0), cell_point(1), cell_point(0)];
    let findings = data.danger_along(MAP, &path, &player);
    assert_eq!(
        findings,
        vec![
            zone_level(HUB_HORDE, 15, 1, false),
            DangerFinding::EnemyHub {
                area_id: HUB_HORDE,
                hub_faction: Faction::Horde
            },
            zone_level(LOW, 20, 1, true),
        ]
    );
}

#[test]
fn danger_along_lists_the_cells_between_the_vertices() {
    let data = data();
    let player = profile(Faction::Alliance, 60);
    let findings = data.danger_along(MAP, &[cell_point(0), cell_point(5)], &player);
    assert_eq!(
        findings,
        vec![
            DangerFinding::EnemyHub {
                area_id: HUB_HORDE,
                hub_faction: Faction::Horde
            },
            DangerFinding::ZoneLevelUnknown {
                area_id: Some(NO_LEVEL)
            },
            UNKNOWN_NONE,
            DangerFinding::ZoneLevelUnknown { area_id: Some(0) },
            DangerFinding::ZoneLevelUnknown {
                area_id: Some(UNKNOWN)
            },
        ]
    );
}

#[test]
fn danger_along_adds_one_unknown_for_vertices_outside_the_box_at_their_place() {
    let data = data();
    let player = profile(Faction::Alliance, 1);
    let outside = [-5000.0, 0.0, 0.0];
    let findings = data.danger_along(
        MAP,
        &[cell_point(0), outside, outside, cell_point(1)],
        &player,
    );
    assert_eq!(
        findings,
        vec![
            zone_level(LOW, 20, 1, true),
            UNKNOWN_NONE,
            zone_level(HUB_HORDE, 15, 1, false),
            DangerFinding::EnemyHub {
                area_id: HUB_HORDE,
                hub_faction: Faction::Horde
            },
        ]
    );
}

#[test]
fn danger_along_with_a_non_finite_vertex_reports_it_as_unknown() {
    let data = data();
    let player = profile(Faction::Alliance, 60);
    let findings = data.danger_along(MAP, &[cell_point(2), [f64::NAN, f64::NAN, 0.0]], &player);
    assert_eq!(
        findings,
        vec![
            DangerFinding::ZoneLevelUnknown {
                area_id: Some(NO_LEVEL)
            },
            UNKNOWN_NONE
        ]
    );
}

#[test]
fn an_empty_polyline_gives_nothing_and_a_one_point_polyline_gives_the_findings_of_the_point() {
    let data = data();
    let player = profile(Faction::Alliance, 1);
    assert_eq!(data.danger_along(MAP, &[], &player), vec![]);
    assert_eq!(
        data.danger_along(MAP, &[cell_point(1)], &player),
        data.danger_at(MAP, cell_point(1), &player)
    );
    assert_eq!(
        data.danger_along(MAP, &[[-5000.0, 0.0, 0.0]], &player),
        vec![UNKNOWN_NONE]
    );
}

#[test]
fn a_map_without_a_grid_gives_one_unknown_for_the_whole_polyline() {
    let data = data();
    let player = profile(Faction::Alliance, 1);
    let path = [cell_point(0), cell_point(1), cell_point(2)];
    assert_eq!(data.danger_along(4321, &path, &player), vec![UNKNOWN_NONE]);
}

#[test]
fn danger_mask_is_none_for_a_map_without_a_grid() {
    let data = data();
    assert_eq!(data.danger_mask(4321, &profile(Faction::Alliance, 1)), None);
}

#[test]
fn the_danger_mask_marks_zone_level_and_enemy_hub_cells_only() {
    let data = data();
    let mask = data
        .danger_mask(MAP, &profile(Faction::Alliance, 1))
        .expect("grid");
    assert_eq!(mask.map_id(), MAP);
    let marked = |col: u32| {
        let [x, y, _] = cell_point(col);
        mask.is_dangerous_at(x, y)
    };
    assert!(marked(0));
    assert!(marked(1));
    assert!(!marked(2));
    assert!(!marked(3));
    assert!(!marked(4));
    assert!(!marked(5));
    assert!(marked(6));
    assert!(!marked(7));
    assert!(!mask.is_dangerous_at(-5000.0, 0.0));
    assert!(!mask.is_dangerous_at(f64::NAN, 0.0));
}

#[test]
fn the_danger_mask_follows_the_profile() {
    let data = data();
    let strong = data
        .danger_mask(MAP, &profile(Faction::Alliance, 60))
        .expect("grid");
    assert_eq!(strong.count(), 1);
    let quiet = DangerProfile {
        enemy_hub_warnings: false,
        ..profile(Faction::Alliance, 60)
    };
    assert_eq!(data.danger_mask(MAP, &quiet).expect("grid").count(), 0);
    assert_eq!(
        data.danger_mask(MAP, &profile(Faction::Horde, 60))
            .expect("grid")
            .count(),
        1
    );
}

#[test]
fn rects_merge_runs_per_row_and_count_equals_the_marked_cells() {
    let tables = Tables {
        areas: vec![area_row(1, 0), area_row(2, 0)],
        ..Tables::default()
    };
    let mut file = empty_curated();
    file.area_levels = vec![level(1, 50, false), level(2, 1, false)];
    let snapshot = build_snapshot(&tables.view(), &file, &[], None, 0)
        .expect("builds")
        .snapshot;
    let pattern = |col: u32, row: u32| match (row, col) {
        (0, 0..=2 | 5) | (3, 14 | 15) | (15, 0) => 1,
        _ => 2,
    };
    let grid = adt_grid(MAP, pattern);
    let data = assemble(snapshot, vec![grid.clone()]);
    let mask = data
        .danger_mask(MAP, &profile(Faction::Alliance, 1))
        .expect("grid");
    assert_eq!(mask.count(), 3 + 1 + 2 + 1);
    let cell = |col: u32, row: u32| grid.cell_box(col, row);
    let run = |first: u32, last: u32, row: u32| {
        let [x_min, y_min, _, _] = cell(last, row);
        let [_, _, x_max, y_max] = cell(first, row);
        [x_min, y_min, x_max, y_max]
    };
    let expected = [run(0, 2, 0), run(5, 5, 0), run(14, 15, 3), run(0, 0, 15)];
    let rects = mask.rects();
    assert_eq!(rects.len(), expected.len());
    for (found, wanted) in rects.iter().zip(expected.iter()) {
        for (value, target) in found.iter().zip(wanted.iter()) {
            assert!((value - target).abs() < 1e-6, "{found:?} vs {wanted:?}");
        }
    }
}

#[test]
fn rects_of_an_empty_mask_are_empty_and_a_full_row_is_one_run() {
    let data = data();
    let none = data
        .danger_mask(MAP, &profile(Faction::Alliance, 60))
        .expect("grid");
    assert_eq!(none.rects().len(), 1);
    let tables = Tables {
        areas: vec![area_row(1, 0)],
        ..Tables::default()
    };
    let mut file = empty_curated();
    file.area_levels = vec![level(1, 50, false)];
    let snapshot = build_snapshot(&tables.view(), &file, &[], None, 0)
        .expect("builds")
        .snapshot;
    let everywhere = assemble(snapshot, vec![adt_grid(MAP, |_, _| 1)]);
    let mask = everywhere
        .danger_mask(MAP, &profile(Faction::Alliance, 1))
        .expect("grid");
    assert_eq!(mask.count(), 256);
    assert_eq!(mask.rects().len(), 16);
    let quiet = everywhere
        .danger_mask(MAP, &profile(Faction::Alliance, 60))
        .expect("grid");
    assert_eq!(quiet.rects(), Vec::<[f64; 4]>::new());
}

#[test]
fn the_mask_agrees_with_danger_at_for_every_cell() {
    let data = data();
    let player = profile(Faction::Alliance, 1);
    let mask = data.danger_mask(MAP, &player).expect("grid");
    let grid = grid();
    let mut marked = 0;
    for row in 0..16 {
        for col in 0..16 {
            let [x, y] = center(&grid, col, row);
            let is_known_danger = data
                .danger_at(MAP, [x, y, 0.0], &player)
                .iter()
                .any(|finding| {
                    matches!(
                        finding,
                        DangerFinding::ZoneLevel { .. } | DangerFinding::EnemyHub { .. }
                    )
                });
            assert_eq!(
                mask.is_dangerous_at(x, y),
                is_known_danger,
                "cell {col},{row}"
            );
            marked += u32::from(is_known_danger);
        }
    }
    assert_eq!(mask.count(), marked);
}

#[test]
fn danger_along_equals_the_union_of_danger_at_over_the_cells_it_crosses() {
    let data = data();
    let grid = grid();
    let mut rng = Rng(0xA076_1D64_78BD_642F);
    for case in 0..500 {
        let player = DangerProfile {
            faction: if rng.below(2) == 0 {
                Faction::Alliance
            } else {
                Faction::Horde
            },
            level: u16::try_from(rng.below(40)).expect("small"),
            enemy_hub_warnings: rng.below(4) != 0,
        };
        let count = 1 + rng.below(6);
        let points: Vec<[f64; 3]> = (0..count)
            .map(|_| {
                [
                    rng.float(-120.0, 650.0),
                    rng.float(-120.0, 650.0),
                    rng.float(0.0, 50.0),
                ]
            })
            .collect();
        let mut expected = BTreeSet::new();
        for point in &points {
            if grid.cell_at(point[0], point[1]).is_none() {
                expected.insert(UNKNOWN_NONE);
            }
        }
        if points.len() == 1 {
            expected.extend(data.danger_at(MAP, points[0], &player));
        }
        for pair in points.windows(2) {
            for cell in grid.cells_along([pair[0][0], pair[0][1]], [pair[1][0], pair[1][1]]) {
                let [x, y] = center(&grid, cell.col, cell.row);
                expected.extend(data.danger_at(MAP, [x, y, 0.0], &player));
            }
        }
        let along = data.danger_along(MAP, &points, &player);
        let actual: BTreeSet<DangerFinding> = along.iter().copied().collect();
        assert_eq!(along.len(), actual.len(), "case {case}: a finding repeats");
        assert_eq!(actual, expected, "case {case}: {points:?}");
    }
}
