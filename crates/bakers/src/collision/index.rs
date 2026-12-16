//! The placement index of a map: which tiles exist, which model placements they hold with their collision boxes in
//! frame F, and which files each tile's gather may read.
//!
//! [`build_placement_index`] reads WMO roots and M2s through the inputs, never WMO groups, and keeps one placement per
//! `(kind, unique_id)`. [`PlacementIndex::from_tile_keys`] builds the terrain-only index.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::RangeInclusive;

use wowread::m2::MddfEntry;
use wowread::wmo::ModfEntry;
use wowread::world_frame::{
    AdtCoord, FileKey, HALF_MAP_YD, HorizontalBox, ModelRef, ModelTransform, TILE_YD, WorldYards,
    file_aabb_to_world, file_to_world,
};

use super::models::{
    Bounds3, PlacementEntry, Settled, SkipLog, index_u32, model_ref, row_box, settle,
};
use super::{
    CollisionError, CollisionInputs, CollisionLimits, ListingMiss, M2Input, PlacementKind,
    PlacementReport, PlacementRow, TileRequest, WmoRootInput,
};

/// Slack, in yards, added around a collision box when it is binned into ADT cells and when a query box is turned into
/// cells, so a box that ends exactly on a tile border is found from both tiles.
const BIN_TOLERANCE_YD: f64 = 1e-6;

/// Largest ADT coordinate.
const LAST_TILE: f64 = 63.0;

/// One tile of the map as the index builder sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct ObjectTile {
    /// The tile.
    pub tile: AdtCoord,
    /// The root `.adt` file.
    pub root: FileKey,
    /// The `_obj0.adt` file, `None` when the tile has none.
    pub obj0: Option<FileKey>,
    /// The `MODF` records the tile lists. [`PlacementIndex::from_tile_keys`] rejects a tile that lists any.
    pub wmo: Vec<ModfEntry>,
    /// The `MDDF` records the tile lists. [`PlacementIndex::from_tile_keys`] rejects a tile that lists any.
    pub m2: Vec<MddfEntry>,
}

/// The file keys of one indexed tile.
#[derive(Debug, Clone, Copy)]
struct TileKeys {
    /// The root `.adt` file.
    root: FileKey,
    /// The `_obj0.adt` file.
    obj0: Option<FileKey>,
}

/// One indexed placement: its row, its record and the files its gather may read.
#[derive(Debug, Clone)]
pub(crate) struct IndexedPlacement {
    /// The row that a gather copies into its output.
    pub(crate) row: PlacementRow,
    /// The `MODF` or `MDDF` record.
    pub(crate) entry: PlacementEntry,
    /// The model the record names.
    pub(crate) model: ModelRef,
    /// The keys of the root, every LOD0 group and the doodad M2s of the sets, or of the M2; sorted, no duplicates.
    pub(crate) keys: Vec<FileKey>,
}

/// The tiles of one map, their file keys and their model placements.
#[derive(Debug, Clone)]
pub struct PlacementIndex {
    /// The map the index describes.
    map_id: u32,
    /// The keys of every indexed tile.
    tiles: BTreeMap<AdtCoord, TileKeys>,
    /// The placements, ascending by `(kind, unique_id)`.
    placements: Vec<IndexedPlacement>,
    /// For each ADT cell, the positions in `placements` of the placements whose box overlaps it.
    bins: BTreeMap<AdtCoord, Vec<u32>>,
}

/// What identifies a placement record apart from its unique id: the data whose difference makes a conflict.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Placed {
    /// The model.
    model: ModelRef,
    /// Bit patterns of the stored position.
    position: [u64; 3],
    /// Bit patterns of the stored rotation.
    rotation: [u64; 3],
    /// Bit pattern of the scale.
    scale: u64,
}

/// A total order over the records of one tile: unique id, then the placed data, then every remaining field.
#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct RecordKey {
    /// The unique id.
    unique_id: u32,
    /// The data that decides a conflict.
    placed: Placed,
    /// The remaining fields, as integers.
    rest: Vec<u64>,
}

