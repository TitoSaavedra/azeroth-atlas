//! The `navmesh-check` stage: replays path, door and snap probes against the live navmesh files and raw collision,
//! samples the walkability overlay against the navmesh, and prints one JSON report on stdout.
//!
//! Read-only on the install and the tiles directory. Exit codes: `0` when checks ran (a failed probe is a result in
//! the JSON report), `1` on a run error (unreadable or inconsistent index/file), `2` on usage (bad probes file,
//! aggregated).

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use bakers::collision::{
    CollisionLimits, GatherSettings, PlacementIndex, PlacementKind, TileCollision, TileRequest,
    TriangleSource, build_placement_index, gather_tile,
};
use bakers::navcheck::{cliff_drops, wall_hits};
use bakers::walk::{TexelGrid, decode_wwlk_raster, read_wwlk_header};
use bakers::world::{LAYOUT, placement_of};
use navmesh::index::{AdtStatus, BakedAdt, NavIndex, WalkIndex};
use navmesh::{
    AREAS, AdtKey, AdtProbe, AreaSet, BakeBox, CostProfile, DefaultCost, NavSettings, NavWorld,
    PathCorner, PathOutcome, QUERY_NODES_LARGE, Snap, SurfaceArea, TILE_YD, sha256,
};
use routedata::curated::{self, Elevator, elevator_geometry_hash};
use routedata::settings::{RUN_SPEED_YD_S, STEEP_FACTOR, SWIM_SPEED_YD_S};
use serde_json::{Map, Value};
use wowread::WowReadError;
use wowread::db2_tables::{LIQUID_TYPE, decode_liquid_types};
use wowread::listfile::Listfile;
use wowread::world_frame::AdtCoord;

use crate::cli::NavmeshCheckArgs;
use crate::collision_inputs::{
    CascCollisionInputs, CollisionCacheSettings, liquid_type_facts, load_model_listfile,
    prefetch_models,
};
use crate::error::CliError;
use crate::install::open_install;
use crate::settings::Settings;
use crate::stages::terrain::{load_listfile, resolve_wdt};
use crate::telemetry::elapsed_ms;

/// Snap search half-extent in yards.
const SNAP_EXTENT_YD: f32 = 40.0;

/// Vertical grouping band when choosing the highest level for a `null` Z coordinate, in yards.
const NULL_Z_LEVEL_BAND_YD: f32 = 3.0;

/// Maximum `NeedAdts` load rounds per pathfinding query.
const MAX_NEED_ADTS_ROUNDS: usize = 8;

/// Spacing between height samples along a completed path, in yards.
const SAMPLE_STEP_YD: f32 = 0.5;

/// Clearance above the sampled path height used for raw-collision wall-hit tests, in yards.
const WALL_CLEARANCE_YD: f32 = 1.0;

/// Maximum allowed sample-to-sample slope in degrees before a segment counts as steep.
const MAX_SEGMENT_SLOPE_DEG: f64 = 50.0;

/// XY expansion around destructible WMO triangles when matching path samples, in yards.
const DESTRUCTIBLE_EXPAND_YD: f32 = 1.0;

/// `MODF` flag bit marking a destructible WMO placement.
const MODF_FLAG_DESTRUCTIBLE: u16 = 0x1;

/// Raster side of a `WWLK` overlay file in texels.
const OVERLAY_SIDE: u64 = 512;

/// Minimum pass ratio numerator (out of 1000) for the overlay sample check (99.5%).
const OVERLAY_PASS_PER_MILLE: u64 = 995;

/// Base mixing seed for the overlay texel sampler (`xorshift64`, combined with `map_id` via XOR).
const OVERLAY_SEED_BASE: u64 = 0x9E37_79B9_7F4A_7C15;

/// Margin above and below the map height range when querying the highest unfiltered polygon.
const UNFILTERED_TOP_MARGIN_YD: f32 = 100.0;

/// Supported cost profile names in the probes file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProfileKind {
    /// Default areas, exclusions and speeds.
    Default,
    /// Default profile with [`SurfaceArea::Steep`] added to exclusions.
    AvoidSteep,
}

/// A 3D probe endpoint whose Z coordinate may be omitted (`null`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ProbePoint {
    /// Frame F X (north) in yards.
    pub x: f32,
    /// Frame F Y (west) in yards.
    pub y: f32,
    /// Optional frame F Z (up) in yards; `None` picks the highest level at `(x, y)`.
    pub z: Option<f32>,
}

/// One path probe from the probes file.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PathProbeSpec {
    /// Unique probe name within `probes`.
    pub name: String,
    /// Map id.
    pub map_id: u32,
    /// Start endpoint.
    pub from: ProbePoint,
    /// Destination endpoint.
    pub to: ProbePoint,
    /// Cost profile to use.
    pub profile: ProfileKind,
    /// Link ids that must appear in `linksUsed` for the probe to pass.
    pub expect_link_ids: Vec<u32>,
}

/// One door probe from the probes file.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DoorProbeSpec {
    /// Unique probe name within `doorProbes`.
    pub name: String,
    /// Map id.
    pub map_id: u32,
    /// Start endpoint.
    pub from: ProbePoint,
    /// Destination endpoint.
    pub to: ProbePoint,
}

/// One snap-point probe from the probes file.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SnapPointSpec {
    /// Unique name within `snapPoints`.
    pub name: String,
    /// Map id.
    pub map_id: u32,
    /// Frame F X (north) in yards.
    pub x: f32,
    /// Frame F Y (west) in yards.
    pub y: f32,
}

/// Parsed and validated probes file.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ProbesFile {
    /// Path probes.
    pub probes: Vec<PathProbeSpec>,
    /// Door probes.
    pub door_probes: Vec<DoorProbeSpec>,
    /// Snap points.
    pub snap_points: Vec<SnapPointSpec>,
}

/// Status string of one path or door probe.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProbeStatus {
    /// Path reached the destination.
    Complete,
    /// Path search finished without reaching the destination.
    Incomplete,
    /// Path search exhausted the query node pool.
    OutOfNodes,
    /// Start point did not snap to any walkable polygon.
    NoSnapFrom,
    /// Destination point did not snap to any walkable polygon.
    NoSnapTo,
    /// Path search still requested more ADTs after [`MAX_NEED_ADTS_ROUNDS`] rounds.
    NeedAdtsExhausted,
}

impl ProbeStatus {
    /// Returns the JSON wire string of the status.
    ///
    /// # Returns
    ///
    /// One of `"complete"`, `"incomplete"`, `"out_of_nodes"`, `"no_snap_from"`, `"no_snap_to"`,
    /// `"need_adts_exhausted"`.
    #[must_use]
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::Incomplete => "incomplete",
            Self::OutOfNodes => "out_of_nodes",
            Self::NoSnapFrom => "no_snap_from",
            Self::NoSnapTo => "no_snap_to",
            Self::NeedAdtsExhausted => "need_adts_exhausted",
        }
    }
}

/// Measured result of one path or door probe.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ProbeReport {
    /// Probe name.
    pub name: String,
    /// Map id.
    pub map_id: u32,
    /// Path outcome status.
    pub status: ProbeStatus,
    /// Number of raw-collision wall hits.
    pub wall_hits: usize,
    /// `[tileIndex, triangle]` pairs for each wall hit.
    pub wall_hit_triangles: Vec<[usize; 2]>,
    /// Sample indices where the path drops more than `climb` outside every link span.
    pub cliff_drops: Vec<usize>,
    /// Number of sample-to-sample segments steeper than 50 degrees outside link spans.
    pub steep_segments: usize,
    /// Link ids traversed by the path, in order of first use.
    pub links_used: Vec<u32>,
    /// Expected link ids that were not used.
    pub expect_link_ids_missing: Vec<u32>,
    /// Total 3D path length in yards (`0.0` when not complete).
    pub length_yd: f32,
    /// Sorted unique ids of destructible WMO placements (`MODF` flag `0x1`) near any sample.
    pub destructible: Vec<u32>,
    /// Whether this probe passed its criteria.
    pub pass: bool,
}

/// Measured result of one snap point.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SnapPointResult {
    /// Point name.
    pub name: String,
    /// Map id.
    pub map_id: u32,
    /// Whether the point's ADT is listed in the map's nav index.
    pub in_adt: bool,
    /// Whether `snap_xy` found at least one walkable candidate within 40 yd.
    pub snapped: bool,
    /// Highest unfiltered polygon's `snake_case` area name at `(x, y)`, or `None` when none exists.
    pub area: Option<&'static str>,
    /// Horizontal snap distance in yards, or `None` when not snapped.
    pub moved_yd: Option<f32>,
}

/// Aggregated snap-points section of the report.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct SnapPointsReport {
    /// Total snap points checked.
    pub total: usize,
    /// Count of points whose ADT is in the map's nav index.
    pub in_adt: usize,
    /// Count of points that snapped to a walkable polygon.
    pub snapped: usize,
    /// Names of points that failed to snap.
    pub misses: Vec<String>,
    /// Per-point results in input order.
    pub points: Vec<SnapPointResult>,
}

/// One overlay texel that disagreed with the live navmesh.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OverlayMismatch {
    /// Map id.
    pub map_id: u32,
    /// ADT formatted as `AX_AY`.
    pub adt: String,
    /// Texel `[row, col]` in `0..512`.
    pub texel: [u16; 2],
    /// Class byte decoded from `WWLK`.
    pub overlay_class: u8,
    /// Navmesh [`SurfaceArea`] id at the texel band, or `None` when no polygon was found.
    pub navmesh_class: Option<u8>,
}

/// Aggregated overlay sample section of the report.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct OverlayReport {
    /// Number of texels sampled.
    pub samples: u64,
    /// Number of sampled texels that matched the navmesh.
    pub equal: u64,
    /// Agreement ratio in `[0.0, 1.0]` (`1.0` when `samples == 0`).
    pub ratio: f64,
    /// Every disagreeing texel.
    pub mismatches: Vec<OverlayMismatch>,
}

/// One link that could not be joined between the curated file and the nav index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LinkMismatch {
    /// Map id.
    pub map_id: u32,
    /// Link id.
    pub link_id: u32,
    /// Why the join failed: `"curated_only"`, `"index_only"`, or `"geometry_hash_mismatch"`.
    pub reason: &'static str,
}

/// Complete JSON report of a `navmesh-check` run.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CheckReport {
    /// Path probe results.
    pub probes: Vec<ProbeReport>,
    /// Door probe results.
    pub door_probes: Vec<ProbeReport>,
    /// Snap-point summary and details.
    pub snap_points: SnapPointsReport,
    /// Overlay sample summary and mismatches.
    pub overlay: OverlayReport,
    /// Links that failed the curated-to-index join.
    pub links_mismatched: Vec<LinkMismatch>,
    /// Top-level pass flag.
    pub pass: bool,
}

