//! Shared helpers of the collision tests: in-memory inputs, a seeded random source and synthetic ADTs.
//!
//! Everything here is synthetic. No game file is read or copied.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use wowread::WowReadError;
use wowread::adt_terrain::{AdtTerrain, MCVT_VERTICES, TerrainChunk};
use wowread::mh2o::{AdtLiquids, LiquidInstance, Mh2oStats};
use wowread::world_frame::{AdtCoord, FileKey};

use super::liquid::{ADT_HAZARD_LIQUID_TYPES, LiquidTypeFacts, WMO_HAZARD_LIQUID_TYPES};
use super::{
    AdtCollision, CollisionError, CollisionInputs, CollisionLimits, GatherSettings, ObjectTile,
    PlacementIndex, TileRequest,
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

/// `CollisionInputs` backed by a map of entries.
#[derive(Default)]
pub(crate) struct TestInputs {
    /// The entries by map and tile; a missing key is an absent file.
    entries: HashMap<(u32, AdtCoord), Entry>,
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
            self.seen
                .lock()
                .expect("the record is not poisoned")
                .push(adt.file);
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
/// invented ordinary liquids 1, 2, 5, 6, 9 and 10 with `SoundBank` 0 and `MaterialID` 130.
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
    for id in [1, 2, 5, 6, 9, 10] {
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
