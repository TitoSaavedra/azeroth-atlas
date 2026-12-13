//! Liquid facts of the collision gather: the hazard sets and their verifier, the floor constants and the ADT liquid
//! cells.
//!
//! The hazard sets are fixed lists of `LiquidType` ids. [`verify_hazard_sets`] checks them against the rows of the
//! client table before a gather starts, so a client update that moves a liquid between water and hazard is caught
//! instead of silently mis-classifying cells.

use wowread::adt_terrain::{TerrainChunk, outer_vertex};
use wowread::world_frame::{AdtCoord, HorizontalBox, UNIT_YD};

use super::terrain::{TerrainTile, chunk_origin};
use super::{
    AdtCollision, CollisionError, FloorSource, GatherSettings, LiquidCell, LiquidClass,
    LiquidSource, TileCollisionStats, narrow_f32,
};

/// `LiquidType` ids that damage a player in an ADT liquid.
pub const ADT_HAZARD_LIQUID_TYPES: [u32; 20] = [
    3, 4, 7, 8, 11, 12, 15, 19, 20, 21, 1174, 1177, 1267, 1268, 1269, 1284, 1295, 1347, 1348, 1349,
];

/// `LiquidType` ids that damage a player in a WMO liquid.
pub const WMO_HAZARD_LIQUID_TYPES: [u32; 20] = [
    3, 4, 7, 8, 11, 12, 15, 19, 20, 21, 1174, 1177, 1267, 1268, 1269, 1284, 1295, 1347, 1348, 1349,
];

/// How far a floor face may lie above the liquid surface and still count as the floor, in yards.
pub const LIQUID_FLOOR_ABOVE_TOLERANCE_YD: f32 = 0.05;

/// Depth below the surface of the fallback floor, in yards.
pub const LIQUID_FLOOR_FALLBACK_DEPTH_YD: f32 = 2.0;

/// The `fatigue` value of an ADT cell whose chunk has no attribute block.
pub const FATIGUE_WHEN_DEEP_ATTRIBUTE_ABSENT: bool = false;

/// `SoundBank` values that mark a hazard liquid.
const HAZARD_SOUND_BANKS: [u32; 2] = [2, 3];

/// `MaterialID` values that mark a hazard liquid.
const HAZARD_MATERIAL_IDS: [u32; 2] = [2, 13];

/// Cells per chunk side.
const CELLS_PER_SIDE: u8 = 8;

/// The columns of one `LiquidType` client table row that the hazard check reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LiquidTypeFacts {
    /// The `LiquidType` id.
    pub id: u32,
    /// The `SoundBank` column.
    pub sound_bank: u32,
    /// The `MaterialID` column.
    pub material_id: u32,
    /// The `Flags` column.
    pub flags: u32,
    /// The `SpellID` column.
    pub spell_id: u32,
}

/// One of the two hazard sets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum HazardSet {
    /// The set for ADT liquids ([`ADT_HAZARD_LIQUID_TYPES`]).
    Adt,
    /// The set for WMO liquids ([`WMO_HAZARD_LIQUID_TYPES`]).
    Wmo,
}

/// What is wrong with a hazard set against the client table. The variants are in report order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum HazardProblem {
    /// The id is in the set but its `SoundBank` is not 2 or 3.
    InSetSoundBankNot23,
    /// The id is not in the set but its `SoundBank` is 2 or 3.
    OutOfSetSoundBank23,
    /// The id is in the set but its `MaterialID` is not 2 or 13.
    InSetMaterialNot2Or13,
    /// The id is not in the set but its `MaterialID` is 2 or 13.
    OutOfSetMaterial2Or13,
    /// The set holds an id that no row has.
    SetIdWithoutRow,
}

/// One disagreement between a hazard set and the client table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HazardSetMismatch {
    /// The set that disagrees.
    pub set: HazardSet,
    /// The `LiquidType` id involved.
    pub id: u32,
    /// What is wrong.
    pub problem: HazardProblem,
}

/// Gives the ids of a hazard set.
///
/// # Arguments
///
/// * `set` - The set.
///
/// # Returns
///
/// The ids of the set.
fn set_ids(set: HazardSet) -> &'static [u32; 20] {
    match set {
        HazardSet::Adt => &ADT_HAZARD_LIQUID_TYPES,
        HazardSet::Wmo => &WMO_HAZARD_LIQUID_TYPES,
    }
}

