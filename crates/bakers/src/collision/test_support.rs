//! Shared helpers of the collision tests: in-memory inputs, a seeded random source and synthetic ADTs.
//!
//! Everything here is synthetic. No game file is read or copied.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use wowread::WowReadError;
use wowread::adt_terrain::{AdtTerrain, MCVT_VERTICES, TerrainChunk};
use wowread::m2::MddfEntry;
use wowread::m2_collision::M2Collision;
use wowread::mh2o::{AdtLiquids, LiquidInstance, Mh2oStats};
use wowread::wmo::ModfEntry;
use wowread::wmo_collision::{
    WmoCollisionRoot, WmoDoodadDef, WmoDoodadSet, WmoGroupCollision, WmoGroupLiquid, WmoGroupSlot,
};
use wowread::world_frame::{AdtCoord, FileKey, HALF_MAP_YD, HorizontalBox, ModelRef};

use super::liquid::{ADT_HAZARD_LIQUID_TYPES, LiquidTypeFacts, WMO_HAZARD_LIQUID_TYPES};
use super::{
    AdtCollision, CollisionError, CollisionInputs, CollisionLimits, GatherSettings, M2Input,
    ObjectTile, PlacementIndex, PlacementReport, TileRequest, WmoRootInput, build_placement_index,
};

/// The map id of the tests.
pub(crate) const TEST_MAP_ID: u32 = 530;

/// A liquid type id that `verified_settings` knows and that is not a hazard.
pub(crate) const WATER_TYPE: u16 = 1;

/// A liquid type id that `verified_settings` knows and that is a hazard.
pub(crate) const HAZARD_TYPE: u16 = 3;

/// What `TestInputs` holds for one tile. A tile with no entry is absent.
enum Entry {
    /// The file exists.
    Present(Arc<AdtCollision>),
    /// The file exists but cannot be read; the text is the error message.
    Unreadable(String),
}

/// How a model read fails in `TestInputs`.
#[derive(Debug, Clone)]
pub(crate) enum ModelFailure {
    /// The reader reports a missing file.
    Missing,
    /// The reader reports an encrypted block.
    Encrypted,
    /// The reader reports a malformed file; the text is the message.
    Malformed(String),
    /// The reader refuses a declared size above a parse limit.
    OverLimit {
        /// Name of the quantity.
        what: &'static str,
        /// The declared value.
        value: u64,
        /// The bound.
        limit: u64,
    },
}

impl ModelFailure {
    /// Builds the error a failing read returns.
    ///
    /// # Arguments
    ///
    /// * `model` - The model that fails.
    ///
    /// # Returns
    ///
    /// A fresh [`CollisionError::Read`].
    fn error(&self, model: &ModelRef) -> CollisionError {
        let source = match self {
            Self::Missing => WowReadError::MissingFile("synthetic".to_owned()),
            Self::Encrypted => WowReadError::EncryptedBlock { index: 0 },
            Self::Malformed(message) => WowReadError::Format(message.clone()),
            Self::OverLimit { what, value, limit } => WowReadError::LimitExceeded {
                what,
                value: *value,
                limit: *limit,
            },
        };
        CollisionError::Read {
            model: model.clone(),
            source,
        }
    }
}

/// What `TestInputs` holds for one model file. A model with no entry is absent.
enum ModelEntry<T> {
    /// The file exists.
    Present(Arc<T>),
    /// The file exists but the read fails.
    Failing(ModelFailure),
}

impl<T> ModelEntry<T> {
    /// Answers a read.
    ///
    /// # Arguments
    ///
    /// * `entry` - What the inputs hold for the model, `None` when absent.
    /// * `model` - The model, named by a failing read.
    ///
    /// # Returns
    ///
    /// The file, `None` when absent.
    ///
    /// # Errors
    ///
    /// Returns a fresh error on every call for a failing entry.
    fn read(entry: Option<&Self>, model: &ModelRef) -> Result<Option<Arc<T>>, CollisionError> {
        match entry {
            None => Ok(None),
            Some(Self::Present(found)) => Ok(Some(Arc::clone(found))),
            Some(Self::Failing(failure)) => Err(failure.error(model)),
        }
    }
}