/// Supplies raw collision gathers on demand, building each map's placement index lazily on first gather.
pub(crate) trait CollisionProvider {
    /// Gathers the raw collision for `adt` on `map_id` using the bordered [`TileRequest`] of `settings`.
    ///
    /// # Arguments
    ///
    /// * `map_id` - Map id.
    /// * `adt` - ADT coordinate to gather.
    /// * `settings` - Bake settings supplying the gather border.
    ///
    /// # Returns
    ///
    /// The gathered [`TileCollision`].
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] when the install, placement index or gather fails.
    fn gather(
        &mut self,
        map_id: u32,
        adt: AdtCoord,
        settings: &NavSettings,
    ) -> Result<TileCollision, CliError>;
}

/// Per-map lazily initialized CASC collision inputs and placement index.
struct CascMapState {
    /// CASC-backed collision inputs for this map.
    inputs: CascCollisionInputs,
    /// Placement index built once on first gather for this map.
    index: PlacementIndex,
}

/// Live CASC-backed [`CollisionProvider`] that initializes shared settings and per-map placement indexes lazily.
struct CascCollisionProvider<'a> {
    /// Environment settings.
    settings: &'a Settings,
    /// Shared gather settings (loaded from `LiquidType` on first gather).
    gather_settings: Option<GatherSettings>,
    /// Shared model listfile (loaded on first gather).
    model_listfile: Option<Arc<Listfile>>,
    /// Per-map CASC inputs and placement index.
    maps: HashMap<u32, CascMapState>,
}

impl<'a> CascCollisionProvider<'a> {
    /// Creates a new lazy CASC collision provider.
    ///
    /// # Arguments
    ///
    /// * `settings` - Environment settings pointing to `WOW_ROOT` and `CACHE_DIR`.
    ///
    /// # Returns
    ///
    /// The provider; no CASC archive is opened until [`CollisionProvider::gather`] is called.
    fn new(settings: &'a Settings) -> Self {
        Self {
            settings,
            gather_settings: None,
            model_listfile: None,
            maps: HashMap::new(),
        }
    }

    /// Ensures shared gather settings and the model listfile are loaded.
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] when opening the install, decoding `LiquidType`, verifying hazard sets, or loading the
    /// model listfile fails.
    fn ensure_shared(&mut self) -> Result<(), CliError> {
        if self.gather_settings.is_none() {
            let (mut storage, _) =
                open_install(&self.settings.wow_root, &self.settings.wow_product)?;
            let bytes = storage.read_fdid(LIQUID_TYPE.file_data_id)?;
            let decoded = decode_liquid_types(&bytes)
                .map_err(|errors| CliError::Read(WowReadError::Table(errors)))?;
            let facts = liquid_type_facts(&decoded.rows)?;
            let gather =
                GatherSettings::new(CollisionLimits::default(), &facts).map_err(|mismatches| {
                    CliError::Navmesh(format!(
                        "{} hazard-set mismatch(es) against the LiquidType table",
                        mismatches.len()
                    ))
                })?;
            self.gather_settings = Some(gather);
        }
        if self.model_listfile.is_none() {
            let listfile = Arc::new(load_model_listfile(self.settings)?);
            self.model_listfile = Some(listfile);
        }
        Ok(())
    }

    /// Ensures CASC inputs and the placement index for `map_id` are loaded.
    ///
    /// # Arguments
    ///
    /// * `map_id` - Map id to initialize.
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] when the map is absent from the world layout, the WDT cannot be resolved, or the placement
    /// index fails to build.
    fn ensure_map(&mut self, map_id: u32) -> Result<(), CliError> {
        if self.maps.contains_key(&map_id) {
            return Ok(());
        }
        self.ensure_shared()?;
        let placement = placement_of(map_id, LAYOUT).map_err(|_| {
            CliError::Navmesh(format!(
                "map {map_id} has no entry in the world layout, so its WDT cannot be found"
            ))
        })?;
        let name = placement.internal_name;
        let map_listfile = load_listfile(self.settings, name)?;
        let wdt_path = format!("world/maps/{name}/{name}.wdt");
        let wdt_fdid = resolve_wdt(&placement, &map_listfile, &wdt_path)?;
        let threads = std::thread::available_parallelism()
            .map_or(1, std::num::NonZero::get)
            .min(4);
        let cache = CollisionCacheSettings::from_settings(self.settings, threads);
        let model_listfile = Arc::clone(
            self.model_listfile
                .as_ref()
                .expect("shared model listfile initialized"),
        );
        let inputs = CascCollisionInputs::open(
            &self.settings.wow_root,
            &self.settings.wow_product,
            model_listfile,
            map_id,
            wdt_fdid,
            cache,
        )?;
        let pool = rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .thread_name(|index| format!("navmesh-check-{index}"))
            .build()
            .map_err(|error| CliError::Navmesh(format!("thread pool failed: {error}")))?;
        let tiles = pool
            .install(|| inputs.object_tiles(None))
            .map_err(|error| CliError::Navmesh(error.to_string()))?;
        prefetch_models(&pool, &inputs, &tiles);
        let (index, _) = build_placement_index(map_id, tiles, &inputs, &CollisionLimits::default())
            .map_err(|error| CliError::Navmesh(format!("the placement index failed: {error}")))?;
        self.maps.insert(map_id, CascMapState { inputs, index });
        Ok(())
    }
}

impl CollisionProvider for CascCollisionProvider<'_> {
    fn gather(
        &mut self,
        map_id: u32,
        adt: AdtCoord,
        settings: &NavSettings,
    ) -> Result<TileCollision, CliError> {
        self.ensure_map(map_id)?;
        let gather = self
            .gather_settings
            .as_ref()
            .expect("shared gather settings initialized");
        let state = self.maps.get(&map_id).expect("map state initialized");
        let request = tile_request_of(map_id, adt, settings);
        gather_tile(&state.inputs, &state.index, &request, gather)
            .map_err(|error| CliError::Navmesh(format!("gather failed for {adt:?}: {error}")))
    }
}

/// Builds the bordered [`TileRequest`] matching the navmesh bake stage.
///
/// # Arguments
///
/// * `map_id` - Map id.
/// * `coord` - ADT coordinate.
/// * `settings` - Bake settings providing agent radius and cell size.
///
/// # Returns
///
/// The tile request with `(agent_radius_cells + 3) * cell_size_yd()` border.
pub(crate) fn tile_request_of(map_id: u32, coord: AdtCoord, settings: &NavSettings) -> TileRequest {
    let border_yd = f64::from(u32::from(settings.agent_radius_cells) + 3) * settings.cell_size_yd();
    TileRequest {
        map_id,
        tile: coord,
        core: coord.bounds(),
        border_yd,
    }
}

/// Narrowing cast from `f64` to `f32` that rejects overflow to infinity.
///
/// # Arguments
///
/// * `value` - The `f64` value to narrow.
///
/// # Returns
///
/// `Some(f32)` when both the input and narrowed output are finite, else `None`.
#[allow(
    clippy::cast_possible_truncation,
    reason = "finite check guards overflow to infinity"
)]
fn finite_f32(value: f64) -> Option<f32> {
    if !value.is_finite() {
        return None;
    }
    let narrowed = value as f32;
    if narrowed.is_finite() {
        Some(narrowed)
    } else {
        None
    }
}

/// Extracts a finite `f32` from a JSON value, recording a problem if invalid or non-finite.
///
/// # Arguments
///
/// * `value` - The JSON value.
/// * `path` - Field path for the error message.
/// * `problems` - Aggregated problem list.
///
/// # Returns
///
/// The finite `f32`, or `None` after appending to `problems`.
fn parse_finite_f32(value: Option<&Value>, path: &str, problems: &mut Vec<String>) -> Option<f32> {
    let Some(val) = value else {
        problems.push(format!("{path}: missing number"));
        return None;
    };
    let Some(number) = val.as_f64().and_then(finite_f32) else {
        problems.push(format!("{path}: must be a finite number"));
        return None;
    };
    Some(number)
}

/// Extracts a `u32` from a JSON value, recording a problem if invalid.
///
/// # Arguments
///
/// * `value` - The JSON value.
/// * `path` - Field path for the error message.
/// * `problems` - Aggregated problem list.
///
/// # Returns
///
/// The `u32`, or `None` after appending to `problems`.
fn parse_u32(value: Option<&Value>, path: &str, problems: &mut Vec<String>) -> Option<u32> {
    let Some(val) = value else {
        problems.push(format!("{path}: missing integer"));
        return None;
    };
    let Some(num) = val.as_u64().and_then(|n| u32::try_from(n).ok()) else {
        problems.push(format!("{path}: must be a non-negative 32-bit integer"));
        return None;
    };
    Some(num)
}

/// Extracts a `[x, y, z | null]` endpoint from a JSON value, recording all problems.
///
/// # Arguments
///
/// * `value` - The JSON value.
/// * `path` - Field path for error messages.
/// * `problems` - Aggregated problem list.
///
/// # Returns
///
/// The [`ProbePoint`], or `None` after appending to `problems`.
fn parse_probe_point(
    value: Option<&Value>,
    path: &str,
    problems: &mut Vec<String>,
) -> Option<ProbePoint> {
    let Some(array) = value.and_then(Value::as_array) else {
        problems.push(format!("{path}: must be a 3-element array [x, y, z|null]"));
        return None;
    };
    if array.len() != 3 {
        problems.push(format!("{path}: must have exactly 3 elements"));
        return None;
    }
    let x = parse_finite_f32(array.first(), &format!("{path}[0]"), problems);
    let y = parse_finite_f32(array.get(1), &format!("{path}[1]"), problems);
    let z = match array.get(2) {
        Some(Value::Null) => Some(None),
        other => parse_finite_f32(other, &format!("{path}[2]"), problems).map(Some),
    };
    match (x, y, z) {
        (Some(x), Some(y), Some(z)) => Some(ProbePoint { x, y, z }),
        _ => None,
    }
}

/// Parses a non-empty unique `name` field inside one list.
///
/// # Arguments
///
/// * `obj` - The JSON object.
/// * `path` - Field path for error messages.
/// * `seen` - Set of names already seen in this list.
/// * `problems` - Aggregated problem list.
///
/// # Returns
///
/// The name, or `None` after appending to `problems`.
fn parse_unique_name(
    obj: &Map<String, Value>,
    path: &str,
    seen: &mut BTreeSet<String>,
    problems: &mut Vec<String>,
) -> Option<String> {
    let Some(name) = obj.get("name").and_then(Value::as_str) else {
        problems.push(format!("{path}.name: must be a string"));
        return None;
    };
    if name.trim().is_empty() {
        problems.push(format!("{path}.name: must not be empty"));
        return None;
    }
    if !seen.insert(name.to_owned()) {
        problems.push(format!("{path}.name: duplicate name {name:?}"));
    }
    Some(name.to_owned())
}

