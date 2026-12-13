//! Models of the collision gather: how a read error becomes a skip, the bounds of a model in frame F, and the
//! triangles of WMO groups, WMO doodads and `MDDF` M2s.
//!
//! The placement index (`index`) and the tile gather (`gather`) share the helpers of this module. Every transform runs
//! once in `f64` through `ModelTransform`; the output is raw frame F with no baseline, no compensation and no clamp.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use wowread::WowReadError;
use wowread::m2::MddfEntry;
use wowread::m2_collision::M2Collision;
use wowread::wmo::ModfEntry;
use wowread::wmo_collision::{
    WmoCollisionRoot, WmoGroupCollision, WmoGroupLiquid, is_skipped_group,
};
use wowread::world_frame::{AdtCoord, HorizontalBox, ModelRef, ModelTransform, WorldYards};

use super::index::IndexedPlacement;
use super::liquid::{WmoLiquidOutput, WmoLiquidRequest, WmoLiquidSource, gather_wmo_liquids};
use super::terrain::{TerrainOutput, triangle_meets};
use super::{
    CollisionError, CollisionInputs, GatherSettings, LiquidCell, LiquidSource, PlacementKind,
    PlacementRow, SkipReason, SkippedModel, TileCollisionStats, TriangleSource, WmoRootInput,
};

/// Marks a source vertex that has no output vertex yet.
const NO_VERTEX: u32 = u32::MAX;

/// The record behind a placement row: the `MODF` or the `MDDF` entry as stored.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum PlacementEntry {
    /// A WMO placement.
    Wmo(ModfEntry),
    /// An M2 placement.
    M2(MddfEntry),
}

/// Names the model of a placement record.
///
/// # Arguments
///
/// * `file_data_id` - The `FileDataID` of the record, when it stores one.
/// * `name_path` - The client path of the record, when it stores one.
///
/// # Returns
///
/// [`ModelRef::FileDataId`] when the record has an id, else [`ModelRef::Path`] with the path; a record with neither
/// gives an empty path, which resolves to nothing.
pub(crate) fn model_ref(file_data_id: Option<u32>, name_path: Option<&str>) -> ModelRef {
    match (file_data_id, name_path) {
        (Some(id), _) => ModelRef::FileDataId(id),
        (None, Some(path)) => ModelRef::Path(path.to_owned()),
        (None, None) => ModelRef::Path(String::new()),
    }
}

/// Converts a `usize` index to `u32`, saturating.
///
/// # Arguments
///
/// * `index` - The index.
///
/// # Returns
///
/// The index, or `u32::MAX` when it does not fit.
pub(crate) fn index_u32(index: usize) -> u32 {
    u32::try_from(index).unwrap_or(u32::MAX)
}

/// The outcome of reading one model: the parsed file or the reason it is skipped.
#[derive(Debug, Clone)]
pub(crate) enum Settled<T> {
    /// The model was read.
    Found(Arc<T>),
    /// The model is skipped.
    Skipped(SkipReason),
}

/// Sorts a read result into a found model, a skip, or a failure of the whole call.
///
/// # Arguments
///
/// * `result` - What the inputs returned.
/// * `tile` - The tile named by a limit error.
///
/// # Returns
///
/// [`Settled::Found`] for a file. `Ok(None)` and a missing file are [`SkipReason::Missing`], an encrypted block is
/// [`SkipReason::Encrypted`], any other read error is [`SkipReason::Unreadable`] with the error text.
///
/// # Errors
///
/// Returns [`CollisionError::LimitExceeded`] naming `tile` when the read error is a parse limit: a cap never drops
/// geometry silently. Any error of another kind than [`CollisionError::Read`] is returned unchanged.
pub(crate) fn settle<T>(
    result: Result<Option<Arc<T>>, CollisionError>,
    tile: AdtCoord,
) -> Result<Settled<T>, CollisionError> {
    match result {
        Ok(Some(found)) => Ok(Settled::Found(found)),
        Ok(None) => Ok(Settled::Skipped(SkipReason::Missing)),
        Err(CollisionError::Read { source, .. }) => match source {
            WowReadError::LimitExceeded { what, value, limit } => {
                Err(CollisionError::LimitExceeded {
                    tile,
                    what,
                    value,
                    limit,
                })
            }
            WowReadError::MissingFile(_) => Ok(Settled::Skipped(SkipReason::Missing)),
            WowReadError::EncryptedBlock { .. } => Ok(Settled::Skipped(SkipReason::Encrypted)),
            other => Ok(Settled::Skipped(SkipReason::Unreadable(other.to_string()))),
        },
        Err(other) => Err(other),
    }
}