/// `CollisionInputs` backed by maps of entries.
#[derive(Default)]
pub(crate) struct TestInputs {
    /// The entries by map and tile; a missing key is an absent file.
    entries: HashMap<(u32, AdtCoord), Entry>,
    /// The WMO roots by model.
    wmo_roots: HashMap<ModelRef, ModelEntry<WmoRootInput>>,
    /// The WMO groups by the `FileDataID` of the group file.
    wmo_groups: HashMap<u32, ModelEntry<WmoGroupCollision>>,
    /// The M2s by model.
    m2s: HashMap<ModelRef, ModelEntry<M2Input>>,
}

impl TestInputs {
    /// Builds inputs with no file.
    ///
    /// # Returns
    ///
    /// Empty inputs: every tile is absent.
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Adds a readable ADT.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `tile` - The tile.
    /// * `adt` - The parsed file.
    pub(crate) fn insert(&mut self, map_id: u32, tile: AdtCoord, adt: AdtCollision) {
        self.entries
            .insert((map_id, tile), Entry::Present(Arc::new(adt)));
    }

    /// Marks a tile as existing but unreadable.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `tile` - The tile.
    /// * `message` - The text of the error the tile returns on each call.
    pub(crate) fn insert_unreadable(&mut self, map_id: u32, tile: AdtCoord, message: &str) {
        self.entries
            .insert((map_id, tile), Entry::Unreadable(message.to_owned()));
    }

    /// Adds a readable WMO root.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference the placements use.
    /// * `root` - The parsed root.
    pub(crate) fn insert_wmo_root(&mut self, model: ModelRef, root: WmoRootInput) {
        self.wmo_roots
            .insert(model, ModelEntry::Present(Arc::new(root)));
    }

    /// Edits a readable WMO root already added.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference the root was added under.
    /// * `edit` - The change.
    ///
    /// # Panics
    ///
    /// Panics when no readable root was added under `model`.
    pub(crate) fn edit_wmo_root(&mut self, model: &ModelRef, edit: impl FnOnce(&mut WmoRootInput)) {
        let Some(ModelEntry::Present(root)) = self.wmo_roots.get_mut(model) else {
            panic!("no readable WMO root under {model:?}");
        };
        edit(Arc::make_mut(root));
    }

    /// Makes the read of a WMO root fail.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference.
    /// * `failure` - How the read fails.
    pub(crate) fn fail_wmo_root(&mut self, model: ModelRef, failure: ModelFailure) {
        self.wmo_roots.insert(model, ModelEntry::Failing(failure));
    }

    /// Adds a readable WMO group.
    ///
    /// # Arguments
    ///
    /// * `file_id` - The `FileDataID` of the group file.
    /// * `group` - The parsed group.
    pub(crate) fn insert_wmo_group(&mut self, file_id: u32, group: WmoGroupCollision) {
        self.wmo_groups
            .insert(file_id, ModelEntry::Present(Arc::new(group)));
    }

    /// Makes the read of a WMO group fail.
    ///
    /// # Arguments
    ///
    /// * `file_id` - The `FileDataID` of the group file.
    /// * `failure` - How the read fails.
    pub(crate) fn fail_wmo_group(&mut self, file_id: u32, failure: ModelFailure) {
        self.wmo_groups
            .insert(file_id, ModelEntry::Failing(failure));
    }

    /// Adds a readable M2.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference the placements use.
    /// * `input` - The parsed M2.
    pub(crate) fn insert_m2(&mut self, model: ModelRef, input: M2Input) {
        self.m2s.insert(model, ModelEntry::Present(Arc::new(input)));
    }

    /// Makes the read of an M2 fail.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference.
    /// * `failure` - How the read fails.
    pub(crate) fn fail_m2(&mut self, model: ModelRef, failure: ModelFailure) {
        self.m2s.insert(model, ModelEntry::Failing(failure));
    }
}

