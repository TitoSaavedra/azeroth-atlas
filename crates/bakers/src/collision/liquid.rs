//! Liquid facts of the collision gather: the hazard sets and their verifier, the floor constants and the ADT liquid
//! cells.
//!
//! The hazard sets are fixed lists of `LiquidType` ids. [`verify_hazard_sets`] checks them against the rows of the
//! client table before a gather starts, so a client update that moves a liquid between water and hazard is caught
//! instead of silently mis-classifying cells.

use std::collections::HashMap;
use std::sync::Arc;

use wowread::adt_terrain::{TerrainChunk, chunk_triangles, grid_offset, outer_vertex};
use wowread::wmo_collision::{
    WmoGroupCollision, WmoGroupLiquid, WmoLiquidGrid, WmoLiquidType, resolve_wmo_liquid_type,
};
use wowread::world_frame::{
    AdtCoord, CHUNK_YD, HALF_MAP_YD, HorizontalBox, ModelTransform, TILE_YD, UNIT_YD,
};

use super::floor_grid::{FloorFace, FloorGrid, plane_height};
use super::models::index_u32;
use super::terrain::{TerrainTile, chunk_origin};
use super::{
    AdtCollision, CollisionError, CollisionInputs, FloorSource, GatherSettings, LiquidCell,
    LiquidClass, LiquidSource, TileCollisionStats, narrow_f32,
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

/// What the WMO liquid pass reads from the gather.
pub(crate) struct WmoLiquidRequest<'a> {
    /// The parsed files; the terrain pass reads ADTs through it.
    pub(crate) inputs: &'a dyn CollisionInputs,
    /// The map of the request.
    pub(crate) map_id: u32,
    /// The request tile.
    pub(crate) tile: AdtCoord,
    /// The request box.
    pub(crate) request_box: HorizontalBox,
    /// Knows the valid `LiquidType` ids.
    pub(crate) settings: &'a GatherSettings,
}

/// One gathered WMO placement with the groups its liquid pass reads.
pub(crate) struct WmoLiquidSource<'a> {
    /// Position of the placement in the candidate list; becomes the cell's `placement` until the final rewrite.
    pub(crate) slot: usize,
    /// The WMO-local to F transform.
    pub(crate) transform: &'a ModelTransform,
    /// The `MOHD` root flags.
    pub(crate) root_flags: u16,
    /// Every non-skipped LOD0 group read, with its slot index, in index order.
    pub(crate) groups: &'a [(u16, Arc<WmoGroupCollision>)],
}

/// What the WMO liquid pass writes.
pub(crate) struct WmoLiquidOutput<'a> {
    /// Receives the cells, after the ADT cells.
    pub(crate) cells: &'a mut Vec<LiquidCell>,
    /// Receives the liquid counters.
    pub(crate) stats: &'a mut TileCollisionStats,
    /// One flag per candidate slot, set when the placement contributed a cell.
    pub(crate) emitted: &'a mut [bool],
}

/// Reads the ADT terrain under a point, for the third floor pass.
struct TerrainFloors<'a> {
    /// The parsed files.
    inputs: &'a dyn CollisionInputs,
    /// The map of the request.
    map_id: u32,
    /// The request tile; only it and its 8 neighbours are read.
    request_tile: AdtCoord,
    /// The ADTs read so far; `None` for a tile the map does not have.
    cache: HashMap<AdtCoord, Option<Arc<AdtCollision>>>,
}

/// Gives the index of the tile or chunk a distance falls in.
///
/// # Arguments
///
/// * `value` - A distance measured in whole units of the tile or chunk size.
///
/// # Returns
///
/// The floor of the value, or `None` when it is negative, above 255 or not a number.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the value is checked to be an integral float inside 0..=255 before the cast"
)]
fn floor_to_u8(value: f64) -> Option<u8> {
    let floored = value.floor();
    let is_inside = (0.0..=255.0).contains(&floored);
    is_inside.then_some(floored as u8)
}

impl<'a> TerrainFloors<'a> {
    /// Starts a pass with an empty cache.
    ///
    /// # Arguments
    ///
    /// * `request` - The gather's request.
    ///
    /// # Returns
    ///
    /// The terrain reader.
    fn new(request: &WmoLiquidRequest<'a>) -> Self {
        Self {
            inputs: request.inputs,
            map_id: request.map_id,
            request_tile: request.tile,
            cache: HashMap::new(),
        }
    }

