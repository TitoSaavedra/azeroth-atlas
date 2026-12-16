//! Collision gather: the pure first step of the navmesh bake.
//!
//! Given a request tile and a halo border, the gather reads the parsed ADTs, WMOs and M2s through
//! [`CollisionInputs`] and returns a [`TileCollision`]: terrain triangles, WMO group faces, WMO doodad triangles and
//! M2 triangles with one source record per triangle, the bands of impassable chunks, the hole chunks, the ADT liquid
//! cells with their floor heights, the placement rows that emitted geometry, and the keys of every file the gather
//! may read. The output is raw frame F (x north, y west, z up): no baseline, no height compensation, no clamp.
//!
//! The gather produces facts only. Turning them into walkable, hazard, fatigue or water areas is the job of the
//! navmesh stage.
//!
//! Modules:
//! - `liquid`: hazard sets and their verifier, the floor constants, and the ADT and WMO liquid cells;
//! - `floor_grid`: the plane height of a face under a point and the bin grid of a placement's faces;
//! - `terrain`: the terrain triangles, impassable bands and hole chunks;
//! - `models`: placement transforms, skip decisions and the WMO, doodad and M2 triangles;
//! - `index`: the placement index and the list of input files;
//! - `gather`: the request, the settings and [`gather_tile`].

mod floor_grid;
mod gather;
mod index;
pub mod liquid;
mod models;
mod terrain;
#[cfg(test)]
pub(crate) mod test_support;

use std::sync::Arc;

use thiserror::Error;
use wowread::WowReadError;
use wowread::adt_terrain::AdtTerrain;
use wowread::limits::ParseLimits;
use wowread::m2_collision::M2Collision;
use wowread::mh2o::AdtLiquids;
use wowread::wmo_collision::{WmoCollisionRoot, WmoGroupCollision};
use wowread::world_frame::{AdtCoord, FileKey, HorizontalBox, ModelRef};

pub use gather::{GatherSettings, TileRequest, gather_tile};
pub use index::{ObjectTile, PlacementIndex, build_placement_index};

/// Bumped by hand whenever a rule that changes the gathered output changes: the face rule, the fan convention, the
/// doodad rule, the hazard sets, the floor rule or its constants. The navmesh stage puts it in each ADT's `inputHash`.
pub const COLLISION_RULES_VERSION: u32 = 2;

/// Narrows an `f64` position to the `f32` that the gather stores.
///
/// Every stored coordinate goes through this one function. F coordinates stay below 20,000 yards, so the narrowing
/// keeps millimetre precision.
///
/// # Arguments
///
/// * `value` - The `f64` value computed from the tile grid.
///
/// # Returns
///
/// The nearest `f32`.
#[allow(
    clippy::cast_possible_truncation,
    reason = "the one documented narrowing of f64 positions to the stored f32"
)]
pub(crate) fn narrow_f32(value: f64) -> f32 {
    value as f32
}

/// The kind of geometry a triangle of a [`TileCollision`] comes from, as a stable one-byte tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u8)]
pub enum TriangleOrigin {
    /// A walkable terrain triangle.
    Terrain = 0,
    /// A terrain triangle of a chunk that carries the impassable tag (`MCNK` flag `0x2`).
    TerrainImpassable = 1,
    /// A face of a WMO group.
    Wmo = 2,
    /// A face of a doodad placed inside a WMO.
    WmoDoodad = 3,
    /// A triangle of an M2 model.
    M2 = 4,
}