impl CollisionInputs for TestInputs {
    /// Looks the tile up.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `tile` - The tile.
    ///
    /// # Returns
    ///
    /// The ADT, `None` for a tile with no entry.
    ///
    /// # Errors
    ///
    /// Returns a fresh [`CollisionError::Adt`] on every call for an unreadable tile.
    fn adt(
        &self,
        map_id: u32,
        tile: AdtCoord,
    ) -> Result<Option<Arc<AdtCollision>>, CollisionError> {
        match self.entries.get(&(map_id, tile)) {
            None => Ok(None),
            Some(Entry::Present(adt)) => Ok(Some(Arc::clone(adt))),
            Some(Entry::Unreadable(message)) => Err(CollisionError::Adt {
                tile,
                source: WowReadError::Format(message.clone()),
            }),
        }
    }

    /// Looks the WMO root up.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference.
    ///
    /// # Returns
    ///
    /// The root, `None` for a model with no entry.
    ///
    /// # Errors
    ///
    /// Returns a fresh [`CollisionError::Read`] on every call for a failing model.
    fn wmo_root(&self, model: &ModelRef) -> Result<Option<Arc<WmoRootInput>>, CollisionError> {
        ModelEntry::read(self.wmo_roots.get(model), model)
    }

    /// Looks the WMO group up by the key the root lists for the slot.
    ///
    /// # Arguments
    ///
    /// * `root` - The root.
    /// * `group` - The slot.
    ///
    /// # Returns
    ///
    /// The group, `None` when the slot lists no key or the key has no entry.
    ///
    /// # Errors
    ///
    /// Returns a fresh [`CollisionError::Read`] on every call for a failing group.
    fn wmo_group(
        &self,
        root: &WmoRootInput,
        group: u16,
    ) -> Result<Option<Arc<WmoGroupCollision>>, CollisionError> {
        let key = root.group_files.get(usize::from(group)).copied().flatten();
        let Some(key) = key else {
            return Ok(None);
        };
        ModelEntry::read(
            self.wmo_groups.get(&key.file_id),
            &ModelRef::FileDataId(key.file_id),
        )
    }

    /// Looks the M2 up.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference.
    ///
    /// # Returns
    ///
    /// The M2, `None` for a model with no entry.
    ///
    /// # Errors
    ///
    /// Returns a fresh [`CollisionError::Read`] on every call for a failing model.
    fn m2(&self, model: &ModelRef) -> Result<Option<Arc<M2Input>>, CollisionError> {
        ModelEntry::read(self.m2s.get(model), model)
    }
}

/// `TestInputs` that records the key of every file it returns.
pub(crate) struct RecordingInputs {
    /// The wrapped inputs.
    inner: TestInputs,
    /// The keys returned so far.
    seen: Mutex<Vec<FileKey>>,
}

impl RecordingInputs {
    /// Wraps inputs.
    ///
    /// # Arguments
    ///
    /// * `inner` - The inputs to wrap.
    ///
    /// # Returns
    ///
    /// Recording inputs with an empty record.
    pub(crate) fn new(inner: TestInputs) -> Self {
        Self {
            inner,
            seen: Mutex::new(Vec::new()),
        }
    }

    /// Remembers a key.
    ///
    /// # Arguments
    ///
    /// * `key` - The key of a file that was returned.
    ///
    /// # Panics
    ///
    /// Panics when another test thread panicked while it held the record.
    fn record(&self, key: FileKey) {
        self.seen
            .lock()
            .expect("the record is not poisoned")
            .push(key);
    }

    /// Gives the keys of the files returned so far.
    ///
    /// # Returns
    ///
    /// The keys in call order.
    ///
    /// # Panics
    ///
    /// Panics when another test thread panicked while it held the record.
    pub(crate) fn seen_keys(&self) -> Vec<FileKey> {
        self.seen
            .lock()
            .expect("the record is not poisoned")
            .clone()
    }
}