    /// Gives the ADT that holds a point, when it is the request tile or one of its 8 neighbours.
    ///
    /// # Arguments
    ///
    /// * `x` - The point's F x.
    /// * `y` - The point's F y.
    ///
    /// # Returns
    ///
    /// The tile, or `None` when the point lies in a farther tile or off the map grid.
    fn tile_at(&self, x: f64, y: f64) -> Option<AdtCoord> {
        let row = floor_to_u8((HALF_MAP_YD - x) / TILE_YD)?;
        let column = floor_to_u8((HALF_MAP_YD - y) / TILE_YD)?;
        let tile = AdtCoord::new(column, row).ok()?;
        let is_near =
            tile.x.abs_diff(self.request_tile.x) <= 1 && tile.y.abs_diff(self.request_tile.y) <= 1;
        is_near.then_some(tile)
    }

    /// Reads an ADT once.
    ///
    /// # Arguments
    ///
    /// * `tile` - The tile.
    ///
    /// # Returns
    ///
    /// The parsed ADT, `None` when the map has no such file.
    ///
    /// # Errors
    ///
    /// Returns the inputs' error for an ADT that exists but cannot be read, and [`CollisionError::Adt`] when its
    /// terrain does not hold the 256 chunks.
    fn read(&mut self, tile: AdtCoord) -> Result<Option<Arc<AdtCollision>>, CollisionError> {
        if let Some(found) = self.cache.get(&tile) {
            return Ok(found.clone());
        }
        let found = self.inputs.adt(self.map_id, tile)?;
        if let Some(adt) = &found {
            TerrainTile::new(tile, &adt.terrain)?;
        }
        self.cache.insert(tile, found.clone());
        Ok(found)
    }

    /// Gives the terrain height under a point that does not pass a surface.
    ///
    /// The height is the plane of the fan triangle of the cell under the point, holes ignored. A point on a cell edge
    /// takes the highest counted height of the triangles that hold it.
    ///
    /// # Arguments
    ///
    /// * `x` - The point's F x.
    /// * `y` - The point's F y.
    /// * `surface` - The liquid surface height at the point.
    ///
    /// # Returns
    ///
    /// The height when it is at most `surface + LIQUID_FLOOR_ABOVE_TOLERANCE_YD`; `None` when the tile is not read,
    /// absent from the map, or the terrain lies above the surface.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`TerrainFloors::read`].
    fn height_under(
        &mut self,
        x: f64,
        y: f64,
        surface: f64,
    ) -> Result<Option<f64>, CollisionError> {
        let Some(tile) = self.tile_at(x, y) else {
            return Ok(None);
        };
        let Some(adt) = self.read(tile)? else {
            return Ok(None);
        };
        let (corner_x, corner_y) = tile.corner();
        let chunk_x = floor_to_u8(((corner_y - y) / CHUNK_YD).max(0.0))
            .unwrap_or(0)
            .min(15);
        let chunk_y = floor_to_u8(((corner_x - x) / CHUNK_YD).max(0.0))
            .unwrap_or(0)
            .min(15);
        let Some(chunk) = adt
            .terrain
            .chunks
            .iter()
            .find(|chunk| chunk.index_x == chunk_x && chunk.index_y == chunk_y)
        else {
            return Ok(None);
        };
        let origin = chunk_origin(tile, chunk_x, chunk_y);
        let col = floor_to_u8(((origin.1 - y) / UNIT_YD).max(0.0))
            .unwrap_or(0)
            .min(CELLS_PER_SIDE - 1);
        let row = floor_to_u8(((origin.0 - x) / UNIT_YD).max(0.0))
            .unwrap_or(0)
            .min(CELLS_PER_SIDE - 1);
        let cell = row * CELLS_PER_SIDE + col;
        let limit = surface + f64::from(LIQUID_FLOOR_ABOVE_TOLERANCE_YD);
        let mut best: Option<f64> = None;
        for fan in chunk_triangles(0).filter(|fan| fan.cell == cell) {
            let corners = fan.vertices.map(|vertex| {
                let (south, east) = grid_offset(usize::from(vertex));
                let height = chunk.height(usize::from(vertex));
                [origin.0 - south, origin.1 - east, f64::from(height)]
            });
            let Some(height) = plane_height(&corners, x, y) else {
                continue;
            };
            if height <= limit {
                best = Some(best.map_or(height, |current| current.max(height)));
            }
        }
        Ok(best)
    }
}