/// Where one triangle of a [`TileCollision`] comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TriangleSource {
    /// A terrain triangle.
    Terrain {
        /// The ADT that holds the chunk.
        tile: AdtCoord,
        /// Chunk index inside the ADT, `IndexY * 16 + IndexX`.
        chunk: u8,
        /// Cell of the chunk, `row * 8 + col`.
        cell: u8,
        /// Fan index of the triangle inside its cell, `0..4`.
        fan: u8,
        /// Whether the chunk carries the impassable tag.
        impassable: bool,
    },
    /// A face of a WMO group.
    Wmo {
        /// Index of the WMO placement in [`TileCollision::placements`].
        placement: u32,
        /// Group index inside the WMO.
        group: u16,
        /// Raw flags of the group.
        group_flags: u32,
        /// Face index inside the group.
        face: u32,
    },
    /// A face of a doodad inside a WMO.
    WmoDoodad {
        /// Index of the parent WMO placement in [`TileCollision::placements`].
        placement: u32,
        /// Doodad index inside the WMO (`MODD` order).
        doodad: u32,
        /// `FileDataID` of the doodad model.
        model_file_id: u32,
        /// Group index that holds the doodad: the lowest-index kept group whose `MODR` lists it.
        group: u16,
        /// Raw flags of that group.
        group_flags: u32,
        /// Triangle index inside the doodad model's collision list.
        triangle: u32,
    },
    /// A triangle of an M2 placement.
    M2 {
        /// Index of the M2 placement in [`TileCollision::placements`].
        placement: u32,
        /// Triangle index inside the model.
        triangle: u32,
    },
}

impl TriangleSource {
    /// Gives the origin tag of the triangle.
    ///
    /// # Returns
    ///
    /// [`TriangleOrigin::TerrainImpassable`] for a terrain triangle of an impassable chunk,
    /// [`TriangleOrigin::Terrain`] for any other terrain triangle, and the matching tag for the other sources.
    #[must_use]
    pub fn origin(&self) -> TriangleOrigin {
        match self {
            Self::Terrain { impassable, .. } => {
                if *impassable {
                    TriangleOrigin::TerrainImpassable
                } else {
                    TriangleOrigin::Terrain
                }
            }
            Self::Wmo { .. } => TriangleOrigin::Wmo,
            Self::WmoDoodad { .. } => TriangleOrigin::WmoDoodad,
            Self::M2 { .. } => TriangleOrigin::M2,
        }
    }
}

/// The kind of model a placement row names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum PlacementKind {
    /// A WMO (`MODF` record).
    Wmo,
    /// An M2 (`MDDF` record).
    M2,
}

/// One model placement that a tile gather used, in frame F.
#[derive(Debug, Clone, PartialEq)]
pub struct PlacementRow {
    /// Whether the placement is a WMO or an M2.
    pub kind: PlacementKind,
    /// Globally unique placement id.
    pub unique_id: u32,
    /// `FileDataID` of the root or M2 file; `0` when the model could not be read and was named by path only.
    pub file_id: u32,
    /// Placement position in F `(x, y, z)`, in yards. `position[2]` is the stored up coordinate.
    pub position: [f64; 3],
    /// Euler rotation in degrees as stored.
    pub rotation_deg: [f64; 3],
    /// Uniform scale after the format rules.
    pub scale: f64,
    /// The stored 16-bit scale field.
    pub raw_scale: u16,
    /// Raw 16-bit placement flags.
    pub flags: u16,
    /// Active doodad set of a WMO placement, `0` for an M2.
    pub doodad_set: u16,
    /// The AABB stored in a `MODF` record `(min, max)`, in F; `None` for an M2.
    pub stored_bounds: Option<([f64; 3], [f64; 3])>,
    /// The larger horizontal side of `stored_bounds`, `max(dx, dy)`, in yards; `None` for an M2.
    pub stored_extent_yd: Option<f64>,
    /// The AABB of the collision geometry the index computed `(min, max)`, in F.
    pub collision_bounds: ([f64; 3], [f64; 3]),
}

/// Whether a liquid is plain water or a damaging liquid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum LiquidClass {
    /// Water, ocean, river or a similar harmless liquid.
    Water,
    /// A liquid of the hazard set (lava, slime and the like).
    Hazard,
}