impl CollisionInputs for RecordingInputs {
    /// Delegates to the wrapped inputs and records the key of a returned file.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `tile` - The tile.
    ///
    /// # Returns
    ///
    /// What the wrapped inputs return.
    ///
    /// # Errors
    ///
    /// What the wrapped inputs return.
    fn adt(
        &self,
        map_id: u32,
        tile: AdtCoord,
    ) -> Result<Option<Arc<AdtCollision>>, CollisionError> {
        let found = self.inner.adt(map_id, tile)?;
        if let Some(adt) = &found {
            self.record(adt.file);
        }
        Ok(found)
    }

    /// Delegates to the wrapped inputs and records the key of a returned root.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference.
    ///
    /// # Returns
    ///
    /// What the wrapped inputs return.
    ///
    /// # Errors
    ///
    /// What the wrapped inputs return.
    fn wmo_root(&self, model: &ModelRef) -> Result<Option<Arc<WmoRootInput>>, CollisionError> {
        let found = self.inner.wmo_root(model)?;
        if let Some(root) = &found {
            self.record(root.file);
        }
        Ok(found)
    }

    /// Delegates to the wrapped inputs and records the key the root lists for a returned group.
    ///
    /// # Arguments
    ///
    /// * `root` - The root.
    /// * `group` - The slot.
    ///
    /// # Returns
    ///
    /// What the wrapped inputs return.
    ///
    /// # Errors
    ///
    /// What the wrapped inputs return.
    fn wmo_group(
        &self,
        root: &WmoRootInput,
        group: u16,
    ) -> Result<Option<Arc<WmoGroupCollision>>, CollisionError> {
        let found = self.inner.wmo_group(root, group)?;
        let key = root.group_files.get(usize::from(group)).copied().flatten();
        if let (Some(_), Some(key)) = (&found, key) {
            self.record(key);
        }
        Ok(found)
    }

    /// Delegates to the wrapped inputs and records the key of a returned M2.
    ///
    /// # Arguments
    ///
    /// * `model` - The model reference.
    ///
    /// # Returns
    ///
    /// What the wrapped inputs return.
    ///
    /// # Errors
    ///
    /// What the wrapped inputs return.
    fn m2(&self, model: &ModelRef) -> Result<Option<Arc<M2Input>>, CollisionError> {
        let found = self.inner.m2(model)?;
        if let Some(input) = &found {
            self.record(input.file);
        }
        Ok(found)
    }
}

/// A seeded xorshift random source for tests.
pub(crate) struct Xorshift64 {
    /// The state, never zero.
    state: u64,
}

impl Xorshift64 {
    /// Builds a source.
    ///
    /// # Arguments
    ///
    /// * `seed` - The seed; zero is replaced by a fixed non-zero value.
    ///
    /// # Returns
    ///
    /// The source.
    pub(crate) fn new(seed: u64) -> Self {
        let state = if seed == 0 {
            0x9E37_79B9_7F4A_7C15
        } else {
            seed
        };
        Self { state }
    }

    /// Gives the next 64 random bits.
    ///
    /// # Returns
    ///
    /// The bits.
    pub(crate) fn next_u64(&mut self) -> u64 {
        let mut value = self.state;
        value ^= value << 13;
        value ^= value >> 7;
        value ^= value << 17;
        self.state = value;
        value
    }

    /// Gives a random fraction.
    ///
    /// # Returns
    ///
    /// A value in `[0, 1)` with 53 random bits.
    #[allow(
        clippy::cast_precision_loss,
        reason = "the top 53 bits of a u64 convert to f64 exactly"
    )]
    pub(crate) fn next_f64(&mut self) -> f64 {
        let bits = self.next_u64() >> 11;
        bits as f64 / (1u64 << 53) as f64
    }

    /// Gives a random integer below a bound.
    ///
    /// # Arguments
    ///
    /// * `bound` - The exclusive bound, at least 1.
    ///
    /// # Returns
    ///
    /// A value in `0..bound`.
    pub(crate) fn below(&mut self, bound: u64) -> u64 {
        assert!(bound > 0, "the bound must be at least 1");
        self.next_u64() % bound
    }
}