/// Builds the sort key and the conflict data of a `MODF` record.
///
/// # Arguments
///
/// * `entry` - The record.
///
/// # Returns
///
/// The key.
fn modf_key(entry: &ModfEntry) -> RecordKey {
    let mut rest = vec![
        u64::from(entry.raw_scale),
        u64::from(entry.flags),
        u64::from(entry.doodad_set),
        u64::from(entry.name_set),
    ];
    rest.extend(entry.bounds_min.map(f64::to_bits));
    rest.extend(entry.bounds_max.map(f64::to_bits));
    RecordKey {
        unique_id: entry.unique_id,
        placed: Placed {
            model: model_ref(entry.file_data_id, entry.name_path.as_deref()),
            position: entry.position.map(f64::to_bits),
            rotation: entry.rotation_deg.map(f64::to_bits),
            scale: entry.scale.to_bits(),
        },
        rest,
    }
}

/// Builds the sort key and the conflict data of an `MDDF` record.
///
/// # Arguments
///
/// * `entry` - The record.
///
/// # Returns
///
/// The key.
fn mddf_key(entry: &MddfEntry) -> RecordKey {
    RecordKey {
        unique_id: entry.unique_id,
        placed: Placed {
            model: model_ref(entry.file_data_id, entry.name_path.as_deref()),
            position: entry.position.map(f64::to_bits),
            rotation: entry.rotation_deg.map(f64::to_bits),
            scale: entry.scale.to_bits(),
        },
        rest: vec![u64::from(entry.raw_scale), u64::from(entry.flags)],
    }
}

/// The record that won its `(kind, unique_id)`.
struct Winner {
    /// The tile whose record won.
    tile: AdtCoord,
    /// Its conflict data.
    placed: Placed,
    /// The record.
    entry: PlacementEntry,
}

/// The dedupe of the records of every tile.
#[derive(Default)]
struct Dedupe {
    /// The winner of each `(kind, unique_id)`.
    winners: BTreeMap<(PlacementKind, u32), Winner>,
    /// The tiles that list each `(kind, unique_id)`, dropped records included.
    listed: BTreeMap<(PlacementKind, u32), BTreeSet<AdtCoord>>,
    /// Records dropped.
    duplicates: u32,
    /// Unique ids whose dropped records differ from the winner.
    conflicts: BTreeSet<u32>,
}

impl Dedupe {
    /// Offers one record; the first record offered for a `(kind, unique_id)` wins.
    ///
    /// # Arguments
    ///
    /// * `tile` - The tile that lists the record.
    /// * `key` - The record's sort key, which carries its unique id and conflict data.
    /// * `kind` - The kind of the record.
    /// * `entry` - The record.
    fn offer(
        &mut self,
        tile: AdtCoord,
        key: RecordKey,
        kind: PlacementKind,
        entry: PlacementEntry,
    ) {
        let id = (kind, key.unique_id);
        self.listed.entry(id).or_default().insert(tile);
        match self.winners.get(&id) {
            Some(winner) => {
                self.duplicates = self.duplicates.saturating_add(1);
                if winner.placed != key.placed {
                    self.conflicts.insert(key.unique_id);
                }
            }
            None => {
                self.winners.insert(
                    id,
                    Winner {
                        tile,
                        placed: key.placed,
                        entry,
                    },
                );
            }
        }
    }
}

/// Reads models for the build, remembers each outcome and counts what the report needs.
struct Builder<'a> {
    /// The parsed files.
    inputs: &'a dyn CollisionInputs,
    /// The WMO roots read so far.
    wmo: BTreeMap<ModelRef, Settled<WmoRootInput>>,
    /// The M2s read so far.
    m2: BTreeMap<ModelRef, Settled<M2Input>>,
    /// The models that could not be read.
    skipped: SkipLog,
    /// Indexed `MODF` placements with flag `0x80`.
    flag_0x80: u32,
    /// Indexed WMO placements with a doodad set out of range.
    set_out_of_range: u32,
    /// M2 placements dropped for having no collision.
    m2_without_collision: u32,
}