/// How the floor height under one liquid corner was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FloorSource {
    /// The terrain height (`MCVT` outer vertex) of the same chunk.
    Terrain,
    /// A face of the WMO group that holds the liquid.
    GroupFaces,
    /// A face of the placement that holds the liquid.
    PlacementFaces,
    /// No floor was found: the surface minus the fallback depth.
    Fallback,
}

/// Where one liquid cell comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiquidSource {
    /// A cell of an ADT `MH2O` instance.
    Adt {
        /// The ADT that holds the instance.
        tile: AdtCoord,
        /// Chunk index inside the ADT, `IndexY * 16 + IndexX`.
        chunk: u8,
        /// Layer of the instance inside its chunk.
        layer: u8,
        /// Cell of the chunk, `row * 8 + col`.
        cell: u8,
    },
    /// A cell of a WMO group liquid.
    Wmo {
        /// Index of the WMO placement in [`TileCollision::placements`].
        placement: u32,
        /// Group index inside the WMO.
        group: u16,
        /// Liquid tile index inside the group.
        tile: u32,
    },
}

/// One liquid cell: a quadrilateral of the liquid surface with a floor under each corner.
#[derive(Debug, Clone, PartialEq)]
pub struct LiquidCell {
    /// Horizontal `(x, y)` of the four corners in F, in the order NW, NE, SE, SW.
    pub outline: [[f32; 2]; 4],
    /// Surface height of each corner, same order as `outline`.
    pub surface_z: [f32; 4],
    /// Floor height under each corner, same order as `outline`. Kept raw, also above the surface.
    pub floor_z: [f32; 4],
    /// How each floor height was found.
    pub floor_source: [FloorSource; 4],
    /// The `LiquidType` id of the liquid.
    pub liquid_type: u32,
    /// Water or hazard.
    pub class: LiquidClass,
    /// Whether the cell drains fatigue (the deep attribute bit).
    pub fatigue: bool,
    /// Where the cell comes from.
    pub source: LiquidSource,
}

/// A terrain chunk that carries the impassable tag, with the height band of its terrain.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ImpassableChunk {
    /// The ADT that holds the chunk.
    pub tile: AdtCoord,
    /// Chunk index inside the ADT, `IndexY * 16 + IndexX`.
    pub chunk: u8,
    /// Horizontal box of the whole chunk.
    pub bounds: HorizontalBox,
    /// Lowest height over every vertex of the non-hole fan triangles of the chunk.
    pub min_z: f32,
    /// Highest height over every vertex of the non-hole fan triangles of the chunk.
    pub max_z: f32,
}

/// A terrain chunk with at least one hole cell.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HoleChunk {
    /// The ADT that holds the chunk.
    pub tile: AdtCoord,
    /// Chunk index inside the ADT, `IndexY * 16 + IndexX`.
    pub chunk: u8,
    /// Hole mask of the chunk: bit `row * 8 + col` is set when that cell is a hole.
    pub hole_cells: u64,
}