/// Builds a file key from an id.
///
/// # Arguments
///
/// * `id` - The `FileDataID`.
///
/// # Returns
///
/// A key whose content key is derived from the id by arithmetic: distinct ids give distinct keys.
pub(crate) fn file_key(id: u32) -> FileKey {
    let mixed = u64::from(id).wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let other = mixed.rotate_left(29).wrapping_mul(0xBF58_476D_1CE4_E5B9) ^ u64::from(id);
    let mut content_key = [0u8; 16];
    content_key[..8].copy_from_slice(&mixed.to_le_bytes());
    content_key[8..].copy_from_slice(&other.to_le_bytes());
    FileKey {
        file_id: id,
        content_key,
    }
}

/// Gives the key of the root ADT of a test tile.
///
/// # Arguments
///
/// * `tile` - The tile.
///
/// # Returns
///
/// A key with a file id that is unique per tile.
pub(crate) fn root_key(tile: AdtCoord) -> FileKey {
    file_key(10_000 + u32::from(tile.y) * 64 + u32::from(tile.x))
}

/// Gives the key of the `_obj0.adt` of a test tile.
///
/// # Arguments
///
/// * `tile` - The tile.
///
/// # Returns
///
/// A key with a file id that is unique per tile and differs from every root key.
pub(crate) fn obj0_key(tile: AdtCoord) -> FileKey {
    file_key(20_000 + u32::from(tile.y) * 64 + u32::from(tile.x))
}

/// Builds the 256 chunks of a flat terrain.
///
/// # Arguments
///
/// * `height` - Base Z of every chunk; the `MCVT` values are zero.
///
/// # Returns
///
/// The terrain, chunk `(IndexX, IndexY)` at position `IndexY * 16 + IndexX`.
fn flat_terrain(height: f32) -> AdtTerrain {
    let mut chunks = Vec::with_capacity(256);
    for index_y in 0..16u8 {
        for index_x in 0..16u8 {
            chunks.push(TerrainChunk {
                index_x,
                index_y,
                flags: 0,
                area_id: 0,
                header_position: [0.0, 0.0, height],
                mcvt: [0.0; MCVT_VERTICES],
                holes_high: [0; 8],
                holes_low: 0,
                has_mcvt: true,
            });
        }
    }
    AdtTerrain {
        chunks,
        file_order_mismatches: 0,
        chunks_without_mcvt: 0,
    }
}

/// Builds a flat ADT with no liquids.
///
/// # Arguments
///
/// * `tile` - The tile; the ADT's file key is `root_key(tile)`.
/// * `height` - Height of every vertex.
///
/// # Returns
///
/// The ADT.
pub(crate) fn flat_adt(tile: AdtCoord, height: f32) -> AdtCollision {
    AdtCollision {
        file: root_key(tile),
        terrain: flat_terrain(height),
        liquids: None,
    }
}

/// Builds a liquid instance that covers a whole chunk.
///
/// # Arguments
///
/// * `chunk` - Chunk index, `IndexY * 16 + IndexX`.
/// * `layer` - Layer index.
/// * `liquid_type` - The `LiquidType` id.
/// * `surface` - Surface height of every corner.
///
/// # Returns
///
/// An instance whose 64 cells all exist, with no heights block and no attribute block.
pub(crate) fn full_instance(
    chunk: u8,
    layer: u8,
    liquid_type: u16,
    surface: f32,
) -> LiquidInstance {
    LiquidInstance {
        chunk,
        layer,
        liquid_type,
        liquid_object: None,
        min_height: surface,
        max_height: surface,
        rect: [0, 0, 8, 8],
        exists: u64::MAX,
        format: None,
        heights: None,
        attributes: None,
    }
}

/// Puts liquid instances into an ADT.
///
/// # Arguments
///
/// * `adt` - The ADT to change.
/// * `instances` - The instances, in file order.
pub(crate) fn set_liquids(adt: &mut AdtCollision, instances: Vec<LiquidInstance>) {
    adt.liquids = Some(AdtLiquids {
        instances,
        stats: Mh2oStats::default(),
    });
}

