//! Fixtures of the navmesh stage tests: synthetic flat ADTs behind fake collision inputs, a temp folder, a scene that
//! builds the [`MapContext`] of a run, and a capture of the tracing events.
//!
//! Everything here is invented. No game file is read or copied.

use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use bakers::collision::liquid::{
    ADT_HAZARD_LIQUID_TYPES, LiquidTypeFacts, WMO_HAZARD_LIQUID_TYPES,
};
use bakers::collision::{
    AdtCollision, CollisionError, CollisionInputs, CollisionLimits, GatherSettings, M2Input,
    ObjectTile, PlacementIndex, WmoRootInput, build_placement_index,
};
use bakers::world::{LAYOUT, placement_of};
use navmesh::{NavSettings, OffMeshLink, WorldPoint};
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_subscriber::Registry;
use tracing_subscriber::layer::{Context, Layer, SubscriberExt};
use wowread::WowReadError;
use wowread::adt_terrain::{AdtTerrain, MCVT_VERTICES, TerrainChunk};
use wowread::m2::MddfEntry;
use wowread::m2_collision::M2Collision;
use wowread::mh2o::{AdtLiquids, LiquidInstance, Mh2oStats};
use wowread::wmo::ModfEntry;
use wowread::wmo_collision::{WmoCollisionRoot, WmoGroupCollision, WmoGroupLiquid, WmoGroupSlot};
use wowread::world_frame::{AdtCoord, FileKey, HALF_MAP_YD, ModelRef};

use super::{MapContext, MapLink, RunFlags};
use crate::collision_inputs::CacheStats;

/// The map of the scenes: map 0, which the world layout places, so the walk overlay exists.
pub(crate) const MAP_ID: u32 = 0;

/// A map the world layout does not hold, so the walk overlay does not exist.
pub(crate) const UNPLACED_MAP_ID: u32 = 9999;

/// Floor height of the flat scenes, in yards.
pub(crate) const FLOOR_Z: f32 = 10.0;

/// The ADTs of the row scene: three neighbours along the column axis, so an ADT at the end is more than a border
/// away from the other end.
pub(crate) const ROW: [AdtCoord; 3] = [
    AdtCoord { x: 32, y: 32 },
    AdtCoord { x: 33, y: 32 },
    AdtCoord { x: 34, y: 32 },
];

/// The ADTs of the square scene.
pub(crate) const SQUARE: [AdtCoord; 4] = [
    AdtCoord { x: 32, y: 32 },
    AdtCoord { x: 33, y: 32 },
    AdtCoord { x: 32, y: 33 },
    AdtCoord { x: 33, y: 33 },
];

/// Reduced bake settings of the tests: 400 cells per ADT edge (1.33 yd), four sub-tiles per edge, an agent of one cell
/// radius and ten cells height, a climb of four cells (0.8 yd) and no steep band. They pass `NavSettings::validate`.
///
/// # Returns
///
/// The settings.
pub(crate) fn settings() -> NavSettings {
    let settings = NavSettings {
        cells_per_adt: 400,
        subtiles_per_adt: 4,
        cell_height_yd: 0.2,
        agent_radius_cells: 1,
        agent_height_cells: 10,
        climb_cells: 4,
        max_slope_deg: 50.0,
        steep_from_deg: 50.0,
        max_edge_len_cells: 48,
        max_simplification_error: 1.3,
        min_region_area_cells: 64,
        merge_region_area_cells: 400,
        max_verts_per_poly: 6,
        detail_sample_dist_cells: 6.0,
        detail_sample_max_error_yd: 0.2,
        surface_min_depth_yd: 0.6,
        deep_from_depth_yd: 1.5,
        indoor_bits: false,
    };
    settings.validate().expect("the test settings are valid");
    settings
}

/// Gives a file key that is unique per id.
///
/// # Arguments
///
/// * `id` - The `FileDataID`.
///
/// # Returns
///
/// A key whose content key is mixed from the id.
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

/// The key of the root file of a tile at a revision; a new revision changes the key.
///
/// # Arguments
///
/// * `tile` - The tile.
/// * `revision` - The revision of the file.
///
/// # Returns
///
/// The key.
pub(crate) fn root_key(tile: AdtCoord, revision: u32) -> FileKey {
    file_key(10_000 + revision * 100_000 + u32::from(tile.y) * 64 + u32::from(tile.x))
}

/// The key of the `_obj0` file of a tile at a revision.
///
/// # Arguments
///
/// * `tile` - The tile.
/// * `revision` - The revision of the file.
///
/// # Returns
///
/// The key.
pub(crate) fn obj0_key(tile: AdtCoord, revision: u32) -> FileKey {
    file_key(20_000 + revision * 100_000 + u32::from(tile.y) * 64 + u32::from(tile.x))
}

/// A folder under the temp folder that is removed when it is dropped.
pub(crate) struct TempDir {
    /// The folder.
    path: PathBuf,
}