/// Counters of one tile gather.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct TileCollisionStats {
    /// Terrain triangles emitted, impassable ones included.
    pub terrain_triangles: u32,
    /// Terrain triangles of impassable chunks (a subset of `terrain_triangles`).
    pub impassable_triangles: u32,
    /// Hole cells of the listed hole chunks.
    pub hole_cells: u32,
    /// WMO placements that emitted at least one triangle (the WMO rows of `placements`).
    pub wmo_placements: u32,
    /// WMO group instances that emitted at least one face.
    pub wmo_groups: u32,
    /// WMO groups skipped by the skip rule.
    pub wmo_groups_skipped: u32,
    /// WMO faces emitted.
    pub wmo_faces: u32,
    /// Doodad instances that emitted at least one triangle.
    pub doodads: u32,
    /// M2 placements that emitted at least one triangle (the M2 rows of `placements`).
    pub m2_placements: u32,
    /// Triangles emitted by `MDDF` M2 and doodad M2 instances.
    pub m2_triangles: u32,
    /// Emitted M2 and doodad triangles whose winding was flipped to agree with the stored normal.
    pub m2_flipped: u32,
    /// Liquid cells emitted.
    pub liquid_cells: u32,
    /// Liquid cells of the hazard class.
    pub hazard_cells: u32,
    /// ADT liquid cells that lie over a terrain hole.
    pub liquid_cells_over_holes: u32,
    /// Liquid corners whose floor came from WMO group faces.
    pub liquid_floor_group_faces: u32,
    /// Liquid corners whose floor came from placement faces.
    pub liquid_floor_placement_faces: u32,
    /// Liquid corners whose floor came from the terrain.
    pub liquid_floor_terrain: u32,
    /// Liquid corners whose floor is the fallback depth.
    pub liquid_floor_fallbacks: u32,
    /// Fallback corners that have a placement face over them, all above the liquid surface (part of
    /// `liquid_floor_fallbacks`).
    pub liquid_fallback_face_above_surface: u32,
    /// Fallback corners with no placement face over them at all (part of `liquid_floor_fallbacks`).
    pub liquid_fallback_no_face: u32,
    /// WMO liquids that could not be resolved to a group.
    pub unresolved_wmo_liquids: u32,
    /// WMO liquids that cover a whole group.
    pub whole_group_liquids: u32,
    /// Gathered `MODF` records with flag `0x4` and a stored scale of zero (scale 1.0 applies).
    pub modf_zero_scale: u32,
    /// Doodad sets (set 0 and the placement's set, each once per placement) whose range runs past the doodad count.
    pub doodad_sets_clipped: u32,
    /// Doodads read that need the fallback rotation or scale.
    pub doodad_transform_fallbacks: u32,
    /// WMO liquid heights that were not finite, summed over the non-skipped groups read.
    pub wmo_liquid_non_finite_heights: u32,
    /// Models the gather skipped, with the reason.
    pub skipped_models: Vec<SkippedModel>,
}

/// A model the gather skipped.
#[derive(Debug, Clone, PartialEq)]
pub struct SkippedModel {
    /// The model that was skipped.
    pub model: ModelRef,
    /// Why it was skipped.
    pub reason: SkipReason,
    /// Unique ids of the placements that name the model.
    pub unique_ids: Vec<u32>,
}

/// Why a model was skipped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SkipReason {
    /// The file does not exist.
    Missing,
    /// The file is encrypted.
    Encrypted,
    /// The file exists but cannot be read; the text says why.
    Unreadable(String),
}

/// Everything the gather needs from one parsed root ADT.
#[derive(Debug, Clone, PartialEq)]
pub struct AdtCollision {
    /// The file the terrain and liquids were read from.
    pub file: FileKey,
    /// The 256 terrain chunks.
    pub terrain: AdtTerrain,
    /// The `MH2O` liquids, `None` when the file has no `MH2O` chunk.
    pub liquids: Option<AdtLiquids>,
}

/// The parsed files the gather reads. The implementor resolves and parses; the gather never does I/O.
pub trait CollisionInputs: Sync {
    /// Gives the parsed root ADT of a tile.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map the tile belongs to.
    /// * `tile` - The tile coordinate.
    ///
    /// # Returns
    ///
    /// `Ok(None)` when the file does not exist, otherwise the parsed ADT.
    ///
    /// # Errors
    ///
    /// Returns a [`CollisionError`] when the file exists but cannot be read.
    fn adt(&self, map_id: u32, tile: AdtCoord)
    -> Result<Option<Arc<AdtCollision>>, CollisionError>;

    /// Gives the parsed root of a WMO.
    ///
    /// # Arguments
    ///
    /// * `model` - The WMO, by `FileDataID` or path.
    ///
    /// # Returns
    ///
    /// `Ok(None)` when the model does not exist, otherwise the root with the keys of its LOD0 groups.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::Read`] when the file exists but cannot be read.
    fn wmo_root(&self, model: &ModelRef) -> Result<Option<Arc<WmoRootInput>>, CollisionError>;