/// Builds an index of terrain-only tiles.
///
/// # Arguments
///
/// * `tiles` - The tiles that exist; each gets `root_key` and `obj0_key`.
///
/// # Returns
///
/// The index of [`TEST_MAP_ID`].
///
/// # Panics
///
/// Panics when `tiles` holds a tile twice.
pub(crate) fn terrain_index(tiles: &[AdtCoord]) -> PlacementIndex {
    let entries: Vec<ObjectTile> = tiles
        .iter()
        .map(|&tile| ObjectTile {
            tile,
            root: root_key(tile),
            obj0: Some(obj0_key(tile)),
            wmo: Vec::new(),
            m2: Vec::new(),
        })
        .collect();
    PlacementIndex::from_tile_keys(TEST_MAP_ID, &entries).expect("the tiles are distinct")
}

/// Builds a request for a whole tile.
///
/// # Arguments
///
/// * `tile` - The request tile.
/// * `border_yd` - The halo width.
///
/// # Returns
///
/// A request on [`TEST_MAP_ID`] whose core is the whole tile box.
pub(crate) fn tile_request(tile: AdtCoord, border_yd: f64) -> TileRequest {
    TileRequest {
        map_id: TEST_MAP_ID,
        tile,
        core: tile.bounds(),
        border_yd,
    }
}

/// Builds settings whose hazard sets agree with the rows.
///
/// # Returns
///
/// Settings with default limits. The rows are the ids of both sets with `SoundBank` 2 and `MaterialID` 13, plus the
/// invented ordinary liquids 1, 2, 5, 6, 9, 10, 13 and 14 with `SoundBank` 0 and `MaterialID` 130.
///
/// # Panics
///
/// Panics when the rows disagree with the sets, which would be a bug of this helper.
pub(crate) fn verified_settings() -> GatherSettings {
    let mut ids: Vec<u32> = ADT_HAZARD_LIQUID_TYPES.to_vec();
    ids.extend(WMO_HAZARD_LIQUID_TYPES);
    ids.sort_unstable();
    ids.dedup();
    let mut rows: Vec<LiquidTypeFacts> = ids
        .into_iter()
        .map(|id| LiquidTypeFacts {
            id,
            sound_bank: 2,
            material_id: 13,
            flags: 0,
            spell_id: 0,
        })
        .collect();
    for id in [1, 2, 5, 6, 9, 10, 13, 14] {
        rows.push(LiquidTypeFacts {
            id,
            sound_bank: 0,
            material_id: 130,
            flags: 0,
            spell_id: 0,
        });
    }
    GatherSettings::new(CollisionLimits::default(), &rows).expect("the rows agree with the sets")
}

/// Builds a tile entry with the standard keys and no record.
///
/// # Arguments
///
/// * `tile` - The tile; the keys are `root_key(tile)` and `obj0_key(tile)`.
///
/// # Returns
///
/// The entry.
pub(crate) fn object_tile(tile: AdtCoord) -> ObjectTile {
    ObjectTile {
        tile,
        root: root_key(tile),
        obj0: Some(obj0_key(tile)),
        wmo: Vec::new(),
        m2: Vec::new(),
    }
}

/// Maps a point of frame F to the file frame of the `MODF` and `MDDF` records.
///
/// # Arguments
///
/// * `x` - F x, north.
/// * `y` - F y, west.
/// * `z` - Height.
///
/// # Returns
///
/// `(east, up, south)`.
pub(crate) fn file_position(x: f64, y: f64, z: f64) -> [f64; 3] {
    [HALF_MAP_YD - y, z, HALF_MAP_YD - x]
}

/// Builds a `MODF` record placed at a point of F, with no rotation, scale 1, and a stored box that is that point.
///
/// # Arguments
///
/// * `unique_id` - The unique id.
/// * `root_id` - The `FileDataID` of the root.
/// * `at` - `(x, y, z)` in F.
///
/// # Returns
///
/// The record.
pub(crate) fn modf_at(unique_id: u32, root_id: u32, at: (f64, f64, f64)) -> ModfEntry {
    let position = file_position(at.0, at.1, at.2);
    ModfEntry {
        file_data_id: Some(root_id),
        name_path: None,
        unique_id,
        position,
        rotation_deg: [0.0; 3],
        bounds_min: position,
        bounds_max: position,
        scale: 1.0,
        raw_scale: 0,
        flags: 0,
        doodad_set: 0,
        name_set: 0,
    }
}