impl Builder<'_> {
    /// Reads a WMO root once.
    ///
    /// # Arguments
    ///
    /// * `model` - The WMO.
    /// * `tile` - The tile of the record being processed, named by a limit error.
    ///
    /// # Returns
    ///
    /// The outcome; a later call for the same model returns the same outcome.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] when the read fails with a parse limit.
    fn wmo_root(
        &mut self,
        model: &ModelRef,
        tile: AdtCoord,
    ) -> Result<Settled<WmoRootInput>, CollisionError> {
        if let Some(known) = self.wmo.get(model) {
            return Ok(known.clone());
        }
        let settled = settle(self.inputs.wmo_root(model), tile)?;
        self.wmo.insert(model.clone(), settled.clone());
        Ok(settled)
    }

    /// Reads an M2 once.
    ///
    /// # Arguments
    ///
    /// * `model` - The M2.
    /// * `tile` - The tile of the record being processed, named by a limit error.
    ///
    /// # Returns
    ///
    /// The outcome; a later call for the same model returns the same outcome.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] when the read fails with a parse limit.
    fn m2(&mut self, model: &ModelRef, tile: AdtCoord) -> Result<Settled<M2Input>, CollisionError> {
        if let Some(known) = self.m2.get(model) {
            return Ok(known.clone());
        }
        let settled = settle(self.inputs.m2(model), tile)?;
        self.m2.insert(model.clone(), settled.clone());
        Ok(settled)
    }

    /// Indexes one `MODF` placement.
    ///
    /// # Arguments
    ///
    /// * `entry` - The record.
    /// * `tile` - The tile whose record won.
    ///
    /// # Returns
    ///
    /// The placement. An unreadable root keeps the placement with the stored `MODF` box.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] when a read fails with a parse limit.
    fn index_wmo(
        &mut self,
        entry: &ModfEntry,
        tile: AdtCoord,
    ) -> Result<IndexedPlacement, CollisionError> {
        let model = model_ref(entry.file_data_id, entry.name_path.as_deref());
        let transform = ModelTransform::from_modf(entry);
        let position = world_array(file_to_world(entry.position));
        let (low, high) = file_aabb_to_world(entry.bounds_min, entry.bounds_max);
        let stored_bounds = (world_array(low), world_array(high));
        let stored_extent_yd = (high.x - low.x).max(high.y - low.y);
        if entry.flags & 0x80 != 0 {
            self.flag_0x80 += 1;
        }
        let mut keys = Vec::new();
        let (collision_bounds, file_id) = match self.wmo_root(&model, tile)? {
            Settled::Skipped(reason) => {
                self.skipped.record(model.clone(), reason, entry.unique_id);
                (stored_bounds, model_file_id(&model))
            }
            Settled::Found(root) => {
                let (_, is_out_of_range) =
                    root.root.active_doodads(entry.doodad_set, &BTreeSet::new());
                if is_out_of_range {
                    self.set_out_of_range += 1;
                }
                let mut bounds = Bounds3::new();
                bounds.include_box(&transform, root.root.bounds.0, root.root.bounds.1);
                // The group boxes can protrude beyond the root `MOHD` box.
                for slot in &root.root.groups {
                    bounds.include_box(&transform, slot.bounds.0, slot.bounds.1);
                }
                keys.push(root.file);
                keys.extend(root.group_files.iter().flatten().copied());
                self.add_doodads(&root, entry, &transform, tile, &mut bounds, &mut keys)?;
                (bounds.finish(position), root.file.file_id)
            }
        };
        keys.sort();
        keys.dedup();
        let row = PlacementRow {
            kind: PlacementKind::Wmo,
            unique_id: entry.unique_id,
            file_id,
            position,
            rotation_deg: entry.rotation_deg,
            scale: entry.scale,
            raw_scale: entry.raw_scale,
            flags: entry.flags,
            doodad_set: entry.doodad_set,
            stored_bounds: Some(stored_bounds),
            stored_extent_yd: Some(stored_extent_yd),
            collision_bounds,
        };
        Ok(IndexedPlacement {
            row,
            entry: PlacementEntry::Wmo(entry.clone()),
            model,
            keys,
        })
    }

    /// Adds the doodads of set 0 and of the placement's set to a WMO's bounds and key list, with no `MODR` filter.
    ///
    /// # Arguments
    ///
    /// * `root` - The WMO root.
    /// * `entry` - The `MODF` record.
    /// * `transform` - The WMO-local to F transform.
    /// * `tile` - The tile of the record, named by a limit error.
    /// * `bounds` - Receives each doodad's origin and collision box.
    /// * `keys` - Receives the key of each doodad M2 that was read.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] when a read fails with a parse limit.
    fn add_doodads(
        &mut self,
        root: &WmoRootInput,
        entry: &ModfEntry,
        transform: &ModelTransform,
        tile: AdtCoord,
        bounds: &mut Bounds3,
        keys: &mut Vec<FileKey>,
    ) -> Result<(), CollisionError> {
        for index in root.root.doodads_in_sets(entry.doodad_set) {
            let Some(def) = usize::try_from(index)
                .ok()
                .and_then(|slot| root.root.doodads.get(slot))
            else {
                continue;
            };
            let doodad_transform = ModelTransform::doodad(transform, def);
            bounds.include(doodad_transform.apply([0.0; 3]));
            match self.m2(&def.model, tile)? {
                Settled::Found(model) => {
                    keys.push(model.file);
                    if let Some(collision) = &model.collision {
                        bounds.include_box(
                            &doodad_transform,
                            collision.collision_box.0,
                            collision.collision_box.1,
                        );
                    }
                }
                Settled::Skipped(reason) => {
                    self.skipped
                        .record(def.model.clone(), reason, entry.unique_id);
                }
            }
        }
        Ok(())
    }

    /// Indexes one `MDDF` placement.
    ///
    /// # Arguments
    ///
    /// * `entry` - The record.
    /// * `tile` - The tile whose record won.
    ///
    /// # Returns
    ///
    /// The placement, or `None` when the model has no collision triangles. An unreadable M2 keeps the placement with
    /// the position as its box.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::LimitExceeded`] when the read fails with a parse limit.
    fn index_m2(
        &mut self,
        entry: &MddfEntry,
        tile: AdtCoord,
    ) -> Result<Option<IndexedPlacement>, CollisionError> {
        let model = model_ref(entry.file_data_id, entry.name_path.as_deref());
        let position = world_array(file_to_world(entry.position));
        let mut keys = Vec::new();
        let (collision_bounds, file_id) = match self.m2(&model, tile)? {
            Settled::Skipped(reason) => {
                self.skipped.record(model.clone(), reason, entry.unique_id);
                ((position, position), model_file_id(&model))
            }
            Settled::Found(found) => {
                let Some(collision) = &found.collision else {
                    self.m2_without_collision += 1;
                    return Ok(None);
                };
                let mut bounds = Bounds3::new();
                bounds.include_box(
                    &ModelTransform::from_mddf(entry),
                    collision.collision_box.0,
                    collision.collision_box.1,
                );
                keys.push(found.file);
                (bounds.finish(position), found.file.file_id)
            }
        };
        let row = PlacementRow {
            kind: PlacementKind::M2,
            unique_id: entry.unique_id,
            file_id,
            position,
            rotation_deg: entry.rotation_deg,
            scale: entry.scale,
            raw_scale: entry.raw_scale,
            flags: entry.flags,
            doodad_set: 0,
            stored_bounds: None,
            stored_extent_yd: None,
            collision_bounds,
        };
        Ok(Some(IndexedPlacement {
            row,
            entry: PlacementEntry::M2(entry.clone()),
            model,
            keys,
        }))
    }
}