/// Parses and validates a probes JSON document and checks that every referenced map has a nav index on disk.
///
/// Collects every problem instead of stopping at the first.
///
/// # Arguments
///
/// * `bytes` - Raw JSON bytes of the probes file.
/// * `tiles_dir` - Root tiles directory containing `nav/v1/{mapId}/index.json`.
///
/// # Returns
///
/// The validated [`ProbesFile`].
///
/// # Errors
///
/// Returns every validation problem as a `Vec<String>`.
pub(crate) fn parse_probes(bytes: &[u8], tiles_dir: &Path) -> Result<ProbesFile, Vec<String>> {
    let root: Value = match serde_json::from_slice(bytes) {
        Ok(value) => value,
        Err(error) => return Err(vec![format!("invalid JSON: {error}")]),
    };
    let Some(obj) = root.as_object() else {
        return Err(vec!["root must be a JSON object".to_owned()]);
    };

    let mut problems = Vec::new();
    match obj.get("version").and_then(Value::as_u64) {
        Some(1) => {}
        Some(other) => problems.push(format!("version: expected 1, got {other}")),
        None => problems.push("version: must be integer 1".to_owned()),
    }

    let mut map_ids = BTreeSet::new();
    let probes = parse_path_probes(obj.get("probes"), &mut map_ids, &mut problems);
    let door_probes = parse_door_probes(obj.get("doorProbes"), &mut map_ids, &mut problems);
    let snap_points = parse_snap_points(obj.get("snapPoints"), &mut map_ids, &mut problems);

    for map_id in map_ids {
        let index_path = tiles_dir
            .join("nav")
            .join("v1")
            .join(map_id.to_string())
            .join("index.json");
        if !index_path.exists() {
            problems.push(format!("map {map_id}: no nav index found"));
        }
    }

    if !problems.is_empty() {
        return Err(problems);
    }
    Ok(ProbesFile {
        probes,
        door_probes,
        snap_points,
    })
}

/// Parses the `probes` array of a probes file.
///
/// # Arguments
///
/// * `value` - Optional `probes` JSON field.
/// * `map_ids` - Collects every valid `mapId`.
/// * `problems` - Aggregated problem list.
///
/// # Returns
///
/// The parsed path probes (incomplete entries are skipped after recording problems).
fn parse_path_probes(
    value: Option<&Value>,
    map_ids: &mut BTreeSet<u32>,
    problems: &mut Vec<String>,
) -> Vec<PathProbeSpec> {
    let Some(raw) = value else {
        return Vec::new();
    };
    let Some(list) = raw.as_array() else {
        problems.push("probes: must be an array".to_owned());
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(list.len());
    for (idx, item) in list.iter().enumerate() {
        let path = format!("probes[{idx}]");
        let Some(obj) = item.as_object() else {
            problems.push(format!("{path}: must be an object"));
            continue;
        };
        let name = parse_unique_name(obj, &path, &mut seen, problems);
        let map_id = parse_u32(obj.get("mapId"), &format!("{path}.mapId"), problems);
        if let Some(id) = map_id {
            map_ids.insert(id);
        }
        let from = parse_probe_point(obj.get("from"), &format!("{path}.from"), problems);
        let to = parse_probe_point(obj.get("to"), &format!("{path}.to"), problems);
        let profile = match obj.get("profile") {
            None => Some(ProfileKind::Default),
            Some(val) => match val.as_str() {
                Some("default") => Some(ProfileKind::Default),
                Some("avoidSteep") => Some(ProfileKind::AvoidSteep),
                _ => {
                    problems.push(format!(
                        "{path}.profile: unknown profile (expected \"default\" or \"avoidSteep\")"
                    ));
                    None
                }
            },
        };
        let mut expect_link_ids = Vec::new();
        if let Some(raw_links) = obj.get("expectLinkIds") {
            if let Some(arr) = raw_links.as_array() {
                for (link_idx, elem) in arr.iter().enumerate() {
                    if let Some(id) = parse_u32(
                        Some(elem),
                        &format!("{path}.expectLinkIds[{link_idx}]"),
                        problems,
                    ) {
                        expect_link_ids.push(id);
                    }
                }
            } else {
                problems.push(format!("{path}.expectLinkIds: must be an array"));
            }
        }
        if let (Some(name), Some(map_id), Some(from), Some(to), Some(profile)) =
            (name, map_id, from, to, profile)
        {
            out.push(PathProbeSpec {
                name,
                map_id,
                from,
                to,
                profile,
                expect_link_ids,
            });
        }
    }
    out
}

/// Parses the `doorProbes` array of a probes file.
///
/// # Arguments
///
/// * `value` - Optional `doorProbes` JSON field.
/// * `map_ids` - Collects every valid `mapId`.
/// * `problems` - Aggregated problem list.
///
/// # Returns
///
/// The parsed door probes.
fn parse_door_probes(
    value: Option<&Value>,
    map_ids: &mut BTreeSet<u32>,
    problems: &mut Vec<String>,
) -> Vec<DoorProbeSpec> {
    let Some(raw) = value else {
        return Vec::new();
    };
    let Some(list) = raw.as_array() else {
        problems.push("doorProbes: must be an array".to_owned());
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(list.len());
    for (idx, item) in list.iter().enumerate() {
        let path = format!("doorProbes[{idx}]");
        let Some(obj) = item.as_object() else {
            problems.push(format!("{path}: must be an object"));
            continue;
        };
        let name = parse_unique_name(obj, &path, &mut seen, problems);
        let map_id = parse_u32(obj.get("mapId"), &format!("{path}.mapId"), problems);
        if let Some(id) = map_id {
            map_ids.insert(id);
        }
        let from = parse_probe_point(obj.get("from"), &format!("{path}.from"), problems);
        let to = parse_probe_point(obj.get("to"), &format!("{path}.to"), problems);
        if let (Some(name), Some(map_id), Some(from), Some(to)) = (name, map_id, from, to) {
            out.push(DoorProbeSpec {
                name,
                map_id,
                from,
                to,
            });
        }
    }
    out
}

/// Parses the `snapPoints` array of a probes file.
///
/// # Arguments
///
/// * `value` - Optional `snapPoints` JSON field.
/// * `map_ids` - Collects every valid `mapId`.
/// * `problems` - Aggregated problem list.
///
/// # Returns
///
/// The parsed snap points.
fn parse_snap_points(
    value: Option<&Value>,
    map_ids: &mut BTreeSet<u32>,
    problems: &mut Vec<String>,
) -> Vec<SnapPointSpec> {
    let Some(raw) = value else {
        return Vec::new();
    };
    let Some(list) = raw.as_array() else {
        problems.push("snapPoints: must be an array".to_owned());
        return Vec::new();
    };
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(list.len());
    for (idx, item) in list.iter().enumerate() {
        let path = format!("snapPoints[{idx}]");
        let Some(obj) = item.as_object() else {
            problems.push(format!("{path}: must be an object"));
            continue;
        };
        let name = parse_unique_name(obj, &path, &mut seen, problems);
        let map_id = parse_u32(obj.get("mapId"), &format!("{path}.mapId"), problems);
        if let Some(id) = map_id {
            map_ids.insert(id);
        }
        let x = parse_finite_f32(obj.get("x"), &format!("{path}.x"), problems);
        let y = parse_finite_f32(obj.get("y"), &format!("{path}.y"), problems);
        if let (Some(name), Some(map_id), Some(x), Some(y)) = (name, map_id, x, y) {
            out.push(SnapPointSpec { name, map_id, x, y });
        }
    }
    out
}

/// Joins curated elevators with the nav index links of one map by `linkId` and equal `geometryHash`.
///
/// Links present in only one side or with differing geometry hashes are excluded from `link_times` and returned in
/// `mismatched`.
///
/// # Arguments
///
/// * `map_id` - Map id.
/// * `index` - Nav index of the map.
/// * `elevators` - Curated elevators across all maps.
///
/// # Returns
///
/// `(link_times, mismatched)` where `link_times` holds `(link_id, wait_s + ride_s)` for matched links.
#[allow(
    clippy::cast_possible_truncation,
    reason = "elevator durations are small finite f64 values"
)]
pub(crate) fn join_map_links(
    map_id: u32,
    index: &NavIndex,
    elevators: &[Elevator],
) -> (Vec<(u32, f32)>, Vec<LinkMismatch>) {
    let mut curated_by_id: BTreeMap<u32, (String, f32)> = BTreeMap::new();
    for elevator in elevators.iter().filter(|e| e.map_id == map_id) {
        let time_s = (elevator.wait_s.value + elevator.ride_s.value) as f32;
        curated_by_id.insert(elevator.link_id, (elevator_geometry_hash(elevator), time_s));
    }
    let mut index_by_id: BTreeMap<u32, &str> = BTreeMap::new();
    for link in &index.links {
        index_by_id.insert(link.link_id, link.geometry_hash.as_str());
    }

    let mut all_ids = BTreeSet::new();
    all_ids.extend(curated_by_id.keys().copied());
    all_ids.extend(index_by_id.keys().copied());

    let mut link_times = Vec::new();
    let mut mismatched = Vec::new();
    for link_id in all_ids {
        match (curated_by_id.get(&link_id), index_by_id.get(&link_id)) {
            (Some((curated_hash, time_s)), Some(index_hash)) => {
                if curated_hash == index_hash {
                    link_times.push((link_id, *time_s));
                } else {
                    mismatched.push(LinkMismatch {
                        map_id,
                        link_id,
                        reason: "geometry_hash_mismatch",
                    });
                }
            }
            (Some(_), None) => mismatched.push(LinkMismatch {
                map_id,
                link_id,
                reason: "curated_only",
            }),
            (None, Some(_)) => mismatched.push(LinkMismatch {
                map_id,
                link_id,
                reason: "index_only",
            }),
            (None, None) => {}
        }
    }
    (link_times, mismatched)
}

/// Builds a [`CostProfile`] for `kind` using `AREAS` defaults, route-data speeds, and the matched link times.
///
/// # Arguments
///
/// * `kind` - `Default` or `AvoidSteep`.
/// * `link_times` - Matched `(link_id, wait_s + ride_s)` pairs.
///
/// # Returns
///
/// The cost profile.
///
/// # Errors
///
/// Returns [`CliError::Navmesh`] if `CostProfile::new` rejects the profile.
#[allow(
    clippy::cast_possible_truncation,
    reason = "route-data speed and steep constants are small finite f64 values"
)]
pub(crate) fn build_cost_profile(
    kind: ProfileKind,
    link_times: Vec<(u32, f32)>,
) -> Result<CostProfile, CliError> {
    let mut costs = [1.0f32; 9];
    let mut excluded = AreaSet::default();
    let ground_over_swim = (RUN_SPEED_YD_S / SWIM_SPEED_YD_S).max(1.0) as f32;
    let steep_factor = STEEP_FACTOR as f32;
    for row in &AREAS {
        let slot = usize::from(row.area as u8);
        costs[slot] = match row.default_cost {
            DefaultCost::NotApplicable => 1.0,
            DefaultCost::Fixed(value) => value,
            DefaultCost::GroundOverSwim => ground_over_swim,
            DefaultCost::SteepFactor => steep_factor,
        };
        if row.default_excluded {
            excluded = excluded.with(row.area);
        }
    }
    if kind == ProfileKind::AvoidSteep {
        excluded = excluded.with(SurfaceArea::Steep);
    }
    CostProfile::new(costs, excluded, RUN_SPEED_YD_S as f32, link_times, 1.0)
        .map_err(|error| CliError::Navmesh(format!("cost profile failed: {error}")))
}