    /// Gives one LOD0 group of a WMO root.
    ///
    /// # Arguments
    ///
    /// * `root` - The root that names the group.
    /// * `group` - The slot index in `root.root.groups`.
    ///
    /// # Returns
    ///
    /// `Ok(None)` when the group file does not exist, otherwise the parsed group.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::Read`] when the file exists but cannot be read.
    fn wmo_group(
        &self,
        root: &WmoRootInput,
        group: u16,
    ) -> Result<Option<Arc<WmoGroupCollision>>, CollisionError>;

    /// Gives the collision of an M2.
    ///
    /// # Arguments
    ///
    /// * `model` - The M2, by `FileDataID` or path.
    ///
    /// # Returns
    ///
    /// `Ok(None)` when the model does not exist, otherwise the model with or without collision triangles.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::Read`] when the file exists but cannot be read.
    fn m2(&self, model: &ModelRef) -> Result<Option<Arc<M2Input>>, CollisionError>;
}

/// A parsed WMO root with the keys of its LOD0 groups, resolved without reading the groups.
#[derive(Debug, Clone, PartialEq)]
pub struct WmoRootInput {
    /// The root file.
    pub file: FileKey,
    /// The parsed collision root.
    pub root: WmoCollisionRoot,
    /// The key of each LOD0 group file, one entry per group slot of `root`; `None` when the slot has no LOD0 file.
    pub group_files: Vec<Option<FileKey>>,
}

/// A parsed M2 collision.
#[derive(Debug, Clone, PartialEq)]
pub struct M2Input {
    /// The M2 file.
    pub file: FileKey,
    /// The collision geometry, `None` for a model without collision triangles.
    pub collision: Option<M2Collision>,
}

/// The counters of a placement index build.
#[derive(Debug, Clone, PartialEq)]
pub struct PlacementReport {
    /// Placements indexed after the dedupe and the drop of M2s without collision.
    pub placements: u32,
    /// Records dropped because their `(kind, unique_id)` was already taken by an earlier record.
    pub duplicates: u32,
    /// Unique ids, ascending and once each, whose duplicates differ in model, position, rotation or scale.
    pub conflicts: Vec<u32>,
    /// M2 placements dropped because their model has no collision triangles.
    pub m2_without_collision: u32,
    /// Models the index could not read, sorted by model, each with the unique ids that name it.
    pub skipped_models: Vec<SkippedModel>,
    /// Indexed `MODF` placements with flag `0x80` set.
    pub modf_flag_0x80: u32,
    /// Indexed WMO placements whose doodad set is non-zero and not below the model's set count.
    pub doodad_set_out_of_range: u32,
    /// Pairs of an indexed placement and an overlapped ADT of the map whose `ObjectTile` does not list that placement.
    pub listing_misses: u32,
    /// Each listing miss, in index order: one record per counted pair of `listing_misses`.
    pub listing_miss_records: Vec<ListingMiss>,
}

/// One pair of an indexed placement and an overlapped ADT whose `ObjectTile` does not list the placement.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListingMiss {
    /// The kind of the placement.
    pub kind: PlacementKind,
    /// The placement's unique id.
    pub unique_id: u32,
    /// The `FileDataID` of the placement's model.
    pub file_id: u32,
    /// The ADT that overlaps the placement and does not list it.
    pub cell: AdtCoord,
}

/// Bounds of one gather.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CollisionLimits {
    /// Bounds the readers enforce while parsing model files.
    pub parse: ParseLimits,
    /// Most triangles one tile may hold; a larger tile fails, it is never truncated.
    pub max_triangles_per_tile: u32,
    /// Most placements one tile may hold.
    pub max_placements_per_tile: u32,
}

impl Default for CollisionLimits {
    /// Builds the default bounds.
    ///
    /// # Returns
    ///
    /// The default [`ParseLimits`], 2,000,000 triangles and 200,000 placements per tile.
    fn default() -> Self {
        Self {
            parse: ParseLimits::default(),
            max_triangles_per_tile: 2_000_000,
            max_placements_per_tile: 200_000,
        }
    }
}