/// Gives a point as an array.
///
/// # Arguments
///
/// * `point` - The point.
///
/// # Returns
///
/// `[x, y, z]`.
fn world_array(point: WorldYards) -> [f64; 3] {
    [point.x, point.y, point.z]
}

/// Gives the `FileDataID` a model reference names.
///
/// # Arguments
///
/// * `model` - The reference.
///
/// # Returns
///
/// The id, or 0 for a reference by path.
fn model_file_id(model: &ModelRef) -> u32 {
    match model {
        ModelRef::FileDataId(id) => *id,
        ModelRef::Path(_) => 0,
    }
}

/// Turns a coordinate along one tile axis into a tile coordinate.
///
/// # Arguments
///
/// * `value` - The coordinate in tiles, counted from the north or west edge of the map.
///
/// # Returns
///
/// The tile coordinate rounded down and clamped into `0..=63`; NaN gives 0.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the value is floored and clamped into 0..=63 first; NaN casts to 0"
)]
fn clamp_tile(value: f64) -> u8 {
    value.floor().clamp(0.0, LAST_TILE) as u8
}

/// Gives the tile coordinates that an interval of an F axis overlaps.
///
/// # Arguments
///
/// * `low` - The smaller F coordinate.
/// * `high` - The larger F coordinate.
///
/// # Returns
///
/// The inclusive range of tile coordinates, widened by [`BIN_TOLERANCE_YD`]. F grows north and west while the tile
/// coordinates grow south and east.
fn tile_span(low: f64, high: f64) -> RangeInclusive<u8> {
    let first = clamp_tile((HALF_MAP_YD - high - BIN_TOLERANCE_YD) / TILE_YD);
    let last = clamp_tile((HALF_MAP_YD - low + BIN_TOLERANCE_YD) / TILE_YD);
    first..=last
}