/// The state of one WMO liquid pass.
struct WmoLiquidPass<'a, 'b> {
    /// The request.
    request: &'b WmoLiquidRequest<'a>,
    /// The terrain reader of the third floor pass.
    terrain: TerrainFloors<'a>,
    /// The outputs.
    out: WmoLiquidOutput<'b>,
}

/// The placement, group and resolved type of the cells being built.
struct CellTarget<'a, 'b> {
    /// The placement that holds the group.
    placement: &'b WmoLiquidSource<'a>,
    /// The group's slot index.
    group_id: u16,
    /// The resolved `LiquidType` id.
    liquid_type: u32,
}

/// Gathers the liquid cells of every gathered WMO placement.
///
/// Placements come in the given order and groups in slot order. A group with `MLIQ` gives one cell per active tile in
/// tile index order; a whole-group liquid gives one cell over the group bounding box at its top. Every corner then
/// gets a floor height: the highest face at or below the surface, first from the faces of the liquid's own group, then
/// from every face of the placement, then from the terrain of the ADT under the corner, else the surface minus
/// [`LIQUID_FLOOR_FALLBACK_DEPTH_YD`]. The faces searched never depend on the request box. A cell is kept when its
/// outline meets the request box.
///
/// # Arguments
///
/// * `request` - The inputs, the request tile and box, and the settings.
/// * `placements` - The gathered WMO placements, in unique id order.
/// * `out` - Receives the cells, the counters and the contributing flags.
///
/// # Errors
///
/// Returns [`CollisionError::UnknownLiquidType`] naming the request tile when a group's resolved id has no
/// `LiquidType` row, and the inputs' error for a neighbour ADT that exists but cannot be read.
pub(crate) fn gather_wmo_liquids(
    request: &WmoLiquidRequest<'_>,
    placements: &[WmoLiquidSource<'_>],
    out: WmoLiquidOutput<'_>,
) -> Result<(), CollisionError> {
    let mut pass = WmoLiquidPass {
        request,
        terrain: TerrainFloors::new(request),
        out,
    };
    for placement in placements {
        let mut grid: Option<FloorGrid> = None;
        for (group_id, group) in placement.groups {
            pass.gather_group(placement, *group_id, group, &mut grid)?;
        }
    }
    Ok(())
}

impl WmoLiquidPass<'_, '_> {
    /// Gathers the cells of one group.
    ///
    /// # Arguments
    ///
    /// * `placement` - The placement that holds the group.
    /// * `group_id` - The group's slot index.
    /// * `group` - The group.
    /// * `grid` - The placement's floor grid, built on the first cell that needs it.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_wmo_liquids`].
    fn gather_group(
        &mut self,
        placement: &WmoLiquidSource<'_>,
        group_id: u16,
        group: &WmoGroupCollision,
        grid: &mut Option<FloorGrid>,
    ) -> Result<(), CollisionError> {
        let first_tile_legacy = match &group.liquid {
            WmoGroupLiquid::None => return Ok(()),
            WmoGroupLiquid::Grid(liquid) => {
                let first_active = liquid.tile_flags.iter().find(|flags| *flags & 0x0F != 0x0F);
                let Some(flags) = first_active else {
                    return Ok(());
                };
                Some(flags & 0x0F)
            }
            WmoGroupLiquid::WholeGroup => None,
        };
        let resolved = resolve_wmo_liquid_type(
            placement.root_flags,
            group.flags,
            group.group_liquid,
            first_tile_legacy,
        );
        let liquid_type = match resolved {
            WmoLiquidType::Type(id) => id,
            WmoLiquidType::Unresolved => {
                self.out.stats.unresolved_wmo_liquids += 1;
                return Ok(());
            }
        };
        if !self.request.settings.knows_liquid_type(liquid_type) {
            return Err(CollisionError::UnknownLiquidType {
                tile: self.request.tile,
                id: liquid_type,
            });
        }
        let target = CellTarget {
            placement,
            group_id,
            liquid_type,
        };
        match &group.liquid {
            WmoGroupLiquid::Grid(liquid) => self.gather_grid(&target, liquid, grid),
            WmoGroupLiquid::WholeGroup => self.gather_whole_group(&target, group, grid),
            WmoGroupLiquid::None => Ok(()),
        }
    }

    /// Gathers the cells of an `MLIQ` grid.
    ///
    /// # Arguments
    ///
    /// * `target` - The placement, group and resolved type.
    /// * `liquid` - The group's `MLIQ` grid.
    /// * `grid` - The placement's floor grid.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_wmo_liquids`].
    fn gather_grid(
        &mut self,
        target: &CellTarget<'_, '_>,
        liquid: &WmoLiquidGrid,
        grid: &mut Option<FloorGrid>,
    ) -> Result<(), CollisionError> {
        let tiles_x = usize::try_from(liquid.tiles[0]).unwrap_or(0);
        let verts_x = usize::try_from(liquid.verts[0]).unwrap_or(0);
        let verts_y = usize::try_from(liquid.verts[1]).unwrap_or(0);
        if tiles_x == 0 {
            return Ok(());
        }
        for (tile_index, flags) in liquid.tile_flags.iter().enumerate() {
            if flags & 0x0F == 0x0F {
                continue;
            }
            let (grid_row, grid_col) = (tile_index / tiles_x, tile_index % tiles_x);
            let fits_grid = grid_col + 1 < verts_x && grid_row + 1 < verts_y;
            if !fits_grid {
                continue;
            }
            let corners = [
                (grid_col, grid_row),
                (grid_col + 1, grid_row),
                (grid_col + 1, grid_row + 1),
                (grid_col, grid_row + 1),
            ];
            let mut points = [[0.0_f64; 3]; 4];
            let mut is_complete = true;
            for (point, (i, j)) in points.iter_mut().zip(corners) {
                let Some(&height) = liquid.heights.get(j * verts_x + i) else {
                    is_complete = false;
                    break;
                };
                let local = grid_vertex(liquid.corner, i, j);
                let moved = target
                    .placement
                    .transform
                    .apply([local[0], local[1], height]);
                *point = [moved.x, moved.y, moved.z];
            }
            if !is_complete {
                continue;
            }
            let tile = u32::try_from(tile_index).unwrap_or(u32::MAX);
            self.emit_cell(target, tile, points, grid)?;
        }
        Ok(())
    }

    /// Gathers the one cell of a whole-group liquid.
    ///
    /// # Arguments
    ///
    /// * `target` - The placement, group and resolved type.
    /// * `group` - The group; its `MOGP` bounding box gives the footprint.
    /// * `grid` - The placement's floor grid.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_wmo_liquids`].
    fn gather_whole_group(
        &mut self,
        target: &CellTarget<'_, '_>,
        group: &WmoGroupCollision,
        grid: &mut Option<FloorGrid>,
    ) -> Result<(), CollisionError> {
        let (low, high) = group.bounds;
        let local = [
            [low[0], low[1], high[2]],
            [high[0], low[1], high[2]],
            [high[0], high[1], high[2]],
            [low[0], high[1], high[2]],
        ];
        let points = local.map(|corner| {
            let moved = target.placement.transform.apply(corner);
            [moved.x, moved.y, moved.z]
        });
        let is_emitted = self.emit_cell(target, 0, points, grid)?;
        if is_emitted {
            self.out.stats.whole_group_liquids += 1;
        }
        Ok(())
    }

    /// Builds one WMO cell when its outline meets the request box.
    ///
    /// # Arguments
    ///
    /// * `target` - The placement, group and resolved type.
    /// * `tile` - The cell's tile index inside the group.
    /// * `points` - The four corners `[x, y, z]` in F, in cell corner order.
    /// * `grid` - The placement's floor grid, built here when it is `None`.
    ///
    /// # Returns
    ///
    /// True when the cell was emitted.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_wmo_liquids`].
    fn emit_cell(
        &mut self,
        target: &CellTarget<'_, '_>,
        tile: u32,
        points: [[f64; 3]; 4],
        grid: &mut Option<FloorGrid>,
    ) -> Result<bool, CollisionError> {
        let is_finite = points.iter().flatten().all(|value| value.is_finite());
        let positions = points.map(|point| [point[0], point[1]]);
        if !is_finite || !outline_meets(&positions, &self.request.request_box) {
            return Ok(false);
        }
        let floors = grid.get_or_insert_with(|| build_floor_grid(target.placement));
        let mut floor_z = [0.0_f32; 4];
        let mut floor_source = [FloorSource::Fallback; 4];
        for (corner, point) in points.iter().enumerate() {
            let (height, source) = self.floor_under(floors, target.group_id, *point)?;
            floor_z[corner] = narrow_f32(height);
            floor_source[corner] = source;
            match source {
                FloorSource::GroupFaces => self.out.stats.liquid_floor_group_faces += 1,
                FloorSource::PlacementFaces => self.out.stats.liquid_floor_placement_faces += 1,
                FloorSource::Terrain => self.out.stats.liquid_floor_terrain += 1,
                FloorSource::Fallback => {
                    self.out.stats.liquid_floor_fallbacks += 1;
                    if floors.has_face_at(point[0], point[1]) {
                        self.out.stats.liquid_fallback_face_above_surface += 1;
                    } else {
                        self.out.stats.liquid_fallback_no_face += 1;
                    }
                }
            }
        }
        let class = if is_hazard(HazardSet::Wmo, target.liquid_type) {
            LiquidClass::Hazard
        } else {
            LiquidClass::Water
        };
        self.out.cells.push(LiquidCell {
            outline: positions.map(|position| [narrow_f32(position[0]), narrow_f32(position[1])]),
            surface_z: points.map(|point| narrow_f32(point[2])),
            floor_z,
            floor_source,
            liquid_type: target.liquid_type,
            class,
            fatigue: false,
            source: LiquidSource::Wmo {
                placement: index_u32(target.placement.slot),
                group: target.group_id,
                tile,
            },
        });
        self.out.stats.liquid_cells += 1;
        if class == LiquidClass::Hazard {
            self.out.stats.hazard_cells += 1;
        }
        self.out.emitted[target.placement.slot] = true;
        Ok(true)
    }

    /// Finds the floor under one cell corner.
    ///
    /// # Arguments
    ///
    /// * `grid` - The placement's floor grid.
    /// * `group_id` - The group that holds the liquid.
    /// * `point` - The corner `[x, y, surface]` in F.
    ///
    /// # Returns
    ///
    /// The raw floor height and the pass that found it; never clamped to the surface.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_wmo_liquids`].
    fn floor_under(
        &mut self,
        grid: &FloorGrid,
        group_id: u16,
        point: [f64; 3],
    ) -> Result<(f64, FloorSource), CollisionError> {
        let [x, y, surface] = point;
        if let Some(found) = grid.find_floor(x, y, surface, group_id) {
            return Ok(found);
        }
        if let Some(height) = self.terrain.height_under(x, y, surface)? {
            return Ok((height, FloorSource::Terrain));
        }
        let fallback = surface - f64::from(LIQUID_FLOOR_FALLBACK_DEPTH_YD);
        Ok((fallback, FloorSource::Fallback))
    }
}

/// Gives the root-local `(x, y)` of an `MLIQ` grid vertex.
///
/// # Arguments
///
/// * `corner` - The grid corner as stored.
/// * `i` - Vertex column.
/// * `j` - Vertex row.
///
/// # Returns
///
/// `corner + (i * UNIT_YD, j * UNIT_YD)`, narrowed once to `f32` for the transform.
#[allow(
    clippy::cast_precision_loss,
    reason = "vertex indices are far below 2^52, so the conversion is exact"
)]
fn grid_vertex(corner: [f32; 3], i: usize, j: usize) -> [f32; 2] {
    [
        narrow_f32(f64::from(corner[0]) + i as f64 * UNIT_YD),
        narrow_f32(f64::from(corner[1]) + j as f64 * UNIT_YD),
    ]
}

/// Builds the floor grid of a placement from every kept face of every non-skipped LOD0 group.
///
/// # Arguments
///
/// * `placement` - The placement and its groups.
///
/// # Returns
///
/// The grid over the faces transformed to F in `f64`; a triangle with an index outside its group's vertices is left
/// out.
fn build_floor_grid(placement: &WmoLiquidSource<'_>) -> FloorGrid {
    let mut faces = Vec::new();
    for (group_id, group) in placement.groups {
        let moved: Vec<[f64; 3]> = group
            .vertices
            .iter()
            .map(|&vertex| {
                let point = placement.transform.apply(vertex);
                [point.x, point.y, point.z]
            })
            .collect();
        for triangle in &group.triangles {
            let corner = |slot: usize| {
                let index = usize::try_from(triangle[slot]).ok()?;
                moved.get(index).copied()
            };
            if let (Some(a), Some(b), Some(c)) = (corner(0), corner(1), corner(2)) {
                faces.push(FloorFace {
                    group: *group_id,
                    corners: [a, b, c],
                });
            }
        }
    }
    FloorGrid::build(faces)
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