/// Error of a collision gather.
#[derive(Debug, Error)]
pub enum CollisionError {
    /// A model file could not be read.
    #[error("model {model:?} could not be read: {source}")]
    Read {
        /// The model that failed.
        model: ModelRef,
        /// The reader error.
        source: WowReadError,
    },
    /// A root ADT exists but cannot be read.
    #[error("ADT ({}, {}) could not be read: {source}", tile.x, tile.y)]
    Adt {
        /// The tile that failed.
        tile: AdtCoord,
        /// The reader error.
        source: WowReadError,
    },
    /// The request tile has no root ADT.
    #[error("ADT ({}, {}) does not exist", tile.x, tile.y)]
    MissingAdt {
        /// The tile that is missing.
        tile: AdtCoord,
    },
    /// A liquid instance names a `LiquidType` id that the settings do not know.
    #[error("ADT ({}, {}) holds an unknown liquid type {id}", tile.x, tile.y)]
    UnknownLiquidType {
        /// The tile that holds the instance.
        tile: AdtCoord,
        /// The unknown id.
        id: u32,
    },
    /// A count went over its limit.
    #[error("ADT ({}, {}): {what} is {value}, the limit is {limit}", tile.x, tile.y)]
    LimitExceeded {
        /// The request tile.
        tile: AdtCoord,
        /// Name of the quantity.
        what: &'static str,
        /// The value that went over.
        value: u64,
        /// The bound.
        limit: u64,
    },
    /// The request or the index is invalid; the text lists every problem.
    #[error("invalid request: {0}")]
    InvalidRequest(String),
}

/// The smallest `HorizontalBox` that holds all the given points.
///
/// # Arguments
///
/// * `points` - `(x, y)` pairs.
///
/// # Returns
///
/// The box, or `None` when `points` is empty.
pub(crate) fn box_of(points: &[[f32; 2]]) -> Option<HorizontalBox> {
    let (first, rest) = points.split_first()?;
    let mut min_x = f64::from(first[0]);
    let mut max_x = min_x;
    let mut min_y = f64::from(first[1]);
    let mut max_y = min_y;
    for point in rest {
        min_x = min_x.min(f64::from(point[0]));
        max_x = max_x.max(f64::from(point[0]));
        min_y = min_y.min(f64::from(point[1]));
        max_y = max_y.max(f64::from(point[1]));
    }
    let bounds = HorizontalBox {
        min_x,
        min_y,
        max_x,
        max_y,
    };
    Some(bounds)
}

/// The collision facts of one request tile and its halo.
#[derive(Debug, Clone, PartialEq)]
pub struct TileCollision {
    /// The map of the request.
    pub map_id: u32,
    /// The request tile.
    pub tile: AdtCoord,
    /// The core box of the request.
    pub core: HorizontalBox,
    /// The request box: `core` grown by the border.
    pub bounds: HorizontalBox,
    /// Triangle corners in F, `f32`.
    pub vertices: Vec<[f32; 3]>,
    /// Triangles as indices into `vertices`, counter-clockwise seen from +z.
    pub triangles: Vec<[u32; 3]>,
    /// One source per triangle, same order as `triangles`.
    pub sources: Vec<TriangleSource>,
    /// Model placements used, empty in a terrain-only gather.
    pub placements: Vec<PlacementRow>,
    /// Liquid cells.
    pub liquids: Vec<LiquidCell>,
    /// Impassable chunks that contribute at least one triangle.
    pub impassable_chunks: Vec<ImpassableChunk>,
    /// Chunks with hole cells whose box meets the request box.
    pub hole_chunks: Vec<HoleChunk>,
    /// Every file the gather may read, sorted by `(file_id, content_key)` and deduplicated.
    pub input_files: Vec<FileKey>,
    /// The counters.
    pub stats: TileCollisionStats,
}