/// Lists the ADT cells that a box overlaps.
///
/// # Arguments
///
/// * `bounds` - The box in F.
///
/// # Returns
///
/// The cells, ascending by `(y, x)`.
fn tile_cells(bounds: &HorizontalBox) -> Vec<AdtCoord> {
    let columns = tile_span(bounds.min_y, bounds.max_y);
    let rows = tile_span(bounds.min_x, bounds.max_x);
    let mut cells = Vec::new();
    for y in rows {
        for x in columns.clone() {
            cells.push(AdtCoord { x, y });
        }
    }
    cells
}

/// Collects the keys of the tiles and the problems of the tile list.
///
/// # Arguments
///
/// * `tiles` - The tiles of the map.
///
/// # Returns
///
/// The keys by tile and one message per tile that appears more than once.
fn collect_tile_keys(tiles: &[ObjectTile]) -> (BTreeMap<AdtCoord, TileKeys>, Vec<String>) {
    let mut problems = Vec::new();
    let mut keys = BTreeMap::new();
    for entry in tiles {
        let value = TileKeys {
            root: entry.root,
            obj0: entry.obj0,
        };
        if keys.insert(entry.tile, value).is_some() {
            problems.push(format!(
                "tile ({}, {}) appears more than once",
                entry.tile.x, entry.tile.y
            ));
        }
    }
    (keys, problems)
}