impl TempDir {
    /// Creates a fresh, empty folder named `wowmap-navmesh-{pid}-{n}`.
    ///
    /// # Returns
    ///
    /// The folder.
    pub(crate) fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let path = env::temp_dir().join(format!("wowmap-navmesh-{}-{n}", process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("the temp folder is created");
        Self { path }
    }

    /// The path of the folder.
    ///
    /// # Returns
    ///
    /// The path.
    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    /// Removes the folder and everything in it.
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// One model read the fake inputs saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ModelCall {
    /// The model that was asked for.
    pub model: ModelRef,
    /// The name of the thread that asked.
    pub thread: String,
}

/// What a scene tile looks like.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct TileSpec {
    /// Revision of its files; a new revision changes the file keys.
    pub revision: u32,
    /// Floor height.
    pub height: f32,
    /// Whether every cell is a hole, so the ADT bakes no polygon.
    pub all_holes: bool,
    /// Whether the root file exists but cannot be read.
    pub unreadable: bool,
    /// Surface height of a water layer over the first chunk, when the tile has one.
    pub water_surface: Option<f32>,
    /// Slope in degrees of a ramp along the rows of every chunk, when the tile is not flat.
    pub ramp_deg: Option<f32>,
}

/// Fake [`CollisionInputs`]: flat ADTs plus optional synthetic WMO and M2 models.
#[derive(Default)]
pub(crate) struct TestInputs {
    /// The tiles: a readable ADT or the text of the read error.
    adts: HashMap<AdtCoord, Result<Arc<AdtCollision>, String>>,
    /// Synthetic WMO roots by model reference.
    wmo_roots: HashMap<ModelRef, Arc<WmoRootInput>>,
    /// Synthetic WMO groups by LOD0 group `FileDataID`.
    wmo_groups: HashMap<u32, Arc<WmoGroupCollision>>,
    /// Synthetic M2 collision hulls by model reference.
    m2s: HashMap<ModelRef, Arc<M2Input>>,
    /// The model reads, in order.
    calls: Mutex<Vec<ModelCall>>,
}

impl TestInputs {
    /// Lists the model reads so far.
    ///
    /// # Returns
    ///
    /// A copy of the calls in order.
    pub(crate) fn calls(&self) -> Vec<ModelCall> {
        self.calls
            .lock()
            .expect("the call list is not poisoned")
            .clone()
    }

    /// Records a model read.
    ///
    /// # Arguments
    ///
    /// * `model` - The model that was asked for.
    fn record(&self, model: &ModelRef) {
        let thread = std::thread::current().name().unwrap_or("").to_owned();
        self.calls
            .lock()
            .expect("the call list is not poisoned")
            .push(ModelCall {
                model: model.clone(),
                thread,
            });
    }
}

impl CollisionInputs for TestInputs {
    /// Gives the ADT of a tile.
    ///
    /// # Arguments
    ///
    /// * `_map_id` - Ignored: one map per fixture.
    /// * `tile` - The tile.
    ///
    /// # Returns
    ///
    /// The ADT, `None` for a tile the scene does not hold.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::Adt`] for an unreadable tile.
    fn adt(
        &self,
        _map_id: u32,
        tile: AdtCoord,
    ) -> Result<Option<Arc<AdtCollision>>, CollisionError> {
        match self.adts.get(&tile) {
            None => Ok(None),
            Some(Ok(adt)) => Ok(Some(Arc::clone(adt))),
            Some(Err(message)) => Err(CollisionError::Adt {
                tile,
                source: WowReadError::Format(message.clone()),
            }),
        }
    }

    /// Records the read and returns the registered WMO root, if any.
    ///
    /// # Arguments
    ///
    /// * `model` - The model.
    ///
    /// # Returns
    ///
    /// `Ok(Some(..))` when registered, else `Ok(None)`.
    ///
    /// # Errors
    ///
    /// Never.
    fn wmo_root(&self, model: &ModelRef) -> Result<Option<Arc<WmoRootInput>>, CollisionError> {
        self.record(model);
        Ok(self.wmo_roots.get(model).map(Arc::clone))
    }

    /// Returns the registered WMO group for slot `group`, if any.
    ///
    /// # Arguments
    ///
    /// * `root` - The WMO root.
    /// * `group` - The group index.
    ///
    /// # Returns
    ///
    /// `Ok(Some(..))` when registered, else `Ok(None)`.
    ///
    /// # Errors
    ///
    /// Never.
    fn wmo_group(
        &self,
        root: &WmoRootInput,
        group: u16,
    ) -> Result<Option<Arc<WmoGroupCollision>>, CollisionError> {
        let key = root.group_files.get(usize::from(group)).copied().flatten();
        Ok(key.and_then(|file| self.wmo_groups.get(&file.file_id).map(Arc::clone)))
    }