/// Builds an `MDDF` record placed at a point of F, with no rotation and scale 1.
///
/// # Arguments
///
/// * `unique_id` - The unique id.
/// * `model_id` - The `FileDataID` of the M2.
/// * `at` - `(x, y, z)` in F.
///
/// # Returns
///
/// The record.
pub(crate) fn mddf_at(unique_id: u32, model_id: u32, at: (f64, f64, f64)) -> MddfEntry {
    MddfEntry {
        file_data_id: Some(model_id),
        name_path: None,
        unique_id,
        position: file_position(at.0, at.1, at.2),
        rotation_deg: [0.0; 3],
        scale: 1.0,
        raw_scale: 0,
        flags: 0,
    }
}

/// Builds a WMO root with one slot per group file and no doodad.
///
/// # Arguments
///
/// * `root_id` - The `FileDataID` of the root; the key is `file_key(root_id)`.
/// * `group_ids` - The `FileDataID` of each LOD0 group; the key is `file_key` of it.
/// * `half` - Half the side of the root box, in yards.
///
/// # Returns
///
/// The root.
pub(crate) fn wmo_root_input(root_id: u32, group_ids: &[u32], half: f32) -> WmoRootInput {
    let groups = group_ids
        .iter()
        .map(|&id| WmoGroupSlot {
            flags: 0,
            bounds: ([-half; 3], [half; 3]),
            name: None,
            lod0_fdid: Some(id),
        })
        .collect();
    WmoRootInput {
        file: file_key(root_id),
        root: WmoCollisionRoot {
            flags: 0,
            bounds: ([-half; 3], [half; 3]),
            groups,
            doodad_sets: Vec::new(),
            doodads: Vec::new(),
        },
        group_files: group_ids.iter().map(|&id| Some(file_key(id))).collect(),
    }
}

/// Gives a doodad definition with no rotation and scale 1.
///
/// # Arguments
///
/// * `model_id` - The `FileDataID` of the doodad M2.
/// * `position` - The position in the WMO-local frame.
///
/// # Returns
///
/// The definition.
pub(crate) fn doodad_def(model_id: u32, position: [f32; 3]) -> WmoDoodadDef {
    WmoDoodadDef {
        model: ModelRef::FileDataId(model_id),
        flags: 0,
        position,
        rotation: [0.0, 0.0, 0.0, 1.0],
        scale: 1.0,
    }
}

/// Builds a doodad set.
///
/// # Arguments
///
/// * `start` - Index of the first doodad.
/// * `count` - Number of doodads.
///
/// # Returns
///
/// The set.
pub(crate) fn doodad_set(start: u32, count: u32) -> WmoDoodadSet {
    WmoDoodadSet {
        name: String::new(),
        start,
        count,
    }
}

/// Builds a WMO group that is one square seen from above: four vertices, two collidable faces, no doodad, no liquid.
///
/// # Arguments
///
/// * `flags` - The `MOGP` group flags.
/// * `half` - Half the side of the square, in WMO-local yards.
/// * `height` - The local z of the square.
///
/// # Returns
///
/// The group; its triangles wind counter-clockwise seen from +z.
pub(crate) fn group_quad(flags: u32, half: f32, height: f32) -> WmoGroupCollision {
    WmoGroupCollision {
        flags,
        bounds: ([-half, -half, height], [half, half, height]),
        group_liquid: 0,
        vertices: quad_corners(half, height),
        triangles: vec![[0, 1, 2], [0, 2, 3]],
        face_ids: vec![0, 1],
        faces_total: 2,
        both_face_chunks: false,
        used_movx: false,
        doodad_refs: Vec::new(),
        liquid: WmoGroupLiquid::None,
    }
}