/// Checks one row against one set and records the mismatches.
///
/// # Arguments
///
/// * `set` - The set to check.
/// * `row` - The client table row.
/// * `mismatches` - Receives the problems found, sound bank first.
fn check_row(set: HazardSet, row: &LiquidTypeFacts, mismatches: &mut Vec<HazardSetMismatch>) {
    let is_in_set = set_ids(set).contains(&row.id);
    let has_hazard_sound = HAZARD_SOUND_BANKS.contains(&row.sound_bank);
    let has_hazard_material = HAZARD_MATERIAL_IDS.contains(&row.material_id);
    let mut report = |problem: HazardProblem| {
        mismatches.push(HazardSetMismatch {
            set,
            id: row.id,
            problem,
        });
    };
    if is_in_set && !has_hazard_sound {
        report(HazardProblem::InSetSoundBankNot23);
    }
    if !is_in_set && has_hazard_sound {
        report(HazardProblem::OutOfSetSoundBank23);
    }
    if is_in_set && !has_hazard_material {
        report(HazardProblem::InSetMaterialNot2Or13);
    }
    if !is_in_set && has_hazard_material {
        report(HazardProblem::OutOfSetMaterial2Or13);
    }
}

/// Checks both hazard sets against the rows of the `LiquidType` table.
///
/// For each set and each row: the id is in the set exactly when `SoundBank` is 2 or 3, and exactly when `MaterialID`
/// is 2 or 13. Every id of a set must have a row. Duplicate row ids are allowed and each row is checked.
///
/// # Arguments
///
/// * `rows` - The rows of the table.
///
/// # Returns
///
/// `Ok(())` when both sets agree with the table.
///
/// # Errors
///
/// Returns every mismatch at once, ordered by set (ADT then WMO), id, then problem in enum order. An empty row list is
/// a [`HazardProblem::SetIdWithoutRow`] for every id of both sets.
pub fn verify_hazard_sets(rows: &[LiquidTypeFacts]) -> Result<(), Vec<HazardSetMismatch>> {
    let mut mismatches = Vec::new();
    for set in [HazardSet::Adt, HazardSet::Wmo] {
        for row in rows {
            check_row(set, row, &mut mismatches);
        }
        for &id in set_ids(set) {
            let has_row = rows.iter().any(|row| row.id == id);
            if !has_row {
                mismatches.push(HazardSetMismatch {
                    set,
                    id,
                    problem: HazardProblem::SetIdWithoutRow,
                });
            }
        }
    }
    mismatches.sort_by_key(|mismatch| (mismatch.set, mismatch.id, mismatch.problem));
    if mismatches.is_empty() {
        Ok(())
    } else {
        Err(mismatches)
    }
}

/// Tells whether a liquid type is in a hazard set.
///
/// # Arguments
///
/// * `source` - The set to look in.
/// * `id` - The `LiquidType` id.
///
/// # Returns
///
/// True when the id is in the set.
#[must_use]
pub fn is_hazard(source: HazardSet, id: u32) -> bool {
    set_ids(source).contains(&id)
}

/// Gives the four corners of a liquid cell as `(column, row)` grid vertices in the order NW, NE, SE, SW.
///
/// # Arguments
///
/// * `row` - Cell row, growing south.
/// * `col` - Cell column, growing east.
///
/// # Returns
///
/// The corners `(i, j)` with `i` the column (east) and `j` the row (south).
fn cell_corners(row: u8, col: u8) -> [(u8, u8); 4] {
    [
        (col, row),
        (col + 1, row),
        (col + 1, row + 1),
        (col, row + 1),
    ]
}