impl TileCollision {
    /// Lists the triangles whose horizontal AABB meets a box.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The closed box to test against.
    ///
    /// # Returns
    ///
    /// Triangle ids in ascending order.
    #[must_use]
    pub fn triangles_in(&self, bounds: &HorizontalBox) -> Vec<u32> {
        let mut ids = Vec::new();
        for (index, triangle) in self.triangles.iter().enumerate() {
            let mut corners = Vec::with_capacity(3);
            for &vertex in triangle {
                let position = usize::try_from(vertex)
                    .ok()
                    .and_then(|slot| self.vertices.get(slot));
                if let Some(position) = position {
                    corners.push([position[0], position[1]]);
                }
            }
            let meets = box_of(&corners).is_some_and(|aabb| aabb.intersects(bounds));
            let id = u32::try_from(index);
            if let (true, Ok(id)) = (meets, id) {
                ids.push(id);
            }
        }
        ids
    }

    /// Lists the liquid cells whose outline AABB meets a box.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The closed box to test against.
    ///
    /// # Returns
    ///
    /// Indices into `liquids` in ascending order.
    #[must_use]
    pub fn liquids_in(&self, bounds: &HorizontalBox) -> Vec<u32> {
        let mut ids = Vec::new();
        for (index, cell) in self.liquids.iter().enumerate() {
            let meets = box_of(&cell.outline).is_some_and(|aabb| aabb.intersects(bounds));
            let id = u32::try_from(index);
            if let (true, Ok(id)) = (meets, id) {
                ids.push(id);
            }
        }
        ids
    }

    /// Estimates the heap memory the collision holds.
    ///
    /// # Returns
    ///
    /// The allocated bytes of every vector, counting capacity, plus the vectors inside skipped-model records. It is an
    /// estimate for a cache budget, not an exact allocator figure.
    #[must_use]
    pub fn heap_bytes(&self) -> usize {
        let skipped_ids: usize = self
            .stats
            .skipped_models
            .iter()
            .map(|skipped| skipped.unique_ids.capacity() * size_of::<u32>())
            .sum();
        self.vertices.capacity() * size_of::<[f32; 3]>()
            + self.triangles.capacity() * size_of::<[u32; 3]>()
            + self.sources.capacity() * size_of::<TriangleSource>()
            + self.placements.capacity() * size_of::<PlacementRow>()
            + self.liquids.capacity() * size_of::<LiquidCell>()
            + self.impassable_chunks.capacity() * size_of::<ImpassableChunk>()
            + self.hole_chunks.capacity() * size_of::<HoleChunk>()
            + self.input_files.capacity() * size_of::<FileKey>()
            + self.stats.skipped_models.capacity() * size_of::<SkippedModel>()
            + skipped_ids
    }
}

#[cfg(test)]
mod tests {
    use wowread::adt_terrain::{FanTriangle, chunk_triangles};
    use wowread::limits::ParseLimits;
    use wowread::wmo_collision::{
        WMO_GROUP_FLAG_ANTIPORTAL, WMO_GROUP_FLAG_UNREACHABLE, is_collidable_face,
    };
    use wowread::world_frame::{DOODAD_QUATERNION_CONVENTION, QuaternionConvention};

    use super::liquid::{
        ADT_HAZARD_LIQUID_TYPES, FATIGUE_WHEN_DEEP_ATTRIBUTE_ABSENT,
        LIQUID_FLOOR_ABOVE_TOLERANCE_YD, LIQUID_FLOOR_FALLBACK_DEPTH_YD, WMO_HAZARD_LIQUID_TYPES,
    };
    use super::{COLLISION_RULES_VERSION, CollisionLimits, TriangleSource};
    use wowread::world_frame::AdtCoord;