/// Collects the skipped models of one build or gather.
#[derive(Debug, Default)]
pub(crate) struct SkipLog {
    /// The reason of each model and the unique ids of the placements that name it.
    models: BTreeMap<ModelRef, (SkipReason, BTreeSet<u32>)>,
}

impl SkipLog {
    /// Records that a placement names a model that is skipped.
    ///
    /// # Arguments
    ///
    /// * `model` - The skipped model.
    /// * `reason` - Why it is skipped; the first reason recorded for a model stays.
    /// * `unique_id` - The unique id of the placement that names the model.
    pub(crate) fn record(&mut self, model: ModelRef, reason: SkipReason, unique_id: u32) {
        let entry = self
            .models
            .entry(model)
            .or_insert_with(|| (reason, BTreeSet::new()));
        entry.1.insert(unique_id);
    }

    /// Gives the list.
    ///
    /// # Returns
    ///
    /// One record per model, sorted by model, with ascending unique ids without duplicates.
    pub(crate) fn into_list(self) -> Vec<SkippedModel> {
        self.models
            .into_iter()
            .map(|(model, (reason, unique_ids))| SkippedModel {
                model,
                reason,
                unique_ids: unique_ids.into_iter().collect(),
            })
            .collect()
    }
}

/// An axis-aligned box in F, grown point by point.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Bounds3 {
    /// Smallest corner.
    min: [f64; 3],
    /// Largest corner.
    max: [f64; 3],
    /// Whether at least one finite point was added.
    has_points: bool,
}

impl Bounds3 {
    /// Builds an empty box.
    ///
    /// # Returns
    ///
    /// A box that holds no point.
    pub(crate) fn new() -> Self {
        Self {
            min: [f64::INFINITY; 3],
            max: [f64::NEG_INFINITY; 3],
            has_points: false,
        }
    }

    /// Adds a point; a point with a non-finite coordinate is ignored.
    ///
    /// # Arguments
    ///
    /// * `point` - The point in F.
    pub(crate) fn include(&mut self, point: WorldYards) {
        let coordinates = [point.x, point.y, point.z];
        if !coordinates.iter().all(|value| value.is_finite()) {
            return;
        }
        for (axis, value) in coordinates.into_iter().enumerate() {
            self.min[axis] = self.min[axis].min(value);
            self.max[axis] = self.max[axis].max(value);
        }
        self.has_points = true;
    }

    /// Adds the 8 corners of a model-space box after a transform.
    ///
    /// # Arguments
    ///
    /// * `transform` - The model-local to F transform.
    /// * `min` - The minimum corner in model space.
    /// * `max` - The maximum corner in model space.
    pub(crate) fn include_box(&mut self, transform: &ModelTransform, min: [f32; 3], max: [f32; 3]) {
        for corner in 0..8u8 {
            let pick = |axis: u8| {
                let is_high = corner >> axis & 1 == 1;
                let axis_index = usize::from(axis);
                if is_high {
                    max[axis_index]
                } else {
                    min[axis_index]
                }
            };
            self.include(transform.apply([pick(0), pick(1), pick(2)]));
        }
    }

    /// Closes the box.
    ///
    /// # Arguments
    ///
    /// * `fallback` - The point used when no finite point was added.
    ///
    /// # Returns
    ///
    /// `(min, max)`; the fallback point twice when the box is empty.
    pub(crate) fn finish(self, fallback: [f64; 3]) -> ([f64; 3], [f64; 3]) {
        if self.has_points {
            (self.min, self.max)
        } else {
            (fallback, fallback)
        }
    }
}

/// Gives the horizontal box of a placement row.
///
/// # Arguments
///
/// * `row` - The row.
///
/// # Returns
///
/// The `(x, y)` part of `collision_bounds`.
pub(crate) fn row_box(row: &PlacementRow) -> HorizontalBox {
    HorizontalBox {
        min_x: row.collision_bounds.0[0],
        min_y: row.collision_bounds.0[1],
        max_x: row.collision_bounds.1[0],
        max_y: row.collision_bounds.1[1],
    }
}