/// Gathers the liquid cells of one ADT whose outline meets the request box.
///
/// Cells come in the order instance (chunk, then layer), then cell. The floor of each corner is the `MCVT` outer
/// height of the same chunk, kept raw even above the surface and over a hole.
///
/// # Arguments
///
/// * `tile` - The ADT's terrain, with its chunks indexed.
/// * `adt` - The parsed ADT; `adt.liquids` is read.
/// * `request_box` - The request box; closed.
/// * `settings` - Knows the valid `LiquidType` ids.
/// * `cells` - Receives the cells.
/// * `stats` - Receives the liquid counters.
///
/// # Errors
///
/// Returns [`CollisionError::UnknownLiquidType`] when a cell to emit belongs to an instance whose id the settings do
/// not know, naming that tile and id.
pub(crate) fn gather_adt_liquids(
    tile: &TerrainTile<'_>,
    adt: &AdtCollision,
    request_box: &HorizontalBox,
    settings: &GatherSettings,
    cells: &mut Vec<LiquidCell>,
    stats: &mut TileCollisionStats,
) -> Result<(), CollisionError> {
    let Some(liquids) = adt.liquids.as_ref() else {
        return Ok(());
    };
    let mut instances: Vec<_> = liquids.instances.iter().collect();
    instances.sort_by_key(|instance| (instance.chunk, instance.layer));
    for instance in instances {
        let chunk = tile.chunk(instance.chunk);
        let liquid_type = u32::from(instance.liquid_type);
        let [rect_x, rect_y, rect_width, rect_height] = instance.rect;
        let last_row = rect_y.saturating_add(rect_height).min(CELLS_PER_SIDE);
        let last_col = rect_x.saturating_add(rect_width).min(CELLS_PER_SIDE);
        let origin = chunk_origin(tile.tile, instance.chunk % 16, instance.chunk / 16);
        for row in rect_y..last_row {
            for col in rect_x..last_col {
                let bit = u32::from(row) * 8 + u32::from(col);
                let exists = (instance.exists >> bit) & 1 == 1;
                if !exists {
                    continue;
                }
                let corners = cell_corners(row, col);
                let positions = corners.map(|(i, j)| {
                    [
                        origin.0 - f64::from(j) * UNIT_YD,
                        origin.1 - f64::from(i) * UNIT_YD,
                    ]
                });
                if !outline_meets(&positions, request_box) {
                    continue;
                }
                if !settings.knows_liquid_type(liquid_type) {
                    return Err(CollisionError::UnknownLiquidType {
                        tile: tile.tile,
                        id: liquid_type,
                    });
                }
                let cell = build_cell(tile.tile, instance, chunk, (row, col), corners, positions);
                count_cell(&cell, chunk, bit, stats);
                cells.push(cell);
            }
        }
    }
    Ok(())
}

/// Tells whether the AABB of a cell outline meets a box.
///
/// # Arguments
///
/// * `positions` - The four corners `[x, y]` in F.
/// * `request_box` - The closed box.
///
/// # Returns
///
/// True when the AABB of the corners meets the box.
fn outline_meets(positions: &[[f64; 2]; 4], request_box: &HorizontalBox) -> bool {
    let mut aabb = HorizontalBox {
        min_x: f64::INFINITY,
        min_y: f64::INFINITY,
        max_x: f64::NEG_INFINITY,
        max_y: f64::NEG_INFINITY,
    };
    for position in positions {
        aabb.min_x = aabb.min_x.min(position[0]);
        aabb.max_x = aabb.max_x.max(position[0]);
        aabb.min_y = aabb.min_y.min(position[1]);
        aabb.max_y = aabb.max_y.max(position[1]);
    }
    aabb.intersects(request_box)
}

/// Builds one ADT liquid cell.
///
/// # Arguments
///
/// * `tile` - The ADT that holds the instance.
/// * `instance` - The `MH2O` instance.
/// * `chunk` - The terrain chunk of the instance.
/// * `cell_rc` - Cell `(row, col)` inside the chunk.
/// * `corners` - The corner grid vertices from [`cell_corners`].
/// * `positions` - The corner positions in F as `f64`.
///
/// # Returns
///
/// The cell with terrain floors.
fn build_cell(
    tile: AdtCoord,
    instance: &wowread::mh2o::LiquidInstance,
    chunk: &TerrainChunk,
    cell_rc: (u8, u8),
    corners: [(u8, u8); 4],
    positions: [[f64; 2]; 4],
) -> LiquidCell {
    let (row, col) = cell_rc;
    let [rect_x, rect_y, _, _] = instance.rect;
    let surface_z = corners.map(|(i, j)| instance.surface_at(j - rect_y, i - rect_x));
    let floor_z = corners.map(|(i, j)| chunk.height(outer_vertex(j, i)));
    let outline = positions.map(|position| [narrow_f32(position[0]), narrow_f32(position[1])]);
    let liquid_type = u32::from(instance.liquid_type);
    let class = if is_hazard(HazardSet::Adt, liquid_type) {
        LiquidClass::Hazard
    } else {
        LiquidClass::Water
    };
    let bit = u32::from(row) * 8 + u32::from(col);
    let fatigue = instance
        .attributes
        .map_or(FATIGUE_WHEN_DEEP_ATTRIBUTE_ABSENT, |attributes| {
            (attributes.deep >> bit) & 1 == 1
        });
    LiquidCell {
        outline,
        surface_z,
        floor_z,
        floor_source: [FloorSource::Terrain; 4],
        liquid_type,
        class,
        fatigue,
        source: LiquidSource::Adt {
            tile,
            chunk: instance.chunk,
            layer: instance.layer,
            cell: row * CELLS_PER_SIDE + col,
        },
    }
}