/// Converts a [`SurfaceArea`] to its `snake_case` JSON name.
///
/// # Arguments
///
/// * `area` - The surface area.
///
/// # Returns
///
/// The `snake_case` name (e.g. `"hazard"`, `"deep_water"`, `"ground"`).
#[must_use]
pub(crate) fn area_snake_name(area: SurfaceArea) -> &'static str {
    match area {
        SurfaceArea::Fatigue => "fatigue",
        SurfaceArea::DeepWater => "deep_water",
        SurfaceArea::ShallowWater => "shallow_water",
        SurfaceArea::Hazard => "hazard",
        SurfaceArea::Impassable => "impassable",
        SurfaceArea::Elevator => "elevator",
        SurfaceArea::Steep => "steep",
        SurfaceArea::Ground => "ground",
    }
}

/// Inputs to the pure [`build_probe_report`] function.
pub(crate) struct ProbeMetrics {
    /// Probe name.
    pub name: String,
    /// Map id.
    pub map_id: u32,
    /// Outcome status.
    pub status: ProbeStatus,
    /// `[tileIndex, triangle]` pairs of raw-collision wall hits.
    pub wall_hit_triangles: Vec<[usize; 2]>,
    /// Sample indices of cliff drops outside link spans.
    pub cliff_drops: Vec<usize>,
    /// Number of steep (> 50 deg) segments outside link spans.
    pub steep_segments: usize,
    /// Link ids used along the path.
    pub links_used: Vec<u32>,
    /// Link ids expected by the probe spec.
    pub expect_link_ids: Vec<u32>,
    /// Total 3D path length in yards.
    pub length_yd: f32,
    /// Unique ids of destructible WMO placements near the path.
    pub destructible: Vec<u32>,
    /// True for a door probe (passes on `Complete` alone); false for a path probe.
    pub is_door: bool,
}

/// Pure report builder for one path or door probe.
///
/// A path probe passes iff `status == Complete`, `wall_hits == 0`, `cliff_drops` is empty, `steep_segments == 0`,
/// and every expected link id was used. A door probe passes iff `status == Complete`.
///
/// # Arguments
///
/// * `metrics` - Measured probe metrics.
///
/// # Returns
///
/// The [`ProbeReport`] with `expect_link_ids_missing` and `pass` computed.
#[must_use]
pub(crate) fn build_probe_report(metrics: ProbeMetrics) -> ProbeReport {
    let wall_hits = metrics.wall_hit_triangles.len();
    let expect_link_ids_missing: Vec<u32> = metrics
        .expect_link_ids
        .iter()
        .copied()
        .filter(|id| !metrics.links_used.contains(id))
        .collect();
    let pass = if metrics.is_door {
        metrics.status == ProbeStatus::Complete
    } else {
        metrics.status == ProbeStatus::Complete
            && wall_hits == 0
            && metrics.cliff_drops.is_empty()
            && metrics.steep_segments == 0
            && expect_link_ids_missing.is_empty()
    };
    ProbeReport {
        name: metrics.name,
        map_id: metrics.map_id,
        status: metrics.status,
        wall_hits,
        wall_hit_triangles: metrics.wall_hit_triangles,
        cliff_drops: metrics.cliff_drops,
        steep_segments: metrics.steep_segments,
        links_used: metrics.links_used,
        expect_link_ids_missing,
        length_yd: metrics.length_yd,
        destructible: metrics.destructible,
        pass,
    }
}

/// Pure report builder that aggregates probe, door, snap-point and overlay results into one [`CheckReport`].
///
/// Top-level `pass` is true iff every path probe, every door probe, every snap point, and the overlay (when sampled)
/// passed.
///
/// # Arguments
///
/// * `probes` - Path probe reports.
/// * `door_probes` - Door probe reports.
/// * `snap_points` - Snap-points report.
/// * `overlay` - Overlay sample report.
/// * `links_mismatched` - Mismatched links from the curated-to-index join.
///
/// # Returns
///
/// The aggregated [`CheckReport`].
#[must_use]
pub(crate) fn build_check_report(
    probes: Vec<ProbeReport>,
    door_probes: Vec<ProbeReport>,
    snap_points: SnapPointsReport,
    overlay: OverlayReport,
    links_mismatched: Vec<LinkMismatch>,
) -> CheckReport {
    let probes_pass = probes.iter().all(|probe| probe.pass);
    let doors_pass = door_probes.iter().all(|probe| probe.pass);
    let snaps_pass = snap_points.misses.is_empty();
    let overlay_pass = overlay.samples == 0
        || overlay.equal.saturating_mul(1_000)
            >= overlay.samples.saturating_mul(OVERLAY_PASS_PER_MILLE);
    let pass = probes_pass && doors_pass && snaps_pass && overlay_pass;
    CheckReport {
        probes,
        door_probes,
        snap_points,
        overlay,
        links_mismatched,
        pass,
    }
}

/// Serializes a [`CheckReport`] to pretty JSON bytes.
///
/// # Arguments
///
/// * `report` - The report.
///
/// # Returns
///
/// UTF-8 JSON bytes ending with a newline.
#[must_use]
pub(crate) fn report_to_json_bytes(report: &CheckReport) -> Vec<u8> {
    let mut root = Map::new();
    root.insert(
        "probes".to_owned(),
        Value::Array(report.probes.iter().map(probe_to_json).collect()),
    );
    root.insert(
        "doorProbes".to_owned(),
        Value::Array(report.door_probes.iter().map(probe_to_json).collect()),
    );
    root.insert(
        "snapPoints".to_owned(),
        snap_points_to_json(&report.snap_points),
    );
    root.insert("overlay".to_owned(), overlay_to_json(&report.overlay));

    let mut links_obj = Map::new();
    links_obj.insert(
        "mismatched".to_owned(),
        Value::Array(
            report
                .links_mismatched
                .iter()
                .map(|m| {
                    let mut entry = Map::new();
                    entry.insert("mapId".to_owned(), Value::from(m.map_id));
                    entry.insert("linkId".to_owned(), Value::from(m.link_id));
                    entry.insert("reason".to_owned(), Value::from(m.reason));
                    Value::Object(entry)
                })
                .collect(),
        ),
    );
    root.insert("links".to_owned(), Value::Object(links_obj));
    root.insert("pass".to_owned(), Value::from(report.pass));

    let mut bytes =
        serde_json::to_vec_pretty(&Value::Object(root)).expect("report JSON serialization");
    bytes.push(b'\n');
    bytes
}

/// Converts one [`ProbeReport`] to a JSON value.
///
/// # Arguments
///
/// * `probe` - The probe report.
///
/// # Returns
///
/// The JSON object.
fn probe_to_json(probe: &ProbeReport) -> Value {
    let mut obj = Map::new();
    obj.insert("name".to_owned(), Value::from(probe.name.as_str()));
    obj.insert("mapId".to_owned(), Value::from(probe.map_id));
    obj.insert("status".to_owned(), Value::from(probe.status.as_str()));
    obj.insert("wallHits".to_owned(), Value::from(probe.wall_hits));
    obj.insert(
        "wallHitTriangles".to_owned(),
        Value::Array(
            probe
                .wall_hit_triangles
                .iter()
                .map(|pair| Value::Array(vec![Value::from(pair[0]), Value::from(pair[1])]))
                .collect(),
        ),
    );
    obj.insert(
        "cliffDrops".to_owned(),
        Value::Array(probe.cliff_drops.iter().map(|&i| Value::from(i)).collect()),
    );
    obj.insert(
        "steepSegments".to_owned(),
        Value::from(probe.steep_segments),
    );
    obj.insert(
        "linksUsed".to_owned(),
        Value::Array(probe.links_used.iter().map(|&id| Value::from(id)).collect()),
    );
    obj.insert(
        "expectLinkIdsMissing".to_owned(),
        Value::Array(
            probe
                .expect_link_ids_missing
                .iter()
                .map(|&id| Value::from(id))
                .collect(),
        ),
    );
    obj.insert("lengthYd".to_owned(), Value::from(probe.length_yd));
    obj.insert(
        "destructible".to_owned(),
        Value::Array(
            probe
                .destructible
                .iter()
                .map(|&uid| Value::from(uid))
                .collect(),
        ),
    );
    obj.insert("pass".to_owned(), Value::from(probe.pass));
    Value::Object(obj)
}

/// Converts [`SnapPointsReport`] to a JSON value.
///
/// # Arguments
///
/// * `snap` - The snap-points report.
///
/// # Returns
///
/// The JSON object.
fn snap_points_to_json(snap: &SnapPointsReport) -> Value {
    let mut obj = Map::new();
    obj.insert("total".to_owned(), Value::from(snap.total));
    obj.insert("inAdt".to_owned(), Value::from(snap.in_adt));
    obj.insert("snapped".to_owned(), Value::from(snap.snapped));
    obj.insert(
        "misses".to_owned(),
        Value::Array(
            snap.misses
                .iter()
                .map(|name| Value::from(name.as_str()))
                .collect(),
        ),
    );
    obj.insert(
        "points".to_owned(),
        Value::Array(
            snap.points
                .iter()
                .map(|pt| {
                    let mut entry = Map::new();
                    entry.insert("name".to_owned(), Value::from(pt.name.as_str()));
                    entry.insert("mapId".to_owned(), Value::from(pt.map_id));
                    entry.insert("inAdt".to_owned(), Value::from(pt.in_adt));
                    entry.insert("snapped".to_owned(), Value::from(pt.snapped));
                    entry.insert("area".to_owned(), pt.area.map_or(Value::Null, Value::from));
                    entry.insert(
                        "movedYd".to_owned(),
                        pt.moved_yd.map_or(Value::Null, Value::from),
                    );
                    Value::Object(entry)
                })
                .collect(),
        ),
    );
    Value::Object(obj)
}