/// Counts the doodad sets of a placement that run past the doodad list.
///
/// # Arguments
///
/// * `root` - The WMO root.
/// * `doodad_set` - The doodad set of the placement.
///
/// # Returns
///
/// 0 to 2: set 0 and, when `doodad_set` is non-zero and below the set count, that set; each counts when
/// `start + count` is above the number of doodads.
fn clipped_sets(root: &WmoCollisionRoot, doodad_set: u16) -> u32 {
    let doodad_count = u64::try_from(root.doodads.len()).unwrap_or(u64::MAX);
    let mut clipped = 0;
    let mut selected = Vec::with_capacity(2);
    selected.extend(root.doodad_sets.first());
    if doodad_set != 0 {
        selected.extend(root.doodad_sets.get(usize::from(doodad_set)));
    }
    for set in selected {
        let end = u64::from(set.start) + u64::from(set.count);
        if end > doodad_count {
            clipped += 1;
        }
    }
    clipped
}

/// What one tile gather asks of the model stage.
pub(crate) struct ModelRequest<'a> {
    /// The map of the request.
    pub(crate) map_id: u32,
    /// The request tile, named by limit errors.
    pub(crate) tile: AdtCoord,
    /// Knows the valid `LiquidType` ids.
    pub(crate) settings: &'a GatherSettings,
    /// The request box.
    pub(crate) request_box: HorizontalBox,
    /// Most triangles the whole output may hold.
    pub(crate) max_triangles: u32,
}

/// A WMO placement whose root was read, kept for its doodad pass.
struct WmoState<'a> {
    /// Position of the placement in the candidate list.
    slot: usize,
    /// The `MODF` record.
    entry: &'a ModfEntry,
    /// The WMO-local to F transform.
    transform: ModelTransform,
    /// The root.
    root: Arc<WmoRootInput>,
    /// For each doodad index listed by a kept group's `MODR`: the lowest-index such group and its flags.
    owners: BTreeMap<u16, (u16, u32)>,
    /// Every non-skipped LOD0 group read, with its slot index, in index order; the liquid floor search reads them.
    groups: Vec<(u16, Arc<WmoGroupCollision>)>,
}

/// The state of one model stage run.
struct ModelGather<'a> {
    /// The parsed files.
    inputs: &'a dyn CollisionInputs,
    /// The request.
    request: &'a ModelRequest<'a>,
    /// The geometry; the model stage appends after the terrain.
    out: &'a mut TerrainOutput,
    /// The liquid cells; the model stage appends the WMO cells after the ADT cells.
    liquids: &'a mut Vec<LiquidCell>,
    /// Index in `liquids` of the first WMO cell.
    first_wmo_cell: usize,
    /// The counters.
    stats: &'a mut TileCollisionStats,
    /// The models skipped so far.
    skipped: SkipLog,
    /// Whether each candidate emitted a triangle.
    emitted: Vec<bool>,
}

/// Gathers the WMO faces, the doodad triangles and the `MDDF` M2 triangles of the candidate placements.
///
/// Order of the appended triangles: every WMO face (unique id, group, face), then every doodad triangle (parent
/// unique id, doodad index, triangle), then every M2 triangle (unique id, triangle). The WMO liquid cells (unique id,
/// group, tile) are appended to `liquids`. Each source's `placement` indexes the returned rows; a WMO that gave only
/// liquid cells still has a row.
///
/// # Arguments
///
/// * `inputs` - The parsed files.
/// * `candidates` - The placements whose collision box meets the request box, ascending by `(kind, unique_id)`.
/// * `request` - The request map, tile, box, settings and triangle limit.
/// * `out` - The geometry that receives the triangles, after the terrain.
/// * `liquids` - The liquid cells; the WMO cells are appended after the ADT cells.
/// * `stats` - The counters; `skipped_models` is replaced by the models this stage skipped.
///
/// # Returns
///
/// The rows of the placements that emitted at least one triangle or liquid cell, in candidate order.
///
/// # Errors
///
/// Returns [`CollisionError::LimitExceeded`] naming the request tile when a model read fails with a parse limit or
/// the output would hold more triangles than allowed, [`CollisionError::UnknownLiquidType`] for a WMO liquid whose
/// id has no row, and any non-read error of the inputs unchanged.
pub(crate) fn gather_models(
    inputs: &dyn CollisionInputs,
    candidates: &[&IndexedPlacement],
    request: &ModelRequest<'_>,
    out: &mut TerrainOutput,
    liquids: &mut Vec<LiquidCell>,
    stats: &mut TileCollisionStats,
) -> Result<Vec<PlacementRow>, CollisionError> {
    let first_model_source = out.sources.len();
    let first_wmo_cell = liquids.len();
    let mut gather = ModelGather {
        inputs,
        request,
        out,
        liquids,
        first_wmo_cell,
        stats,
        skipped: SkipLog::default(),
        emitted: vec![false; candidates.len()],
    };
    let wmo_placements = gather.gather_wmo_faces(candidates)?;
    gather.gather_liquids(&wmo_placements)?;
    gather.gather_doodads(&wmo_placements)?;
    gather.gather_m2s(candidates)?;
    Ok(gather.finish(candidates, first_model_source))
}