/// Builds the map-wide placement index.
///
/// Records are taken in tile order `(y, x)`, then unique id, then a total tie-break inside one tile, and the first
/// record of a `(kind, unique_id)` wins, so the result does not depend on the order of the input. WMO roots and M2s
/// are read through `inputs`; WMO groups never are. An M2 whose model has no collision triangles is dropped. A
/// placement whose root or M2 cannot be read stays in the index with the stored `MODF` box (WMO) or its position
/// (M2) as its box, and its model is listed in the report.
///
/// # Arguments
///
/// * `map_id` - The map.
/// * `tiles` - One entry per tile that exists in the map, with the records the tile lists.
/// * `inputs` - The parsed files.
/// * `_limits` - Reserved: the parse bounds are enforced by `inputs`, so the build reads none of them itself.
///
/// # Returns
///
/// The index and the report of the build.
///
/// # Errors
///
/// - [`CollisionError::InvalidRequest`]: two entries name the same tile; the text lists every such tile.
/// - [`CollisionError::LimitExceeded`]: a model read failed with a parse limit; the error names the tile of the record
///   being processed.
/// - Any other error of `inputs`, unchanged.
pub fn build_placement_index(
    map_id: u32,
    mut tiles: Vec<ObjectTile>,
    inputs: &dyn CollisionInputs,
    _limits: &CollisionLimits,
) -> Result<(PlacementIndex, PlacementReport), CollisionError> {
    let (tile_keys, problems) = collect_tile_keys(&tiles);
    if !problems.is_empty() {
        return Err(CollisionError::InvalidRequest(problems.join("; ")));
    }
    tiles.sort_by_key(|entry| (entry.tile.y, entry.tile.x));
    let mut dedupe = Dedupe::default();
    for entry in tiles {
        let mut wmo = entry.wmo;
        wmo.sort_by_cached_key(modf_key);
        for record in wmo {
            let key = modf_key(&record);
            dedupe.offer(
                entry.tile,
                key,
                PlacementKind::Wmo,
                PlacementEntry::Wmo(record),
            );
        }
        let mut m2 = entry.m2;
        m2.sort_by_cached_key(mddf_key);
        for record in m2 {
            let key = mddf_key(&record);
            dedupe.offer(
                entry.tile,
                key,
                PlacementKind::M2,
                PlacementEntry::M2(record),
            );
        }
    }
    let mut builder = Builder {
        inputs,
        wmo: BTreeMap::new(),
        m2: BTreeMap::new(),
        skipped: SkipLog::default(),
        flag_0x80: 0,
        set_out_of_range: 0,
        m2_without_collision: 0,
    };
    let mut placements = Vec::new();
    for winner in dedupe.winners.values() {
        let indexed = match &winner.entry {
            PlacementEntry::Wmo(entry) => Some(builder.index_wmo(entry, winner.tile)?),
            PlacementEntry::M2(entry) => builder.index_m2(entry, winner.tile)?,
        };
        placements.extend(indexed);
    }
    let mut bins: BTreeMap<AdtCoord, Vec<u32>> = BTreeMap::new();
    let mut listing_misses = 0u32;
    let mut listing_miss_records = Vec::new();
    for (position, placement) in placements.iter().enumerate() {
        let id = (placement.row.kind, placement.row.unique_id);
        let listed = dedupe.listed.get(&id);
        for cell in tile_cells(&row_box(&placement.row)) {
            bins.entry(cell).or_default().push(index_u32(position));
            let is_in_map = tile_keys.contains_key(&cell);
            let is_listed = listed.is_some_and(|tiles| tiles.contains(&cell));
            if is_in_map && !is_listed {
                listing_misses += 1;
                listing_miss_records.push(ListingMiss {
                    kind: placement.row.kind,
                    unique_id: placement.row.unique_id,
                    file_id: placement.row.file_id,
                    cell,
                });
            }
        }
    }
    let report = PlacementReport {
        placements: index_u32(placements.len()),
        duplicates: dedupe.duplicates,
        conflicts: dedupe.conflicts.into_iter().collect(),
        m2_without_collision: builder.m2_without_collision,
        skipped_models: builder.skipped.into_list(),
        modf_flag_0x80: builder.flag_0x80,
        doodad_set_out_of_range: builder.set_out_of_range,
        listing_misses,
        listing_miss_records,
    };
    let index = PlacementIndex {
        map_id,
        tiles: tile_keys,
        placements,
        bins,
    };
    Ok((index, report))
}

impl PlacementIndex {
    /// Builds the index of a map from the keys of its tiles, with no model placement.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `tiles` - One entry per tile that exists in the map.
    ///
    /// # Returns
    ///
    /// The index.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::InvalidRequest`] listing every problem when a tile carries a `MODF` or `MDDF` record
    /// or two entries name the same tile. [`build_placement_index`] holds placements.
    pub fn from_tile_keys(map_id: u32, tiles: &[ObjectTile]) -> Result<Self, CollisionError> {
        let (keys, mut problems) = collect_tile_keys(tiles);
        for entry in tiles {
            let has_records = !entry.wmo.is_empty() || !entry.m2.is_empty();
            if has_records {
                problems.push(format!(
                    "tile ({}, {}) carries MODF or MDDF records, which this index cannot hold",
                    entry.tile.x, entry.tile.y
                ));
            }
        }
        if !problems.is_empty() {
            return Err(CollisionError::InvalidRequest(problems.join("; ")));
        }
        Ok(Self {
            map_id,
            tiles: keys,
            placements: Vec::new(),
            bins: BTreeMap::new(),
        })
    }