/// Converts [`OverlayReport`] to a JSON value.
///
/// # Arguments
///
/// * `overlay` - The overlay report.
///
/// # Returns
///
/// The JSON object.
fn overlay_to_json(overlay: &OverlayReport) -> Value {
    let mut obj = Map::new();
    obj.insert("samples".to_owned(), Value::from(overlay.samples));
    obj.insert("equal".to_owned(), Value::from(overlay.equal));
    obj.insert("ratio".to_owned(), Value::from(overlay.ratio));
    obj.insert(
        "mismatches".to_owned(),
        Value::Array(
            overlay
                .mismatches
                .iter()
                .map(|m| {
                    let mut entry = Map::new();
                    entry.insert("mapId".to_owned(), Value::from(m.map_id));
                    entry.insert("adt".to_owned(), Value::from(m.adt.as_str()));
                    entry.insert(
                        "texel".to_owned(),
                        Value::Array(vec![Value::from(m.texel[0]), Value::from(m.texel[1])]),
                    );
                    entry.insert("overlayClass".to_owned(), Value::from(m.overlay_class));
                    entry.insert(
                        "navmeshClass".to_owned(),
                        m.navmesh_class.map_or(Value::Null, Value::from),
                    );
                    Value::Object(entry)
                })
                .collect(),
        ),
    );
    Value::Object(obj)
}

/// Loaded live navmesh state and caches for one map.
struct LoadedMap {
    /// Map id.
    map_id: u32,
    /// Nav directory `tiles_dir/nav/v1/{mapId}`.
    nav_dir: std::path::PathBuf,
    /// Walk directory `tiles_dir/walk/v1/{mapId}`.
    walk_dir: std::path::PathBuf,
    /// Parsed nav index.
    index: NavIndex,
    /// Settings resolved via `NavSettings::product_with_hash(index.settings_hash)`, falling back to `index.settings`.
    settings: NavSettings,
    /// Live query world.
    world: NavWorld,
    /// Default cost profile.
    default_profile: CostProfile,
    /// Avoid-steep cost profile.
    avoid_steep_profile: CostProfile,
    /// Baked ADT lookup by key.
    baked_by_adt: HashMap<AdtKey, BakedAdt>,
    /// All ADT keys present in `index.adts`.
    indexed_adts: BTreeSet<AdtKey>,
    /// Cached raw collision gathers by ADT.
    gathers: HashMap<AdtKey, TileCollision>,
    /// Cached unfiltered single-ADT probes by ADT.
    probes: HashMap<AdtKey, AdtProbe>,
}

impl LoadedMap {
    /// Loads `index.json` and the islands file for `map_id`, validates hashes, and builds the query world and cost
    /// profiles.
    ///
    /// # Arguments
    ///
    /// * `tiles_dir` - Root tiles directory.
    /// * `map_id` - Map id.
    /// * `elevators` - Curated elevators across all maps.
    ///
    /// # Returns
    ///
    /// The loaded map and any link join mismatches.
    ///
    /// # Errors
    ///
    /// Returns [`CliError::Navmesh`] or [`CliError::Io`] on unreadable/invalid index, missing/corrupt islands file,
    /// or world construction failure.
    fn load(
        tiles_dir: &Path,
        map_id: u32,
        elevators: &[Elevator],
    ) -> Result<(Self, Vec<LinkMismatch>), CliError> {
        let nav_dir = tiles_dir.join("nav").join("v1").join(map_id.to_string());
        let walk_dir = tiles_dir.join("walk").join("v1").join(map_id.to_string());
        let index_path = nav_dir.join("index.json");
        let index_bytes = fs::read(&index_path).map_err(|source| CliError::Io {
            path: index_path.display().to_string(),
            source,
        })?;
        let index = NavIndex::parse(&index_bytes).map_err(|problems| {
            CliError::Navmesh(format!(
                "invalid nav index for map {map_id}: {} problem(s)",
                problems.len()
            ))
        })?;
        if index.map_id != map_id {
            return Err(CliError::Navmesh(format!(
                "nav index mapId {} does not match folder map {map_id}",
                index.map_id
            )));
        }
        let islands_path = nav_dir.join(&index.islands.file);
        let islands_bytes = fs::read(&islands_path).map_err(|source| CliError::Io {
            path: islands_path.display().to_string(),
            source,
        })?;
        if sha256(&islands_bytes) != index.islands.sha256 {
            return Err(CliError::Navmesh(format!(
                "islands file hash mismatch for map {map_id}"
            )));
        }
        let spec = index.world_spec(&islands_bytes).map_err(|error| {
            CliError::Navmesh(format!(
                "failed to build world spec for map {map_id}: {error}"
            ))
        })?;
        let world = NavWorld::new(spec).map_err(|error| {
            CliError::Navmesh(format!(
                "failed to build NavWorld for map {map_id}: {error}"
            ))
        })?;
        let settings = NavSettings::product_with_hash(index.settings_hash).ok_or_else(|| {
            CliError::Navmesh(format!(
                "unknown settings hash {:016x} in nav index for map {map_id}",
                index.settings_hash
            ))
        })?;
        let (link_times, mismatched) = join_map_links(map_id, &index, elevators);
        let default_profile = build_cost_profile(ProfileKind::Default, link_times.clone())?;
        let avoid_steep_profile = build_cost_profile(ProfileKind::AvoidSteep, link_times)?;

        let mut baked_by_adt = HashMap::new();
        let mut indexed_adts = BTreeSet::new();
        for entry in &index.adts {
            let key = AdtKey {
                ax: entry.ax,
                ay: entry.ay,
            };
            indexed_adts.insert(key);
            if let AdtStatus::Baked(baked) = &entry.status {
                baked_by_adt.insert(key, baked.clone());
            }
        }
        Ok((
            Self {
                map_id,
                nav_dir,
                walk_dir,
                index,
                settings,
                world,
                default_profile,
                avoid_steep_profile,
                baked_by_adt,
                indexed_adts,
                gathers: HashMap::new(),
                probes: HashMap::new(),
            },
            mismatched,
        ))
    }

    /// Returns the [`CostProfile`] for `kind`.
    ///
    /// # Arguments
    ///
    /// * `kind` - Profile selector.
    ///
    /// # Returns
    ///
    /// A reference to the profile.
    fn profile(&self, kind: ProfileKind) -> &CostProfile {
        match kind {
            ProfileKind::Default => &self.default_profile,
            ProfileKind::AvoidSteep => &self.avoid_steep_profile,
        }
    }

    /// Reads and hash-checks the `WNAV` bytes of a baked ADT.
    ///
    /// # Arguments
    ///
    /// * `adt` - Baked ADT key.
    ///
    /// # Returns
    ///
    /// The verified `WNAV` bytes.
    ///
    /// # Errors
    ///
    /// Returns [`CliError::Io`] or [`CliError::Navmesh`] if the file is missing or its SHA-256 differs from the index.
    fn read_wnav_bytes(&self, adt: AdtKey) -> Result<Vec<u8>, CliError> {
        let baked = self.baked_by_adt.get(&adt).ok_or_else(|| {
            CliError::Navmesh(format!(
                "ADT {:02}_{:02} of map {} is not baked",
                adt.ax, adt.ay, self.map_id
            ))
        })?;
        let path = self.nav_dir.join(&baked.file);
        let bytes = fs::read(&path).map_err(|source| CliError::Io {
            path: path.display().to_string(),
            source,
        })?;
        if sha256(&bytes) != baked.sha256 {
            return Err(CliError::Navmesh(format!(
                "WNAV hash mismatch for map {} ADT {:02}_{:02}",
                self.map_id, adt.ax, adt.ay
            )));
        }
        Ok(bytes)
    }

    /// Loads every baked ADT in `adts` into the map's [`NavWorld`] if not already resident.
    ///
    /// # Arguments
    ///
    /// * `adts` - ADTs to make resident.
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] when reading, preparing or committing any `WNAV` file fails.
    fn ensure_loaded(&mut self, adts: &[AdtKey]) -> Result<(), CliError> {
        for &adt in adts {
            if self.world.is_resident(adt) || !self.baked_by_adt.contains_key(&adt) {
                continue;
            }
            let bytes = self.read_wnav_bytes(adt)?;
            let prepared = self.world.prepare(adt, bytes).map_err(|error| {
                CliError::Navmesh(format!(
                    "failed to prepare ADT {:02}_{:02} of map {}: {error}",
                    adt.ax, adt.ay, self.map_id
                ))
            })?;
            self.world.commit(prepared).map_err(|error| {
                CliError::Navmesh(format!(
                    "failed to commit ADT {:02}_{:02} of map {}: {error}",
                    adt.ax, adt.ay, self.map_id
                ))
            })?;
        }
        Ok(())
    }

    /// Gathers raw collision for `adt` transiently without inserting it into `self.gathers`.
    ///
    /// # Arguments
    ///
    /// * `adt` - ADT key.
    /// * `provider` - Collision provider.
    ///
    /// # Returns
    ///
    /// The gathered [`TileCollision`].
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] if gathering fails.
    fn gather_adt(
        &self,
        adt: AdtKey,
        provider: &mut dyn CollisionProvider,
    ) -> Result<TileCollision, CliError> {
        let coord = AdtCoord {
            x: adt.ax,
            y: adt.ay,
        };
        provider.gather(self.map_id, coord, &self.settings)
    }

    /// Reads and builds the unfiltered [`AdtProbe`] for a baked ADT transiently without caching it.
    ///
    /// # Arguments
    ///
    /// * `adt` - ADT key.
    ///
    /// # Returns
    ///
    /// `Ok(Some(AdtProbe))` when `adt` is baked, `Ok(None)` when `adt` is not baked.
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] if reading or parsing the `WNAV` file fails.
    fn probe_adt(&self, adt: AdtKey) -> Result<Option<AdtProbe>, CliError> {
        if !self.baked_by_adt.contains_key(&adt) {
            return Ok(None);
        }
        let bytes = self.read_wnav_bytes(adt)?;
        let probe =
            AdtProbe::from_wnav(self.map_id, adt, &bytes, &self.settings).map_err(|error| {
                CliError::Navmesh(format!(
                    "AdtProbe::from_wnav failed for map {} ADT {:02}_{:02}: {error}",
                    self.map_id, adt.ax, adt.ay
                ))
            })?;
        Ok(Some(probe))
    }

    /// Drops cached gathers, probes, and resident navmesh ADTs to bound process memory across phases.
    fn release_cached(&mut self) {
        self.gathers.clear();
        self.probes.clear();
        for adt in self.world.resident_adts() {
            let _ = self.world.unload(adt);
        }
    }

    /// Ensures the raw collision gather for `adt` is cached.
    ///
    /// # Arguments
    ///
    /// * `adt` - ADT key.
    /// * `provider` - Collision provider.
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] if gathering fails.
    fn ensure_gathered(
        &mut self,
        adt: AdtKey,
        provider: &mut dyn CollisionProvider,
    ) -> Result<(), CliError> {
        if self.gathers.contains_key(&adt) {
            return Ok(());
        }
        let tc = self.gather_adt(adt, provider)?;
        self.gathers.insert(adt, tc);
        Ok(())
    }

    /// Ensures the unfiltered [`AdtProbe`] for a baked ADT is cached.
    ///
    /// # Arguments
    ///
    /// * `adt` - ADT key.
    ///
    /// # Returns
    ///
    /// `Ok(Some(&AdtProbe))` when `adt` is baked, `Ok(None)` when `adt` is not baked.
    ///
    /// # Errors
    ///
    /// Returns [`CliError`] if reading or parsing the `WNAV` file fails.
    fn probe_of(&mut self, adt: AdtKey) -> Result<Option<&AdtProbe>, CliError> {
        if !self.probes.contains_key(&adt) {
            let Some(probe) = self.probe_adt(adt)? else {
                return Ok(None);
            };
            self.probes.insert(adt, probe);
        }
        Ok(self.probes.get(&adt))
    }
}