impl<'a> ModelGather<'a> {
    /// Reads every WMO candidate and emits the faces of its kept groups.
    ///
    /// # Arguments
    ///
    /// * `candidates` - The candidate placements.
    ///
    /// # Returns
    ///
    /// The WMO placements whose root was read, in candidate order.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_models`].
    fn gather_wmo_faces(
        &mut self,
        candidates: &[&'a IndexedPlacement],
    ) -> Result<Vec<WmoState<'a>>, CollisionError> {
        let mut states = Vec::new();
        for (slot, placement) in candidates.iter().enumerate() {
            let PlacementEntry::Wmo(entry) = &placement.entry else {
                continue;
            };
            let read = self.inputs.wmo_root(&placement.model);
            let root = match settle(read, self.request.tile)? {
                Settled::Found(root) => root,
                Settled::Skipped(reason) => {
                    self.skipped
                        .record(placement.model.clone(), reason, entry.unique_id);
                    continue;
                }
            };
            let is_zero_scale = entry.flags & 0x4 != 0 && entry.raw_scale == 0;
            if is_zero_scale {
                self.stats.modf_zero_scale += 1;
            }
            self.stats.doodad_sets_clipped += clipped_sets(&root.root, entry.doodad_set);
            let mut state = WmoState {
                slot,
                entry,
                transform: ModelTransform::from_modf(entry),
                root,
                owners: BTreeMap::new(),
                groups: Vec::new(),
            };
            self.gather_groups(&mut state)?;
            states.push(state);
        }
        Ok(states)
    }

    /// Reads the groups of one WMO placement and emits their faces.
    ///
    /// # Arguments
    ///
    /// * `state` - The placement; its `owners` map is filled.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_models`].
    fn gather_groups(&mut self, state: &mut WmoState<'_>) -> Result<(), CollisionError> {
        let root = Arc::clone(&state.root);
        for (index, slot) in root.root.groups.iter().enumerate() {
            let Ok(group_id) = u16::try_from(index) else {
                break;
            };
            let Some(file_data_id) = slot.lod0_fdid else {
                continue;
            };
            let read = self.inputs.wmo_group(&root, group_id);
            let group = match settle(read, self.request.tile)? {
                Settled::Found(group) => group,
                Settled::Skipped(reason) => {
                    self.skipped.record(
                        ModelRef::FileDataId(file_data_id),
                        reason,
                        state.entry.unique_id,
                    );
                    continue;
                }
            };
            if is_skipped_group(group.flags, slot.name.as_deref()) {
                self.stats.wmo_groups_skipped += 1;
                continue;
            }
            state.groups.push((group_id, Arc::clone(&group)));
            if let WmoGroupLiquid::Grid(grid) = &group.liquid {
                self.stats.wmo_liquid_non_finite_heights = self
                    .stats
                    .wmo_liquid_non_finite_heights
                    .saturating_add(grid.non_finite_heights);
            }
            for reference in &group.doodad_refs {
                state
                    .owners
                    .entry(*reference)
                    .or_insert((group_id, group.flags));
            }
            let placement = index_u32(state.slot);
            let group_flags = group.flags;
            let source_of = |face_index: usize| TriangleSource::Wmo {
                placement,
                group: group_id,
                group_flags,
                face: group
                    .face_ids
                    .get(face_index)
                    .copied()
                    .unwrap_or_else(|| index_u32(face_index)),
            };
            let kept = self.emit_instance(
                &state.transform,
                &group.vertices,
                &group.triangles,
                &source_of,
            )?;
            if !kept.is_empty() {
                self.emitted[state.slot] = true;
                self.stats.wmo_groups += 1;
                self.stats.wmo_faces += index_u32(kept.len());
            }
        }
        Ok(())
    }