/// Adds one emitted cell to the counters.
///
/// # Arguments
///
/// * `cell` - The emitted cell.
/// * `chunk` - The terrain chunk under the cell.
/// * `bit` - The cell bit `row * 8 + col`.
/// * `stats` - The counters to update.
fn count_cell(cell: &LiquidCell, chunk: &TerrainChunk, bit: u32, stats: &mut TileCollisionStats) {
    stats.liquid_cells += 1;
    if cell.class == LiquidClass::Hazard {
        stats.hazard_cells += 1;
    }
    let is_over_hole = (chunk.hole_cells() >> bit) & 1 == 1;
    if is_over_hole {
        stats.liquid_cells_over_holes += 1;
    }
    stats.liquid_floor_terrain += 4;
}

#[cfg(test)]
mod tests {
    use super::{
        ADT_HAZARD_LIQUID_TYPES, HazardProblem, HazardSet, HazardSetMismatch, LiquidTypeFacts,
        WMO_HAZARD_LIQUID_TYPES, is_hazard, verify_hazard_sets,
    };

    /// Rows that agree with both sets: set ids with `SoundBank` 2 and `MaterialID` 13, plus two ordinary liquids.
    fn agreeing_rows() -> Vec<LiquidTypeFacts> {
        let mut rows: Vec<LiquidTypeFacts> = ADT_HAZARD_LIQUID_TYPES
            .iter()
            .map(|&id| row(id, 2, 13))
            .collect();
        rows.push(row(1, 0, 130));
        rows.push(row(2, 0, 130));
        rows
    }

    /// Builds one row with the two columns the check reads.
    fn row(id: u32, sound_bank: u32, material_id: u32) -> LiquidTypeFacts {
        LiquidTypeFacts {
            id,
            sound_bank,
            material_id,
            flags: 0,
            spell_id: 0,
        }
    }

    #[test]
    fn rows_that_agree_with_both_sets_pass() {
        assert_eq!(verify_hazard_sets(&agreeing_rows()), Ok(()));
    }

    #[test]
    fn id_outside_the_sets_with_hazard_sound_bank_fails() {
        let mut rows = agreeing_rows();
        rows.push(row(1297, 2, 130));
        let result = verify_hazard_sets(&rows);
        let expected = vec![
            HazardSetMismatch {
                set: HazardSet::Adt,
                id: 1297,
                problem: HazardProblem::OutOfSetSoundBank23,
            },
            HazardSetMismatch {
                set: HazardSet::Wmo,
                id: 1297,
                problem: HazardProblem::OutOfSetSoundBank23,
            },
        ];
        assert_eq!(result, Err(expected));
    }

    #[test]
    fn set_id_with_plain_sound_bank_fails() {
        let mut rows = agreeing_rows();
        rows.retain(|candidate| candidate.id != 21);
        rows.push(row(21, 0, 13));
        let mismatches = verify_hazard_sets(&rows).unwrap_err();
        assert!(mismatches.iter().all(|m| m.id == 21));
        assert!(
            mismatches
                .iter()
                .all(|m| m.problem == HazardProblem::InSetSoundBankNot23)
        );
        assert_eq!(mismatches.len(), 2);
    }