/// Computes the number of inner samples `NavQuery::sample_heights` inserts for a segment of horizontal `length`.
///
/// # Arguments
///
/// * `length` - Horizontal segment length in yards.
/// * `step` - Sample spacing in yards.
///
/// # Returns
///
/// The number of inner samples strictly between the two endpoints.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "matches navmesh::query::inner_sample_count"
)]
fn inner_sample_count(length: f32, step: f32) -> usize {
    let quotient = (length / step).ceil() - 1.0;
    if quotient > 0.0 { quotient as usize } else { 0 }
}

/// Computes the `(start_sample, end_sample)` spans covered by off-mesh links in `corners`.
///
/// # Arguments
///
/// * `corners` - Straight-path corners from `NavQuery::path`.
/// * `step` - Sampling step passed to `NavQuery::sample_heights`.
///
/// # Returns
///
/// One `(first, last)` span per link corner, matching the indices of `sample_heights`.
fn compute_link_spans(corners: &[PathCorner], step: f32) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut index = 0usize;
    for pair in corners.windows(2) {
        let length = (pair[1].point.x - pair[0].point.x).hypot(pair[1].point.y - pair[0].point.y);
        let end = index + inner_sample_count(length, step) + 1;
        if pair[0].link_id.is_some() {
            spans.push((index, end));
        }
        index = end;
    }
    spans
}

/// Counts sample-to-sample segments steeper than [`MAX_SEGMENT_SLOPE_DEG`] outside every link span.
///
/// # Arguments
///
/// * `samples` - Path sample coordinates `[x, y, z]`.
/// * `link_spans` - Sample index ranges covered by off-mesh links.
///
/// # Returns
///
/// The number of steep segments.
fn count_steep_segments(samples: &[[f32; 3]], link_spans: &[(usize, usize)]) -> usize {
    let max_tan = MAX_SEGMENT_SLOPE_DEG.to_radians().tan();
    let mut count = 0usize;
    for (idx, pair) in samples.windows(2).enumerate() {
        let on_link = link_spans.iter().any(|span| span.0 <= idx && idx < span.1);
        if on_link {
            continue;
        }
        let dx = f64::from(pair[1][0] - pair[0][0]);
        let dy = f64::from(pair[1][1] - pair[0][1]);
        let dz = f64::from(pair[1][2] - pair[0][2]).abs();
        let horiz = dx.hypot(dy);
        if dz > horiz * max_tan {
            count += 1;
        }
    }
    count
}

/// Finds WMO placements with `MODF` flag `0x1` that contribute a triangle whose XY bounds, expanded by 1 yd,
/// contain at least one path sample.
///
/// # Arguments
///
/// * `tcs` - Collision gathers of the crossed ADTs.
/// * `samples` - Path sample coordinates `[x, y, z]`.
///
/// # Returns
///
/// Sorted unique `unique_id` values of matching destructible WMO placements.
fn find_destructible_wmos(tcs: &[&TileCollision], samples: &[[f32; 3]]) -> Vec<u32> {
    if samples.is_empty() {
        return Vec::new();
    }
    let mut found = BTreeSet::new();
    for tc in tcs {
        let has_destructible = tc
            .placements
            .iter()
            .any(|row| row.kind == PlacementKind::Wmo && (row.flags & MODF_FLAG_DESTRUCTIBLE) != 0);
        if !has_destructible {
            continue;
        }
        for (tri, source) in tc.triangles.iter().zip(&tc.sources) {
            let placement_idx = match source {
                TriangleSource::Wmo { placement, .. }
                | TriangleSource::WmoDoodad { placement, .. } => *placement,
                TriangleSource::Terrain { .. } | TriangleSource::M2 { .. } => continue,
            };
            let Some(row) = usize::try_from(placement_idx)
                .ok()
                .and_then(|slot| tc.placements.get(slot))
            else {
                continue;
            };
            if row.kind != PlacementKind::Wmo || (row.flags & MODF_FLAG_DESTRUCTIBLE) == 0 {
                continue;
            }
            if found.contains(&row.unique_id) {
                continue;
            }
            let (Some(v0), Some(v1), Some(v2)) = (
                usize::try_from(tri[0])
                    .ok()
                    .and_then(|i| tc.vertices.get(i)),
                usize::try_from(tri[1])
                    .ok()
                    .and_then(|i| tc.vertices.get(i)),
                usize::try_from(tri[2])
                    .ok()
                    .and_then(|i| tc.vertices.get(i)),
            ) else {
                continue;
            };
            let min_x = v0[0].min(v1[0]).min(v2[0]) - DESTRUCTIBLE_EXPAND_YD;
            let max_x = v0[0].max(v1[0]).max(v2[0]) + DESTRUCTIBLE_EXPAND_YD;
            let min_y = v0[1].min(v1[1]).min(v2[1]) - DESTRUCTIBLE_EXPAND_YD;
            let max_y = v0[1].max(v1[1]).max(v2[1]) + DESTRUCTIBLE_EXPAND_YD;
            let hits_sample = samples.iter().any(|sample| {
                sample[0] >= min_x && sample[0] <= max_x && sample[1] >= min_y && sample[1] <= max_y
            });
            if hits_sample {
                found.insert(row.unique_id);
            }
        }
    }
    found.into_iter().collect()
}

/// Snaps one [`ProbePoint`] using `snap_xy` (40 yd), loading any missing ADTs first.
///
/// When `point.z` is `None`, returns the highest level from `levels(3.0)`. Otherwise returns the candidate nearest
/// in 3D to `(x, y, z)`.
///
/// # Arguments
///
/// * `map` - Loaded map state.
/// * `point` - Endpoint to snap.
/// * `profile_kind` - Cost profile to use.
///
/// # Returns
///
/// `Ok(Some(Snap))` when a candidate exists, `Ok(None)` otherwise.
///
/// # Errors
///
/// Returns [`CliError`] if loading ADTs or running `snap_xy` fails.
fn snap_endpoint(
    map: &mut LoadedMap,
    point: ProbePoint,
    profile_kind: ProfileKind,
) -> Result<Option<Snap>, CliError> {
    let snap_box = BakeBox {
        min_x: f64::from(point.x - SNAP_EXTENT_YD),
        min_y: f64::from(point.y - SNAP_EXTENT_YD),
        max_x: f64::from(point.x + SNAP_EXTENT_YD),
        max_y: f64::from(point.y + SNAP_EXTENT_YD),
    };
    let initial = map.world.adts_in_box(&snap_box);
    map.ensure_loaded(&initial)?;

    let column = {
        let mut query = map
            .world
            .query(QUERY_NODES_LARGE)
            .map_err(|error| CliError::Navmesh(format!("query init failed: {error}")))?;
        query
            .snap_xy(
                point.x,
                point.y,
                SNAP_EXTENT_YD,
                map.profile(profile_kind),
                None,
            )
            .map_err(|error| CliError::Navmesh(format!("snap_xy failed: {error}")))?
    };

    let column = if column.missing.is_empty() {
        column
    } else {
        map.ensure_loaded(&column.missing)?;
        let mut query = map
            .world
            .query(QUERY_NODES_LARGE)
            .map_err(|error| CliError::Navmesh(format!("query init failed: {error}")))?;
        query
            .snap_xy(
                point.x,
                point.y,
                SNAP_EXTENT_YD,
                map.profile(profile_kind),
                None,
            )
            .map_err(|error| CliError::Navmesh(format!("snap_xy failed: {error}")))?
    };

    if column.candidates.is_empty() {
        return Ok(None);
    }
    let chosen = match point.z {
        None => column.levels(NULL_Z_LEVEL_BAND_YD).into_iter().next(),
        Some(target_z) => column.candidates.into_iter().min_by(|a, b| {
            let dist_sq = |snap: &Snap| {
                let dx = snap.point.x - point.x;
                let dy = snap.point.y - point.y;
                let dz = snap.point.z - target_z;
                dx * dx + dy * dy + dz * dz
            };
            dist_sq(a).total_cmp(&dist_sq(b))
        }),
    };
    Ok(chosen)
}