    /// Emits the liquid cells of every WMO placement read and marks the placements that gave one as contributing.
    ///
    /// # Arguments
    ///
    /// * `states` - The WMO placements, in candidate order.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_models`].
    fn gather_liquids(&mut self, states: &[WmoState<'_>]) -> Result<(), CollisionError> {
        let request = WmoLiquidRequest {
            inputs: self.inputs,
            map_id: self.request.map_id,
            tile: self.request.tile,
            request_box: self.request.request_box,
            settings: self.request.settings,
        };
        let sources: Vec<WmoLiquidSource<'_>> = states
            .iter()
            .map(|state| WmoLiquidSource {
                slot: state.slot,
                transform: &state.transform,
                root_flags: state.root.root.flags,
                groups: &state.groups,
            })
            .collect();
        let out = WmoLiquidOutput {
            cells: self.liquids,
            stats: self.stats,
            emitted: &mut self.emitted,
        };
        gather_wmo_liquids(&request, &sources, out)
    }

    /// Emits the doodad triangles of every WMO placement read.
    ///
    /// # Arguments
    ///
    /// * `states` - The WMO placements, in candidate order.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_models`].
    fn gather_doodads(&mut self, states: &[WmoState<'_>]) -> Result<(), CollisionError> {
        for state in states {
            let referenced: BTreeSet<u16> = state.owners.keys().copied().collect();
            let (active, _) = state
                .root
                .root
                .active_doodads(state.entry.doodad_set, &referenced);
            for index in active {
                self.gather_doodad(state, index)?;
            }
        }
        Ok(())
    }

    /// Emits the triangles of one doodad.
    ///
    /// # Arguments
    ///
    /// * `state` - The parent WMO placement.
    /// * `index` - The doodad index in the root's `MODD` list.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_models`].
    fn gather_doodad(&mut self, state: &WmoState<'_>, index: u32) -> Result<(), CollisionError> {
        let Some(def) = usize::try_from(index)
            .ok()
            .and_then(|slot| state.root.root.doodads.get(slot))
        else {
            return Ok(());
        };
        let owner = u16::try_from(index)
            .ok()
            .and_then(|reference| state.owners.get(&reference).copied());
        let Some((group, group_flags)) = owner else {
            return Ok(());
        };
        let model = match settle(self.inputs.m2(&def.model), self.request.tile)? {
            Settled::Found(model) => model,
            Settled::Skipped(reason) => {
                self.skipped
                    .record(def.model.clone(), reason, state.entry.unique_id);
                return Ok(());
            }
        };
        if ModelTransform::doodad_needs_fallback(def) {
            self.stats.doodad_transform_fallbacks += 1;
        }
        let Some(collision) = &model.collision else {
            return Ok(());
        };
        let transform = ModelTransform::doodad(&state.transform, def);
        let placement = index_u32(state.slot);
        let model_file_id = model.file.file_id;
        let source_of = |triangle: usize| TriangleSource::WmoDoodad {
            placement,
            doodad: index,
            model_file_id,
            group,
            group_flags,
            triangle: index_u32(triangle),
        };
        let emitted = self.emit_m2_instance(&transform, collision, &source_of)?;
        if emitted {
            self.emitted[state.slot] = true;
            self.stats.doodads += 1;
        }
        Ok(())
    }

    /// Reads every M2 candidate and emits its triangles.
    ///
    /// # Arguments
    ///
    /// * `candidates` - The candidate placements.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_models`].
    fn gather_m2s(&mut self, candidates: &[&IndexedPlacement]) -> Result<(), CollisionError> {
        for (slot, placement) in candidates.iter().enumerate() {
            let PlacementEntry::M2(entry) = &placement.entry else {
                continue;
            };
            let model = match settle(self.inputs.m2(&placement.model), self.request.tile)? {
                Settled::Found(model) => model,
                Settled::Skipped(reason) => {
                    self.skipped
                        .record(placement.model.clone(), reason, entry.unique_id);
                    continue;
                }
            };
            let Some(collision) = &model.collision else {
                continue;
            };
            let transform = ModelTransform::from_mddf(entry);
            let placement_slot = index_u32(slot);
            let source_of = |triangle: usize| TriangleSource::M2 {
                placement: placement_slot,
                triangle: index_u32(triangle),
            };
            if self.emit_m2_instance(&transform, collision, &source_of)? {
                self.emitted[slot] = true;
            }
        }
        Ok(())
    }

    /// Emits the oriented triangles of one M2 or doodad instance and counts them.
    ///
    /// # Arguments
    ///
    /// * `transform` - The model-local to F transform.
    /// * `collision` - The model's collision geometry.
    /// * `source_of` - Builds the source of the triangle at a given index of the collision list.
    ///
    /// # Returns
    ///
    /// True when at least one triangle was emitted.
    ///
    /// # Errors
    ///
    /// Returns the errors of [`gather_models`].
    fn emit_m2_instance(
        &mut self,
        transform: &ModelTransform,
        collision: &M2Collision,
        source_of: &dyn Fn(usize) -> TriangleSource,
    ) -> Result<bool, CollisionError> {
        let (oriented, _) = collision.oriented_triangles();
        let kept = self.emit_instance(transform, &collision.positions, &oriented, source_of)?;
        let flipped = kept
            .iter()
            .filter(|&&index| oriented.get(index) != collision.triangles.get(index))
            .count();
        self.stats.m2_triangles += index_u32(kept.len());
        self.stats.m2_flipped += index_u32(flipped);
        Ok(!kept.is_empty())
    }

    /// Transforms one model instance and appends the triangles that meet the request box.
    ///
    /// Only the vertices that a kept triangle uses are appended. A triangle with an index outside `vertices` or a
    /// non-finite corner is left out.
    ///
    /// # Arguments
    ///
    /// * `transform` - The model-local to F transform.
    /// * `vertices` - The model-space vertices.
    /// * `triangles` - The triangles as indices into `vertices`, already oriented.
    /// * `source_of` - Builds the source of the triangle at a given index of `triangles`.
    ///
    /// # Returns
    ///
    /// The indices into `triangles` of the kept triangles, ascending.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] naming the request tile when the output would hold more triangles
    /// than allowed or more vertices than a `u32` indexes.
    fn emit_instance(
        &mut self,
        transform: &ModelTransform,
        vertices: &[[f32; 3]],
        triangles: &[[u32; 3]],
        source_of: &dyn Fn(usize) -> TriangleSource,
    ) -> Result<Vec<usize>, CollisionError> {
        let positions: Vec<[f64; 3]> = vertices
            .iter()
            .map(|&vertex| {
                let moved = transform.apply(vertex);
                [moved.x, moved.y, moved.z]
            })
            .collect();
        let mut slots = vec![NO_VERTEX; positions.len()];
        let mut kept = Vec::new();
        for (index, triangle) in triangles.iter().enumerate() {
            let Some(corners) = corners_of(&positions, triangle) else {
                continue;
            };
            let is_finite = corners.iter().flatten().all(|value| value.is_finite());
            if !is_finite || !triangle_meets(&corners, &self.request.request_box) {
                continue;
            }
            self.check_triangle_room()?;
            let mut ids = [0u32; 3];
            for ((id, &vertex), corner) in ids.iter_mut().zip(triangle).zip(corners) {
                let slot = &mut slots[usize::try_from(vertex).unwrap_or(usize::MAX)];
                if *slot == NO_VERTEX {
                    *slot = self.push_vertex(corner)?;
                }
                *id = *slot;
            }
            self.out.triangles.push(ids);
            self.out.sources.push(source_of(index));
            kept.push(index);
        }
        Ok(kept)
    }

    /// Checks that one more triangle fits in the output.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] for `triangles_per_tile` naming the request tile.
    fn check_triangle_room(&self) -> Result<(), CollisionError> {
        let count = u64::try_from(self.out.triangles.len()).unwrap_or(u64::MAX) + 1;
        let limit = u64::from(self.request.max_triangles);
        if count > limit {
            return Err(CollisionError::LimitExceeded {
                tile: self.request.tile,
                what: "triangles_per_tile",
                value: count,
                limit,
            });
        }
        Ok(())
    }

    /// Appends one vertex.
    ///
    /// # Arguments
    ///
    /// * `position` - The corner in F.
    ///
    /// # Returns
    ///
    /// The index of the new vertex.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] for `vertices_per_tile` when the index does not fit a `u32`.
    fn push_vertex(&mut self, position: [f64; 3]) -> Result<u32, CollisionError> {
        let id =
            u32::try_from(self.out.vertices.len()).map_err(|_| CollisionError::LimitExceeded {
                tile: self.request.tile,
                what: "vertices_per_tile",
                value: u64::from(u32::MAX) + 1,
                limit: u64::from(u32::MAX),
            })?;
        self.out.vertices.push([
            super::narrow_f32(position[0]),
            super::narrow_f32(position[1]),
            super::narrow_f32(position[2]),
        ]);
        Ok(id)
    }

    /// Closes the stage: lists the rows that emitted and rewrites each model source to index them.
    ///
    /// # Arguments
    ///
    /// * `candidates` - The candidate placements.
    /// * `first_model_source` - The index of the first source this stage appended.
    ///
    /// # Returns
    ///
    /// The rows of the placements that emitted, in candidate order.
    fn finish(
        self,
        candidates: &[&IndexedPlacement],
        first_model_source: usize,
    ) -> Vec<PlacementRow> {
        let mut rank: Vec<Option<u32>> = vec![None; candidates.len()];
        let mut rows = Vec::new();
        for (slot, placement) in candidates.iter().enumerate() {
            if self.emitted[slot] {
                rank[slot] = Some(index_u32(rows.len()));
                rows.push(placement.row.clone());
            }
        }
        for source in self.out.sources.iter_mut().skip(first_model_source) {
            remap_placement(source, &rank);
        }
        for cell in self.liquids.iter_mut().skip(self.first_wmo_cell) {
            if let LiquidSource::Wmo { placement, .. } = &mut cell.source {
                remap_slot(placement, &rank);
            }
        }
        for row in &rows {
            match row.kind {
                PlacementKind::Wmo => self.stats.wmo_placements += 1,
                PlacementKind::M2 => self.stats.m2_placements += 1,
            }
        }
        self.stats.skipped_models = self.skipped.into_list();
        rows
    }
}

/// Gives the three corners of a triangle.
///
/// # Arguments
///
/// * `positions` - The transformed vertices.
/// * `triangle` - Three indices into `positions`.
///
/// # Returns
///
/// The corners, or `None` when an index is outside `positions`.
fn corners_of(positions: &[[f64; 3]], triangle: &[u32; 3]) -> Option<[[f64; 3]; 3]> {
    let corner = |slot: usize| {
        let index = usize::try_from(triangle[slot]).ok()?;
        positions.get(index).copied()
    };
    Some([corner(0)?, corner(1)?, corner(2)?])
}

/// Rewrites the `placement` of a model source from a candidate slot to a row index.
///
/// # Arguments
///
/// * `source` - The source; a terrain source is left alone.
/// * `rank` - The row index of each candidate slot, `None` for a candidate that emitted nothing.
fn remap_placement(source: &mut TriangleSource, rank: &[Option<u32>]) {
    let placement = match source {
        TriangleSource::Wmo { placement, .. }
        | TriangleSource::WmoDoodad { placement, .. }
        | TriangleSource::M2 { placement, .. } => placement,
        TriangleSource::Terrain { .. } => return,
    };
    remap_slot(placement, rank);
}

/// Rewrites a candidate slot to a row index.
///
/// # Arguments
///
/// * `placement` - The slot, replaced by the row index.
/// * `rank` - The row index of each candidate slot, `None` for a candidate that emitted nothing.
fn remap_slot(placement: &mut u32, rank: &[Option<u32>]) {
    let row = usize::try_from(*placement)
        .ok()
        .and_then(|slot| rank.get(slot))
        .copied()
        .flatten();
    debug_assert!(row.is_some(), "a source names a candidate that emitted");
    if let Some(row) = row {
        *placement = row;
    }
}