    /// Gives the map of the index.
    ///
    /// # Returns
    ///
    /// The map id.
    #[must_use]
    pub fn map_id(&self) -> u32 {
        self.map_id
    }

    /// Tells whether a tile is in the index.
    ///
    /// # Arguments
    ///
    /// * `tile` - The tile.
    ///
    /// # Returns
    ///
    /// True when the tile exists in the map.
    #[must_use]
    pub fn contains(&self, tile: AdtCoord) -> bool {
        self.tiles.contains_key(&tile)
    }

    /// Lists the indexed placements whose collision box meets a box.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The closed box in F.
    ///
    /// # Returns
    ///
    /// The placements whose horizontal collision box meets `bounds`, ascending by `(kind, unique_id)`.
    #[must_use]
    pub fn placements_in(&self, bounds: &HorizontalBox) -> Vec<&PlacementRow> {
        self.entries_in(bounds)
            .into_iter()
            .map(|placement| &placement.row)
            .collect()
    }

    /// Lists the indexed placements, with their records, whose collision box meets a box.
    ///
    /// # Arguments
    ///
    /// * `bounds` - The closed box in F.
    ///
    /// # Returns
    ///
    /// The placements, ascending by `(kind, unique_id)`.
    pub(crate) fn entries_in(&self, bounds: &HorizontalBox) -> Vec<&IndexedPlacement> {
        let mut found: BTreeSet<u32> = BTreeSet::new();
        for cell in tile_cells(bounds) {
            if let Some(list) = self.bins.get(&cell) {
                found.extend(list);
            }
        }
        found
            .into_iter()
            .filter_map(|position| usize::try_from(position).ok())
            .filter_map(|position| self.placements.get(position))
            .filter(|placement| row_box(&placement.row).intersects(bounds))
            .collect()
    }

    /// Lists the files a gather of a request may read.
    ///
    /// These are the root ADT and the `_obj0.adt` of the request tile and of each of its 8 neighbours that the index
    /// holds, and for every placement whose collision box meets the request box (the core grown by the border) its WMO
    /// root, every LOD0 group key and the M2 keys of the doodads of set 0 and of its set (no `MODR` filter), or its M2
    /// key. The list is a superset of the files a gather obtains. It reads no geometry.
    ///
    /// # Arguments
    ///
    /// * `request` - The request.
    ///
    /// # Returns
    ///
    /// The keys sorted by `(file_id, content_key)` and deduplicated.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::InvalidRequest`] when the map id differs from the index's, the tile is not in the
    /// index, or the border is not finite and inside `0..=TILE_YD`.
    pub fn input_files(&self, request: &TileRequest) -> Result<Vec<FileKey>, CollisionError> {
        let mut problems = Vec::new();
        if request.map_id != self.map_id {
            problems.push(format!(
                "map id {} differs from the index's map id {}",
                request.map_id, self.map_id
            ));
        }
        if let Some(problem) = request.border_problem() {
            problems.push(problem);
        }
        if !self.contains(request.tile) {
            problems.push(format!(
                "tile ({}, {}) is not in the index",
                request.tile.x, request.tile.y
            ));
        }
        if !problems.is_empty() {
            return Err(CollisionError::InvalidRequest(problems.join("; ")));
        }
        let mut files = Vec::new();
        let mut wanted = request.tile.neighbours();
        wanted.push(request.tile);
        for tile in wanted {
            if let Some(keys) = self.tiles.get(&tile) {
                files.push(keys.root);
                files.extend(keys.obj0);
            }
        }
        let request_box = request
            .core
            .expanded(request.border_yd)
            .map_err(|error| CollisionError::InvalidRequest(error.to_string()))?;
        for placement in self.entries_in(&request_box) {
            files.extend(placement.keys.iter().copied());
        }
        files.sort();
        files.dedup();
        Ok(files)
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod build_tests;