/// Runs one path or door probe against `map` and `provider`.
///
/// # Arguments
///
/// * `map` - Loaded map state.
/// * `name` - Probe name.
/// * `from` - Start endpoint.
/// * `to` - Destination endpoint.
/// * `profile_kind` - Cost profile.
/// * `expect_link_ids` - Expected link ids (empty for door probes).
/// * `is_door` - True for a door probe.
/// * `provider` - Lazy raw collision provider.
///
/// # Returns
///
/// The measured [`ProbeReport`].
///
/// # Errors
///
/// Returns [`CliError`] on I/O, hash, query, or collision gather errors.
#[allow(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "shared runner for path and door probes"
)]
fn execute_path_probe(
    map: &mut LoadedMap,
    name: &str,
    from: ProbePoint,
    to: ProbePoint,
    profile_kind: ProfileKind,
    expect_link_ids: &[u32],
    is_door: bool,
    provider: &mut dyn CollisionProvider,
) -> Result<ProbeReport, CliError> {
    let margin_box = BakeBox {
        min_x: f64::from(from.x.min(to.x)) - TILE_YD,
        min_y: f64::from(from.y.min(to.y)) - TILE_YD,
        max_x: f64::from(from.x.max(to.x)) + TILE_YD,
        max_y: f64::from(from.y.max(to.y)) + TILE_YD,
    };
    let initial = map.world.adts_in_box(&margin_box);
    map.ensure_loaded(&initial)?;

    let map_id = map.map_id;
    let empty_report = |status: ProbeStatus| {
        build_probe_report(ProbeMetrics {
            name: name.to_owned(),
            map_id,
            status,
            wall_hit_triangles: Vec::new(),
            cliff_drops: Vec::new(),
            steep_segments: 0,
            links_used: Vec::new(),
            expect_link_ids: expect_link_ids.to_vec(),
            length_yd: 0.0,
            destructible: Vec::new(),
            is_door,
        })
    };

    let Some(from_snap) = snap_endpoint(map, from, profile_kind)? else {
        return Ok(empty_report(ProbeStatus::NoSnapFrom));
    };
    let Some(to_snap) = snap_endpoint(map, to, profile_kind)? else {
        return Ok(empty_report(ProbeStatus::NoSnapTo));
    };

    let mut completed = None;
    for round in 0..=MAX_NEED_ADTS_ROUNDS {
        let outcome = {
            let mut query = map
                .world
                .query(QUERY_NODES_LARGE)
                .map_err(|error| CliError::Navmesh(format!("query init failed: {error}")))?;
            query
                .path(&from_snap, &to_snap, map.profile(profile_kind), None)
                .map_err(|error| CliError::Navmesh(format!("path query failed: {error}")))?
        };
        match outcome {
            PathOutcome::Complete {
                corners,
                corridor,
                length_yd,
                ..
            } => {
                completed = Some((corners, corridor, length_yd));
                break;
            }
            PathOutcome::NeedAdts(missing) => {
                if round == MAX_NEED_ADTS_ROUNDS {
                    return Ok(empty_report(ProbeStatus::NeedAdtsExhausted));
                }
                map.ensure_loaded(&missing)?;
            }
            PathOutcome::Incomplete { out_of_nodes, .. } => {
                let status = if out_of_nodes {
                    ProbeStatus::OutOfNodes
                } else {
                    ProbeStatus::Incomplete
                };
                return Ok(empty_report(status));
            }
        }
    }

    let Some((corners, corridor, length_yd)) = completed else {
        return Ok(empty_report(ProbeStatus::NeedAdtsExhausted));
    };

    let height_samples = {
        let query = map
            .world
            .query(QUERY_NODES_LARGE)
            .map_err(|error| CliError::Navmesh(format!("query init failed: {error}")))?;
        query
            .sample_heights(&corridor, &corners, SAMPLE_STEP_YD)
            .map_err(|error| CliError::Navmesh(format!("sample_heights failed: {error}")))?
    };
    let sample_pts: Vec<[f32; 3]> = height_samples
        .iter()
        .map(|s| [s.point.x, s.point.y, s.point.z])
        .collect();
    let link_spans = compute_link_spans(&corners, SAMPLE_STEP_YD);

    let mut crossed = BTreeSet::new();
    for pt in &sample_pts {
        if let Ok(adt) = AdtKey::containing(f64::from(pt[0]), f64::from(pt[1])) {
            crossed.insert(adt);
        }
    }
    let crossed_list: Vec<AdtKey> = crossed.into_iter().collect();
    for &adt in &crossed_list {
        map.ensure_gathered(adt, provider)?;
    }
    let tcs: Vec<&TileCollision> = crossed_list
        .iter()
        .filter_map(|adt| map.gathers.get(adt))
        .collect();

    let hits = wall_hits(&tcs, &sample_pts, WALL_CLEARANCE_YD);
    let wall_hit_triangles: Vec<[usize; 2]> = hits
        .iter()
        .map(|hit| {
            [
                hit.tile,
                usize::try_from(hit.triangle).unwrap_or(usize::MAX),
            ]
        })
        .collect();
    let climb_yd = f32::from(map.settings.climb_cells) * map.settings.cell_height_yd;
    let drops = cliff_drops(&sample_pts, climb_yd, &link_spans);
    let steep_segments = count_steep_segments(&sample_pts, &link_spans);
    let destructible = find_destructible_wmos(&tcs, &sample_pts);
    map.gathers.clear();

    let mut links_used = Vec::new();
    for corner in &corners {
        if let Some(id) = corner.link_id {
            if !links_used.contains(&id) {
                links_used.push(id);
            }
        }
    }

    Ok(build_probe_report(ProbeMetrics {
        name: name.to_owned(),
        map_id: map.map_id,
        status: ProbeStatus::Complete,
        wall_hit_triangles,
        cliff_drops: drops,
        steep_segments,
        links_used,
        expect_link_ids: expect_link_ids.to_vec(),
        length_yd,
        destructible,
        is_door,
    }))
}

/// Evaluates one snap point against `map`.
///
/// # Arguments
///
/// * `map` - Loaded map state.
/// * `spec` - Snap point specification.
///
/// # Returns
///
/// The [`SnapPointResult`].
///
/// # Errors
///
/// Returns [`CliError`] if loading ADTs, querying `snap_xy`, or reading the unfiltered `AdtProbe` fails.
fn execute_snap_point(
    map: &mut LoadedMap,
    spec: &SnapPointSpec,
) -> Result<SnapPointResult, CliError> {
    let containing_adt = AdtKey::containing(f64::from(spec.x), f64::from(spec.y)).ok();
    let in_adt = containing_adt.is_some_and(|adt| map.indexed_adts.contains(&adt));

    let snap_box = BakeBox {
        min_x: f64::from(spec.x - SNAP_EXTENT_YD),
        min_y: f64::from(spec.y - SNAP_EXTENT_YD),
        max_x: f64::from(spec.x + SNAP_EXTENT_YD),
        max_y: f64::from(spec.y + SNAP_EXTENT_YD),
    };
    let initial = map.world.adts_in_box(&snap_box);
    map.ensure_loaded(&initial)?;

    let column = {
        let mut query = map
            .world
            .query(QUERY_NODES_LARGE)
            .map_err(|error| CliError::Navmesh(format!("query init failed: {error}")))?;
        query
            .snap_xy(spec.x, spec.y, SNAP_EXTENT_YD, &map.default_profile, None)
            .map_err(|error| CliError::Navmesh(format!("snap_xy failed: {error}")))?
    };
    let column = if column.missing.is_empty() {
        column
    } else {
        map.ensure_loaded(&column.missing)?;
        let mut query = map
            .world
            .query(QUERY_NODES_LARGE)
            .map_err(|error| CliError::Navmesh(format!("query init failed: {error}")))?;
        query
            .snap_xy(spec.x, spec.y, SNAP_EXTENT_YD, &map.default_profile, None)
            .map_err(|error| CliError::Navmesh(format!("snap_xy failed: {error}")))?
    };

    let snapped = !column.candidates.is_empty();
    let moved_yd = column.candidates.first().map(|c| c.moved_yd);

    // Unfiltered highest polygon at (x, y) so Hazard and other excluded areas are visible (LC23).
    let ref_z = map.index.z_max + UNFILTERED_TOP_MARGIN_YD;
    let below = (map.index.z_max - map.index.z_min).max(1.0) + 2.0 * UNFILTERED_TOP_MARGIN_YD;
    let area = match containing_adt {
        Some(adt) => map
            .probe_of(adt)?
            .and_then(|probe| {
                probe.surface_at(spec.x, spec.y, ref_z, below, UNFILTERED_TOP_MARGIN_YD)
            })
            .map(|hit| area_snake_name(hit.area)),
        None => None,
    };

    Ok(SnapPointResult {
        name: spec.name.clone(),
        map_id: spec.map_id,
        in_adt,
        snapped,
        area,
        moved_yd,
    })
}

/// Seeded `xorshift64` generator for overlay texel sampling.
struct OverlayRng(u64);

impl OverlayRng {
    /// Creates a generator seeded with `0x9E37_79B9_7F4A_7C15 ^ map_id`.
    ///
    /// # Arguments
    ///
    /// * `map_id` - Map id mixed into the seed.
    ///
    /// # Returns
    ///
    /// The generator.
    fn new(map_id: u32) -> Self {
        let seed = OVERLAY_SEED_BASE ^ u64::from(map_id);
        Self(if seed == 0 { OVERLAY_SEED_BASE } else { seed })
    }

    /// Advances the state and returns the next 64-bit value.
    ///
    /// # Returns
    ///
    /// The next pseudo-random `u64`.
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
}

