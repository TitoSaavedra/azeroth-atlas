//! The gather itself: the request, the settings and [`gather_tile`].

use std::collections::HashSet;
use std::sync::Arc;

use wowread::world_frame::{AdtCoord, HorizontalBox, TILE_YD};

use super::liquid::{HazardSetMismatch, LiquidTypeFacts, gather_adt_liquids, verify_hazard_sets};
use super::models::{ModelRequest, gather_models};
use super::terrain::{TerrainOutput, TerrainRequest, TerrainTile, gather_terrain};
use super::{
    AdtCollision, CollisionError, CollisionInputs, CollisionLimits, PlacementIndex, TileCollision,
    TileCollisionStats,
};

/// Slack, in yards, when a neighbour tile is tested against the request box.
///
/// The box of a tile and the box of its neighbour are computed from different products and can differ by a few
/// units in the last place at their shared edge, so a request that spans the whole tile at `border_yd = 0` would
/// miss a touching neighbour. The slack is far below any geometry and far above that rounding.
const NEIGHBOUR_SEAM_TOLERANCE_YD: f64 = 1e-6;

/// One gather request: a tile, the box to gather for, and the halo around the box.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TileRequest {
    /// The map.
    pub map_id: u32,
    /// The request tile.
    pub tile: AdtCoord,
    /// The core box, inside the tile box.
    pub core: HorizontalBox,
    /// Width of the halo around the core, in yards, `0..=TILE_YD`.
    pub border_yd: f64,
}

impl TileRequest {
    /// Describes what is wrong with the border.
    ///
    /// # Returns
    ///
    /// `None` when the border is finite and inside `0..=TILE_YD`, otherwise a sentence that names the value.
    pub(crate) fn border_problem(&self) -> Option<String> {
        let is_valid = self.border_yd.is_finite() && (0.0..=TILE_YD).contains(&self.border_yd);
        if is_valid {
            None
        } else {
            Some(format!(
                "border {} must be finite and inside 0..={TILE_YD}",
                self.border_yd
            ))
        }
    }

    /// Checks the request against an index and builds the request box.
    ///
    /// # Arguments
    ///
    /// * `index` - The index that the gather uses.
    ///
    /// # Returns
    ///
    /// The request box: the core grown by the border.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::InvalidRequest`] listing every problem: a map id that differs from the index's, a
    /// border outside `0..=TILE_YD` or not finite, a core that is not inside the tile box.
    fn request_box(&self, index: &PlacementIndex) -> Result<HorizontalBox, CollisionError> {
        let mut problems = Vec::new();
        if self.map_id != index.map_id() {
            problems.push(format!(
                "map id {} differs from the index's map id {}",
                self.map_id,
                index.map_id()
            ));
        }
        if let Some(problem) = self.border_problem() {
            problems.push(problem);
        }
        let tile_box = self.tile.bounds();
        let is_ordered = self.core.min_x <= self.core.max_x && self.core.min_y <= self.core.max_y;
        let is_inside = self.core.min_x >= tile_box.min_x
            && self.core.max_x <= tile_box.max_x
            && self.core.min_y >= tile_box.min_y
            && self.core.max_y <= tile_box.max_y;
        if !(is_ordered && is_inside) {
            problems.push(format!(
                "core box {:?} is not a box inside tile ({}, {})",
                self.core, self.tile.x, self.tile.y
            ));
        }
        if !problems.is_empty() {
            return Err(CollisionError::InvalidRequest(problems.join("; ")));
        }
        self.core
            .expanded(self.border_yd)
            .map_err(|error| CollisionError::InvalidRequest(error.to_string()))
    }
}

/// The settings of a gather: the limits and the `LiquidType` ids the client knows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatherSettings {
    /// The bounds of the gather.
    pub limits: CollisionLimits,
    /// The ids of the `LiquidType` rows that passed the hazard check.
    known_liquid_types: HashSet<u32>,
}