    /// The rules version pins every constant that changes gathered output. A constant that changes at version 2
    /// fails this test; a new version needs a new arm with the pinned values.
    #[test]
    #[allow(
        clippy::float_cmp,
        reason = "the pinned constants are compared bit for bit"
    )]
    fn rules_version_pins_the_gather_rules() {
        match COLLISION_RULES_VERSION {
            2 => {
                let hazard_ids = [
                    3, 4, 7, 8, 11, 12, 15, 19, 20, 21, 1174, 1177, 1267, 1268, 1269, 1284, 1295,
                    1347, 1348, 1349,
                ];
                assert_eq!(ADT_HAZARD_LIQUID_TYPES, hazard_ids);
                assert_eq!(WMO_HAZARD_LIQUID_TYPES, hazard_ids);
                assert_eq!(LIQUID_FLOOR_ABOVE_TOLERANCE_YD, 0.05);
                assert_eq!(LIQUID_FLOOR_FALLBACK_DEPTH_YD, 2.0);
                assert_eq!(super::floor_grid::FACE_EDGE_TOLERANCE_YD, 1e-4);
                assert!(!std::hint::black_box(FATIGUE_WHEN_DEEP_ATTRIBUTE_ABSENT));
                let fan: Vec<FanTriangle> = chunk_triangles(0).take(4).collect();
                let expected = [
                    ([9, 1, 0], 0),
                    ([9, 0, 17], 1),
                    ([9, 17, 18], 2),
                    ([9, 18, 1], 3),
                ];
                assert_eq!(fan.len(), 4);
                for (triangle, (vertices, fan_index)) in fan.iter().zip(expected) {
                    assert_eq!(triangle.vertices, vertices);
                    assert_eq!(triangle.cell, 0);
                    assert_eq!(triangle.fan, fan_index);
                }
                let limits = CollisionLimits::default();
                assert_eq!(limits.max_triangles_per_tile, 2_000_000);
                assert_eq!(limits.max_placements_per_tile, 200_000);
                assert_eq!(limits.parse, ParseLimits::default());
                assert_eq!(limits.parse.max_wmo_groups, 4_096);
                assert_eq!(limits.parse.max_group_vertices, 1_048_576);
                assert_eq!(limits.parse.max_group_faces, 1_048_576);
                assert_eq!(limits.parse.max_doodads, 65_536);
                assert_eq!(limits.parse.max_m2_collision_indices, 1_048_576);
                for flags in 0..=u16::MAX {
                    let expected = flags & 0x08 != 0 || (flags & 0x20 != 0 && flags & 0x04 == 0);
                    assert_eq!(is_collidable_face(flags), expected, "face flags {flags:#x}");
                }
                assert_eq!(WMO_GROUP_FLAG_UNREACHABLE, 0x80);
                assert_eq!(WMO_GROUP_FLAG_ANTIPORTAL, 0x400_0000);
                assert_eq!(
                    DOODAD_QUATERNION_CONVENTION,
                    QuaternionConvention::XyzwActive
                );
            }
            _ => panic!("add an arm with the pinned values"),
        }
    }

    #[test]
    fn terrain_source_origin_follows_the_impassable_tag() {
        let tile = AdtCoord { x: 1, y: 2 };
        let walkable = TriangleSource::Terrain {
            tile,
            chunk: 0,
            cell: 0,
            fan: 0,
            impassable: false,
        };
        let blocked = TriangleSource::Terrain {
            tile,
            chunk: 0,
            cell: 0,
            fan: 0,
            impassable: true,
        };
        assert_eq!(walkable.origin(), super::TriangleOrigin::Terrain);
        assert_eq!(blocked.origin(), super::TriangleOrigin::TerrainImpassable);
    }

    #[test]
    fn origin_tags_have_stable_byte_values() {
        assert_eq!(super::TriangleOrigin::Terrain as u8, 0);
        assert_eq!(super::TriangleOrigin::TerrainImpassable as u8, 1);
        assert_eq!(super::TriangleOrigin::Wmo as u8, 2);
        assert_eq!(super::TriangleOrigin::WmoDoodad as u8, 3);
        assert_eq!(super::TriangleOrigin::M2 as u8, 4);
    }
}