/// Gives the corners of a square seen from above, counter-clockwise from +z.
///
/// # Arguments
///
/// * `half` - Half the side.
/// * `height` - The z of the square.
///
/// # Returns
///
/// Four corners.
fn quad_corners(half: f32, height: f32) -> Vec<[f32; 3]> {
    vec![
        [-half, -half, height],
        [half, -half, height],
        [half, half, height],
        [-half, half, height],
    ]
}

/// Builds an M2 that is one square seen from above with normals pointing up.
///
/// # Arguments
///
/// * `file_id` - The `FileDataID`; the key is `file_key(file_id)`.
/// * `half` - Half the side of the square, in model-local yards.
/// * `height` - The local z of the square.
///
/// # Returns
///
/// The M2 with collision.
pub(crate) fn m2_quad(file_id: u32, half: f32, height: f32) -> M2Input {
    M2Input {
        file: file_key(file_id),
        collision: Some(M2Collision {
            positions: quad_corners(half, height),
            triangles: vec![[0, 1, 2], [0, 2, 3]],
            face_normals: vec![[0.0, 0.0, 1.0]; 2],
            collision_box: ([-half, -half, height], [half, half, height]),
        }),
    }
}

/// Builds an M2 with no collision triangles.
///
/// # Arguments
///
/// * `file_id` - The `FileDataID`.
///
/// # Returns
///
/// The M2.
pub(crate) fn m2_without_collision(file_id: u32) -> M2Input {
    M2Input {
        file: file_key(file_id),
        collision: None,
    }
}

/// Gives the centre of a tile in F.
///
/// # Arguments
///
/// * `tile` - The tile.
///
/// # Returns
///
/// `(x, y)` of the centre.
pub(crate) fn tile_center(tile: AdtCoord) -> (f64, f64) {
    let bounds = tile.bounds();
    (
        f64::midpoint(bounds.min_x, bounds.max_x),
        f64::midpoint(bounds.min_y, bounds.max_y),
    )
}

/// Builds a square box around a point.
///
/// # Arguments
///
/// * `x` - F x of the centre.
/// * `y` - F y of the centre.
/// * `half` - Half the side.
///
/// # Returns
///
/// The box.
pub(crate) fn box_around(x: f64, y: f64, half: f64) -> HorizontalBox {
    HorizontalBox {
        min_x: x - half,
        min_y: y - half,
        max_x: x + half,
        max_y: y + half,
    }
}

/// Lists a `MODF` record in one tile of a tile list.
///
/// # Arguments
///
/// * `tiles` - The entries.
/// * `tile` - The tile that lists the record.
/// * `entry` - The record.
///
/// # Panics
///
/// Panics when `tiles` holds no entry for `tile`.
pub(crate) fn list_wmo(tiles: &mut [ObjectTile], tile: AdtCoord, entry: ModfEntry) {
    let slot = tiles
        .iter_mut()
        .find(|candidate| candidate.tile == tile)
        .expect("the tile is in the list");
    slot.wmo.push(entry);
}

/// Lists an `MDDF` record in one tile of a tile list.
///
/// # Arguments
///
/// * `tiles` - The entries.
/// * `tile` - The tile that lists the record.
/// * `entry` - The record.
///
/// # Panics
///
/// Panics when `tiles` holds no entry for `tile`.
pub(crate) fn list_m2(tiles: &mut [ObjectTile], tile: AdtCoord, entry: MddfEntry) {
    let slot = tiles
        .iter_mut()
        .find(|candidate| candidate.tile == tile)
        .expect("the tile is in the list");
    slot.m2.push(entry);
}

/// Builds the index of a tile list with the default limits.
///
/// # Arguments
///
/// * `tiles` - The entries; they are cloned.
/// * `inputs` - The parsed files.
///
/// # Returns
///
/// The index and the report of [`TEST_MAP_ID`].
///
/// # Panics
///
/// Panics when the build fails.
pub(crate) fn build_index(
    tiles: &[ObjectTile],
    inputs: &dyn CollisionInputs,
) -> (PlacementIndex, PlacementReport) {
    build_placement_index(
        TEST_MAP_ID,
        tiles.to_vec(),
        inputs,
        &CollisionLimits::default(),
    )
    .expect("the index builds")
}