    /// Records the read and returns the registered M2, if any.
    ///
    /// # Arguments
    ///
    /// * `model` - The model.
    ///
    /// # Returns
    ///
    /// `Ok(Some(..))` when registered, else `Ok(None)`.
    ///
    /// # Errors
    ///
    /// Never.
    fn m2(&self, model: &ModelRef) -> Result<Option<Arc<M2Input>>, CollisionError> {
        self.record(model);
        Ok(self.m2s.get(model).map(Arc::clone))
    }
}

/// Builds the 256 chunks of a flat terrain.
///
/// # Arguments
///
/// * `height` - Base Z of every chunk; the `MCVT` values are zero.
/// * `all_holes` - Whether every cell is a hole.
/// * `ramp_deg` - The slope of a ramp along the vertex rows of every chunk; `None` for a flat chunk.
///
/// # Returns
///
/// The terrain.
fn flat_terrain(height: f32, all_holes: bool, ramp_deg: Option<f32>) -> AdtTerrain {
    // A chunk is eight cells of one ninth of 100/3 yards.
    let step_yd = 100.0_f32 / 3.0 / 8.0;
    let rise = ramp_deg.map_or(0.0, |degrees| step_yd * degrees.to_radians().tan());
    let mut mcvt = [0.0; MCVT_VERTICES];
    for row in 0..9_usize {
        for column in 0..9_usize {
            mcvt[row * 17 + column] = f32::from(u8::try_from(row).unwrap_or(0)) * rise;
        }
        if row < 8 {
            for column in 0..8_usize {
                mcvt[row * 17 + 9 + column] =
                    (f32::from(u8::try_from(row).unwrap_or(0)) + 0.5) * rise;
            }
        }
    }
    let mut chunks = Vec::with_capacity(256);
    for index_y in 0..16u8 {
        for index_x in 0..16u8 {
            chunks.push(TerrainChunk {
                index_x,
                index_y,
                flags: 0,
                area_id: 0,
                header_position: [0.0, 0.0, height],
                mcvt,
                holes_high: [0; 8],
                holes_low: if all_holes { 0xFFFF } else { 0 },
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

/// Builds the liquids of a tile: one ordinary water layer that covers the first chunk.
///
/// # Arguments
///
/// * `surface` - Surface height of every corner.
///
/// # Returns
///
/// The liquids.
fn water_layer(surface: f32) -> AdtLiquids {
    AdtLiquids {
        instances: vec![LiquidInstance {
            chunk: 0,
            layer: 0,
            liquid_type: 1,
            liquid_object: None,
            min_height: surface,
            max_height: surface,
            rect: [0, 0, 8, 8],
            exists: u64::MAX,
            format: None,
            heights: None,
            attributes: None,
        }],
        stats: Mh2oStats::default(),
    }
}

/// Builds gather settings whose hazard sets agree with the invented rows.
///
/// # Returns
///
/// Settings with the default limits.
pub(crate) fn gather_settings() -> GatherSettings {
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

/// The counters of an idle cache.
///
/// # Returns
///
/// All zeros.
pub(crate) fn zero_stats() -> CacheStats {
    CacheStats::default()
}

/// The centre of a tile.
///
/// # Arguments
///
/// * `tile` - The tile.
///
/// # Returns
///
/// `(x, y)` in frame F.
#[allow(
    clippy::cast_possible_truncation,
    reason = "test coordinates are narrowed once to the f32 of the bake"
)]
pub(crate) fn tile_center(tile: AdtCoord) -> (f32, f32) {
    let bounds = tile.bounds();
    (
        f64::midpoint(bounds.min_x, bounds.max_x) as f32,
        f64::midpoint(bounds.min_y, bounds.max_y) as f32,
    )
}

/// The point the links of a tile are built around: the centre moved 50 yd from the sub-tile borders, which meet at
/// the centre of an ADT.
///
/// # Arguments
///
/// * `tile` - The tile.
///
/// # Returns
///
/// `(x, y)` in frame F.
pub(crate) fn link_anchor(tile: AdtCoord) -> (f32, f32) {
    let (x, y) = tile_center(tile);
    (x - 50.0, y - 50.0)
}

/// Builds a link between two points a few yards apart on the same ADT.
///
/// # Arguments
///
/// * `link_id` - The id.
/// * `tile` - The ADT that holds both ends.
/// * `a_z` - Height of end `a`.
/// * `b_z` - Height of end `b`.
///
/// # Returns
///
/// The link with a geometry hash derived from its id and ends.
pub(crate) fn link_in(link_id: u32, tile: AdtCoord, a_z: f32, b_z: f32) -> MapLink {
    let (x, y) = link_anchor(tile);
    let a = WorldPoint {
        x,
        y: y - 10.0,
        z: a_z,
    };
    let b = WorldPoint {
        x,
        y: y + 10.0,
        z: b_z,
    };
    let mut hash_input = Vec::new();
    for value in [a.x, a.y, a.z, b.x, b.y, b.z] {
        hash_input.extend_from_slice(&value.to_bits().to_le_bytes());
    }
    hash_input.extend_from_slice(&link_id.to_le_bytes());
    MapLink {
        link: OffMeshLink {
            link_id,
            a,
            b,
            radius_yd: 1.0,
            bidirectional: true,
        },
        geometry_hash: navmesh::hex16(&navmesh::sha256(&hash_input)),
    }
}

/// A synthetic map: tiles, the inputs and index built from them, the links, a tiles folder and the run flags.
pub(crate) struct Scene {
    /// The tiles folder; the stage writes `nav/v1` and `walk/v1` under it.
    pub dir: TempDir,
    /// The map id.
    pub map_id: u32,
    /// The tiles of the map.
    pub tiles: BTreeMap<AdtCoord, TileSpec>,
    /// The fake inputs built from `tiles`.
    pub inputs: TestInputs,
    /// The placement index built from `tiles`.
    pub index: PlacementIndex,
    /// The gather settings.
    pub gather: GatherSettings,
    /// The curated links.
    pub links: Vec<MapLink>,
    /// The bake settings.
    pub nav: NavSettings,
    /// The run flags.
    pub flags: RunFlags,
    /// The trace id of the run.
    pub trace_id: String,
    /// Bake threads.
    pub threads: usize,
    /// Listing misses to report.
    pub listing_misses: u32,
    /// What the `--dry-run` printed.
    pub dry_run_bytes: Arc<Mutex<Vec<u8>>>,
    /// A placement to use in place of the one of the world layout, when a test needs another.
    pub placement_override: Option<bakers::world::Placement>,
    /// The sink that fills `dry_run_bytes`.
    dry_run_sink: DryRunSink,
}

impl Scene {
    /// Builds a scene of flat, readable tiles with one thread.
    ///
    /// # Arguments
    ///
    /// * `tiles` - The tiles of the map.
    ///
    /// # Returns
    ///
    /// The scene of [`MAP_ID`] with the reduced [`settings`].
    pub(crate) fn new(tiles: &[AdtCoord]) -> Self {
        Self::on_map(MAP_ID, tiles)
    }

    /// Builds a scene on any map id.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `tiles` - The tiles of the map.
    ///
    /// # Returns
    ///
    /// The scene.
    pub(crate) fn on_map(map_id: u32, tiles: &[AdtCoord]) -> Self {
        let specs: BTreeMap<AdtCoord, TileSpec> = tiles
            .iter()
            .map(|tile| {
                (
                    *tile,
                    TileSpec {
                        revision: 0,
                        height: FLOOR_Z,
                        all_holes: false,
                        unreadable: false,
                        water_surface: None,
                        ramp_deg: None,
                    },
                )
            })
            .collect();
        let (inputs, index) = Self::build(map_id, &specs);
        let dry_run_bytes = Arc::new(Mutex::new(Vec::new()));
        let sink_target = Arc::clone(&dry_run_bytes);
        Self {
            placement_override: None,
            dry_run_bytes,
            dry_run_sink: Box::new(move |bytes| {
                sink_target
                    .lock()
                    .expect("the sink is not poisoned")
                    .extend_from_slice(bytes);
                Ok(())
            }),
            dir: TempDir::new(),
            map_id,
            tiles: specs,
            inputs,
            index,
            gather: gather_settings(),
            links: Vec::new(),
            nav: settings(),
            flags: RunFlags::default(),
            trace_id: "0123456789abcdef0123456789abcdef".to_owned(),
            threads: 1,
            listing_misses: 0,
        }
    }

    /// Builds the inputs and the index of a set of tiles.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `specs` - The tiles.
    ///
    /// # Returns
    ///
    /// The fake inputs and the placement index.
    fn build(map_id: u32, specs: &BTreeMap<AdtCoord, TileSpec>) -> (TestInputs, PlacementIndex) {
        let mut inputs = TestInputs::default();
        let mut entries = Vec::new();
        for (tile, spec) in specs {
            let file = root_key(*tile, spec.revision);
            let loaded = if spec.unreadable {
                Err("synthetic unreadable file".to_owned())
            } else {
                Ok(Arc::new(AdtCollision {
                    file,
                    terrain: flat_terrain(spec.height, spec.all_holes, spec.ramp_deg),
                    liquids: spec.water_surface.map(water_layer),
                }))
            };
            inputs.adts.insert(*tile, loaded);
            entries.push(ObjectTile {
                tile: *tile,
                root: file,
                obj0: Some(obj0_key(*tile, spec.revision)),
                wmo: Vec::new(),
                m2: Vec::new(),
            });
        }
        let index =
            PlacementIndex::from_tile_keys(map_id, &entries).expect("the tiles are distinct");
        (inputs, index)
    }

    /// Changes one tile and rebuilds the inputs and the index.
    ///
    /// # Arguments
    ///
    /// * `tile` - The tile; it must be in the scene.
    /// * `change` - The edit of its spec.
    pub(crate) fn edit(&mut self, tile: AdtCoord, change: impl FnOnce(&mut TileSpec)) {
        let spec = self.tiles.get_mut(&tile).expect("the tile is in the scene");
        change(spec);
        let (inputs, index) = Self::build(self.map_id, &self.tiles);
        self.inputs = inputs;
        self.index = index;
    }

    /// Replaces the content key of `tile`'s root file (keeping the same `FileDataID`) and rebuilds the placement index.
    ///
    /// # Arguments
    ///
    /// * `tile` - The tile in the scene.
    /// * `content_key` - The new 16-byte content key for its root file.
    pub(crate) fn replace_root_content_key(&mut self, tile: AdtCoord, content_key: [u8; 16]) {
        let mut entries = Vec::new();
        for (coord, spec) in &self.tiles {
            let mut root = root_key(*coord, spec.revision);
            if *coord == tile {
                root.content_key = content_key;
            }
            let loaded = if spec.unreadable {
                Err("synthetic unreadable file".to_owned())
            } else {
                Ok(Arc::new(AdtCollision {
                    file: root,
                    terrain: flat_terrain(spec.height, spec.all_holes, spec.ramp_deg),
                    liquids: spec.water_surface.map(water_layer),
                }))
            };
            self.inputs.adts.insert(*coord, loaded);
            entries.push(ObjectTile {
                tile: *coord,
                root,
                obj0: Some(obj0_key(*coord, spec.revision)),
                wmo: Vec::new(),
                m2: Vec::new(),
            });
        }
        self.index =
            PlacementIndex::from_tile_keys(self.map_id, &entries).expect("the tiles are distinct");
    }

    /// Builds a 1-ADT scene with flat terrain, a shallow lake, one WMO (group 0) and one M2 collision hull.
    ///
    /// # Arguments
    ///
    /// * `tile` - The ADT coordinate.
    /// * `wmo_uid` - The `unique_id` of the synthetic WMO placement.
    /// * `m2_uid` - The `unique_id` of the synthetic M2 placement.
    ///
    /// # Returns
    ///
    /// The scene ready for baking.
    pub(crate) fn with_models_and_lake(tile: AdtCoord, wmo_uid: u32, m2_uid: u32) -> Self {
        let mut scene = Self::new(&[tile]);
        scene.edit(tile, |spec| spec.water_surface = Some(FLOOR_Z + 1.0));
        let bounds = tile.bounds();
        let cx = f64::midpoint(bounds.min_x, bounds.max_x);
        let cy = f64::midpoint(bounds.min_y, bounds.max_y);
        let file_pos = |x: f64, y: f64, z: f64| [HALF_MAP_YD - y, z, HALF_MAP_YD - x];

        let wmo_root_file: u32 = 70_001;
        let wmo_group_file: u32 = 70_002;
        let m2_file: u32 = 70_003;
        register_synthetic_models(&mut scene.inputs, wmo_root_file, wmo_group_file, m2_file);

        let wmo_pos = file_pos(cx + 20.0, cy + 20.0, f64::from(FLOOR_Z) + 0.5);
        let wmo_entry = ModfEntry {
            file_data_id: Some(wmo_root_file),
            name_path: None,
            unique_id: wmo_uid,
            position: wmo_pos,
            rotation_deg: [0.0; 3],
            bounds_min: wmo_pos,
            bounds_max: wmo_pos,
            scale: 1.0,
            raw_scale: 0,
            flags: 0,
            doodad_set: 0,
            name_set: 0,
        };
        let m2_pos = file_pos(cx - 20.0, cy - 20.0, f64::from(FLOOR_Z) + 0.5);
        let m2_entry = MddfEntry {
            file_data_id: Some(m2_file),
            name_path: None,
            unique_id: m2_uid,
            position: m2_pos,
            rotation_deg: [0.0; 3],
            scale: 1.0,
            raw_scale: 1024,
            flags: 0,
        };

        let spec = scene.tiles[&tile];
        let tile_entry = ObjectTile {
            tile,
            root: root_key(tile, spec.revision),
            obj0: Some(obj0_key(tile, spec.revision)),
            wmo: vec![wmo_entry],
            m2: vec![m2_entry],
        };
        let (index, _) = build_placement_index(
            scene.map_id,
            vec![tile_entry],
            &scene.inputs,
            &CollisionLimits::default(),
        )
        .expect("the placement index with models builds");
        scene.index = index;
        scene
    }

    /// Builds a 1-ADT scene for `navmesh-check` tests: flat ground at `FLOOR_Z`, a deep lake in the north-west
    /// chunks, a lava field wider than 80 yd in the south-east chunks, an internal wall to route around, a doorway
    /// with a walkable gap, a destructible WMO (`MODF` flag `0x1`) near the corridor, and an elevated platform
    /// reachable only via off-mesh link 1.
    ///
    /// # Arguments
    ///
    /// * `tile` - The ADT coordinate (expected `AdtCoord { x: 32, y: 32 }`).
    ///
    /// # Returns
    ///
    /// The scene ready for `bake_map`.
    #[allow(
        clippy::too_many_lines,
        reason = "one self-contained synthetic scene with lake, lava, wall, doorway and lift"
    )]
    pub(crate) fn for_navmesh_check(tile: AdtCoord) -> Self {
        let mut scene = Self::new(&[tile]);
        scene.nav = NavSettings::product(4).expect("product nav settings are valid");
        let spec = scene.tiles[&tile];
        let root = root_key(tile, spec.revision);

        // Build liquids: 2x2 deep water lake (chunks 0..2, 0..2) and 4x4 lava field (chunks 12..16, 12..16, ~133 yd).
        let mut instances = Vec::new();
        for iy in 0..2u8 {
            for ix in 0..2u8 {
                instances.push(LiquidInstance {
                    chunk: iy * 16 + ix,
                    layer: 0,
                    liquid_type: 1,
                    liquid_object: None,
                    min_height: FLOOR_Z + 3.0,
                    max_height: FLOOR_Z + 3.0,
                    rect: [0, 0, 8, 8],
                    exists: u64::MAX,
                    format: None,
                    heights: None,
                    attributes: None,
                });
            }
        }
        for iy in 12..16u8 {
            for ix in 12..16u8 {
                instances.push(LiquidInstance {
                    chunk: iy * 16 + ix,
                    layer: 0,
                    liquid_type: 3,
                    liquid_object: None,
                    min_height: FLOOR_Z + 1.0,
                    max_height: FLOOR_Z + 1.0,
                    rect: [0, 0, 8, 8],
                    exists: u64::MAX,
                    format: None,
                    heights: None,
                    attributes: None,
                });
            }
        }
        let mut terrain = flat_terrain(FLOOR_Z, false, None);
        // Open shaft under the elevated lift platform (chunk ix=9, iy=9 -> x,y in [-333.33, -300.0]).
        terrain.chunks[9 * 16 + 9].holes_low = 0xFFFF;
        scene.inputs.adts.insert(
            tile,
            Ok(Arc::new(AdtCollision {
                file: root,
                terrain,
                liquids: Some(AdtLiquids {
                    instances,
                    stats: Mh2oStats::default(),
                }),
            })),
        );

        let file_pos = |x: f64, y: f64, z: f64| [HALF_MAP_YD - y, z, HALF_MAP_YD - x];

        // Helper to register a box WMO (solid sides + top) centred at local (0,0,0).
        let register_box_wmo =
            |inputs: &mut TestInputs, root_id: u32, group_id: u32, hx: f32, hy: f32, hz: f32| {
                let verts = vec![
                    [-hx, -hy, 0.0],
                    [hx, -hy, 0.0],
                    [hx, hy, 0.0],
                    [-hx, hy, 0.0],
                    [-hx, -hy, hz],
                    [hx, -hy, hz],
                    [hx, hy, hz],
                    [-hx, hy, hz],
                ];
                let tris = vec![
                    // Top face (normal +z)
                    [4, 5, 6],
                    [4, 6, 7],
                    // Sides (double-walled outward)
                    [0, 1, 5],
                    [0, 5, 4],
                    [1, 2, 6],
                    [1, 6, 5],
                    [2, 3, 7],
                    [2, 7, 6],
                    [3, 0, 4],
                    [3, 4, 7],
                ];
                let face_count = tris.len();
                let face_ids: Vec<u32> = (0..u32::try_from(face_count).unwrap_or(0)).collect();
                let wmo_root = WmoRootInput {
                    file: file_key(root_id),
                    root: WmoCollisionRoot {
                        flags: 0,
                        bounds: ([-hx, -hy, 0.0], [hx, hy, hz]),
                        groups: vec![WmoGroupSlot {
                            flags: 0,
                            bounds: ([-hx, -hy, 0.0], [hx, hy, hz]),
                            name: None,
                            lod0_fdid: Some(group_id),
                        }],
                        doodad_sets: Vec::new(),
                        doodads: Vec::new(),
                    },
                    group_files: vec![Some(file_key(group_id))],
                };
                let wmo_group = WmoGroupCollision {
                    flags: 0,
                    bounds: ([-hx, -hy, 0.0], [hx, hy, hz]),
                    group_liquid: 0,
                    vertices: verts,
                    triangles: tris,
                    face_ids,
                    faces_total: u32::try_from(face_count).unwrap_or(0),
                    both_face_chunks: false,
                    used_movx: false,
                    doodad_refs: Vec::new(),
                    liquid: WmoGroupLiquid::None,
                };
                inputs
                    .wmo_roots
                    .insert(ModelRef::FileDataId(root_id), Arc::new(wmo_root));
                inputs.wmo_groups.insert(group_id, Arc::new(wmo_group));
            };

        // 1) Internal wall to route around: centred at (-206.5, -220.0), half-extents (1.5, 12.0, 8.0).
        register_box_wmo(&mut scene.inputs, 71_001, 71_002, 1.5, 12.0, 8.0);
        // 2) Doorway pillars along x = -169.0 with an 8 yd gap at y in [-214, -206].
        register_box_wmo(&mut scene.inputs, 71_003, 71_004, 1.5, 8.0, 8.0);
        // 3) Elevated lift platform over the open shaft chunk (x,y in [-333.33, -300.0]) at z = FLOOR_Z + 2.0.
        let half_chunk: f32 = 50.0 / 3.0;
        let plat_verts = vec![
            [-half_chunk, -half_chunk, 0.0],
            [half_chunk, -half_chunk, 0.0],
            [half_chunk, half_chunk, 0.0],
            [-half_chunk, half_chunk, 0.0],
        ];
        scene.inputs.wmo_roots.insert(
            ModelRef::FileDataId(71_005),
            Arc::new(WmoRootInput {
                file: file_key(71_005),
                root: WmoCollisionRoot {
                    flags: 0,
                    bounds: (
                        [-half_chunk, -half_chunk, 0.0],
                        [half_chunk, half_chunk, 0.1],
                    ),
                    groups: vec![WmoGroupSlot {
                        flags: 0,
                        bounds: (
                            [-half_chunk, -half_chunk, 0.0],
                            [half_chunk, half_chunk, 0.1],
                        ),
                        name: None,
                        lod0_fdid: Some(71_006),
                    }],
                    doodad_sets: Vec::new(),
                    doodads: Vec::new(),
                },
                group_files: vec![Some(file_key(71_006))],
            }),
        );
        scene.inputs.wmo_groups.insert(
            71_006,
            Arc::new(WmoGroupCollision {
                flags: 0,
                bounds: (
                    [-half_chunk, -half_chunk, 0.0],
                    [half_chunk, half_chunk, 0.1],
                ),
                group_liquid: 0,
                vertices: plat_verts,
                triangles: vec![[0, 1, 2], [0, 2, 3]],
                face_ids: vec![0, 1],
                faces_total: 2,
                both_face_chunks: false,
                used_movx: false,
                doodad_refs: Vec::new(),
                liquid: WmoGroupLiquid::None,
            }),
        );

        let make_modf = |fdid: u32, uid: u32, x: f64, y: f64, z: f64, flags: u16| {
            let pos = file_pos(x, y, z);
            ModfEntry {
                file_data_id: Some(fdid),
                name_path: None,
                unique_id: uid,
                position: pos,
                rotation_deg: [0.0; 3],
                bounds_min: pos,
                bounds_max: pos,
                scale: 1.0,
                raw_scale: 0,
                flags,
                doodad_set: 0,
                name_set: 0,
            }
        };

        let wmos = vec![
            // Internal wall (destructible flag 0x1 so wall-bypass probe can also exercise destructible detection if near).
            make_modf(71_001, 5001, -206.5, -220.0, f64::from(FLOOR_Z), 0x1),
            // Doorway left and right pillars.
            make_modf(71_003, 5002, -169.0, -222.0, f64::from(FLOOR_Z), 0),
            make_modf(71_003, 5003, -169.0, -198.0, f64::from(FLOOR_Z), 0),
            // Elevated platform centred over chunk (9, 9) at z = FLOOR_Z + 2.0.
            make_modf(
                71_005,
                5004,
                -950.0 / 3.0,
                -950.0 / 3.0,
                f64::from(FLOOR_Z) + 2.0,
                0,
            ),
        ];

        let tile_entry = ObjectTile {
            tile,
            root,
            obj0: Some(obj0_key(tile, spec.revision)),
            wmo: wmos,
            m2: Vec::new(),
        };
        let (index, _) = build_placement_index(
            scene.map_id,
            vec![tile_entry],
            &scene.inputs,
            &CollisionLimits::default(),
        )
        .expect("the navmesh-check placement index builds");
        scene.index = index;
        scene
    }

    /// Builds the context of one run over this scene.
    ///
    /// # Returns
    ///
    /// The context, which borrows the scene.
    pub(crate) fn ctx(&self) -> MapContext<'_> {
        let placement = self
            .placement_override
            .or_else(|| placement_of(self.map_id, LAYOUT).ok());
        MapContext {
            map_id: self.map_id,
            inputs: &self.inputs,
            index: &self.index,
            gather: &self.gather,
            listing_misses: self.listing_misses,
            wdt_adts: self.tiles.keys().copied().collect(),
            links: self.links.clone(),
            placement,
            nav_dir: self.nav_dir(),
            walk_dir: self.walk_dir(),
            nav: self.nav,
            flags: self.flags.clone(),
            trace_id: self.trace_id.clone(),
            threads: self.threads,
            memory_budget_mib: 6144,
            cache_stats: &zero_stats,
            dry_run_out: &*self.dry_run_sink,
        }
    }

    /// The `nav/v1/{mapId}` folder.
    ///
    /// # Returns
    ///
    /// The path.
    pub(crate) fn nav_dir(&self) -> PathBuf {
        self.dir
            .path()
            .join("nav")
            .join("v1")
            .join(self.map_id.to_string())
    }

    /// The `walk/v1/{mapId}` folder.
    ///
    /// # Returns
    ///
    /// The path.
    pub(crate) fn walk_dir(&self) -> PathBuf {
        self.dir
            .path()
            .join("walk")
            .join("v1")
            .join(self.map_id.to_string())
    }
}

/// Registers one synthetic WMO (group 0 flat quad) and one synthetic M2 (flat quad) into `inputs`.
///
/// # Arguments
///
/// * `inputs` - The fake collision inputs to populate.
/// * `wmo_root_file` - `FileDataID` of the WMO root.
/// * `wmo_group_file` - `FileDataID` of the WMO group 0.
/// * `m2_file` - `FileDataID` of the M2 hull.
fn register_synthetic_models(
    inputs: &mut TestInputs,
    wmo_root_file: u32,
    wmo_group_file: u32,
    m2_file: u32,
) {
    let half: f32 = 12.0;
    let quad = vec![
        [-half, -half, 0.0],
        [half, -half, 0.0],
        [half, half, 0.0],
        [-half, half, 0.0],
    ];
    let wmo_root = WmoRootInput {
        file: file_key(wmo_root_file),
        root: WmoCollisionRoot {
            flags: 0,
            bounds: ([-half; 3], [half; 3]),
            groups: vec![WmoGroupSlot {
                flags: 0,
                bounds: ([-half; 3], [half; 3]),
                name: None,
                lod0_fdid: Some(wmo_group_file),
            }],
            doodad_sets: Vec::new(),
            doodads: Vec::new(),
        },
        group_files: vec![Some(file_key(wmo_group_file))],
    };
    let wmo_group = WmoGroupCollision {
        flags: 0,
        bounds: ([-half, -half, 0.0], [half, half, 0.0]),
        group_liquid: 0,
        vertices: quad.clone(),
        triangles: vec![[0, 1, 2], [0, 2, 3]],
        face_ids: vec![0, 1],
        faces_total: 2,
        both_face_chunks: false,
        used_movx: false,
        doodad_refs: Vec::new(),
        liquid: WmoGroupLiquid::None,
    };
    let m2_input = M2Input {
        file: file_key(m2_file),
        collision: Some(M2Collision {
            positions: quad,
            triangles: vec![[0, 1, 2], [0, 2, 3]],
            face_normals: vec![[0.0, 0.0, 1.0], [0.0, 0.0, 1.0]],
            collision_box: ([-half, -half, 0.0], [half, half, 0.0]),
        }),
    };
    inputs
        .wmo_roots
        .insert(ModelRef::FileDataId(wmo_root_file), Arc::new(wmo_root));
    inputs
        .wmo_groups
        .insert(wmo_group_file, Arc::new(wmo_group));
    inputs
        .m2s
        .insert(ModelRef::FileDataId(m2_file), Arc::new(m2_input));
}

/// A sink for the `--dry-run` JSON.
type DryRunSink = Box<dyn Fn(&[u8]) -> std::io::Result<()> + Sync>;

/// One tracing event the capture saw.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Captured {
    /// The `event` field.
    pub event: String,
    /// Every other field as text.
    pub fields: BTreeMap<String, String>,
}