impl GatherSettings {
    /// Builds the settings after checking the hazard sets against the client table.
    ///
    /// # Arguments
    ///
    /// * `limits` - The bounds of the gather.
    /// * `liquid_types` - The rows of the `LiquidType` table; their ids become the known ids.
    ///
    /// # Returns
    ///
    /// The settings.
    ///
    /// # Errors
    ///
    /// Returns every hazard-set mismatch at once, as [`verify_hazard_sets`] does. An empty row list is a mismatch for
    /// every set id.
    pub fn new(
        limits: CollisionLimits,
        liquid_types: &[LiquidTypeFacts],
    ) -> Result<Self, Vec<HazardSetMismatch>> {
        verify_hazard_sets(liquid_types)?;
        let known_liquid_types = liquid_types.iter().map(|row| row.id).collect();
        Ok(Self {
            limits,
            known_liquid_types,
        })
    }

    /// Tells whether a `LiquidType` id has a row.
    ///
    /// # Arguments
    ///
    /// * `id` - The id.
    ///
    /// # Returns
    ///
    /// True when the id is known.
    pub(crate) fn knows_liquid_type(&self, id: u32) -> bool {
        self.known_liquid_types.contains(&id)
    }
}

/// Reads the request tile.
///
/// # Arguments
///
/// * `inputs` - The parsed files.
/// * `request` - The request.
///
/// # Returns
///
/// The parsed ADT.
///
/// # Errors
///
/// Returns [`CollisionError::MissingAdt`] when the file does not exist and [`CollisionError::Adt`]-bearing errors
/// from the inputs when it cannot be read.
fn read_request_tile(
    inputs: &dyn CollisionInputs,
    request: &TileRequest,
) -> Result<Arc<AdtCollision>, CollisionError> {
    let found = inputs.adt(request.map_id, request.tile)?;
    found.ok_or(CollisionError::MissingAdt { tile: request.tile })
}

/// Reads every neighbour whose box meets the request box, within `NEIGHBOUR_SEAM_TOLERANCE_YD`.
///
/// # Arguments
///
/// * `inputs` - The parsed files.
/// * `index` - The index; a neighbour the inputs return must be in it.
/// * `request` - The request.
/// * `request_box` - The request box.
///
/// # Returns
///
/// The neighbours that exist, with their ADTs.
///
/// # Errors
///
/// Returns the inputs' error for a neighbour that exists but cannot be read, and
/// [`CollisionError::InvalidRequest`] naming a neighbour that the inputs return but the index does not hold.
fn read_halo(
    inputs: &dyn CollisionInputs,
    index: &PlacementIndex,
    request: &TileRequest,
    request_box: &HorizontalBox,
) -> Result<Vec<(AdtCoord, Arc<AdtCollision>)>, CollisionError> {
    let reach = request_box
        .expanded(NEIGHBOUR_SEAM_TOLERANCE_YD)
        .map_err(|error| CollisionError::InvalidRequest(error.to_string()))?;
    let mut halo = Vec::new();
    for neighbour in request.tile.neighbours() {
        if !neighbour.bounds().intersects(&reach) {
            continue;
        }
        let Some(adt) = inputs.adt(request.map_id, neighbour)? else {
            continue;
        };
        if !index.contains(neighbour) {
            return Err(CollisionError::InvalidRequest(format!(
                "neighbour tile ({}, {}) exists in the inputs but not in the index",
                neighbour.x, neighbour.y
            )));
        }
        halo.push((neighbour, adt));
    }
    Ok(halo)
}