/// Samples `overlay_sample` texels across every baked ADT of `maps` and compares `WWLK` raster classes against the
/// live `WNAV` via `AdtProbe::from_wnav` and `TexelGrid`.
///
/// # Arguments
///
/// * `maps` - Loaded maps in ascending map id order.
/// * `overlay_sample` - Total texel samples (`0` skips the check).
/// * `provider` - Lazy raw collision provider.
///
/// # Returns
///
/// The [`OverlayReport`].
///
/// # Errors
///
/// Returns [`CliError::Navmesh`] or [`CliError::Io`] when a walk index or `WWLK` file is unreadable, invalid, or
/// has a `wnav_sha8` header differing from the live `WNAV` file's SHA-256 prefix.
#[allow(
    clippy::too_many_lines,
    reason = "single sequential overlay sampling pass over baked ADTs"
)]
fn execute_overlay_sample(
    maps: &mut BTreeMap<u32, LoadedMap>,
    overlay_sample: u32,
    provider: &mut dyn CollisionProvider,
) -> Result<OverlayReport, CliError> {
    if overlay_sample == 0 {
        return Ok(OverlayReport {
            samples: 0,
            equal: 0,
            ratio: 1.0,
            mismatches: Vec::new(),
        });
    }

    for map in maps.values_mut() {
        map.release_cached();
    }

    let mut targets: Vec<(u32, AdtKey)> = Vec::new();
    for (&map_id, map) in maps.iter() {
        for entry in &map.index.adts {
            if matches!(entry.status, AdtStatus::Baked(_)) {
                targets.push((
                    map_id,
                    AdtKey {
                        ax: entry.ax,
                        ay: entry.ay,
                    },
                ));
            }
        }
    }
    if targets.is_empty() {
        return Ok(OverlayReport {
            samples: 0,
            equal: 0,
            ratio: 1.0,
            mismatches: Vec::new(),
        });
    }

    let total_targets = targets.len();
    let total_samples = usize::try_from(overlay_sample).unwrap_or(usize::MAX);
    let base_per_adt = total_samples / total_targets;
    let remainder = total_samples % total_targets;

    let mut walk_indexes: HashMap<u32, WalkIndex> = HashMap::new();
    let mut rngs: HashMap<u32, OverlayRng> = HashMap::new();
    let mut samples = 0u64;
    let mut equal = 0u64;
    let mut mismatches = Vec::new();

    for (idx, (map_id, adt)) in targets.into_iter().enumerate() {
        let count = base_per_adt + usize::from(idx < remainder);
        if count == 0 {
            continue;
        }
        let map = maps.get_mut(&map_id).expect("map loaded");
        if let std::collections::hash_map::Entry::Vacant(entry) = walk_indexes.entry(map_id) {
            let walk_index_path = map.walk_dir.join("index.json");
            let bytes = fs::read(&walk_index_path).map_err(|source| CliError::Io {
                path: walk_index_path.display().to_string(),
                source,
            })?;
            let parsed = WalkIndex::parse(&bytes).map_err(|problems| {
                CliError::Navmesh(format!(
                    "invalid walk index for map {map_id}: {} problem(s)",
                    problems.len()
                ))
            })?;
            entry.insert(parsed);
        }
        let walk_index = walk_indexes.get(&map_id).expect("walk index loaded");
        let cell_file = walk_index
            .cells
            .iter()
            .find(|cell| cell.ax == adt.ax && cell.ay == adt.ay)
            .and_then(|cell| cell.file.as_ref())
            .ok_or_else(|| {
                CliError::Navmesh(format!(
                    "walk index of map {map_id} has no WWLK file for baked ADT {:02}_{:02}",
                    adt.ax, adt.ay
                ))
            })?;
        let wwlk_path = map.walk_dir.join(&cell_file.name);
        let wwlk_bytes = fs::read(&wwlk_path).map_err(|source| CliError::Io {
            path: wwlk_path.display().to_string(),
            source,
        })?;
        let header = read_wwlk_header(&wwlk_bytes).map_err(|error| {
            CliError::Navmesh(format!(
                "invalid WWLK header for map {map_id} ADT {:02}_{:02}: {error}",
                adt.ax, adt.ay
            ))
        })?;
        let baked_sha = map
            .baked_by_adt
            .get(&adt)
            .expect("target ADT is baked")
            .sha256;
        if header.wnav_sha8 != baked_sha[..8] {
            return Err(CliError::Navmesh(format!(
                "WWLK wnav_sha8 mismatch for map {map_id} ADT {:02}_{:02}",
                adt.ax, adt.ay
            )));
        }
        let raster = decode_wwlk_raster(&wwlk_bytes).map_err(|error| {
            CliError::Navmesh(format!(
                "failed to decode WWLK raster for map {map_id} ADT {:02}_{:02}: {error}",
                adt.ax, adt.ay
            ))
        })?;

        let tc = map.gather_adt(adt, provider)?;
        let Some(probe) = map.probe_adt(adt)? else {
            return Err(CliError::Navmesh(format!(
                "ADT {:02}_{:02} of map {} is not baked",
                adt.ax, adt.ay, map_id
            )));
        };
        let grid = TexelGrid::new(&tc, adt, &map.settings).map_err(|error| {
            CliError::Navmesh(format!(
                "TexelGrid failed for map {map_id} ADT {:02}_{:02}: {error}",
                adt.ax, adt.ay
            ))
        })?;
        let climb = f32::from(map.settings.climb_cells) * map.settings.cell_height_yd;
        let rng = rngs
            .entry(map_id)
            .or_insert_with(|| OverlayRng::new(map_id));

        for _ in 0..count {
            let row = u16::try_from(rng.next_u64() % OVERLAY_SIDE).unwrap_or(0);
            let col = u16::try_from(rng.next_u64() % OVERLAY_SIDE).unwrap_or(0);
            let raster_idx =
                usize::from(row) * usize::try_from(OVERLAY_SIDE).unwrap_or(512) + usize::from(col);
            let decoded_class = raster[raster_idx];
            let ((x, y), reference) = grid.reference(row, col);
            let nav_area = reference
                .and_then(|ref_z| probe.surface_at(x, y, ref_z, 0.5, climb + 0.5))
                .map(|hit| hit.area as u8);
            let is_equal = match nav_area {
                Some(area_id) => decoded_class == area_id,
                None => matches!(decoded_class, 0 | 16 | 17 | 18),
            };
            samples += 1;
            if is_equal {
                equal += 1;
            } else {
                mismatches.push(OverlayMismatch {
                    map_id,
                    adt: format!("{:02}_{:02}", adt.ax, adt.ay),
                    texel: [row, col],
                    overlay_class: decoded_class,
                    navmesh_class: nav_area,
                });
            }
        }
    }

    #[allow(
        clippy::cast_precision_loss,
        reason = "sample counts are far below 2^53"
    )]
    let ratio = if samples == 0 {
        1.0
    } else {
        equal as f64 / samples as f64
    };
    Ok(OverlayReport {
        samples,
        equal,
        ratio,
        mismatches,
    })
}

/// Runs the full `navmesh-check` against `tiles_dir` using `provider` and returns the structured report.
///
/// # Arguments
///
/// * `tiles_dir` - Root tiles directory containing `nav/v1/` and `walk/v1/`.
/// * `probes_path` - Path to the local probes JSON file.
/// * `overlay_sample` - Number of overlay texels to sample (`0` skips).
/// * `elevators` - Curated elevators for link-time joins.
/// * `provider` - Collision provider (CASC in production, synthetic in tests).
///
/// # Returns
///
/// The complete [`CheckReport`].
///
/// # Errors
///
/// Returns [`CliError::Usage`] (exit 2) for an unreadable/invalid probes file or a map without a nav index;
/// [`CliError::Navmesh`] or [`CliError::Io`] (exit 1) for unreadable/corrupt nav or walk files or gather failures.
#[allow(
    clippy::too_many_lines,
    reason = "top-level orchestrator for probes, doors, snap points and overlay"
)]
pub(crate) fn run_check(
    tiles_dir: &Path,
    probes_path: &Path,
    overlay_sample: u32,
    elevators: &[Elevator],
    provider: &mut dyn CollisionProvider,
) -> Result<CheckReport, CliError> {
    let raw_probes = fs::read(probes_path).map_err(|error| {
        CliError::Usage(format!(
            "cannot read probes file {}: {error}",
            probes_path.display()
        ))
    })?;
    let spec = parse_probes(&raw_probes, tiles_dir)
        .map_err(|problems| CliError::Usage(problems.join("; ")))?;

    let started = Instant::now();
    tracing::info!(
        event = "navmesh.check.start",
        probes = u64::try_from(spec.probes.len()).unwrap_or(u64::MAX),
        door_probes = u64::try_from(spec.door_probes.len()).unwrap_or(u64::MAX),
        snap_points = u64::try_from(spec.snap_points.len()).unwrap_or(u64::MAX),
        overlay_sample = u64::from(overlay_sample)
    );

    let mut map_ids = BTreeSet::new();
    for p in &spec.probes {
        map_ids.insert(p.map_id);
    }
    for d in &spec.door_probes {
        map_ids.insert(d.map_id);
    }
    for s in &spec.snap_points {
        map_ids.insert(s.map_id);
    }

    let mut maps = BTreeMap::new();
    let mut links_mismatched = Vec::new();
    for map_id in map_ids {
        let (loaded, mismatched) = LoadedMap::load(tiles_dir, map_id, elevators)?;
        links_mismatched.extend(mismatched);
        maps.insert(map_id, loaded);
    }

    let mut probe_reports = Vec::with_capacity(spec.probes.len());
    for (probe_index, probe) in spec.probes.iter().enumerate() {
        let map = maps.get_mut(&probe.map_id).expect("map loaded");
        let result = execute_path_probe(
            map,
            &probe.name,
            probe.from,
            probe.to,
            probe.profile,
            &probe.expect_link_ids,
            false,
            provider,
        )?;
        tracing::info!(
            event = "navmesh.check.probe",
            probe_index = u64::try_from(probe_index).unwrap_or(u64::MAX),
            status = result.status.as_str(),
            wall_hits = u64::try_from(result.wall_hits).unwrap_or(u64::MAX),
            cliff_drops = u64::try_from(result.cliff_drops.len()).unwrap_or(u64::MAX)
        );
        probe_reports.push(result);
    }

    let mut door_reports = Vec::with_capacity(spec.door_probes.len());
    for door in &spec.door_probes {
        let map = maps.get_mut(&door.map_id).expect("map loaded");
        let result = execute_path_probe(
            map,
            &door.name,
            door.from,
            door.to,
            ProfileKind::Default,
            &[],
            true,
            provider,
        )?;
        door_reports.push(result);
    }

    let mut snap_results = Vec::with_capacity(spec.snap_points.len());
    let mut in_adt_count = 0usize;
    let mut snapped_count = 0usize;
    let mut misses = Vec::new();
    for pt in &spec.snap_points {
        let map = maps.get_mut(&pt.map_id).expect("map loaded");
        let res = execute_snap_point(map, pt)?;
        if res.in_adt {
            in_adt_count += 1;
        }
        if res.snapped {
            snapped_count += 1;
        } else {
            misses.push(res.name.clone());
        }
        snap_results.push(res);
    }
    let snap_report = SnapPointsReport {
        total: snap_results.len(),
        in_adt: in_adt_count,
        snapped: snapped_count,
        misses,
        points: snap_results,
    };

    for map in maps.values_mut() {
        map.release_cached();
    }

    let overlay_report = execute_overlay_sample(&mut maps, overlay_sample, provider)?;
    let report = build_check_report(
        probe_reports,
        door_reports,
        snap_report,
        overlay_report,
        links_mismatched,
    );

    tracing::info!(
        event = "navmesh.check.end",
        pass = report.pass,
        duration_ms = elapsed_ms(started)
    );
    Ok(report)
}

/// Reads optional curated elevators when `ROUTE_CURATED_FILE` is configured.
///
/// # Arguments
///
/// * `settings` - Environment settings.
///
/// # Returns
///
/// Curated elevators, or an empty vector when `ROUTE_CURATED_FILE` is not set.
///
/// # Errors
///
/// Returns [`CliError::Usage`] when `ROUTE_CURATED_FILE` is set but unreadable or invalid.
fn read_optional_curated(settings: &Settings) -> Result<Vec<Elevator>, CliError> {
    let Some(path) = settings.route_curated_file.as_deref() else {
        return Ok(Vec::new());
    };
    let bytes = fs::read(path).map_err(|error| {
        CliError::Usage(format!(
            "cannot read ROUTE_CURATED_FILE {}: {error}",
            path.display()
        ))
    })?;
    let parsed = curated::parse(&bytes).map_err(|errors| {
        CliError::Usage(format!(
            "ROUTE_CURATED_FILE has {} problem(s)",
            errors.errors.len().max(1)
        ))
    })?;
    Ok(parsed.elevators)
}

/// Runs the `navmesh-check` subcommand and prints one JSON report on stdout.
///
/// # Arguments
///
/// * `settings` - Environment settings (`WOW_ROOT`, `TILES_DIR`, `CACHE_DIR`, optional `ROUTE_CURATED_FILE`).
/// * `args` - Parsed CLI flags (`--probes`, `--overlay-sample`).
///
/// # Returns
///
/// `Ok(())` when the check ran (even if one or more probes failed; check `pass` in stdout JSON).
///
/// # Errors
///
/// Returns [`CliError::Usage`] (exit 2) for bad probes or missing map nav index, and [`CliError::Navmesh`] or
/// [`CliError::Io`] (exit 1) on run errors.
pub fn run(settings: &Settings, args: &NavmeshCheckArgs) -> Result<(), CliError> {
    let elevators = read_optional_curated(settings)?;
    let mut provider = CascCollisionProvider::new(settings);
    let report = run_check(
        &settings.tiles_dir,
        &args.probes,
        args.overlay_sample,
        &elevators,
        &mut provider,
    )?;
    let bytes = report_to_json_bytes(&report);
    let mut stdout = std::io::stdout().lock();
    stdout.write_all(&bytes).map_err(|source| CliError::Io {
        path: "stdout".to_owned(),
        source,
    })?;
    stdout.flush().map_err(|source| CliError::Io {
        path: "stdout".to_owned(),
        source,
    })?;
    Ok(())
}