/// Collects the tracing events of the thread that installed it.
#[derive(Clone, Default)]
pub(crate) struct Capture {
    /// The events in order.
    seen: Arc<Mutex<Vec<Captured>>>,
}

/// Reads the fields of one event.
struct FieldReader(Captured);

impl Visit for FieldReader {
    /// Stores a string field; the `event` field names the event.
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "event" {
            self.0.event = value.to_owned();
        } else {
            self.0
                .fields
                .insert(field.name().to_owned(), value.to_owned());
        }
    }

    /// Stores any other field as text.
    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        self.0
            .fields
            .insert(field.name().to_owned(), format!("{value:?}"));
    }
}

impl<S: Subscriber> Layer<S> for Capture {
    /// Keeps the event.
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let mut reader = FieldReader(Captured::default());
        event.record(&mut reader);
        self.seen
            .lock()
            .expect("the event list is not poisoned")
            .push(reader.0);
    }
}

impl Capture {
    /// Runs a closure with the capture installed on this thread.
    ///
    /// # Arguments
    ///
    /// * `work` - The closure; events of other threads are not seen.
    ///
    /// # Returns
    ///
    /// The result of the closure and the events it logged on this thread.
    pub(crate) fn run<T>(work: impl FnOnce() -> T) -> (T, Vec<Captured>) {
        let capture = Self::default();
        let subscriber = Registry::default().with(capture.clone());
        let result = tracing::subscriber::with_default(subscriber, work);
        let events = capture
            .seen
            .lock()
            .expect("the event list is not poisoned")
            .clone();
        (result, events)
    }
}

/// Lists the names of the files of a folder, sorted.
///
/// # Arguments
///
/// * `dir` - The folder; a missing folder lists nothing.
///
/// # Returns
///
/// The file names.
pub(crate) fn file_names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .map(|listing| {
            listing
                .filter_map(Result::ok)
                .filter(|item| item.file_type().is_ok_and(|kind| kind.is_file()))
                .map(|item| item.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}