/// Gathers the collision facts of a tile and its halo.
///
/// The request is checked first, then the request tile is read, then the input file list is built from the index,
/// then the neighbours whose box meets the request box are read. Terrain triangles come per tile in `(y, x)` order,
/// per chunk in `IndexY * 16 + IndexX` order. After the terrain come all WMO faces (unique id, group, face), all
/// doodad triangles (parent unique id, doodad index, triangle) and all `MDDF` M2 triangles (unique id, triangle) of
/// the placements whose collision box meets the request box. The WMO liquid cells (unique id, group, tile) follow the
/// ADT cells in `TileCollision::liquids`, each with the floor under its four corners. `TileCollision::placements`
/// holds the rows that emitted at least one triangle or liquid cell, ascending by `(kind, unique_id)`, and the
/// `placement` of each model source and WMO liquid cell indexes it.
/// Nothing is truncated: a tile over a limit fails.
///
/// # Arguments
///
/// * `inputs` - The parsed files.
/// * `index` - The placement index of the map.
/// * `request` - The tile, core box and border.
/// * `settings` - The limits and known liquid types.
///
/// # Returns
///
/// The collision of the request box.
///
/// # Errors
///
/// - [`CollisionError::InvalidRequest`]: the map id differs from the index's, the border is outside `0..=TILE_YD`, the
///   core is not inside the tile box, the tile is not in the index, or a neighbour read from the inputs is not in the
///   index.
/// - [`CollisionError::MissingAdt`]: the request tile has no root ADT.
/// - [`CollisionError::Adt`]: the request tile or a neighbour exists but cannot be read, or its terrain does not hold
///   the 256 chunks.
/// - [`CollisionError::UnknownLiquidType`]: a liquid cell to emit names an id that the settings do not know.
/// - [`CollisionError::LimitExceeded`]: the tile holds more triangles or placements than the settings allow, or a
///   model read failed with a parse limit.
///
/// A neighbour that does not exist contributes nothing.
pub fn gather_tile(
    inputs: &dyn CollisionInputs,
    index: &PlacementIndex,
    request: &TileRequest,
    settings: &GatherSettings,
) -> Result<TileCollision, CollisionError> {
    let request_box = request.request_box(index)?;
    let request_adt = read_request_tile(inputs, request)?;
    let input_files = index.input_files(request)?;
    let mut tiles = read_halo(inputs, index, request, &request_box)?;
    tiles.push((request.tile, request_adt));
    tiles.sort_by_key(|(tile, _)| (tile.y, tile.x));
    let terrain_request = TerrainRequest {
        request_tile: request.tile,
        request_box,
        max_triangles: settings.limits.max_triangles_per_tile,
    };
    let mut terrain = TerrainOutput::default();
    let mut liquids = Vec::new();
    let mut stats = TileCollisionStats::default();
    for (tile, adt) in &tiles {
        let indexed = TerrainTile::new(*tile, &adt.terrain)?;
        gather_terrain(&indexed, &terrain_request, &mut terrain)?;
        gather_adt_liquids(
            &indexed,
            adt,
            &request_box,
            settings,
            &mut liquids,
            &mut stats,
        )?;
    }
    stats.terrain_triangles = terrain.terrain_triangles;
    stats.impassable_triangles = terrain.impassable_triangles;
    stats.hole_cells = terrain.hole_cells;
    let candidates = index.entries_in(&request_box);
    let max_placements = settings.limits.max_placements_per_tile;
    let placement_count = u64::try_from(candidates.len()).unwrap_or(u64::MAX);
    if placement_count > u64::from(max_placements) {
        return Err(CollisionError::LimitExceeded {
            tile: request.tile,
            what: "placements_per_tile",
            value: placement_count,
            limit: u64::from(max_placements),
        });
    }
    let model_request = ModelRequest {
        map_id: request.map_id,
        settings,
        tile: request.tile,
        request_box,
        max_triangles: settings.limits.max_triangles_per_tile,
    };
    let placements = gather_models(
        inputs,
        &candidates,
        &model_request,
        &mut terrain,
        &mut liquids,
        &mut stats,
    )?;
    Ok(TileCollision {
        map_id: request.map_id,
        tile: request.tile,
        core: request.core,
        bounds: request_box,
        vertices: terrain.vertices,
        triangles: terrain.triangles,
        sources: terrain.sources,
        placements,
        liquids,
        impassable_chunks: terrain.impassable_chunks,
        hole_chunks: terrain.hole_chunks,
        input_files,
        stats,
    })
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod model_tests;

#[cfg(test)]
mod liquid_tests;