    #[test]
    fn set_id_with_plain_material_fails() {
        let mut rows = agreeing_rows();
        rows.retain(|candidate| candidate.id != 4);
        rows.push(row(4, 2, 130));
        let mismatches = verify_hazard_sets(&rows).unwrap_err();
        assert_eq!(mismatches.len(), 2);
        assert!(
            mismatches
                .iter()
                .all(|m| m.id == 4 && m.problem == HazardProblem::InSetMaterialNot2Or13)
        );
    }

    #[test]
    fn id_outside_the_sets_with_hazard_material_fails() {
        let mut rows = agreeing_rows();
        rows.push(row(55, 0, 2));
        let mismatches = verify_hazard_sets(&rows).unwrap_err();
        assert_eq!(mismatches.len(), 2);
        assert!(
            mismatches
                .iter()
                .all(|m| m.id == 55 && m.problem == HazardProblem::OutOfSetMaterial2Or13)
        );
    }

    #[test]
    fn set_id_without_a_row_fails_for_both_sets() {
        let mut rows = agreeing_rows();
        rows.retain(|candidate| candidate.id != 1349);
        let expected = vec![
            HazardSetMismatch {
                set: HazardSet::Adt,
                id: 1349,
                problem: HazardProblem::SetIdWithoutRow,
            },
            HazardSetMismatch {
                set: HazardSet::Wmo,
                id: 1349,
                problem: HazardProblem::SetIdWithoutRow,
            },
        ];
        assert_eq!(verify_hazard_sets(&rows), Err(expected));
    }

    #[test]
    fn all_mismatches_return_at_once_in_report_order() {
        let mut rows = agreeing_rows();
        rows.retain(|candidate| candidate.id != 3 && candidate.id != 21);
        rows.push(row(21, 0, 13));
        rows.push(row(1297, 2, 130));
        let mismatches = verify_hazard_sets(&rows).unwrap_err();
        let adt: Vec<(u32, HazardProblem)> = mismatches
            .iter()
            .filter(|m| m.set == HazardSet::Adt)
            .map(|m| (m.id, m.problem))
            .collect();
        let expected = vec![
            (3, HazardProblem::SetIdWithoutRow),
            (21, HazardProblem::InSetSoundBankNot23),
            (1297, HazardProblem::OutOfSetSoundBank23),
        ];
        assert_eq!(adt, expected);
        assert_eq!(mismatches.len(), 6);
        assert_eq!(mismatches[0].set, HazardSet::Adt);
        assert_eq!(mismatches[3].set, HazardSet::Wmo);
    }

    #[test]
    fn one_row_with_two_problems_reports_them_in_enum_order() {
        let mut rows = agreeing_rows();
        rows.retain(|candidate| candidate.id != 8);
        rows.push(row(8, 0, 130));
        let problems: Vec<HazardProblem> = verify_hazard_sets(&rows)
            .unwrap_err()
            .iter()
            .filter(|m| m.set == HazardSet::Adt)
            .map(|m| m.problem)
            .collect();
        assert_eq!(
            problems,
            vec![
                HazardProblem::InSetSoundBankNot23,
                HazardProblem::InSetMaterialNot2Or13
            ]
        );
    }

    #[test]
    fn duplicate_rows_are_each_checked() {
        let mut rows = agreeing_rows();
        rows.push(row(1, 0, 130));
        assert_eq!(verify_hazard_sets(&rows), Ok(()));
        rows.push(row(1, 3, 130));
        assert!(verify_hazard_sets(&rows).is_err());
    }

    #[test]
    fn empty_row_list_reports_every_set_id_without_a_row() {
        let mismatches = verify_hazard_sets(&[]).unwrap_err();
        assert_eq!(mismatches.len(), 40);
        assert!(
            mismatches
                .iter()
                .all(|m| m.problem == HazardProblem::SetIdWithoutRow)
        );
        let adt_count = mismatches
            .iter()
            .filter(|m| m.set == HazardSet::Adt)
            .count();
        assert_eq!(adt_count, 20);
    }

    #[test]
    fn is_hazard_follows_each_set() {
        assert!(is_hazard(HazardSet::Adt, 1174));
        assert!(is_hazard(HazardSet::Wmo, 21));
        assert!(!is_hazard(HazardSet::Adt, 1));
        assert!(!is_hazard(HazardSet::Wmo, 1297));
        assert_eq!(ADT_HAZARD_LIQUID_TYPES, WMO_HAZARD_LIQUID_TYPES);
    }
}
