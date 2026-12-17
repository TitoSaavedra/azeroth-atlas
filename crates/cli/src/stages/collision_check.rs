//! The `collision-check` stage: gathers collision for one map and writes the checks R1 to R25, T1 and `mh2oDeep` of
//! part 01 section 10 as `collision-check.json`.
//!
//! Terms: a *tally* is one named counter of a check; a *mention* is one id (an ADT key `ax_ay`, a chunk id `ax_ay:chunk`,
//! a unique id, a `FileDataID` or a liquid id) listed under a check's `worst`; a check's `pass` is `true`, `false` or
//! `null` (report only). No coordinate is ever written to the report.
//!
//! The report is built by the pure [`CheckReport`] accumulator from [`TileObservations`]. The observers in this file
//! turn parsed data into observations; [`run`] is the only function that reads the install and writes files.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

use bakers::collision::liquid::{ADT_HAZARD_LIQUID_TYPES, LiquidTypeFacts};
use bakers::collision::{
    CollisionError, CollisionInputs, CollisionLimits, FloorSource, GatherSettings, LiquidSource,
    PlacementKind, PlacementReport, PlacementRow, SkipReason, SkippedModel, TileCollision,
    TileRequest, TriangleOrigin, build_placement_index, gather_tile,
};
use bakers::world::{LAYOUT, placement_of, validate_layout};
use rayon::prelude::*;
use serde_json::{Map, Value, json};
use wowread::WowReadError;
use wowread::adt_terrain::{
    AdtTerrain, MCNK_FLAG_HIGH_RES_HOLES, TerrainChunk, chunk_triangles, grid_offset, outer_vertex,
};
use wowread::db2_tables::{LIQUID_TYPE, decode_liquid_types};
use wowread::mh2o::AdtLiquids;
use wowread::wmo::ModfEntry;
use wowread::wmo_collision::{
    WMO_GROUP_FLAG_ANTIPORTAL, WMO_GROUP_FLAG_HAS_WATER, WMO_GROUP_FLAG_INTERIOR,
    WMO_GROUP_FLAG_UNREACHABLE, WmoGroupLiquid, WmoLiquidType, is_skipped_group,
    resolve_wmo_liquid_type,
};
use wowread::world_frame::{AdtCoord, CHUNK_YD, ModelRef, ModelTransform, UNIT_YD, world_to_file};

use crate::cli::CollisionCheckArgs;
use crate::collision_inputs::{
    CacheStats, CascCollisionInputs, CollisionCacheSettings, FileSource, TILE_COLLISION_PEAK_BYTES,
    liquid_type_facts, load_model_listfile, prefetch_models,
};
use crate::collision_probes::{probe_group_normals, probe_mclq_chunks, probe_root_doodad_count};
use crate::error::CliError;
use crate::fs_io::write_atomic;
use crate::install::open_install;
use crate::obj_export::obj_text;
use crate::settings::Settings;
use crate::stages::terrain::{load_listfile, resolve_wdt};

/// Every key of the report that holds a check, in report order.
pub const CHECK_KEYS: [&str; 27] = [
    "R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8", "R9", "R10", "R11", "R12", "R24", "R13", "R14",
    "R23", "R25", "R15", "R21", "R16", "R17", "R18", "R19", "R20", "R22", "T1", "mh2oDeep",
];

/// Most ids a check lists under `worst`, unless it is one of [`COMPLETE_LIST_KEYS`].
const WORST_CAP: usize = 10;

/// The checks whose `worst` lists every id, sorted: R4 (impassable chunks), R7, R8, R13, R15, R22 and R23 (placements
/// with a fallback floor).
const COMPLETE_LIST_KEYS: [&str; 7] = ["R4", "R7", "R8", "R13", "R15", "R22", "R23"];

/// Tolerance of R1 and of the shared-edge heights of R2, in yards.
const POSITION_TOLERANCE_YD: f64 = 0.01;

/// Slack of the group vertices around their `MOGI` bounds (R11), in yards.
const GROUP_BOUNDS_SLACK_YD: f64 = 0.05;

/// Slack of the `MLIQ` vertices around the group bounds (R13), in yards.
const LIQUID_BOUNDS_SLACK_YD: f64 = 1.0;

/// Slack of the doodad origins around the root bounds (R15), in yards.
const DOODAD_BOUNDS_SLACK_YD: f64 = 5.0;

/// Tolerance of the doodad quaternion norm (R15).
const QUATERNION_NORM_TOLERANCE: f64 = 1e-3;

/// Reach above a ground point within which a gathered surface counts (R5), in yards.
const GROUND_ABOVE_YD: f64 = 5.0;

/// Distance within which a ground point matches a surface (R5), in yards.
const GROUND_MATCH_YD: f64 = 3.0;

/// Distance within which an upright M2 base matches the terrain (R17), in yards.
const M2_BASE_MATCH_YD: f64 = 2.0;

/// Angle within which an M2 counts as upright (R17), in degrees.
const UPRIGHT_DEGREES: f64 = 1.0;

/// Tolerance of a face edge in the 2D triangle test of the surface lookups.
const SURFACE_EDGE_TOLERANCE: f64 = 1e-9;

/// Most tiles that get a second, warm gather for T1.
const WARM_TILES: usize = 40;

/// ADT rows per rayon band.
const BAND_ROWS: u8 = 3;

/// Largest warm p95 gather time that T1 passes, in milliseconds.
const T1_WARM_P95_MS: u64 = 250;

/// Largest index build time that T1 passes, in milliseconds.
const T1_INDEX_MS: u64 = 60_000;

/// Cells per side of the liquid grid of one ADT.
const LIQUID_GRID: usize = 128;

/// One counter update of a check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tally {
    /// The check key, one of [`CHECK_KEYS`].
    pub check: &'static str,
    /// Counter name inside the check.
    pub name: String,
    /// The amount.
    pub value: u64,
    /// True when the counter keeps the largest value seen instead of the sum.
    pub is_max: bool,
}

/// One id listed under a check's `worst`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention {
    /// The check key.
    pub check: &'static str,
    /// The id: an ADT key, chunk id, unique id, `FileDataID` or liquid id.
    pub id: String,
}

/// What one tile, one model or one placement contributes to the report besides its [`TileCollision`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TileObservations {
    /// Counter updates.
    pub tallies: Vec<Tally>,
    /// Ids for `worst`.
    pub mentions: Vec<Mention>,
    /// Wall time of the first (cold) gather of the tile, in milliseconds.
    pub cold_ms: Option<u64>,
    /// Wall time of the second (warm) gather of the tile, in milliseconds.
    pub warm_ms: Option<u64>,
}

impl TileObservations {
    /// Adds an amount to a counter.
    ///
    /// # Arguments
    ///
    /// * `check` - The check key.
    /// * `name` - The counter name.
    /// * `value` - The amount.
    pub fn sum(&mut self, check: &'static str, name: impl Into<String>, value: u64) {
        self.tallies.push(Tally {
            check,
            name: name.into(),
            value,
            is_max: false,
        });
    }

    /// Raises a counter to a value when the value is larger.
    ///
    /// # Arguments
    ///
    /// * `check` - The check key.
    /// * `name` - The counter name.
    /// * `value` - The candidate maximum.
    pub fn max(&mut self, check: &'static str, name: impl Into<String>, value: u64) {
        self.tallies.push(Tally {
            check,
            name: name.into(),
            value,
            is_max: true,
        });
    }

    /// Lists an id under a check's `worst`.
    ///
    /// # Arguments
    ///
    /// * `check` - The check key.
    /// * `id` - The id.
    pub fn mention(&mut self, check: &'static str, id: impl Into<String>) {
        self.mentions.push(Mention {
            check,
            id: id.into(),
        });
    }

    /// Appends another set of observations.
    ///
    /// # Arguments
    ///
    /// * `other` - The observations to append.
    pub fn merge(&mut self, other: Self) {
        self.tallies.extend(other.tallies);
        self.mentions.extend(other.mentions);
    }
}

/// Counters and `worst` ids of one check.
#[derive(Debug, Default)]
struct CheckData {
    counts: BTreeMap<String, u64>,
    worst: Vec<String>,
    /// True when `worst` lists every id, sorted, instead of the first [`WORST_CAP`].
    is_complete_list: bool,
}

impl CheckData {
    /// Applies one tally.
    fn apply(&mut self, tally: &Tally) {
        let slot = self.counts.entry(tally.name.clone()).or_insert(0);
        if tally.is_max {
            *slot = (*slot).max(tally.value);
        } else {
            *slot = slot.saturating_add(tally.value);
        }
    }

    /// Lists an id: a complete list keeps every id (sorted and deduplicated by [`Self::finalize`]), any other keeps
    /// each new id up to [`WORST_CAP`].
    fn mention(&mut self, id: &str) {
        if self.is_complete_list {
            self.worst.push(id.to_owned());
            return;
        }
        let is_new = !self.worst.iter().any(|known| known == id);
        if is_new && self.worst.len() < WORST_CAP {
            self.worst.push(id.to_owned());
        }
    }

    /// Sorts and deduplicates a complete list, so two runs that visit tiles in another order agree.
    fn finalize(&mut self) {
        if self.is_complete_list {
            self.worst.sort();
            self.worst.dedup();
        }
    }

    /// Reads a counter, zero when absent.
    fn get(&self, name: &str) -> u64 {
        self.counts.get(name).copied().unwrap_or(0)
    }
}

/// Gives the report id of an ADT.
///
/// # Arguments
///
/// * `tile` - The ADT.
///
/// # Returns
///
/// `ax_ay`.
#[must_use]
pub fn tile_id(tile: AdtCoord) -> String {
    format!("{}_{}", tile.x, tile.y)
}

/// Tells whether `part / whole` is at least `permille / 1000`; true when `whole` is zero.
fn ratio_at_least(part: u64, whole: u64, permille: u64) -> bool {
    part.saturating_mul(1000) >= whole.saturating_mul(permille)
}

/// The 95th percentile of a list of times.
fn percentile_95(samples: &[u64]) -> u64 {
    if samples.is_empty() {
        return 0;
    }
    let mut sorted = samples.to_vec();
    sorted.sort_unstable();
    let rank = (sorted.len() * 95).div_ceil(100);
    sorted[rank.saturating_sub(1).min(sorted.len() - 1)]
}

/// Accumulates the observations of a run into the report of part 01 section 10.
#[derive(Debug)]
pub struct CheckReport {
    map_id: u32,
    checks: BTreeMap<&'static str, CheckData>,
    tiles: u64,
    gather_errors: BTreeMap<&'static str, (u64, Vec<String>)>,
    cold_ms: Vec<u64>,
    warm_ms: Vec<u64>,
    cache: CacheStats,
    index_added: bool,
}

impl CheckReport {
    /// Creates an empty report.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map the report is about.
    ///
    /// # Returns
    ///
    /// The accumulator.
    #[must_use]
    pub fn new(map_id: u32) -> Self {
        Self {
            map_id,
            checks: BTreeMap::new(),
            tiles: 0,
            gather_errors: BTreeMap::new(),
            cold_ms: Vec::new(),
            warm_ms: Vec::new(),
            cache: CacheStats::default(),
            index_added: false,
        }
    }

    /// Gives the data of a check, created on first use; the checks of [`COMPLETE_LIST_KEYS`] list every id.
    fn check(&mut self, key: &'static str) -> &mut CheckData {
        self.checks.entry(key).or_insert_with(|| CheckData {
            is_complete_list: COMPLETE_LIST_KEYS.contains(&key),
            ..CheckData::default()
        })
    }

    /// Adds observations that carry no tile, for example those of a model.
    ///
    /// # Arguments
    ///
    /// * `observations` - The observations.
    pub fn add_observations(&mut self, observations: &TileObservations) {
        for tally in &observations.tallies {
            self.check(tally.check).apply(tally);
        }
        for mention in &observations.mentions {
            self.check(mention.check).mention(&mention.id);
        }
        if let Some(cold) = observations.cold_ms {
            self.cold_ms.push(cold);
        }
        if let Some(warm) = observations.warm_ms {
            self.warm_ms.push(warm);
        }
    }

    /// Adds one gathered tile and its observations.
    ///
    /// # Arguments
    ///
    /// * `collision` - The gathered tile.
    /// * `observations` - What the observers found about the tile.
    pub fn add_tile(&mut self, collision: &TileCollision, observations: &TileObservations) {
        self.tiles += 1;
        self.add_observations(observations);
        let id = tile_id(collision.tile);
        self.add_origin_counts(collision);
        self.add_liquid_floors(collision);
        let stats = &collision.stats;
        let skipped_total: u64 = stats.skipped_models.iter().map(skipped_count).sum();
        let mut counts = TileObservations::default();
        counts.sum("R22", "gather_skipped", skipped_total);
        counts.sum("R22", "tiles_touched", u64::from(skipped_total > 0));
        counts.sum("R9", "kept_triangles", u64::from(stats.wmo_faces));
        counts.sum("R25", "modf_zero_scale", u64::from(stats.modf_zero_scale));
        counts.sum(
            "R25",
            "doodad_sets_clipped",
            u64::from(stats.doodad_sets_clipped),
        );
        counts.sum(
            "R25",
            "doodad_transform_fallbacks",
            u64::from(stats.doodad_transform_fallbacks),
        );
        counts.sum(
            "R25",
            "wmo_liquid_non_finite_heights",
            u64::from(stats.wmo_liquid_non_finite_heights),
        );
        counts.max("T1", "heap_bytes_max", collision.heap_bytes() as u64);
        counts.max(
            "T1",
            "max_triangles_per_adt",
            collision.triangles.len() as u64,
        );
        self.add_observations(&counts);
        for skipped in &stats.skipped_models {
            if let ModelRef::FileDataId(file_id) = skipped.model {
                self.check("R22").mention(&file_id.to_string());
            }
            self.check("R22")
                .apply(&skip_tally(skipped, "gather_skipped_by_reason"));
        }
        let has_core_count = stats.modf_zero_scale
            + stats.doodad_sets_clipped
            + stats.doodad_transform_fallbacks
            + stats.wmo_liquid_non_finite_heights
            > 0;
        if has_core_count {
            self.check("R25").mention(&id);
        }
    }

    /// Counts the triangles of a tile by origin and its placements (R21).
    fn add_origin_counts(&mut self, collision: &TileCollision) {
        let mut by_origin: BTreeMap<&'static str, u64> = BTreeMap::new();
        for source in &collision.sources {
            let name = match source.origin() {
                TriangleOrigin::Terrain => "triangles_terrain",
                TriangleOrigin::TerrainImpassable => "triangles_terrain_impassable",
                TriangleOrigin::Wmo => "triangles_wmo",
                TriangleOrigin::WmoDoodad => "triangles_wmo_doodad",
                TriangleOrigin::M2 => "triangles_m2",
            };
            *by_origin.entry(name).or_insert(0) += 1;
        }
        let data = self.check("R21");
        for name in [
            "triangles_terrain",
            "triangles_terrain_impassable",
            "triangles_wmo",
            "triangles_wmo_doodad",
            "triangles_m2",
        ] {
            let value = by_origin.get(name).copied().unwrap_or(0);
            data.apply(&Tally {
                check: "R21",
                name: name.to_owned(),
                value,
                is_max: false,
            });
        }
        let stats = &collision.stats;
        let rows = [
            ("tiles", 1),
            ("placements", collision.placements.len() as u64),
            ("doodads", u64::from(stats.doodads)),
            ("skipped_models", stats.skipped_models.len() as u64),
        ];
        for (name, value) in rows {
            data.apply(&Tally {
                check: "R21",
                name: name.to_owned(),
                value,
                is_max: false,
            });
        }
    }

    /// Counts the liquid floors of a tile (R23).
    fn add_liquid_floors(&mut self, collision: &TileCollision) {
        let stats = &collision.stats;
        let above = collision
            .liquids
            .iter()
            .flat_map(|cell| cell.floor_z.iter().zip(&cell.surface_z))
            .filter(|(floor, surface)| floor > surface)
            .count() as u64;
        let rows = [
            ("liquid_cells", u64::from(stats.liquid_cells)),
            ("hazard_cells", u64::from(stats.hazard_cells)),
            (
                "floor_group_faces",
                u64::from(stats.liquid_floor_group_faces),
            ),
            (
                "floor_placement_faces",
                u64::from(stats.liquid_floor_placement_faces),
            ),
            ("floor_terrain", u64::from(stats.liquid_floor_terrain)),
            ("floor_fallbacks", u64::from(stats.liquid_floor_fallbacks)),
            (
                "fallback_face_above_surface",
                u64::from(stats.liquid_fallback_face_above_surface),
            ),
            ("fallback_no_face", u64::from(stats.liquid_fallback_no_face)),
            ("cells_over_holes", u64::from(stats.liquid_cells_over_holes)),
            ("corners_floor_above_surface", above),
        ];
        let data = self.check("R23");
        for (name, value) in rows {
            data.apply(&Tally {
                check: "R23",
                name: name.to_owned(),
                value,
                is_max: false,
            });
        }
        for cell in &collision.liquids {
            let has_fallback = cell.floor_source.contains(&FloorSource::Fallback);
            let LiquidSource::Wmo { placement, .. } = cell.source else {
                continue;
            };
            let row = usize::try_from(placement)
                .ok()
                .and_then(|slot| collision.placements.get(slot));
            if let (true, Some(row)) = (has_fallback, row) {
                data.mention(&row.unique_id.to_string());
            }
        }
    }

    /// Adds the placement index of the map.
    ///
    /// # Arguments
    ///
    /// * `report` - The index report.
    /// * `index_ms` - The time the index took, in milliseconds.
    pub fn add_index(&mut self, report: &PlacementReport, index_ms: u64) {
        self.index_added = true;
        let mut obs = TileObservations::default();
        obs.sum("R8", "placements", u64::from(report.placements));
        obs.sum("R8", "duplicates", u64::from(report.duplicates));
        obs.sum("R8", "conflicts", report.conflicts.len() as u64);
        obs.sum("R8", "listing_misses", u64::from(report.listing_misses));
        for unique_id in &report.conflicts {
            obs.mention("R8", unique_id.to_string());
        }
        for miss in &report.listing_miss_records {
            let kind = match miss.kind {
                PlacementKind::M2 => "m2",
                PlacementKind::Wmo => "wmo",
            };
            obs.mention(
                "R8",
                format!(
                    "{kind}:{}:{}:{}",
                    miss.unique_id,
                    miss.file_id,
                    tile_id(miss.cell)
                ),
            );
        }
        obs.sum("R15", "modf_flag_0x80", u64::from(report.modf_flag_0x80));
        obs.sum(
            "R15",
            "doodad_set_out_of_range",
            u64::from(report.doodad_set_out_of_range),
        );
        obs.sum(
            "R16",
            "m2_without_collision",
            u64::from(report.m2_without_collision),
        );
        let skipped_total: u64 = report.skipped_models.iter().map(skipped_count).sum();
        obs.sum("R22", "index_skipped", skipped_total);
        obs.max("T1", "index_ms", index_ms);
        self.add_observations(&obs);
        for skipped in &report.skipped_models {
            if let ModelRef::FileDataId(file_id) = skipped.model {
                self.check("R22").mention(&file_id.to_string());
            }
        }
    }

    /// Counts a tile whose gather failed.
    ///
    /// # Arguments
    ///
    /// * `tile` - The requested tile.
    /// * `error` - The gather error.
    pub fn add_gather_error(&mut self, tile: AdtCoord, error: &CollisionError) {
        let kind = match error {
            CollisionError::Adt { .. } => "adt",
            CollisionError::MissingAdt { .. } => "missingAdt",
            CollisionError::LimitExceeded { .. } => "limitExceeded",
            CollisionError::UnknownLiquidType { .. } => "unknownLiquidType",
            CollisionError::Read { .. } | CollisionError::InvalidRequest(_) => "other",
        };
        let id = tile_id(tile);
        let entry = self.gather_errors.entry(kind).or_default();
        entry.0 += 1;
        if entry.1.len() < WORST_CAP {
            entry.1.push(id.clone());
        }
        let mut obs = TileObservations::default();
        match error {
            CollisionError::LimitExceeded { what, .. } => {
                obs.sum("T1", "limit_exceeded_tiles", 1);
                let is_triangle_cap = what.contains("triangle");
                obs.sum("T1", "adts_above_cap", u64::from(is_triangle_cap));
                obs.mention("T1", id);
            }
            CollisionError::UnknownLiquidType { id: liquid, .. } => {
                obs.sum("R19", "ids_without_row", 1);
                obs.mention("R19", liquid.to_string());
            }
            _ => {}
        }
        self.add_observations(&obs);
    }

    /// Records the cache counters of the run.
    ///
    /// # Arguments
    ///
    /// * `stats` - The counters.
    pub fn set_cache(&mut self, stats: CacheStats) {
        self.cache = stats;
    }

    /// Builds the report.
    ///
    /// # Returns
    ///
    /// The JSON object: `mapId`, `tiles`, `gatherErrors`, `cache` and one object per key of [`CHECK_KEYS`], each with
    /// `counts`, `pass` and `worst`.
    #[must_use]
    pub fn finish(mut self) -> Value {
        self.finish_timings();
        let mut report = Map::new();
        report.insert("mapId".to_owned(), json!(self.map_id));
        report.insert("tiles".to_owned(), json!(self.tiles));
        let mut errors = Map::new();
        for (kind, (count, worst)) in &self.gather_errors {
            errors.insert(
                (*kind).to_owned(),
                json!({ "count": count, "worst": worst }),
            );
        }
        report.insert("gatherErrors".to_owned(), Value::Object(errors));
        report.insert("cache".to_owned(), cache_json(&self.cache));
        self.check("R20").apply(&Tally {
            check: "R20",
            name: "built".to_owned(),
            value: 1,
            is_max: true,
        });
        for key in CHECK_KEYS {
            let mut data = self.checks.remove(key).unwrap_or_default();
            data.finalize();
            if key == "R23" && !data.counts.is_empty() {
                data.counts.insert(
                    "placements_with_fallback".to_owned(),
                    data.worst.len() as u64,
                );
            }
            let pass = verdict(key, &data, self.index_added);
            let counts: Map<String, Value> = data
                .counts
                .iter()
                .map(|(name, value)| (name.clone(), json!(value)))
                .collect();
            report.insert(
                key.to_owned(),
                json!({ "counts": counts, "pass": pass, "worst": data.worst }),
            );
        }
        Value::Object(report)
    }

    /// Writes the gather times of T1 into its counters.
    fn finish_timings(&mut self) {
        let warm = if self.warm_ms.is_empty() {
            self.cold_ms.clone()
        } else {
            self.warm_ms.clone()
        };
        let cold_p95 = percentile_95(&self.cold_ms);
        let warm_p95 = percentile_95(&warm);
        let samples = (self.cold_ms.len() as u64, self.warm_ms.len() as u64);
        let mut obs = TileObservations::default();
        obs.max("T1", "cold_p95_ms", cold_p95);
        obs.max("T1", "warm_p95_ms", warm_p95);
        obs.max("T1", "cold_samples", samples.0);
        obs.max("T1", "warm_samples", samples.1);
        if samples.0 > 0 || self.index_added {
            self.add_observations(&obs);
        }
    }
}

/// The count of placements a skipped model stands for.
fn skipped_count(skipped: &SkippedModel) -> u64 {
    skipped.unique_ids.len().max(1) as u64
}

/// Names a skipped model's reason as a counter of R22.
fn skip_tally(skipped: &SkippedModel, prefix: &str) -> Tally {
    let reason = match skipped.reason {
        SkipReason::Missing => "missing",
        SkipReason::Encrypted => "encrypted",
        SkipReason::Unreadable(_) => "unreadable",
    };
    let by_path = matches!(skipped.model, ModelRef::Path(_));
    let kind = if by_path { "path" } else { "id" };
    Tally {
        check: "R22",
        name: format!("{prefix}_{reason}_{kind}"),
        value: 1,
        is_max: false,
    }
}

/// The cache counters as JSON.
fn cache_json(cache: &CacheStats) -> Value {
    json!({
        "adtHits": cache.adt_hits,
        "adtMisses": cache.adt_misses,
        "modelHits": cache.model_hits,
        "modelMisses": cache.model_misses,
        "modelEvictions": cache.model_evictions,
        "modelResidentBytes": cache.model_resident_bytes,
    })
}

/// Decides the `pass` of one check from its counters.
///
/// # Arguments
///
/// * `key` - The check key.
/// * `data` - The counters of the check.
/// * `index_added` - True when the placement index was added to the report.
///
/// # Returns
///
/// `Some(pass)`, or `None` for a report-only check or a check with no data.
fn verdict(key: &str, data: &CheckData, index_added: bool) -> Option<bool> {
    let c = |name: &str| data.get(name);
    let has_data = !data.counts.is_empty();
    match key {
        "R20" => Some(true),
        "T1" => has_data.then(|| {
            c("warm_p95_ms") <= T1_WARM_P95_MS
                && c("heap_bytes_max") <= TILE_COLLISION_PEAK_BYTES as u64
                && c("index_ms") <= T1_INDEX_MS
                && c("adts_above_cap") == 0
                && c("limit_exceeded_tiles") == 0
        }),
        "R8" => index_added.then(|| c("conflicts") == 0),
        _ if !has_data => None,
        "R1" => (c("chunks") > 0).then(|| c("within") == c("chunks")),
        "R2" => Some(
            ratio_at_least(c("edge_equal"), c("edge_pairs"), 999)
                && c("fan_up") == c("fan_triangles")
                && c("neighbour_errors") == 0,
        ),
        "R3" => Some(c("holes_low_with_flag") == 0),
        "R5" => (c("points") > 0).then(|| ratio_at_least(c("within_3yd"), c("points"), 900)),
        "R6" => Some(c("modf_scale_violations") == 0 && c("mddf_zero_scale") == 0),
        "R7" => Some(ratio_at_least(c("faces_within_1yd"), c("faces"), 990)),
        "R10" => Some(ratio_at_least(c("agreeing"), c("faces"), 990)),
        "R11" => Some(ratio_at_least(c("inside_slot_bounds"), c("vertices"), 999)),
        "R13" => Some(
            c("off_diagonal") == 0
                && c("unresolved") == 0
                && ratio_at_least(c("mliq_inside_bbox"), c("mliq_vertices"), 990),
        ),
        "R14" => Some(c("gl15_multi_nibble") == 0),
        "R23" => Some(c("floor_fallbacks") == 0),
        "R15" => Some(
            ratio_at_least(c("quat_norm_ok"), c("quats"), 999)
                && ratio_at_least(c("origins_inside"), c("origins"), 990)
                && c("modf_flag_0x80") == 0,
        ),
        "R16" => Some(c("parse_error") == 0),
        "R17" => (c("m2_with_terrain") > 0)
            .then(|| ratio_at_least(c("within_2yd"), c("m2_with_terrain"), 900)),
        "R18" => Some(
            materials_with_several_formats(data) == 0
                && c("inference_failures") == 0
                && c("object_id_non_full_rect") == 0
                && c("no_vertex_data_min_ne_max") == 0,
        ),
        "R19" => Some(c("ids_without_row") == 0),
        "R22" => Some(c("gather_skipped") == 0),
        _ => None,
    }
}

/// Counts the `MaterialID`s of R18 that were seen with more than one vertex format.
fn materials_with_several_formats(data: &CheckData) -> usize {
    let mut formats: BTreeMap<&str, usize> = BTreeMap::new();
    for name in data.counts.keys() {
        let material = name
            .strip_prefix("format_m")
            .and_then(|rest| rest.split_once('_'))
            .map(|(material, _)| material);
        if let Some(material) = material {
            *formats.entry(material).or_insert(0) += 1;
        }
    }
    formats.values().filter(|count| **count > 1).count()
}

/// Parses the `--tiles` list.
///
/// # Arguments
///
/// * `text` - Tokens `AX_AY` separated by commas.
///
/// # Returns
///
/// The tiles, sorted by `(y, x)` without duplicates.
///
/// # Errors
///
/// Returns one [`CliError::Usage`] that names every bad token: a token that is not `AX_AY`, or a coordinate outside
/// `0..64`.
pub fn parse_tiles(text: &str) -> Result<Vec<AdtCoord>, CliError> {
    let mut tiles = BTreeSet::new();
    let mut problems = Vec::new();
    for token in text.split(',') {
        let parsed = token.split_once('_').and_then(|(x, y)| {
            let x = x.trim().parse::<u8>().ok()?;
            let y = y.trim().parse::<u8>().ok()?;
            AdtCoord::new(x, y).ok()
        });
        match parsed {
            Some(tile) => {
                tiles.insert((tile.y, tile.x));
            }
            None => problems.push(format!("{token:?}")),
        }
    }
    if !problems.is_empty() {
        return Err(CliError::Usage(format!(
            "--tiles takes AX_AY tokens with both numbers in 0..64; bad: {}",
            problems.join(", ")
        )));
    }
    Ok(tiles.into_iter().map(|(y, x)| AdtCoord { x, y }).collect())
}

/// One ground point of `--ground-points`, in frame F.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GroundPoint {
    /// The point's id in the CSV.
    pub id: u64,
    /// Position north, in yards.
    pub x: f64,
    /// Position west, in yards.
    pub y: f64,
    /// Height, in yards.
    pub z: f64,
}

/// Parses the ground-point CSV.
///
/// # Arguments
///
/// * `text` - The CSV text with the header `id,x,y,z`.
///
/// # Returns
///
/// The points in file order.
///
/// # Errors
///
/// Returns one [`CliError::Usage`] naming a bad header and every bad line (wrong field count, a non-integer id or a
/// non-finite number).
pub fn parse_ground_points(text: &str) -> Result<Vec<GroundPoint>, CliError> {
    let mut lines = text.lines().enumerate();
    let header = lines
        .next()
        .map(|(_, line)| line.trim().trim_start_matches('\u{feff}'));
    if header != Some("id,x,y,z") {
        return Err(CliError::Usage(
            "--ground-points needs the header id,x,y,z".to_owned(),
        ));
    }
    let mut points = Vec::new();
    let mut bad_lines = Vec::new();
    for (number, line) in lines {
        if line.trim().is_empty() {
            continue;
        }
        match parse_ground_line(line) {
            Some(point) => points.push(point),
            None => bad_lines.push((number + 1).to_string()),
        }
    }
    if !bad_lines.is_empty() {
        return Err(CliError::Usage(format!(
            "--ground-points has bad lines: {}",
            bad_lines.join(", ")
        )));
    }
    Ok(points)
}

/// Parses one data line of the ground-point CSV.
fn parse_ground_line(line: &str) -> Option<GroundPoint> {
    let fields: Vec<&str> = line.split(',').map(str::trim).collect();
    let [id, x, y, z] = fields.as_slice() else {
        return None;
    };
    let number = |text: &str| text.parse::<f64>().ok().filter(|value| value.is_finite());
    Some(GroundPoint {
        id: id.parse().ok()?,
        x: number(x)?,
        y: number(y)?,
        z: number(z)?,
    })
}

/// Reads `MemAvailable` from the text of `/proc/meminfo`.
///
/// # Arguments
///
/// * `meminfo` - The file's text.
///
/// # Returns
///
/// The available memory in bytes, or `None` when the line is missing or malformed.
#[must_use]
pub fn parse_mem_available(meminfo: &str) -> Option<u64> {
    let line = meminfo
        .lines()
        .find(|line| line.starts_with("MemAvailable:"))?;
    let mut fields = line.split_whitespace().skip(1);
    let amount: u64 = fields.next()?.parse().ok()?;
    let unit_bytes = match fields.next() {
        Some("kB") => 1024,
        Some("mB" | "MB") => 1024 * 1024,
        None => 1,
        Some(_) => return None,
    };
    amount.checked_mul(unit_bytes)
}

/// Gives the thread count of a run.
///
/// # Arguments
///
/// * `cpus` - Logical CPUs.
/// * `mem_available` - Available memory in bytes, or `None` when unknown.
/// * `cache` - The cache sizes, which are reserved before the threads share the rest.
///
/// # Returns
///
/// `max(1, min(cpus, floor((mem - model cache - ADT cache) / TILE_COLLISION_PEAK_BYTES)))`, or the CPU count alone
/// when memory is unknown.
#[must_use]
pub fn collision_threads(
    cpus: usize,
    mem_available: Option<u64>,
    cache: &CollisionCacheSettings,
) -> usize {
    let Some(available) = mem_available else {
        return cpus.max(1);
    };
    let adt_bytes = cache.adt_cache_max_entries as u64 * 1_572_864;
    let reserved = (cache.model_cache_bytes as u64).saturating_add(adt_bytes);
    let free = available.saturating_sub(reserved);
    let by_memory = usize::try_from(free / TILE_COLLISION_PEAK_BYTES as u64).unwrap_or(usize::MAX);
    cpus.min(by_memory).max(1)
}

/// Observes the terrain of one tile: R1 to R4.
///
/// # Arguments
///
/// * `tile` - The ADT.
/// * `terrain` - Its parsed terrain.
/// * `east` - The terrain of the ADT to the east, when it exists.
/// * `south` - The terrain of the ADT to the south, when it exists.
///
/// # Returns
///
/// The observations.
#[must_use]
pub fn observe_terrain(
    tile: AdtCoord,
    terrain: &AdtTerrain,
    east: Option<&AdtTerrain>,
    south: Option<&AdtTerrain>,
) -> TileObservations {
    let mut obs = TileObservations::default();
    obs.sum(
        "R1",
        "file_order_mismatches",
        u64::from(terrain.file_order_mismatches),
    );
    for chunk in &terrain.chunks {
        let id = format!(
            "{}:{}",
            tile_id(tile),
            u16::from(chunk.index_y) * 16 + u16::from(chunk.index_x)
        );
        observe_chunk(tile, chunk, &id, &mut obs);
    }
    let grid = chunk_grid(terrain);
    let east_grid = east.map(chunk_grid);
    let south_grid = south.map(chunk_grid);
    for index_y in 0..16usize {
        for index_x in 0..16usize {
            let Some(chunk) = grid[index_y * 16 + index_x] else {
                continue;
            };
            let to_east = if index_x < 15 {
                grid[index_y * 16 + index_x + 1]
            } else {
                east_grid.as_ref().and_then(|other| other[index_y * 16])
            };
            let to_south = if index_y < 15 {
                grid[(index_y + 1) * 16 + index_x]
            } else {
                south_grid.as_ref().and_then(|other| other[index_x])
            };
            if let Some(other) = to_east {
                compare_edge(
                    chunk,
                    other,
                    |row| (outer_vertex(row, 8), outer_vertex(row, 0)),
                    &mut obs,
                );
            }
            if let Some(other) = to_south {
                compare_edge(
                    chunk,
                    other,
                    |col| (outer_vertex(8, col), outer_vertex(0, col)),
                    &mut obs,
                );
            }
        }
    }
    obs
}

/// Indexes the chunks of a terrain by `index_y * 16 + index_x`.
fn chunk_grid(terrain: &AdtTerrain) -> Vec<Option<&TerrainChunk>> {
    let mut grid = vec![None; 256];
    for chunk in &terrain.chunks {
        let slot = usize::from(chunk.index_y) * 16 + usize::from(chunk.index_x);
        if let Some(entry) = grid.get_mut(slot) {
            *entry = Some(chunk);
        }
    }
    grid
}

/// Compares the nine outer heights along one shared chunk edge (R2).
fn compare_edge(
    first: &TerrainChunk,
    second: &TerrainChunk,
    vertices: impl Fn(u8) -> (usize, usize),
    obs: &mut TileObservations,
) {
    if !first.has_mcvt || !second.has_mcvt {
        return;
    }
    for step in 0..=8u8 {
        let (near, far) = vertices(step);
        let delta = f64::from(first.height(near)) - f64::from(second.height(far));
        obs.sum("R2", "edge_pairs", 1);
        obs.sum(
            "R2",
            "edge_equal",
            u64::from(delta.abs() <= POSITION_TOLERANCE_YD),
        );
    }
}

/// Gives the position of one grid vertex of a chunk in frame F.
fn vertex_position(origin: (f64, f64), chunk: &TerrainChunk, vertex: usize) -> [f64; 3] {
    let (south, east) = grid_offset(vertex);
    [
        origin.0 - south,
        origin.1 - east,
        f64::from(chunk.height(vertex)),
    ]
}

/// Gives the north-west corner of a chunk in frame F.
fn chunk_origin(tile: AdtCoord, chunk: &TerrainChunk) -> (f64, f64) {
    let (corner_x, corner_y) = tile.corner();
    (
        corner_x - f64::from(chunk.index_y) * CHUNK_YD,
        corner_y - f64::from(chunk.index_x) * CHUNK_YD,
    )
}

/// Observes one chunk: R1 position, R2 fan normals, R3 holes and R4 impassable listing.
fn observe_chunk(tile: AdtCoord, chunk: &TerrainChunk, id: &str, obs: &mut TileObservations) {
    let origin = chunk_origin(tile, chunk);
    let hp = chunk.header_position;
    let is_placed = (f64::from(hp[0]) - origin.0).abs() <= POSITION_TOLERANCE_YD
        && (f64::from(hp[1]) - origin.1).abs() <= POSITION_TOLERANCE_YD;
    obs.sum("R1", "chunks", 1);
    obs.sum("R1", "within", u64::from(is_placed));
    if !is_placed {
        obs.mention("R1", id);
    }
    obs.sum("R3", "chunks", 1);
    if chunk.flags & MCNK_FLAG_HIGH_RES_HOLES != 0 {
        obs.sum("R3", "high_res_flag", 1);
        if chunk.holes_low != 0 {
            obs.sum("R3", "holes_low_with_flag", 1);
            obs.mention("R3", id);
        }
    }
    if chunk.is_impassable() {
        obs.sum("R4", "impassable_chunks", 1);
        obs.sum(
            "R4",
            "impassable_hole_cells",
            u64::from(chunk.hole_cells().count_ones()),
        );
        obs.mention("R4", id);
    }
    for triangle in chunk_triangles(chunk.hole_cells()) {
        let [a, b, c] = triangle
            .vertices
            .map(|vertex| vertex_position(origin, chunk, usize::from(vertex)));
        let normal_z = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
        obs.sum("R2", "fan_triangles", 1);
        obs.sum("R2", "fan_up", u64::from(normal_z > 0.0));
    }
}

/// Returns the height of the triangle `(a, b, c)` above the point `(x, y)`, when the point is inside it in 2D.
#[allow(clippy::many_single_char_names, reason = "the barycentric formula")]
fn surface_at(triangle: &[[f64; 3]; 3], x: f64, y: f64) -> Option<f64> {
    let [a, b, c] = triangle;
    let denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
    if denominator.abs() < SURFACE_EDGE_TOLERANCE {
        return None;
    }
    let u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / denominator;
    let v = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / denominator;
    let w = 1.0 - u - v;
    let is_inside = u >= -SURFACE_EDGE_TOLERANCE
        && v >= -SURFACE_EDGE_TOLERANCE
        && w >= -SURFACE_EDGE_TOLERANCE;
    is_inside.then(|| u * a[2] + v * b[2] + w * c[2])
}

/// The corners of a triangle of a tile in `f64`.
fn triangle_corners(collision: &TileCollision, triangle: [u32; 3]) -> Option<[[f64; 3]; 3]> {
    let mut corners = [[0.0; 3]; 3];
    for (slot, vertex) in corners.iter_mut().zip(triangle) {
        let position = collision.vertices.get(usize::try_from(vertex).ok()?)?;
        *slot = position.map(f64::from);
    }
    Some(corners)
}

/// Gives every surface height of the selected triangles above one point.
fn surfaces_above(
    collision: &TileCollision,
    x: f64,
    y: f64,
    is_wanted: impl Fn(TriangleOrigin) -> bool,
) -> Vec<f64> {
    let mut heights = Vec::new();
    for (triangle, source) in collision.triangles.iter().zip(&collision.sources) {
        if !is_wanted(source.origin()) {
            continue;
        }
        let Some(corners) = triangle_corners(collision, *triangle) else {
            continue;
        };
        if let Some(height) = surface_at(&corners, x, y) {
            heights.push(height);
        }
    }
    heights
}

/// Observes the ground points that fall in a tile (R5).
///
/// # Arguments
///
/// * `collision` - The gathered tile.
/// * `points` - Every ground point of the run.
///
/// # Returns
///
/// The observations.
#[must_use]
pub fn observe_ground(collision: &TileCollision, points: &[GroundPoint]) -> TileObservations {
    let mut obs = TileObservations::default();
    let bounds = collision.tile.bounds();
    for point in points {
        let is_here = point.x >= bounds.min_x
            && point.x < bounds.max_x
            && point.y >= bounds.min_y
            && point.y < bounds.max_y;
        if !is_here {
            continue;
        }
        obs.sum("R5", "points", 1);
        let reachable = surfaces_above(collision, point.x, point.y, |_| true)
            .into_iter()
            .filter(|height| *height <= point.z + GROUND_ABOVE_YD)
            .fold(f64::NEG_INFINITY, f64::max);
        let is_matched = reachable.is_finite() && (reachable - point.z).abs() <= GROUND_MATCH_YD;
        if !reachable.is_finite() {
            obs.sum("R5", "without_surface", 1);
        }
        obs.sum("R5", "within_3yd", u64::from(is_matched));
        if !is_matched {
            obs.mention("R5", point.id.to_string());
        }
    }
    obs
}

/// Gives the height closest to a reference height.
fn nearest_to(heights: &[f64], reference: f64) -> Option<f64> {
    heights.iter().copied().min_by(|first, second| {
        let first_gap = (first - reference).abs();
        let second_gap = (second - reference).abs();
        first_gap.total_cmp(&second_gap)
    })
}

/// Counts the class of one upright M2 placement whose lowest vertex is not within 2 yd of the terrain (R17).
///
/// # Arguments
///
/// * `collision` - The gathered tile.
/// * `row` - The failing placement.
/// * `base` - Its lowest collision vertex.
/// * `offset` - The base height minus the terrain height under the base; its magnitude is above 2 yd.
///
/// # Returns
///
/// The counters `fail_base_below_terrain`, `fail_base_above_terrain`, `fail_origin_within_2yd` and
/// `fail_inside_wmo_box`; the first two are exclusive, the others can overlap them.
fn classify_m2_base_failure(
    collision: &TileCollision,
    row: &PlacementRow,
    base: [f64; 3],
    offset: f64,
) -> TileObservations {
    let mut obs = TileObservations::default();
    let name = if offset < 0.0 {
        "fail_base_below_terrain"
    } else {
        "fail_base_above_terrain"
    };
    obs.sum("R17", name, 1);
    let under_origin = surfaces_above(collision, row.position[0], row.position[1], |origin| {
        matches!(
            origin,
            TriangleOrigin::Terrain | TriangleOrigin::TerrainImpassable
        )
    });
    let is_origin_close = nearest_to(&under_origin, row.position[2])
        .is_some_and(|height| (height - row.position[2]).abs() <= M2_BASE_MATCH_YD);
    obs.sum("R17", "fail_origin_within_2yd", u64::from(is_origin_close));
    let is_in_wmo = collision.placements.iter().any(|other| {
        let (low, high) = other.collision_bounds;
        other.kind == PlacementKind::Wmo
            && (0..3).all(|axis| base[axis] >= low[axis] && base[axis] <= high[axis])
    });
    obs.sum("R17", "fail_inside_wmo_box", u64::from(is_in_wmo));
    obs
}

/// Observes the upright M2 placements of a tile against the terrain below them (R17).
///
/// # Arguments
///
/// * `collision` - The gathered tile.
///
/// # Returns
///
/// The observations.
#[must_use]
pub fn observe_m2_bases(collision: &TileCollision) -> TileObservations {
    let mut obs = TileObservations::default();
    let mut lowest: HashMap<usize, [f64; 3]> = HashMap::new();
    for (triangle, source) in collision.triangles.iter().zip(&collision.sources) {
        let bakers::collision::TriangleSource::M2 { placement, .. } = source else {
            continue;
        };
        let Some(corners) = triangle_corners(collision, *triangle) else {
            continue;
        };
        let slot = lowest.entry(*placement as usize).or_insert(corners[0]);
        for corner in corners {
            if corner[2] < slot[2] {
                *slot = corner;
            }
        }
    }
    for (index, row) in collision.placements.iter().enumerate() {
        let is_upright = row.kind == PlacementKind::M2
            && row.rotation_deg[0].abs() <= UPRIGHT_DEGREES
            && row.rotation_deg[2].abs() <= UPRIGHT_DEGREES;
        let Some(base) = lowest.get(&index).filter(|_| is_upright) else {
            continue;
        };
        obs.sum("R17", "m2_upright", 1);
        let terrain = surfaces_above(collision, base[0], base[1], |origin| {
            matches!(
                origin,
                TriangleOrigin::Terrain | TriangleOrigin::TerrainImpassable
            )
        });
        let nearest_height = nearest_to(&terrain, base[2]);
        if let Some(terrain_z) = nearest_height {
            obs.sum("R17", "m2_with_terrain", 1);
            let offset = base[2] - terrain_z;
            let is_close = offset.abs() <= M2_BASE_MATCH_YD;
            obs.sum("R17", "within_2yd", u64::from(is_close));
            if !is_close {
                obs.mention("R17", row.unique_id.to_string());
                obs.merge(classify_m2_base_failure(collision, row, *base, offset));
            }
        }
    }
    obs
}

/// Observes the raw `MODF` and `MDDF` scale records of one object tile (R6).
///
/// # Arguments
///
/// * `modf` - The tile's WMO placements.
/// * `mddf_raw_scales` - The raw scale of each of the tile's doodad placements.
///
/// # Returns
///
/// The observations.
#[must_use]
pub fn observe_scales(modf: &[ModfEntry], mddf_raw_scales: &[u16]) -> TileObservations {
    let mut obs = TileObservations::default();
    for entry in modf {
        let has_scale_flag = entry.flags & 0x4 != 0;
        let is_unusual = !has_scale_flag && entry.raw_scale != 0 && entry.raw_scale != 1024;
        obs.sum("R6", "modf_entries", 1);
        obs.sum("R6", "modf_scale_violations", u64::from(is_unusual));
        if is_unusual {
            obs.mention("R6", entry.unique_id.to_string());
        }
    }
    for raw in mddf_raw_scales {
        obs.sum("R6", "mddf_entries", 1);
        obs.sum("R6", "mddf_zero_scale", u64::from(*raw == 0));
    }
    obs
}

/// Facts about the `LiquidType` table that the observers need.
#[derive(Debug, Clone, Default)]
pub struct LiquidContext {
    /// `MaterialID` of every `LiquidType` id.
    pub material_by_type: HashMap<u32, u32>,
}

/// Observes the `MH2O` data of a tile: R18, R19, the R25 inference failures and `mh2oDeep`.
///
/// # Arguments
///
/// * `tile` - The ADT.
/// * `liquids` - Its parsed `MH2O`.
/// * `context` - The `LiquidType` facts.
///
/// # Returns
///
/// The observations.
#[must_use]
pub fn observe_adt_liquids(
    tile: AdtCoord,
    liquids: &AdtLiquids,
    context: &LiquidContext,
) -> TileObservations {
    let mut obs = observe_deep(liquids);
    let stats = &liquids.stats;
    obs.sum("R18", "instances", u64::from(stats.instances));
    obs.sum(
        "R18",
        "multi_layer_chunks",
        u64::from(stats.multi_layer_chunks),
    );
    obs.sum(
        "R18",
        "partial_rectangles",
        u64::from(stats.partial_rectangles),
    );
    obs.sum(
        "R18",
        "object_id_non_full_rect",
        u64::from(stats.object_id_non_full_rect),
    );
    obs.sum("R18", "inferred_formats", u64::from(stats.inferred_formats));
    obs.sum(
        "R18",
        "inference_failures",
        u64::from(stats.inference_failures),
    );
    obs.sum(
        "R18",
        "no_vertex_data_min_ne_max",
        u64::from(stats.no_vertex_data_min_ne_max),
    );
    obs.sum(
        "R18",
        "absent_attributes",
        u64::from(stats.absent_attributes),
    );
    obs.sum(
        "R25",
        "mh2o_inference_failures",
        u64::from(stats.inference_failures),
    );
    if stats.inference_failures > 0 {
        obs.mention("R25", tile_id(tile));
    }
    for instance in &liquids.instances {
        let liquid_type = u32::from(instance.liquid_type);
        obs.sum("R19", format!("mh2o_type_{liquid_type}"), 1);
        if ADT_HAZARD_LIQUID_TYPES.contains(&liquid_type) {
            obs.sum("R19", format!("hazard_present_{liquid_type}"), 1);
        }
        if let Some(material) = context.material_by_type.get(&liquid_type) {
            if let Some(format) = instance.format {
                obs.sum("R18", format!("format_m{material}_{format:?}"), 1);
            }
        } else {
            obs.sum("R19", "ids_without_row", 1);
            obs.mention("R19", liquid_type.to_string());
        }
    }
    obs
}

/// Gives the label of a shore-distance bucket of `mh2oDeep`.
fn step_bucket(steps: u32) -> &'static str {
    match steps {
        0 => "0",
        1 => "1",
        2 => "2",
        3 => "3",
        4 => "4",
        5..=8 => "5_8",
        9..=16 => "9_16",
        _ => "17_plus",
    }
}

/// Lists the grid cells `(row, column)` of an ADT that a liquid instance covers.
fn instance_cells(instance: &wowread::mh2o::LiquidInstance) -> Vec<(usize, usize, u32)> {
    let [rect_x, rect_y, width, height] = instance.rect;
    let chunk_row = usize::from(instance.chunk) / 16 * 8;
    let chunk_col = usize::from(instance.chunk) % 16 * 8;
    let last_row = rect_y.saturating_add(height).min(8);
    let last_col = rect_x.saturating_add(width).min(8);
    let mut cells = Vec::new();
    for row in rect_y..last_row {
        for col in rect_x..last_col {
            let bit = u32::from(row) * 8 + u32::from(col);
            if (instance.exists >> bit) & 1 == 1 {
                cells.push((
                    chunk_row + usize::from(row),
                    chunk_col + usize::from(col),
                    bit,
                ));
            }
        }
    }
    cells
}

/// Observes the deep-water bits and the distance to the shore of every liquid cell of an ADT (`mh2oDeep`).
///
/// A shore cell is an existing cell with a 4-neighbour inside the ADT that holds no liquid.
///
/// # Arguments
///
/// * `liquids` - The ADT's parsed `MH2O`.
///
/// # Returns
///
/// The observations.
#[must_use]
pub fn observe_deep(liquids: &AdtLiquids) -> TileObservations {
    let mut obs = TileObservations::default();
    let mut occupied = vec![false; LIQUID_GRID * LIQUID_GRID];
    for instance in &liquids.instances {
        for (row, col, _) in instance_cells(instance) {
            occupied[row * LIQUID_GRID + col] = true;
        }
    }
    let distance = shore_distances(&occupied);
    for instance in &liquids.instances {
        let liquid_type = instance.liquid_type;
        for (row, col, bit) in instance_cells(instance) {
            let steps = distance[row * LIQUID_GRID + col];
            obs.sum(
                "mh2oDeep",
                format!("type_{liquid_type}_steps_{}", step_bucket(steps)),
                1,
            );
            match &instance.attributes {
                Some(attributes) => {
                    let is_deep = (attributes.deep >> bit) & 1 == 1;
                    obs.sum(
                        "mh2oDeep",
                        format!("type_{liquid_type}_deep"),
                        u64::from(is_deep),
                    );
                }
                None => obs.sum("mh2oDeep", format!("type_{liquid_type}_attrs_absent"), 1),
            }
        }
    }
    obs
}

/// Gives, for each cell of the liquid grid, the number of steps to the nearest shore cell.
fn shore_distances(occupied: &[bool]) -> Vec<u32> {
    let mut distance = vec![u32::MAX; occupied.len()];
    let mut queue = VecDeque::new();
    for row in 0..LIQUID_GRID {
        for col in 0..LIQUID_GRID {
            let index = row * LIQUID_GRID + col;
            if !occupied[index] {
                continue;
            }
            let is_shore = neighbours(row, col)
                .into_iter()
                .flatten()
                .any(|(r, c)| !occupied[r * LIQUID_GRID + c]);
            if is_shore {
                distance[index] = 0;
                queue.push_back((row, col));
            }
        }
    }
    while let Some((row, col)) = queue.pop_front() {
        let next = distance[row * LIQUID_GRID + col] + 1;
        for (r, c) in neighbours(row, col).into_iter().flatten() {
            let index = r * LIQUID_GRID + c;
            if occupied[index] && distance[index] == u32::MAX {
                distance[index] = next;
                queue.push_back((r, c));
            }
        }
    }
    distance
}

/// The four neighbours of a grid cell that lie inside the grid.
fn neighbours(row: usize, col: usize) -> [Option<(usize, usize)>; 4] {
    [
        row.checked_sub(1).map(|r| (r, col)),
        (row + 1 < LIQUID_GRID).then_some((row + 1, col)),
        col.checked_sub(1).map(|c| (row, c)),
        (col + 1 < LIQUID_GRID).then_some((row, col + 1)),
    ]
}

/// Gives the `[min, max]` slack check of a point against a box.
fn is_inside(point: [f64; 3], bounds: &([f32; 3], [f32; 3]), slack: f64) -> bool {
    (0..3).all(|axis| {
        point[axis] >= f64::from(bounds.0[axis]) - slack
            && point[axis] <= f64::from(bounds.1[axis]) + slack
    })
}

/// Tells whether a point lies in a box grown by `cells_yd` on x and y and by [`LIQUID_BOUNDS_SLACK_YD`] on z.
fn is_inside_grown(point: [f64; 3], bounds: &([f32; 3], [f32; 3]), cells_yd: f64) -> bool {
    (0..3).all(|axis| {
        let slack = if axis == 2 {
            LIQUID_BOUNDS_SLACK_YD
        } else {
            cells_yd
        };
        point[axis] >= f64::from(bounds.0[axis]) - slack
            && point[axis] <= f64::from(bounds.1[axis]) + slack
    })
}

/// The collision inputs plus the raw file bytes the observers probe.
pub trait ObservedInputs: CollisionInputs {
    /// Reads the bytes of one file again, for the raw probes of the report.
    ///
    /// # Errors
    ///
    /// Returns the reader error when the file is missing or cannot be decoded.
    fn read_bytes(&self, fdid: u32) -> Result<Vec<u8>, WowReadError>;
}

impl<S: FileSource> ObservedInputs for CascCollisionInputs<S> {
    fn read_bytes(&self, fdid: u32) -> Result<Vec<u8>, WowReadError> {
        CascCollisionInputs::read_bytes(self, fdid)
    }
}

/// What [`observe_wmo_root`] found.
#[derive(Debug, Default)]
pub struct WmoRootFindings {
    /// The observations of the model.
    pub observations: TileObservations,
    /// Groups whose liquid type did not resolve.
    pub unresolved_groups: Vec<u16>,
}

/// Observes one WMO model: R9 to R15 and R24, and the WMO half of R19.
///
/// # Arguments
///
/// * `inputs` - The collision inputs.
/// * `file_id` - The root `FileDataID`.
/// * `known_liquids` - The ids of the `LiquidType` table.
/// * `run_normals` - True to read every group again for the `MONR` probe (R10).
///
/// # Returns
///
/// The findings. A model that cannot be read is counted and listed under R9.
pub fn observe_wmo_root<I: ObservedInputs>(
    inputs: &I,
    file_id: u32,
    known_liquids: &HashSet<u32>,
    run_normals: bool,
) -> WmoRootFindings {
    let mut findings = WmoRootFindings::default();
    let mut obs = TileObservations::default();
    let model = ModelRef::FileDataId(file_id);
    let Ok(Some(root)) = inputs.wmo_root(&model) else {
        obs.sum("R9", "model_errors", 1);
        obs.mention("R9", file_id.to_string());
        findings.observations = obs;
        return findings;
    };
    obs.sum("R9", "models", 1);
    obs.max("R9", "max_groups", root.root.groups.len() as u64);
    match inputs
        .read_bytes(file_id)
        .and_then(|bytes| probe_root_doodad_count(&bytes))
    {
        Ok(declared) => {
            obs.merge(observe_doodad_count(
                file_id,
                declared,
                root.root.doodads.len(),
            ));
        }
        Err(_) => obs.sum("R15", "mohd_probe_errors", 1),
    }
    for (index, slot) in root.root.groups.iter().enumerate() {
        let Ok(group_index) = u16::try_from(index) else {
            break;
        };
        observe_slot(slot, &mut obs);
        let group = match inputs.wmo_group(&root, group_index) {
            Ok(Some(group)) => group,
            Ok(None) => continue,
            Err(_) => {
                obs.sum("R9", "group_errors", 1);
                obs.mention("R9", file_id.to_string());
                continue;
            }
        };
        observe_group(file_id, &root.root, slot, &group, known_liquids, &mut obs);
        if group_resolves_to_nothing(&root.root, &group) {
            findings.unresolved_groups.push(group_index);
        }
        if run_normals {
            let fdid = root.group_files.get(index).copied().flatten();
            if let Some(file) = fdid {
                observe_normals(inputs, file.file_id, &mut obs);
            }
        }
    }
    findings.observations = obs;
    findings
}

/// Counts the group slot facts of R12.
fn observe_slot(slot: &wowread::wmo_collision::WmoGroupSlot, obs: &mut TileObservations) {
    let is_skipped = is_skipped_group(slot.flags, slot.name.as_deref());
    obs.sum("R12", "groups", 1);
    obs.sum("R12", "groups_skipped", u64::from(is_skipped));
    obs.sum(
        "R12",
        "flag_unreachable",
        u64::from(slot.flags & WMO_GROUP_FLAG_UNREACHABLE != 0),
    );
    obs.sum(
        "R12",
        "flag_antiportal",
        u64::from(slot.flags & WMO_GROUP_FLAG_ANTIPORTAL != 0),
    );
    let is_named = slot
        .name
        .as_deref()
        .is_some_and(|name| name.eq_ignore_ascii_case("antiportal"));
    obs.sum("R12", "named_antiportal", u64::from(is_named));
}

/// Runs the `MONR` probe on one group file (R10).
fn observe_normals<I: ObservedInputs>(inputs: &I, group_fdid: u32, obs: &mut TileObservations) {
    match inputs
        .read_bytes(group_fdid)
        .and_then(|bytes| probe_group_normals(&bytes))
    {
        Ok(probe) => {
            obs.sum("R10", "faces", probe.faces);
            obs.sum("R10", "agreeing", probe.agreeing);
            obs.sum("R10", "skipped", probe.skipped);
            if probe.agreeing < probe.faces {
                obs.mention("R10", group_fdid.to_string());
            }
        }
        Err(_) => obs.sum("R10", "probe_errors", 1),
    }
}

/// Tells whether a group has a liquid whose type does not resolve.
fn group_resolves_to_nothing(
    root: &wowread::wmo_collision::WmoCollisionRoot,
    group: &wowread::wmo_collision::WmoGroupCollision,
) -> bool {
    let has_liquid = group.flags & WMO_GROUP_FLAG_HAS_WATER != 0
        || group.group_liquid != 0
        || !matches!(group.liquid, WmoGroupLiquid::None);
    has_liquid && resolved_type(root, group) == WmoLiquidType::Unresolved
}

/// Resolves the liquid type of a group.
fn resolved_type(
    root: &wowread::wmo_collision::WmoCollisionRoot,
    group: &wowread::wmo_collision::WmoGroupCollision,
) -> WmoLiquidType {
    let first_legacy = match &group.liquid {
        WmoGroupLiquid::Grid(grid) => grid.tile_flags.first().map(|flags| flags & 0x0F),
        _ => None,
    };
    resolve_wmo_liquid_type(root.flags, group.flags, group.group_liquid, first_legacy)
}

/// Observes one parsed group: R9, R11, R13, R14, R19 and R24.
fn observe_group(
    file_id: u32,
    root: &wowread::wmo_collision::WmoCollisionRoot,
    slot: &wowread::wmo_collision::WmoGroupSlot,
    group: &wowread::wmo_collision::WmoGroupCollision,
    known_liquids: &HashSet<u32>,
    obs: &mut TileObservations,
) {
    obs.sum("R9", "faces_total", u64::from(group.faces_total));
    obs.sum("R9", "both_face_chunks", u64::from(group.both_face_chunks));
    obs.sum("R9", "used_movx", u64::from(group.used_movx));
    obs.max("R9", "max_vertices", group.vertices.len() as u64);
    obs.max("R9", "max_faces", u64::from(group.faces_total));
    let mut outside = 0u64;
    for vertex in &group.vertices {
        let point = vertex.map(f64::from);
        let is_in = is_inside(point, &slot.bounds, GROUP_BOUNDS_SLACK_YD);
        obs.sum("R11", "vertices", 1);
        obs.sum("R11", "inside_slot_bounds", u64::from(is_in));
        outside += u64::from(!is_in);
    }
    if outside > 0 {
        obs.mention("R11", file_id.to_string());
    }
    let kept = group.triangles.len() as u64;
    let is_interior = group.flags & WMO_GROUP_FLAG_INTERIOR != 0;
    let is_exterior = group.flags & 0x8 != 0;
    let class = match (is_interior, is_exterior) {
        (true, true) => "both",
        (true, false) => "interior",
        (false, true) => "exterior",
        (false, false) => "neither",
    };
    obs.sum("R24", format!("groups_{class}"), 1);
    obs.sum("R24", format!("kept_faces_{class}"), kept);
    observe_group_liquid(file_id, root, group, known_liquids, obs);
}

/// Observes the liquid of one parsed group: R13, R14 and the WMO half of R19.
fn observe_group_liquid(
    file_id: u32,
    root: &wowread::wmo_collision::WmoCollisionRoot,
    group: &wowread::wmo_collision::WmoGroupCollision,
    known_liquids: &HashSet<u32>,
    obs: &mut TileObservations,
) {
    let has_flag = group.flags & WMO_GROUP_FLAG_HAS_WATER != 0;
    let kind = match group.liquid {
        WmoGroupLiquid::None => 0,
        WmoGroupLiquid::Grid(_) => 1,
        WmoGroupLiquid::WholeGroup => 2,
    };
    let has_id = group.group_liquid != 0;
    let has_root_flag = root.flags & 0x4 != 0;
    obs.sum("R13", "groups", 1);
    obs.sum(
        "R13",
        format!(
            "joint_flag{}_kind{kind}_id{}_root{}",
            u8::from(has_flag),
            u8::from(has_id),
            u8::from(has_root_flag)
        ),
        1,
    );
    // The liquid id field holds a default (15 or 1) in groups without liquid, so only the flag and the grid must agree.
    let is_consistent = has_flag == (kind != 0);
    obs.sum("R13", "off_diagonal", u64::from(!is_consistent));
    if !is_consistent {
        obs.mention("R13", file_id.to_string());
    }
    let is_default_id = !has_flag && kind == 0 && has_id;
    obs.sum("R13", "default_id_without_liquid", u64::from(is_default_id));
    if has_flag || kind != 0 {
        match resolved_type(root, group) {
            WmoLiquidType::Type(id) => {
                obs.sum("R13", format!("resolved_type_{id}"), 1);
                obs.sum("R19", format!("wmo_type_{id}"), 1);
                if !known_liquids.contains(&id) {
                    obs.sum("R19", "ids_without_row", 1);
                    obs.mention("R19", id.to_string());
                }
            }
            WmoLiquidType::Unresolved => {
                obs.sum("R13", "unresolved", 1);
                obs.mention("R13", file_id.to_string());
            }
        }
    }
    if let WmoGroupLiquid::Grid(grid) = &group.liquid {
        observe_mliq(file_id, group, grid, obs);
    }
    if group.group_liquid == 15 {
        let nibbles: BTreeSet<u8> = match &group.liquid {
            WmoGroupLiquid::Grid(grid) => grid
                .tile_flags
                .iter()
                .map(|flags| flags & 0x0F)
                .filter(|nibble| *nibble != 0x0F)
                .collect(),
            _ => BTreeSet::new(),
        };
        obs.sum("R14", "groups_gl15", 1);
        obs.sum("R14", "gl15_multi_nibble", u64::from(nibbles.len() > 1));
        if nibbles.len() > 1 {
            obs.mention("R14", file_id.to_string());
        }
    }
}

/// Counts the `MLIQ` vertices that an active tile uses against the group box (R13), and the unused padding.
fn observe_mliq(
    file_id: u32,
    group: &wowread::wmo_collision::WmoGroupCollision,
    grid: &wowread::wmo_collision::WmoLiquidGrid,
    obs: &mut TileObservations,
) {
    let columns = usize::try_from(grid.verts[0]).unwrap_or(0).max(1);
    let tiles_x = usize::try_from(grid.tiles[0]).unwrap_or(0);
    let tiles_y = usize::try_from(grid.tiles[1]).unwrap_or(0);
    let is_active_tile = |tile_x: usize, tile_y: usize| {
        let flags = (tile_x < tiles_x && tile_y < tiles_y)
            .then(|| grid.tile_flags.get(tile_x + tile_y * tiles_x))
            .flatten();
        flags.is_some_and(|flags| flags & 0x0F != 0x0F)
    };
    let mut outside = 0u64;
    for (index, height) in grid.heights.iter().enumerate() {
        let (column_index, row_index) = (index % columns, index / columns);
        // A vertex is used when one of the up to four tiles around it is active; the rest is padding.
        let is_used = [
            (column_index.checked_sub(1), row_index.checked_sub(1)),
            (Some(column_index), row_index.checked_sub(1)),
            (column_index.checked_sub(1), Some(row_index)),
            (Some(column_index), Some(row_index)),
        ]
        .into_iter()
        .any(|(tile_x, tile_y)| {
            tile_x
                .zip(tile_y)
                .is_some_and(|(x, y)| is_active_tile(x, y))
        });
        if !is_used {
            obs.sum("R13", "mliq_padding_vertices", 1);
            continue;
        }
        let column = f64::from(u32::try_from(column_index).unwrap_or(u32::MAX));
        let row = f64::from(u32::try_from(row_index).unwrap_or(u32::MAX));
        let point = [
            f64::from(grid.corner[0]) + column * UNIT_YD,
            f64::from(grid.corner[1]) + row * UNIT_YD,
            f64::from(*height),
        ];
        let is_in = is_inside(point, &group.bounds, LIQUID_BOUNDS_SLACK_YD);
        let is_in_one_cell = is_inside_grown(point, &group.bounds, UNIT_YD);
        let is_in_three_cells = is_inside_grown(point, &group.bounds, 3.0 * UNIT_YD);
        obs.sum("R13", "mliq_vertices", 1);
        obs.sum("R13", "mliq_inside_bbox", u64::from(is_in));
        obs.sum("R13", "mliq_inside_one_cell", u64::from(is_in_one_cell));
        obs.sum(
            "R13",
            "mliq_inside_three_cells",
            u64::from(is_in_three_cells),
        );
        outside += u64::from(!is_in);
    }
    if outside > 0 {
        obs.mention("R13", file_id.to_string());
    }
}

/// Observes one WMO placement against its model: R7 and R15.
///
/// # Arguments
///
/// * `inputs` - The collision inputs.
/// * `row` - The placement row; its kind must be [`PlacementKind::Wmo`].
///
/// # Returns
///
/// The observations and the `FileDataIDs` of the M2 models of the placement's doodads.
pub fn observe_wmo_placement<I: CollisionInputs>(
    inputs: &I,
    row: &PlacementRow,
) -> (TileObservations, Vec<u32>) {
    let mut obs = TileObservations::default();
    let mut doodad_models = Vec::new();
    let Ok(Some(root)) = inputs.wmo_root(&ModelRef::FileDataId(row.file_id)) else {
        return (obs, doodad_models);
    };
    observe_root_bounds(row, &group_union_bounds(&root.root), &mut obs);
    for index in root.root.doodads_in_sets(row.doodad_set) {
        let Some(def) = usize::try_from(index)
            .ok()
            .and_then(|slot| root.root.doodads.get(slot))
        else {
            continue;
        };
        match &def.model {
            ModelRef::FileDataId(fdid) => {
                obs.sum("R15", "doodad_ref_file_id", 1);
                doodad_models.push(*fdid);
            }
            ModelRef::Path(_) => obs.sum("R15", "doodad_ref_path", 1),
        }
        let norm = def
            .rotation
            .iter()
            .map(|value| f64::from(*value).powi(2))
            .sum::<f64>()
            .sqrt();
        obs.sum("R15", "quats", 1);
        obs.sum(
            "R15",
            "quat_norm_ok",
            u64::from((norm - 1.0).abs() <= QUATERNION_NORM_TOLERANCE),
        );
        let origin = def.position.map(f64::from);
        let is_in = is_inside(origin, &root.root.bounds, DOODAD_BOUNDS_SLACK_YD);
        obs.sum("R15", "origins", 1);
        obs.sum("R15", "origins_inside", u64::from(is_in));
        if !is_in {
            obs.mention("R15", row.unique_id.to_string());
        }
    }
    (obs, doodad_models)
}

/// Gives the box of the union of the `MOGI` group boxes of a root, the box the stored `MODF` extents hold.
///
/// # Arguments
///
/// * `root` - The parsed WMO root.
///
/// # Returns
///
/// `(min, max)` of the group boxes; the `MOHD` root box when the root has no group.
fn group_union_bounds(root: &wowread::wmo_collision::WmoCollisionRoot) -> ([f32; 3], [f32; 3]) {
    let mut groups = root.groups.iter();
    let Some(first) = groups.next() else {
        return root.bounds;
    };
    let mut low = first.bounds.0;
    let mut high = first.bounds.1;
    for slot in groups {
        for axis in 0..3 {
            low[axis] = low[axis].min(slot.bounds.0[axis]);
            high[axis] = high[axis].max(slot.bounds.1[axis]);
        }
    }
    (low, high)
}

/// Compares a box of a placement's model, moved to frame F, with the stored box (R7).
///
/// `row.position` is already in F, so it is converted back to the file frame before [`ModelTransform::from_modf`]
/// converts it again.
fn observe_root_bounds(
    row: &PlacementRow,
    bounds: &([f32; 3], [f32; 3]),
    obs: &mut TileObservations,
) {
    let Some((stored_min, stored_max)) = row.stored_bounds else {
        return;
    };
    let entry = ModfEntry {
        file_data_id: Some(row.file_id),
        name_path: None,
        unique_id: row.unique_id,
        position: world_to_file(row.position),
        rotation_deg: row.rotation_deg,
        bounds_min: [0.0; 3],
        bounds_max: [0.0; 3],
        scale: row.scale,
        raw_scale: row.raw_scale,
        flags: row.flags,
        doodad_set: row.doodad_set,
        name_set: 0,
    };
    let transform = ModelTransform::from_modf(&entry);
    let mut low = [f64::INFINITY; 3];
    let mut high = [f64::NEG_INFINITY; 3];
    for corner in 0..8usize {
        let local = [
            if corner & 1 == 0 {
                bounds.0[0]
            } else {
                bounds.1[0]
            },
            if corner & 2 == 0 {
                bounds.0[1]
            } else {
                bounds.1[1]
            },
            if corner & 4 == 0 {
                bounds.0[2]
            } else {
                bounds.1[2]
            },
        ];
        let world = transform.apply(local);
        for (axis, value) in [world.x, world.y, world.z].into_iter().enumerate() {
            low[axis] = low[axis].min(value);
            high[axis] = high[axis].max(value);
        }
    }
    obs.sum("R7", "placements", 1);
    let mut within = 0u64;
    for axis in 0..3 {
        within += u64::from((low[axis] - stored_min[axis]).abs() <= 1.0);
        within += u64::from((high[axis] - stored_max[axis]).abs() <= 1.0);
    }
    obs.sum("R7", "faces", 6);
    obs.sum("R7", "faces_within_1yd", within);
    if within < 6 {
        obs.mention("R7", row.unique_id.to_string());
    }
}

/// Observes the `MOHD` doodad count against the parsed `MODD` entries (R15).
///
/// # Arguments
///
/// * `file_id` - The root `FileDataID`, listed when the counts differ.
/// * `declared` - The doodad count stored in `MOHD`.
/// * `parsed` - The number of `MODD` entries the root parser returned.
///
/// # Returns
///
/// The observations: one match or one mismatch, and the model id on a mismatch.
pub fn observe_doodad_count(file_id: u32, declared: u32, parsed: usize) -> TileObservations {
    let mut obs = TileObservations::default();
    let matches = doodad_count_matches(declared, parsed);
    obs.sum("R15", "doodad_count_matches", u64::from(matches));
    obs.sum("R15", "doodad_count_mismatch", u64::from(!matches));
    if !matches {
        obs.mention("R15", file_id.to_string());
    }
    obs
}

/// Tells whether the `MOHD` doodad count equals the number of parsed `MODD` entries (R15).
///
/// # Arguments
///
/// * `declared` - The doodad count stored in `MOHD`.
/// * `parsed` - The number of `MODD` entries the root parser returned.
///
/// # Returns
///
/// True when both counts are equal.
fn doodad_count_matches(declared: u32, parsed: usize) -> bool {
    usize::try_from(declared).is_ok_and(|count| count == parsed)
}

/// Observes one M2 model: R16. A missing or encrypted model is counted apart and does not fail R16, like the
/// gather path skips it.
///
/// # Arguments
///
/// * `inputs` - The collision inputs.
/// * `file_id` - The model's `FileDataID`.
///
/// # Returns
///
/// The observations.
pub fn observe_m2_model<I: CollisionInputs>(inputs: &I, file_id: u32) -> TileObservations {
    let mut obs = TileObservations::default();
    obs.sum("R16", "models", 1);
    let input = match inputs.m2(&ModelRef::FileDataId(file_id)) {
        Ok(Some(input)) => input,
        Err(CollisionError::Read {
            source: WowReadError::MissingFile(_),
            ..
        }) => {
            obs.sum("R16", "not_installed", 1);
            obs.mention("R16", file_id.to_string());
            return obs;
        }
        Err(CollisionError::Read {
            source: WowReadError::EncryptedBlock { .. },
            ..
        }) => {
            obs.sum("R16", "encrypted", 1);
            obs.mention("R16", file_id.to_string());
            return obs;
        }
        Ok(None) | Err(_) => {
            obs.sum("R16", "parse_error", 1);
            obs.mention("R16", file_id.to_string());
            return obs;
        }
    };
    obs.sum("R16", "parse_ok", 1);
    if let Some(collision) = &input.collision {
        obs.sum("R16", "triangles", collision.triangles.len() as u64);
        let (_, flipped) = collision.oriented_triangles();
        obs.sum("R16", "flipped", u64::from(flipped));
    } else {
        obs.sum("R16", "no_collision", 1);
    }
    obs
}

/// Gives the whole milliseconds since an instant.
fn whole_ms(since: Instant) -> u64 {
    u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// Reads a mutex, ignoring poisoning.
fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Loads a neighbour ADT for the seam check, counting a read or parse failure.
///
/// # Arguments
///
/// * `inputs` - The collision inputs.
/// * `map_id` - The map of the tile.
/// * `tile` - The tile under check; a neighbour equal to it is ignored.
/// * `coord` - The neighbour, or `None` past the grid edge.
/// * `errors` - Raised by one when the neighbour exists but cannot be read.
///
/// # Returns
///
/// The neighbour, or `None` when it is absent, outside the grid or failed.
fn load_neighbour<I: CollisionInputs>(
    inputs: &I,
    map_id: u32,
    tile: AdtCoord,
    coord: Option<AdtCoord>,
    errors: &mut u64,
) -> Option<Arc<bakers::collision::AdtCollision>> {
    let coord = coord.filter(|coord| *coord != tile)?;
    let loaded = inputs.adt(map_id, coord);
    if loaded.is_err() {
        *errors += 1;
    }
    loaded.ok().flatten()
}

/// Everything the tile workers share.
struct TileJob<'a> {
    inputs: &'a CascCollisionInputs,
    index: &'a bakers::collision::PlacementIndex,
    settings: &'a GatherSettings,
    context: &'a LiquidContext,
    ground: &'a [GroundPoint],
    warm: &'a HashSet<AdtCoord>,
    report: &'a Mutex<CheckReport>,
    placements: &'a Mutex<BTreeMap<u32, PlacementRow>>,
    logged_models: &'a Mutex<HashSet<ModelRef>>,
    map_id: u32,
}

impl TileJob<'_> {
    /// Gathers one tile, observes it and folds it into the report.
    fn process(&self, tile: AdtCoord) {
        let request = TileRequest {
            map_id: self.map_id,
            tile,
            core: tile.bounds(),
            border_yd: 0.0,
        };
        let started = Instant::now();
        let gathered = gather_tile(self.inputs, self.index, &request, self.settings);
        let cold_ms = whole_ms(started);
        let collision = match gathered {
            Ok(collision) => collision,
            Err(error) => {
                tracing::warn!(
                    event = "collision.tile.failed",
                    error_kind = error_kind(&error)
                );
                locked(self.report).add_gather_error(tile, &error);
                return;
            }
        };
        let mut obs = self.observe(&collision);
        obs.cold_ms = Some(cold_ms);
        if self.warm.contains(&tile) {
            let warm_started = Instant::now();
            let warm_result = gather_tile(self.inputs, self.index, &request, self.settings);
            let warm_ms = whole_ms(warm_started);
            // A failed warm gather is not a valid timing sample.
            if warm_result.is_ok() {
                obs.warm_ms = Some(warm_ms);
            } else {
                tracing::warn!(event = "collision.tile.warm_failed");
            }
        }
        self.log_skipped(&collision.stats.skipped_models);
        {
            let mut placements = locked(self.placements);
            for row in &collision.placements {
                placements
                    .entry(row.unique_id)
                    .or_insert_with(|| row.clone());
            }
        }
        locked(self.report).add_tile(&collision, &obs);
    }

    /// Runs the tile observers.
    fn observe(&self, collision: &TileCollision) -> TileObservations {
        let tile = collision.tile;
        let mut obs = observe_ground(collision, self.ground);
        obs.merge(observe_m2_bases(collision));
        let adt = self.inputs.adt(self.map_id, tile);
        if let Ok(Some(adt)) = adt {
            let east = AdtCoord::new(tile.x.saturating_add(1), tile.y).ok();
            let south = AdtCoord::new(tile.x, tile.y.saturating_add(1)).ok();
            let mut neighbour_errors = 0u64;
            let east = load_neighbour(self.inputs, self.map_id, tile, east, &mut neighbour_errors);
            let south =
                load_neighbour(self.inputs, self.map_id, tile, south, &mut neighbour_errors);
            obs.sum("R2", "neighbour_errors", neighbour_errors);
            obs.merge(observe_terrain(
                tile,
                &adt.terrain,
                east.as_ref().map(|other| &other.terrain),
                south.as_ref().map(|other| &other.terrain),
            ));
            if let Some(liquids) = &adt.liquids {
                obs.merge(observe_adt_liquids(tile, liquids, self.context));
            }
            match self
                .inputs
                .read_bytes(adt.file.file_id)
                .and_then(|bytes| probe_mclq_chunks(&bytes))
            {
                Ok(probe) => {
                    obs.sum("R18", "mcnk_chunks", probe.mcnk_chunks);
                    obs.sum("R18", "mcnk_with_mclq", probe.with_mclq);
                }
                Err(_) => obs.sum("R18", "mclq_probe_errors", 1),
            }
        }
        obs
    }

    /// Logs each skipped model once per run.
    fn log_skipped(&self, skipped: &[SkippedModel]) {
        let mut seen = locked(self.logged_models);
        for model in skipped {
            if seen.insert(model.model.clone()) {
                log_skipped_model(model);
            }
        }
    }
}

/// Names the kind of a gather error for the log.
fn error_kind(error: &CollisionError) -> &'static str {
    match error {
        CollisionError::Read { .. } => "read",
        CollisionError::Adt { .. } => "adt",
        CollisionError::MissingAdt { .. } => "missing_adt",
        CollisionError::UnknownLiquidType { .. } => "unknown_liquid_type",
        CollisionError::LimitExceeded { .. } => "limit_exceeded",
        CollisionError::InvalidRequest(_) => "invalid_request",
    }
}

/// Logs one skipped model.
fn log_skipped_model(skipped: &SkippedModel) {
    let file_id = match skipped.model {
        ModelRef::FileDataId(id) => i64::from(id),
        ModelRef::Path(_) => -1,
    };
    let reason = match skipped.reason {
        SkipReason::Missing => "missing",
        SkipReason::Encrypted => "encrypted",
        SkipReason::Unreadable(_) => "unreadable",
    };
    tracing::warn!(event = "collision.model.skipped", file_id, reason);
}

/// Splits tiles into bands of [`BAND_ROWS`] ADT rows, each band sorted by `(y, x)`.
///
/// # Arguments
///
/// * `tiles` - The tiles.
///
/// # Returns
///
/// The bands in ascending order.
#[must_use]
pub fn tile_bands(tiles: &[AdtCoord]) -> Vec<Vec<AdtCoord>> {
    let mut bands: BTreeMap<u8, Vec<AdtCoord>> = BTreeMap::new();
    for tile in tiles {
        bands.entry(tile.y / BAND_ROWS).or_default().push(*tile);
    }
    bands
        .into_values()
        .map(|mut band| {
            band.sort_by_key(|tile| (tile.y, tile.x));
            band
        })
        .collect()
}

/// Picks the tiles that get a second, warm gather: [`WARM_TILES`] evenly spaced over the list, the first included.
///
/// # Arguments
///
/// * `tiles` - The tiles of the run.
///
/// # Returns
///
/// Every tile when there are at most [`WARM_TILES`], else `WARM_TILES` tiles at positions `i * len / WARM_TILES`.
#[must_use]
pub fn warm_tiles(tiles: &[AdtCoord]) -> HashSet<AdtCoord> {
    if tiles.len() <= WARM_TILES {
        return tiles.iter().copied().collect();
    }
    (0..WARM_TILES)
        .map(|slot| tiles[slot * tiles.len() / WARM_TILES])
        .collect()
}

/// Runs `collision-check`.
///
/// # Arguments
///
/// * `settings` - The environment settings.
/// * `args` - The command line.
///
/// # Returns
///
/// `Ok(())` once `collision-check.json` is written; a failed check never changes the result.
///
/// # Errors
///
/// Returns [`CliError::Usage`] for a bad `--tiles`, `--ground-points` or `--export-obj` value, and [`CliError::Import`],
/// [`CliError::Read`], [`CliError::Io`] or [`CliError::Http`] when no report can be written (no ADT, a hazard-set
/// mismatch, a placement index error, an unreadable install, a report write failure).
pub fn run(settings: &Settings, args: &CollisionCheckArgs) -> Result<(), CliError> {
    let started = Instant::now();
    let requested = args.tiles.as_deref().map(parse_tiles).transpose()?;
    let ground = read_ground_points(args)?;
    validate_layout(LAYOUT)?;
    let placement =
        placement_of(args.map_id, LAYOUT).map_err(|error| CliError::Usage(error.to_string()))?;
    let threads = run_threads(settings);
    let cache = CollisionCacheSettings::from_settings(settings, threads);
    let name = placement.internal_name;

    let map_listfile = load_listfile(settings, name)?;
    let wdt_path = format!("world/maps/{name}/{name}.wdt");
    let wdt_fdid = resolve_wdt(&placement, &map_listfile, &wdt_path)?;
    let model_listfile = Arc::new(load_model_listfile(settings)?);
    let (context, gather_settings) = read_liquid_types(settings)?;
    let inputs = CascCollisionInputs::open(
        &settings.wow_root,
        &settings.wow_product,
        model_listfile,
        args.map_id,
        wdt_fdid,
        cache,
    )?;
    let all_adts = inputs.adts();
    let tiles = select_tiles(requested, &all_adts)?;
    tracing::info!(
        event = "collision.check.start",
        map_id = args.map_id,
        tiles = tiles.len() as u64
    );

    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(threads)
        .build()
        .map_err(|error| CliError::Import(format!("thread pool failed: {error}")))?;
    let object_tiles = pool
        .install(|| inputs.object_tiles(None))
        .map_err(|error| CliError::Import(error.to_string()))?;
    let mut report = CheckReport::new(args.map_id);
    let listing = export_listing(args.export_obj, &object_tiles)?;
    for object_tile in object_tiles
        .iter()
        .filter(|tile| tiles.contains(&tile.tile))
    {
        let raw_scales: Vec<u16> = object_tile.m2.iter().map(|entry| entry.raw_scale).collect();
        report.add_observations(&observe_scales(&object_tile.wmo, &raw_scales));
    }
    let index_started = Instant::now();
    let limits = CollisionLimits::default();
    prefetch_models(&pool, &inputs, &object_tiles);
    let (index, index_report) = build_placement_index(args.map_id, object_tiles, &inputs, &limits)
        .map_err(|error| CliError::Import(error.to_string()))?;
    let index_ms = whole_ms(index_started);
    report.add_index(&index_report, index_ms);
    let logged_models = Mutex::new(HashSet::new());
    log_index_built(&index_report, index_ms, &logged_models);

    let report = Mutex::new(report);
    let placements = Mutex::new(BTreeMap::new());
    let warm = warm_tiles(&tiles);
    let job = TileJob {
        inputs: &inputs,
        index: &index,
        settings: &gather_settings,
        context: &context,
        ground: &ground,
        warm: &warm,
        report: &report,
        placements: &placements,
        logged_models: &logged_models,
        map_id: args.map_id,
    };
    for band in tile_bands(&tiles) {
        pool.install(|| band.par_iter().for_each(|tile| job.process(*tile)));
    }
    let model_obs = pool.install(|| {
        observe_models(
            &inputs,
            &locked(&placements),
            &context,
            args.tiles.is_some(),
        )
    });
    let mut report = report.into_inner().unwrap_or_else(PoisonError::into_inner);
    report.add_observations(&model_obs);
    report.set_cache(inputs.cache_stats());
    let document = report.finish();
    write_report(&document, &args.out)?;
    if let Some(unique_id) = args.export_obj {
        export_obj(&inputs, &index, &gather_settings, args, &listing, unique_id)?;
    }
    tracing::info!(
        event = "collision.check.done",
        duration_ms = whole_ms(started),
        out = %args.out.display()
    );
    Ok(())
}

/// Logs the built placement index and each model it skipped.
fn log_index_built(
    report: &PlacementReport,
    index_ms: u64,
    logged_models: &Mutex<HashSet<ModelRef>>,
) {
    tracing::info!(
        event = "collision.index.built",
        placements = u64::from(report.placements),
        duplicates = u64::from(report.duplicates),
        conflicts = report.conflicts.len() as u64,
        duration_ms = index_ms
    );
    for skipped in &report.skipped_models {
        if locked(logged_models).insert(skipped.model.clone()) {
            log_skipped_model(skipped);
        }
    }
}

/// Writes `collision-check.json` atomically into the output folder, which is created when missing.
///
/// # Errors
///
/// Returns [`CliError::Import`] when the report cannot be encoded and [`CliError::Io`] when it cannot be written.
fn write_report(document: &Value, out: &Path) -> Result<(), CliError> {
    let bytes = serde_json::to_vec_pretty(document)
        .map_err(|error| CliError::Import(format!("report encoding failed: {error}")))?;
    write_atomic(&out.join("collision-check.json"), &bytes)
}

/// Reads and parses the `--ground-points` file, when given.
///
/// # Errors
///
/// Returns [`CliError::Io`] when the file cannot be read and [`CliError::Usage`] for a bad header or line.
fn read_ground_points(args: &CollisionCheckArgs) -> Result<Vec<GroundPoint>, CliError> {
    let Some(path) = &args.ground_points else {
        return Ok(Vec::new());
    };
    let text = fs::read_to_string(path).map_err(|source| CliError::Io {
        path: path.display().to_string(),
        source,
    })?;
    parse_ground_points(&text)
}

/// Sizes the thread pool of the run from the CPU count and the available memory.
fn run_threads(settings: &Settings) -> usize {
    let cpus = std::thread::available_parallelism().map_or(1, std::num::NonZero::get);
    let meminfo = fs::read_to_string("/proc/meminfo").ok();
    let available = meminfo.as_deref().and_then(parse_mem_available);
    let cache = CollisionCacheSettings::from_settings(settings, 1);
    collision_threads(cpus, available, &cache)
}

/// Reads the `LiquidType` table and builds the gather settings.
///
/// # Errors
///
/// Returns the install and table errors, and [`CliError::Import`] when the hazard sets disagree with the table; each
/// disagreement is logged as `collision.hazard_sets.mismatch`.
fn read_liquid_types(settings: &Settings) -> Result<(LiquidContext, GatherSettings), CliError> {
    let (mut storage, _) = open_install(&settings.wow_root, &settings.wow_product)?;
    let bytes = storage.read_fdid(LIQUID_TYPE.file_data_id)?;
    let decoded = decode_liquid_types(&bytes)
        .map_err(|errors| CliError::Read(WowReadError::Table(errors)))?;
    let facts: Vec<LiquidTypeFacts> = liquid_type_facts(&decoded.rows)?;
    let context = LiquidContext {
        material_by_type: decoded
            .rows
            .iter()
            .map(|row| (row.id, row.material_id))
            .collect(),
    };
    match GatherSettings::new(CollisionLimits::default(), &facts) {
        Ok(gather) => Ok((context, gather)),
        Err(mismatches) => {
            for mismatch in &mismatches {
                tracing::error!(
                    event = "collision.hazard_sets.mismatch",
                    set = ?mismatch.set,
                    id = mismatch.id,
                    problem = ?mismatch.problem
                );
            }
            Err(CliError::Import(format!(
                "{} hazard-set mismatch(es) against the LiquidType table",
                mismatches.len()
            )))
        }
    }
}

/// Picks the tiles to gather.
///
/// # Errors
///
/// Returns [`CliError::Usage`] naming every requested tile that the WDT does not list.
fn select_tiles(
    requested: Option<Vec<AdtCoord>>,
    all_adts: &[AdtCoord],
) -> Result<Vec<AdtCoord>, CliError> {
    let Some(requested) = requested else {
        return Ok(all_adts.to_vec());
    };
    let known: HashSet<AdtCoord> = all_adts.iter().copied().collect();
    let missing: Vec<String> = requested
        .iter()
        .filter(|tile| !known.contains(tile))
        .map(|tile| tile_id(*tile))
        .collect();
    if !missing.is_empty() {
        return Err(CliError::Usage(format!(
            "--tiles names ADTs that the WDT does not list: {}",
            missing.join(", ")
        )));
    }
    Ok(requested)
}

/// Finds the tiles whose object file lists a unique id, for `--export-obj`.
///
/// # Errors
///
/// Returns [`CliError::Usage`] when no tile lists the id.
fn export_listing(
    unique_id: Option<u32>,
    object_tiles: &[bakers::collision::ObjectTile],
) -> Result<Vec<AdtCoord>, CliError> {
    let Some(unique_id) = unique_id else {
        return Ok(Vec::new());
    };
    let tiles: Vec<AdtCoord> = object_tiles
        .iter()
        .filter(|tile| {
            tile.wmo.iter().any(|entry| entry.unique_id == unique_id)
                || tile.m2.iter().any(|entry| entry.unique_id == unique_id)
        })
        .map(|tile| tile.tile)
        .collect();
    if tiles.is_empty() {
        return Err(CliError::Usage(format!(
            "--export-obj {unique_id}: no ADT lists that unique id"
        )));
    }
    Ok(tiles)
}

/// Gathers the tiles that list a placement and writes its triangles as OBJ.
///
/// # Errors
///
/// Returns [`CliError::Import`] when a listing tile cannot be gathered, and [`CliError::Io`] when the file cannot be
/// written.
fn export_obj(
    inputs: &CascCollisionInputs,
    index: &bakers::collision::PlacementIndex,
    settings: &GatherSettings,
    args: &CollisionCheckArgs,
    listing: &[AdtCoord],
    unique_id: u32,
) -> Result<(), CliError> {
    let mut gathered = Vec::with_capacity(listing.len());
    for tile in listing {
        let request = TileRequest {
            map_id: args.map_id,
            tile: *tile,
            core: tile.bounds(),
            border_yd: 0.0,
        };
        let collision = gather_tile(inputs, index, &request, settings)
            .map_err(|error| CliError::Import(format!("export gather failed: {error}")))?;
        gathered.push(collision);
    }
    let text = obj_text(&gathered, unique_id);
    let path: &Path = &args.out;
    write_atomic(
        &path.join(format!("collision-{unique_id}.obj")),
        text.as_bytes(),
    )
}

/// Observes every WMO and M2 model of the placements gathered in the requested tiles.
fn observe_models<I: ObservedInputs + Sync>(
    inputs: &I,
    placements: &BTreeMap<u32, PlacementRow>,
    context: &LiquidContext,
    run_normals: bool,
) -> TileObservations {
    let known: HashSet<u32> = context.material_by_type.keys().copied().collect();
    let wmo_rows: Vec<&PlacementRow> = placements
        .values()
        .filter(|row| row.kind == PlacementKind::Wmo)
        .collect();
    let wmo_files: BTreeSet<u32> = wmo_rows.iter().map(|row| row.file_id).collect();
    let roots: Vec<(u32, WmoRootFindings)> = wmo_files
        .par_iter()
        .map(|file_id| {
            (
                *file_id,
                observe_wmo_root(inputs, *file_id, &known, run_normals),
            )
        })
        .collect();
    let mut obs = TileObservations::default();
    let mut unresolved: HashMap<u32, Vec<u16>> = HashMap::new();
    for (file_id, findings) in roots {
        obs.merge(findings.observations);
        unresolved.insert(file_id, findings.unresolved_groups);
    }
    let per_placement: Vec<(TileObservations, Vec<u32>)> = wmo_rows
        .par_iter()
        .map(|row| observe_wmo_placement(inputs, row))
        .collect();
    let mut m2_files: BTreeSet<u32> = placements
        .values()
        .filter(|row| row.kind == PlacementKind::M2)
        .map(|row| row.file_id)
        .collect();
    for (placement_obs, doodad_models) in per_placement {
        obs.merge(placement_obs);
        m2_files.extend(doodad_models);
    }
    for row in &wmo_rows {
        for group in unresolved.get(&row.file_id).into_iter().flatten() {
            tracing::warn!(
                event = "collision.liquid.unresolved",
                unique_id = row.unique_id,
                group = *group
            );
        }
    }
    let m2_obs: Vec<TileObservations> = m2_files
        .par_iter()
        .map(|file_id| observe_m2_model(inputs, *file_id))
        .collect();
    for item in m2_obs {
        obs.merge(item);
    }
    obs
}

#[cfg(test)]
#[allow(
    clippy::cast_possible_truncation,
    reason = "synthetic coordinates narrow to f32"
)]
mod tests {
    use bakers::collision::FloorSource;
    use bakers::collision::{
        LiquidCell, LiquidClass, LiquidSource, PlacementKind, TileCollisionStats, TriangleSource,
    };
    use wowread::adt_terrain::MCVT_VERTICES;
    use wowread::world_frame::HorizontalBox;

    use super::*;
    use crate::collision_inputs::ADT_CACHE_MAX_ENTRIES;

    fn tile() -> AdtCoord {
        AdtCoord { x: 30, y: 31 }
    }

    fn placement_row(unique_id: u32, kind: PlacementKind) -> PlacementRow {
        PlacementRow {
            kind,
            unique_id,
            file_id: 77,
            position: [0.0; 3],
            rotation_deg: [0.0; 3],
            scale: 1.0,
            raw_scale: 1024,
            flags: 0,
            doodad_set: 0,
            stored_bounds: None,
            stored_extent_yd: None,
            collision_bounds: ([0.0; 3], [0.0; 3]),
        }
    }

    /// A tile with one terrain triangle (up) and one M2 triangle that stands 0.5 yd above it.
    fn synthetic_collision() -> TileCollision {
        let bounds = tile().bounds();
        let (x, y) = (bounds.max_x - 10.0, bounds.max_y - 10.0);
        let vertex = |dx: f64, dy: f64, z: f32| [(x - dx) as f32, (y - dy) as f32, z];
        TileCollision {
            map_id: 1,
            tile: tile(),
            core: bounds,
            bounds,
            vertices: vec![
                vertex(0.0, 0.0, 10.0),
                vertex(5.0, 0.0, 10.0),
                vertex(0.0, 5.0, 10.0),
                vertex(1.0, 1.0, 10.5),
                vertex(2.0, 1.0, 11.5),
                vertex(1.0, 2.0, 11.5),
            ],
            triangles: vec![[0, 1, 2], [3, 4, 5]],
            sources: vec![
                TriangleSource::Terrain {
                    tile: tile(),
                    chunk: 0,
                    cell: 0,
                    fan: 0,
                    impassable: false,
                },
                TriangleSource::M2 {
                    placement: 0,
                    triangle: 0,
                },
            ],
            placements: vec![placement_row(9001, PlacementKind::M2)],
            liquids: vec![LiquidCell {
                outline: [[0.0; 2]; 4],
                surface_z: [1.0; 4],
                floor_z: [0.5, 0.5, 2.0, 0.5],
                floor_source: [FloorSource::Terrain; 4],
                liquid_type: 1,
                class: LiquidClass::Water,
                fatigue: false,
                source: LiquidSource::Adt {
                    tile: tile(),
                    chunk: 0,
                    layer: 0,
                    cell: 0,
                },
            }],
            impassable_chunks: Vec::new(),
            hole_chunks: Vec::new(),
            input_files: Vec::new(),
            stats: TileCollisionStats::default(),
        }
    }

    fn index_report() -> PlacementReport {
        PlacementReport {
            placements: 4,
            duplicates: 1,
            conflicts: vec![123],
            m2_without_collision: 0,
            skipped_models: Vec::new(),
            modf_flag_0x80: 0,
            doodad_set_out_of_range: 0,
            listing_misses: 0,
            listing_miss_records: Vec::new(),
        }
    }

    fn all_keys_observations() -> TileObservations {
        let mut obs = TileObservations::default();
        for key in CHECK_KEYS {
            obs.sum(key, "sample", 1);
            obs.mention(key, "30_31");
        }
        obs
    }

    #[test]
    fn the_report_has_every_key_with_counts_pass_and_worst() {
        let mut report = CheckReport::new(1);
        report.add_index(&index_report(), 5);
        report.add_tile(&synthetic_collision(), &all_keys_observations());
        let document = report.finish();
        for key in CHECK_KEYS {
            let check = &document[key];
            assert!(check["counts"].is_object(), "{key} counts");
            assert!(check.get("pass").is_some(), "{key} pass");
            assert!(check["worst"].is_array(), "{key} worst");
        }
        for key in ["mapId", "tiles", "gatherErrors", "cache"] {
            assert!(document.get(key).is_some(), "{key}");
        }
    }

    #[test]
    fn worst_lists_only_strings_that_are_not_floats() {
        let mut report = CheckReport::new(1);
        report.add_index(&index_report(), 5);
        report.add_tile(&synthetic_collision(), &all_keys_observations());
        let document = report.finish();
        for key in CHECK_KEYS {
            for id in document[key]["worst"].as_array().unwrap() {
                let text = id.as_str().expect("worst holds strings");
                assert!(!text.contains('.'), "{key}: {text}");
            }
        }
    }

    #[test]
    fn a_limit_exceeded_tile_is_counted_and_fails_t1() {
        let mut report = CheckReport::new(1);
        let error = CollisionError::LimitExceeded {
            tile: tile(),
            what: "terrain triangles",
            value: 9,
            limit: 3,
        };
        report.add_gather_error(tile(), &error);
        let document = report.finish();
        assert_eq!(document["gatherErrors"]["limitExceeded"]["count"], 1);
        assert_eq!(
            document["gatherErrors"]["limitExceeded"]["worst"][0],
            "30_31"
        );
        assert_eq!(document["T1"]["pass"], false);
        assert_eq!(document["T1"]["worst"][0], "30_31");
    }

    #[test]
    fn any_limit_exceeded_tile_fails_t1_even_when_it_is_not_the_triangle_cap() {
        let mut report = CheckReport::new(1);
        let error = CollisionError::LimitExceeded {
            tile: tile(),
            what: "placements",
            value: 9,
            limit: 3,
        };
        report.add_gather_error(tile(), &error);
        let document = report.finish();
        assert_eq!(document["T1"]["pass"], false);
        assert_eq!(document["T1"]["counts"]["adts_above_cap"], 0);
    }

    #[test]
    fn an_unknown_liquid_type_fails_r19() {
        let mut report = CheckReport::new(1);
        let error = CollisionError::UnknownLiquidType {
            tile: tile(),
            id: 4242,
        };
        report.add_gather_error(tile(), &error);
        let document = report.finish();
        assert_eq!(document["R19"]["pass"], false);
        assert_eq!(document["R19"]["worst"][0], "4242");
        assert_eq!(document["gatherErrors"]["unknownLiquidType"]["count"], 1);
    }

    #[test]
    fn index_conflicts_fail_r8_and_floor_above_surface_is_counted() {
        let mut report = CheckReport::new(1);
        report.add_index(&index_report(), 5);
        report.add_tile(&synthetic_collision(), &TileObservations::default());
        let document = report.finish();
        assert_eq!(document["R8"]["pass"], false);
        assert_eq!(document["R8"]["worst"][0], "123");
        assert_eq!(document["R23"]["counts"]["corners_floor_above_surface"], 1);
        assert_eq!(document["R21"]["counts"]["triangles_m2"], 1);
        assert_eq!(document["R21"]["counts"]["triangles_terrain"], 1);
    }

    #[test]
    fn warm_p95_above_the_budget_fails_t1() {
        let mut report = CheckReport::new(1);
        let obs = TileObservations {
            cold_ms: Some(400),
            warm_ms: Some(300),
            ..TileObservations::default()
        };
        report.add_observations(&obs);
        assert_eq!(report.finish()["T1"]["pass"], false);
    }

    #[test]
    fn t1_passes_inside_every_budget() {
        let mut report = CheckReport::new(1);
        report.add_index(&index_report(), 10);
        let obs = TileObservations {
            cold_ms: Some(40),
            warm_ms: Some(20),
            ..TileObservations::default()
        };
        report.add_observations(&obs);
        assert_eq!(report.finish()["T1"]["pass"], true);
    }

    #[test]
    fn tiles_parse_and_dedupe_in_row_order() {
        let tiles = parse_tiles("31_30,2_1,2_1").unwrap();
        assert_eq!(tiles, [AdtCoord { x: 2, y: 1 }, AdtCoord { x: 31, y: 30 }]);
    }

    #[test]
    fn bad_tile_tokens_are_one_usage_error_naming_each_token() {
        for bad in ["64_0", "0_64", "12", "a_b", "1_2_3", "", "-1_5"] {
            let error = parse_tiles(bad).unwrap_err();
            assert!(matches!(error, CliError::Usage(_)), "{bad}");
        }
        let error = parse_tiles("1_1,99_1,x").unwrap_err().to_string();
        assert!(error.contains("99_1") && error.contains('x'));
    }

    #[test]
    fn ground_points_parse_with_the_required_header() {
        let points = parse_ground_points("id,x,y,z\n7,100.5,-20,3\n\n8,1,2,3\n").unwrap();
        assert_eq!(points.len(), 2);
        assert_eq!(points[0].id, 7);
        assert!((points[0].x - 100.5).abs() < f64::EPSILON);
    }

    #[test]
    fn ground_points_reject_a_bad_header_and_bad_lines() {
        assert!(parse_ground_points("x,y,z,id\n1,2,3,4\n").is_err());
        assert!(parse_ground_points("").is_err());
        let error = parse_ground_points("id,x,y,z\n1,2,3\n2,nan,1,1\nq,1,1,1\n").unwrap_err();
        let text = error.to_string();
        assert!(text.contains('2') && text.contains('3') && text.contains('4'));
    }

    #[test]
    fn mem_available_reads_kilobytes() {
        let text = "MemTotal: 100 kB\nMemAvailable:   2048 kB\n";
        assert_eq!(parse_mem_available(text), Some(2048 * 1024));
        assert_eq!(parse_mem_available("MemTotal: 5 kB\n"), None);
        assert_eq!(parse_mem_available("MemAvailable: x kB\n"), None);
    }

    fn cache(model_mib: usize) -> CollisionCacheSettings {
        CollisionCacheSettings {
            adt_cache_max_entries: ADT_CACHE_MAX_ENTRIES,
            model_cache_bytes: model_mib * 1024 * 1024,
            storages: 1,
        }
    }

    #[test]
    fn threads_follow_memory_and_never_drop_below_one() {
        let gib = 1024u64 * 1024 * 1024;
        let reserved_mib = 512 + 288;
        let free =
            |mib: u64| Some(u64::try_from(reserved_mib).unwrap() * 1024 * 1024 + mib * 1024 * 1024);
        assert_eq!(collision_threads(24, free(64 * 5), &cache(512)), 5);
        assert_eq!(collision_threads(4, free(64 * 50), &cache(512)), 4);
        assert_eq!(collision_threads(24, Some(gib / 4), &cache(512)), 1);
        assert_eq!(collision_threads(24, None, &cache(512)), 24);
        assert_eq!(collision_threads(0, None, &cache(512)), 1);
    }

    #[test]
    fn tile_bands_group_three_adt_rows() {
        let tiles = [
            AdtCoord { x: 5, y: 4 },
            AdtCoord { x: 1, y: 0 },
            AdtCoord { x: 9, y: 2 },
            AdtCoord { x: 2, y: 3 },
        ];
        let bands = tile_bands(&tiles);
        assert_eq!(bands.len(), 2);
        assert_eq!(bands[0], [AdtCoord { x: 1, y: 0 }, AdtCoord { x: 9, y: 2 }]);
        assert_eq!(bands[1], [AdtCoord { x: 2, y: 3 }, AdtCoord { x: 5, y: 4 }]);
    }

    fn flat_chunk(tile: AdtCoord, index_x: u8, index_y: u8, height: f32) -> TerrainChunk {
        let (corner_x, corner_y) = tile.corner();
        TerrainChunk {
            index_x,
            index_y,
            flags: 0,
            area_id: 0,
            header_position: [
                (corner_x - f64::from(index_y) * CHUNK_YD) as f32,
                (corner_y - f64::from(index_x) * CHUNK_YD) as f32,
                height,
            ],
            mcvt: [0.0; MCVT_VERTICES],
            holes_high: [0; 8],
            holes_low: 0,
            has_mcvt: true,
        }
    }

    fn terrain_of(chunks: Vec<TerrainChunk>) -> AdtTerrain {
        AdtTerrain {
            chunks,
            file_order_mismatches: 0,
            chunks_without_mcvt: 0,
        }
    }

    fn tally(obs: &TileObservations, check: &str, name: &str) -> u64 {
        obs.tallies
            .iter()
            .filter(|tally| tally.check == check && tally.name == name)
            .map(|tally| tally.value)
            .sum()
    }

    #[test]
    fn flat_terrain_passes_position_edges_and_fan_normals() {
        let chunks = vec![flat_chunk(tile(), 0, 0, 5.0), flat_chunk(tile(), 1, 0, 5.0)];
        let obs = observe_terrain(tile(), &terrain_of(chunks), None, None);
        assert_eq!(tally(&obs, "R1", "chunks"), 2);
        assert_eq!(tally(&obs, "R1", "within"), 2);
        assert_eq!(tally(&obs, "R2", "edge_pairs"), 9);
        assert_eq!(tally(&obs, "R2", "edge_equal"), 9);
        assert_eq!(tally(&obs, "R2", "fan_triangles"), 512);
        assert_eq!(tally(&obs, "R2", "fan_up"), 512);
    }

    #[test]
    fn a_misplaced_chunk_and_a_height_step_are_reported() {
        let mut moved = flat_chunk(tile(), 0, 0, 5.0);
        moved.header_position[0] += 1.0;
        let high = flat_chunk(tile(), 1, 0, 9.0);
        let obs = observe_terrain(tile(), &terrain_of(vec![moved, high]), None, None);
        assert_eq!(tally(&obs, "R1", "within"), 1);
        assert_eq!(tally(&obs, "R2", "edge_equal"), 0);
        assert!(
            obs.mentions
                .iter()
                .any(|m| m.check == "R1" && m.id == "30_31:0")
        );
    }

    #[test]
    fn high_res_holes_with_low_bits_fail_r3() {
        let mut chunk = flat_chunk(tile(), 0, 0, 0.0);
        chunk.flags = MCNK_FLAG_HIGH_RES_HOLES;
        chunk.holes_low = 1;
        let obs = observe_terrain(tile(), &terrain_of(vec![chunk]), None, None);
        assert_eq!(tally(&obs, "R3", "holes_low_with_flag"), 1);
    }

    #[test]
    fn ground_points_match_the_highest_surface_below_the_reach() {
        let collision = synthetic_collision();
        let bounds = tile().bounds();
        let (x, y) = (bounds.max_x - 10.5, bounds.max_y - 10.5);
        let points = [
            GroundPoint {
                id: 1,
                x,
                y,
                z: 10.0,
            },
            GroundPoint {
                id: 2,
                x,
                y,
                z: 30.0,
            },
            GroundPoint {
                id: 3,
                x: 0.0,
                y: 0.0,
                z: 0.0,
            },
        ];
        let obs = observe_ground(&collision, &points);
        assert_eq!(tally(&obs, "R5", "points"), 2);
        assert_eq!(tally(&obs, "R5", "within_3yd"), 1);
        assert!(obs.mentions.iter().any(|m| m.check == "R5" && m.id == "2"));
    }

    #[test]
    fn an_upright_m2_resting_on_the_terrain_is_within_two_yards() {
        let obs = observe_m2_bases(&synthetic_collision());
        assert_eq!(tally(&obs, "R17", "m2_upright"), 1);
        assert_eq!(tally(&obs, "R17", "within_2yd"), 1);
    }

    #[test]
    fn a_tilted_m2_is_not_checked() {
        let mut collision = synthetic_collision();
        collision.placements[0].rotation_deg = [30.0, 0.0, 0.0];
        assert!(observe_m2_bases(&collision).tallies.is_empty());
    }

    #[test]
    fn scales_count_unflagged_odd_raw_scales_and_zero_doodad_scales() {
        let entry = |flags: u16, raw_scale: u16, unique_id: u32| ModfEntry {
            file_data_id: Some(1),
            name_path: None,
            unique_id,
            position: [0.0; 3],
            rotation_deg: [0.0; 3],
            bounds_min: [0.0; 3],
            bounds_max: [0.0; 3],
            scale: 1.0,
            raw_scale,
            flags,
            doodad_set: 0,
            name_set: 0,
        };
        let modf = [
            entry(0, 1024, 1),
            entry(0, 777, 2),
            entry(0x4, 777, 3),
            entry(0, 0, 4),
        ];
        let obs = observe_scales(&modf, &[0, 1024, 0]);
        assert_eq!(tally(&obs, "R6", "modf_scale_violations"), 1);
        assert_eq!(tally(&obs, "R6", "mddf_zero_scale"), 2);
        assert!(obs.mentions.iter().any(|m| m.check == "R6" && m.id == "2"));
    }

    #[test]
    fn deep_cells_are_bucketed_by_steps_to_the_shore() {
        let instance = wowread::mh2o::LiquidInstance {
            chunk: 0,
            layer: 0,
            liquid_type: 5,
            liquid_object: None,
            min_height: 0.0,
            max_height: 0.0,
            rect: [0, 0, 8, 8],
            exists: u64::MAX,
            format: None,
            heights: None,
            attributes: Some(wowread::mh2o::LiquidAttributes {
                fishable: 0,
                deep: 1 << 27,
            }),
        };
        let liquids = AdtLiquids {
            instances: vec![instance],
            stats: wowread::mh2o::Mh2oStats::default(),
        };
        let obs = observe_deep(&liquids);
        assert_eq!(tally(&obs, "mh2oDeep", "type_5_deep"), 1);
        assert_eq!(tally(&obs, "mh2oDeep", "type_5_steps_0"), 15);
        assert_eq!(tally(&obs, "mh2oDeep", "type_5_steps_1"), 13);
        assert_eq!(tally(&obs, "mh2oDeep", "type_5_steps_3"), 9);
    }

    #[test]
    fn the_bounding_box_helper_keeps_the_core_box() {
        let bounds = HorizontalBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 1.0,
            max_y: 1.0,
        };
        assert!(is_inside([0.5, 0.5, 0.0], &([0.0; 3], [1.0; 3]), 0.0));
        assert!(!is_inside([1.5, 0.5, 0.0], &([0.0; 3], [1.0; 3]), 0.0));
        assert!(is_inside([1.5, 0.5, 0.0], &([0.0; 3], [1.0; 3]), 0.6));
        assert!(bounds.min_x <= bounds.max_x);
    }

    fn check_data(pairs: &[(&str, u64)]) -> CheckData {
        let mut data = CheckData::default();
        for (name, value) in pairs {
            data.counts.insert((*name).to_owned(), *value);
        }
        data
    }

    type Counters = Vec<(&'static str, u64)>;

    type ThresholdCase = (&'static str, Counters, Counters);

    /// Cases of the terrain and scale checks: key, counters that pass, counters that fail.
    fn terrain_threshold_cases() -> Vec<ThresholdCase> {
        vec![
            (
                "R1",
                vec![("chunks", 10), ("within", 10)],
                vec![("chunks", 10), ("within", 9)],
            ),
            (
                "R2",
                vec![
                    ("edge_pairs", 1000),
                    ("edge_equal", 999),
                    ("fan_triangles", 4),
                    ("fan_up", 4),
                ],
                vec![
                    ("edge_pairs", 1000),
                    ("edge_equal", 998),
                    ("fan_triangles", 4),
                    ("fan_up", 4),
                ],
            ),
            (
                "R3",
                vec![("holes_low_with_flag", 0)],
                vec![("holes_low_with_flag", 1)],
            ),
            (
                "R5",
                vec![("points", 1000), ("within_3yd", 900)],
                vec![("points", 1000), ("within_3yd", 899)],
            ),
            (
                "R6",
                vec![("modf_scale_violations", 0), ("mddf_zero_scale", 0)],
                vec![("modf_scale_violations", 0), ("mddf_zero_scale", 1)],
            ),
            (
                "R7",
                vec![("faces", 1000), ("faces_within_1yd", 990)],
                vec![("faces", 1000), ("faces_within_1yd", 989)],
            ),
        ]
    }

    /// Cases of the model checks: key, counters that pass, counters that fail.
    fn model_threshold_cases() -> Vec<ThresholdCase> {
        vec![
            (
                "R10",
                vec![("faces", 1000), ("agreeing", 990)],
                vec![("faces", 1000), ("agreeing", 989)],
            ),
            (
                "R11",
                vec![("vertices", 1000), ("inside_slot_bounds", 999)],
                vec![("vertices", 1000), ("inside_slot_bounds", 998)],
            ),
            (
                "R13",
                vec![
                    ("off_diagonal", 0),
                    ("unresolved", 0),
                    ("mliq_vertices", 100),
                    ("mliq_inside_bbox", 99),
                ],
                vec![
                    ("off_diagonal", 1),
                    ("unresolved", 0),
                    ("mliq_vertices", 100),
                    ("mliq_inside_bbox", 100),
                ],
            ),
            (
                "R14",
                vec![("gl15_multi_nibble", 0)],
                vec![("gl15_multi_nibble", 1)],
            ),
            (
                "R15",
                vec![
                    ("quats", 1000),
                    ("quat_norm_ok", 999),
                    ("origins", 100),
                    ("origins_inside", 99),
                    ("modf_flag_0x80", 0),
                ],
                vec![
                    ("quats", 1000),
                    ("quat_norm_ok", 1000),
                    ("origins", 100),
                    ("origins_inside", 100),
                    ("modf_flag_0x80", 1),
                ],
            ),
            (
                "R16",
                vec![("models", 3), ("parse_error", 0)],
                vec![("models", 3), ("parse_error", 1)],
            ),
            (
                "R17",
                vec![("m2_with_terrain", 10), ("within_2yd", 9)],
                vec![("m2_with_terrain", 10), ("within_2yd", 8)],
            ),
            (
                "R18",
                vec![("instances", 2), ("format_m1_HeightDepth", 2)],
                vec![("format_m1_HeightDepth", 1), ("format_m1_HeightUv", 1)],
            ),
            (
                "R19",
                vec![("ids_without_row", 0), ("mh2o_type_1", 1)],
                vec![("ids_without_row", 1)],
            ),
            (
                "R22",
                vec![("gather_skipped", 0), ("tiles_touched", 0)],
                vec![("gather_skipped", 2)],
            ),
            (
                "R23",
                vec![("floor_fallbacks", 0), ("corners_floor_above_surface", 1)],
                vec![("floor_fallbacks", 1)],
            ),
        ]
    }

    #[test]
    fn r13_flips_on_the_mliq_inside_bbox_ratio_alone() {
        let with_inside = |inside: u64| {
            check_data(&[
                ("off_diagonal", 0),
                ("unresolved", 0),
                ("mliq_vertices", 100),
                ("mliq_inside_bbox", inside),
            ])
        };
        assert_eq!(verdict("R13", &with_inside(99), true), Some(true));
        assert_eq!(verdict("R13", &with_inside(98), true), Some(false));
    }

    #[test]
    fn t1_flips_at_its_literal_thresholds() {
        let with = |name: &'static str, value: u64| check_data(&[(name, value)]);
        let cases: [(&str, u64, u64); 3] = [
            ("warm_p95_ms", 250, 251),
            ("index_ms", 60_000, 60_001),
            ("heap_bytes_max", 67_108_864, 67_108_865),
        ];
        for (name, passing, failing) in cases {
            assert_eq!(
                verdict("T1", &with(name, passing), true),
                Some(true),
                "{name}"
            );
            assert_eq!(
                verdict("T1", &with(name, failing), true),
                Some(false),
                "{name}"
            );
        }
    }

    #[test]
    fn every_check_flips_its_pass_at_the_threshold() {
        let cases = [terrain_threshold_cases(), model_threshold_cases()].concat();
        for (key, passing, failing) in cases {
            assert_eq!(
                verdict(key, &check_data(&passing), true),
                Some(true),
                "{key} passes"
            );
            assert_eq!(
                verdict(key, &check_data(&failing), true),
                Some(false),
                "{key} fails"
            );
        }
    }

    #[test]
    fn a_mohd_count_differing_from_the_modd_entries_is_tallied_and_listed() {
        let different = observe_doodad_count(77, 7, 2);
        assert_eq!(tally(&different, "R15", "doodad_count_matches"), 0);
        assert_eq!(tally(&different, "R15", "doodad_count_mismatch"), 1);
        assert_eq!(different.mentions.len(), 1);
        assert_eq!(different.mentions[0].id, "77");
        let equal = observe_doodad_count(77, 2, 2);
        assert_eq!(tally(&equal, "R15", "doodad_count_matches"), 1);
        assert_eq!(tally(&equal, "R15", "doodad_count_mismatch"), 0);
        assert!(equal.mentions.is_empty());
    }

    /// Replaces one counter of the passing case of a check.
    fn passing_with(key: &str, name: &str, value: u64) -> CheckData {
        let cases = [terrain_threshold_cases(), model_threshold_cases()].concat();
        let (_, passing, _) = cases
            .into_iter()
            .find(|(case_key, _, _)| *case_key == key)
            .expect("the check has a threshold case");
        let mut data = check_data(&passing);
        data.counts.insert(name.to_owned(), value);
        data
    }

    #[test]
    fn each_verdict_clause_fails_its_check_alone() {
        let clauses: [(&str, &str, u64); 11] = [
            ("R2", "fan_up", 3),
            ("R2", "neighbour_errors", 1),
            ("R6", "modf_scale_violations", 1),
            ("R13", "unresolved", 1),
            ("R15", "quat_norm_ok", 998),
            ("R15", "origins_inside", 98),
            ("R18", "inference_failures", 1),
            ("R18", "object_id_non_full_rect", 1),
            ("R18", "no_vertex_data_min_ne_max", 1),
            ("R7", "faces_within_1yd", 989),
            ("R16", "parse_error", 1),
        ];
        for (key, name, value) in clauses {
            assert_eq!(
                verdict(key, &passing_with(key, name, value), true),
                Some(false),
                "{key} fails on {name}"
            );
        }
        assert_eq!(
            verdict("R2", &passing_with("R2", "fan_up", 4), true),
            Some(true)
        );
    }

    #[test]
    fn a_listing_check_has_no_pass_even_with_counters() {
        assert_eq!(
            verdict("R4", &check_data(&[("chunks", 5), ("holes", 2)]), true),
            None
        );
        let mut obs = TileObservations::default();
        obs.sum("R4", "chunks", 5);
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        let document = report.finish();
        assert!(document["R4"]["pass"].is_null());
        assert_eq!(document["R4"]["counts"]["chunks"], 5);
    }

    /// In-memory inputs for the model observers.
    #[derive(Default)]
    struct FakeInputs {
        root: Option<Arc<bakers::collision::WmoRootInput>>,
        m2: FakeM2,
        root_bytes: Option<Vec<u8>>,
        adt_fails: bool,
        groups: Vec<Arc<wowread::wmo_collision::WmoGroupCollision>>,
        group_bytes: Vec<(u32, Vec<u8>)>,
    }

    /// What the fake gives for an M2.
    #[derive(Default)]
    enum FakeM2 {
        #[default]
        Missing,
        ParseFails,
        Encrypted,
        NoCollision,
    }

    fn format_read_error(model: &ModelRef) -> CollisionError {
        CollisionError::Read {
            model: model.clone(),
            source: WowReadError::Format("synthetic".to_owned()),
        }
    }

    impl CollisionInputs for FakeInputs {
        fn adt(
            &self,
            _map_id: u32,
            tile: AdtCoord,
        ) -> Result<Option<Arc<bakers::collision::AdtCollision>>, CollisionError> {
            if self.adt_fails {
                return Err(CollisionError::Adt {
                    tile,
                    source: WowReadError::Format("synthetic".to_owned()),
                });
            }
            Ok(None)
        }

        fn wmo_root(
            &self,
            model: &ModelRef,
        ) -> Result<Option<Arc<bakers::collision::WmoRootInput>>, CollisionError> {
            match &self.root {
                Some(root) => Ok(Some(Arc::clone(root))),
                None => Err(format_read_error(model)),
            }
        }

        fn wmo_group(
            &self,
            _root: &bakers::collision::WmoRootInput,
            group: u16,
        ) -> Result<Option<Arc<wowread::wmo_collision::WmoGroupCollision>>, CollisionError>
        {
            Ok(self.groups.get(usize::from(group)).cloned())
        }

        fn m2(
            &self,
            model: &ModelRef,
        ) -> Result<Option<Arc<bakers::collision::M2Input>>, CollisionError> {
            match self.m2 {
                FakeM2::Missing => Err(CollisionError::Read {
                    model: model.clone(),
                    source: WowReadError::MissingFile("synthetic".to_owned()),
                }),
                FakeM2::ParseFails => Err(format_read_error(model)),
                FakeM2::Encrypted => Err(CollisionError::Read {
                    model: model.clone(),
                    source: WowReadError::EncryptedBlock { index: 0 },
                }),
                FakeM2::NoCollision => Ok(Some(Arc::new(bakers::collision::M2Input {
                    file: file_key(5),
                    collision: None,
                }))),
            }
        }
    }

    impl ObservedInputs for FakeInputs {
        fn read_bytes(&self, fdid: u32) -> Result<Vec<u8>, WowReadError> {
            if let Some((_, bytes)) = self.group_bytes.iter().find(|(id, _)| *id == fdid) {
                return Ok(bytes.clone());
            }
            self.root_bytes
                .clone()
                .ok_or_else(|| WowReadError::MissingFile("synthetic".to_owned()))
        }
    }

    fn file_key(file_id: u32) -> wowread::world_frame::FileKey {
        wowread::world_frame::FileKey {
            file_id,
            content_key: [0; 16],
        }
    }

    /// A MOHD chunk whose doodad count is `declared`.
    fn mohd_bytes(declared: u32) -> Vec<u8> {
        let mut payload = vec![0u8; wowread::wmo::MOHD_SIZE];
        payload[20..24].copy_from_slice(&declared.to_le_bytes());
        let mut out = b"DHOM".to_vec();
        out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
        out.extend_from_slice(&payload);
        out
    }

    /// A root with two doodads whose origins are far outside its 10 yd box.
    fn root_with_far_doodads() -> Arc<bakers::collision::WmoRootInput> {
        let doodad = |fdid: u32| wowread::wmo_collision::WmoDoodadDef {
            model: ModelRef::FileDataId(fdid),
            flags: 0,
            position: [500.0, 0.0, 0.0],
            rotation: [0.0, 0.0, 0.0, 1.0],
            scale: 1.0,
        };
        Arc::new(bakers::collision::WmoRootInput {
            file: file_key(77),
            root: wowread::wmo_collision::WmoCollisionRoot {
                flags: 0,
                bounds: ([0.0; 3], [10.0; 3]),
                groups: Vec::new(),
                doodad_sets: vec![wowread::wmo_collision::WmoDoodadSet {
                    name: "set".to_owned(),
                    start: 0,
                    count: 2,
                }],
                doodads: vec![doodad(900), doodad(901)],
            },
            group_files: Vec::new(),
        })
    }

    #[test]
    fn a_root_with_a_doodad_count_mismatch_tallies_r15() {
        let inputs = FakeInputs {
            root: Some(root_with_far_doodads()),
            root_bytes: Some(mohd_bytes(7)),
            ..FakeInputs::default()
        };
        let findings = observe_wmo_root(&inputs, 77, &HashSet::new(), false);
        let obs = findings.observations;
        assert_eq!(tally(&obs, "R9", "models"), 1);
        assert_eq!(tally(&obs, "R15", "doodad_count_mismatch"), 1);
        assert_eq!(tally(&obs, "R15", "doodad_count_matches"), 0);
        assert!(
            obs.mentions
                .iter()
                .any(|m| m.check == "R15" && m.id == "77")
        );
    }

    #[test]
    fn an_unreadable_mohd_is_counted_and_an_unreadable_root_fails_r9() {
        let no_bytes = FakeInputs {
            root: Some(root_with_far_doodads()),
            ..FakeInputs::default()
        };
        let obs = observe_wmo_root(&no_bytes, 77, &HashSet::new(), false).observations;
        assert_eq!(tally(&obs, "R15", "mohd_probe_errors"), 1);
        let no_root = FakeInputs::default();
        let obs = observe_wmo_root(&no_root, 77, &HashSet::new(), false).observations;
        assert_eq!(tally(&obs, "R9", "model_errors"), 1);
        assert_eq!(tally(&obs, "R9", "models"), 0);
    }

    #[test]
    fn a_placement_with_far_doodads_and_moved_bounds_tallies_r15_and_r7() {
        let inputs = FakeInputs {
            root: Some(root_with_far_doodads()),
            ..FakeInputs::default()
        };
        let mut row = placement_row(5, PlacementKind::Wmo);
        row.stored_bounds = Some(([1000.0; 3], [1100.0; 3]));
        let (obs, models) = observe_wmo_placement(&inputs, &row);
        assert_eq!(models, vec![900, 901]);
        assert_eq!(tally(&obs, "R15", "origins"), 2);
        assert_eq!(tally(&obs, "R15", "origins_inside"), 0);
        assert_eq!(tally(&obs, "R15", "quats"), 2);
        assert_eq!(tally(&obs, "R15", "quat_norm_ok"), 2);
        assert_eq!(tally(&obs, "R15", "doodad_ref_file_id"), 2);
        assert_eq!(tally(&obs, "R7", "placements"), 1);
        assert_eq!(tally(&obs, "R7", "faces"), 6);
        assert_eq!(tally(&obs, "R7", "faces_within_1yd"), 0);
        assert!(obs.mentions.iter().any(|m| m.check == "R7" && m.id == "5"));
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        let document = report.finish();
        assert_eq!(document["R7"]["pass"], false);
        assert_eq!(document["R15"]["pass"], false);
    }

    #[test]
    fn an_m2_that_fails_to_parse_fails_r16_and_a_missing_one_does_not() {
        let parse_fails = FakeInputs {
            m2: FakeM2::ParseFails,
            ..FakeInputs::default()
        };
        let obs = observe_m2_model(&parse_fails, 9);
        assert_eq!(tally(&obs, "R16", "parse_error"), 1);
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        assert_eq!(report.finish()["R16"]["pass"], false);

        let encrypted = FakeInputs {
            m2: FakeM2::Encrypted,
            ..FakeInputs::default()
        };
        let obs = observe_m2_model(&encrypted, 9);
        assert_eq!(tally(&obs, "R16", "encrypted"), 1);
        assert_eq!(tally(&obs, "R16", "parse_error"), 0);
        let mut encrypted_report = CheckReport::new(1);
        encrypted_report.add_observations(&obs);
        assert_eq!(encrypted_report.finish()["R16"]["pass"], true);

        let missing = FakeInputs::default();
        let obs = observe_m2_model(&missing, 9);
        assert_eq!(tally(&obs, "R16", "not_installed"), 1);
        assert_eq!(tally(&obs, "R16", "parse_error"), 0);

        let plain = FakeInputs {
            m2: FakeM2::NoCollision,
            ..FakeInputs::default()
        };
        let obs = observe_m2_model(&plain, 9);
        assert_eq!(tally(&obs, "R16", "parse_ok"), 1);
        assert_eq!(tally(&obs, "R16", "no_collision"), 1);
    }

    /// Frames a chunk: the id is stored reversed, the size is little-endian.
    fn framed(id: &str, payload: &[u8]) -> Vec<u8> {
        let mut bytes: Vec<u8> = id.bytes().rev().collect();
        bytes.extend_from_slice(&u32::try_from(payload.len()).unwrap().to_le_bytes());
        bytes.extend_from_slice(payload);
        bytes
    }

    /// A group file with `faces` faces over one upward triangle; the first `flipped` faces are wound downward.
    fn group_file(faces: usize, flipped: usize) -> Vec<u8> {
        let floats =
            |values: &[f32]| -> Vec<u8> { values.iter().flat_map(|v| v.to_le_bytes()).collect() };
        let vertices = floats(&[0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0]);
        let normals = floats(&[0.0, 0.0, 1.0].repeat(3));
        let mut indices: Vec<u8> = Vec::new();
        for face in 0..faces {
            let order: [u16; 3] = if face < flipped { [0, 2, 1] } else { [0, 1, 2] };
            indices.extend(order.iter().flat_map(|i| i.to_le_bytes()));
        }
        let mut body = vec![0u8; wowread::wmo::MOGP_HEADER_SIZE];
        body.extend(framed("MOVT", &vertices));
        body.extend(framed("MONR", &normals));
        body.extend(framed("MOVI", &indices));
        framed("MOGP", &body)
    }

    fn group_slot(
        flags: u32,
        name: Option<&str>,
        fdid: u32,
    ) -> wowread::wmo_collision::WmoGroupSlot {
        wowread::wmo_collision::WmoGroupSlot {
            flags,
            bounds: ([0.0; 3], [10.0; 3]),
            name: name.map(str::to_owned),
            lod0_fdid: Some(fdid),
        }
    }

    fn parsed_group(
        flags: u32,
        group_liquid: u32,
        vertices: Vec<[f32; 3]>,
        liquid: WmoGroupLiquid,
    ) -> Arc<wowread::wmo_collision::WmoGroupCollision> {
        Arc::new(wowread::wmo_collision::WmoGroupCollision {
            flags,
            bounds: ([0.0; 3], [10.0; 3]),
            group_liquid,
            vertices,
            triangles: vec![[0, 1, 2]],
            face_ids: vec![0],
            faces_total: 3,
            both_face_chunks: false,
            used_movx: false,
            doodad_refs: Vec::new(),
            liquid,
        })
    }

    /// A root of two group slots: an interior one (300) and a named antiportal (301).
    fn root_with_two_groups() -> Arc<bakers::collision::WmoRootInput> {
        Arc::new(bakers::collision::WmoRootInput {
            file: file_key(77),
            root: wowread::wmo_collision::WmoCollisionRoot {
                flags: 0,
                bounds: ([0.0; 3], [10.0; 3]),
                groups: vec![
                    group_slot(0x2000, None, 300),
                    group_slot(0, Some("antiportal"), 301),
                ],
                doodad_sets: Vec::new(),
                doodads: Vec::new(),
            },
            group_files: vec![Some(file_key(300)), Some(file_key(301))],
        })
    }

    #[test]
    fn the_group_observers_tally_slots_vertices_liquids_normals_and_classes() {
        let grid = wowread::wmo_collision::WmoLiquidGrid {
            verts: [2, 2],
            tiles: [2, 1],
            corner: [1.0, 1.0, 0.0],
            heights: vec![0.5; 4],
            tile_flags: vec![0x01, 0x02],
            non_finite_heights: 0,
        };
        let inputs = FakeInputs {
            root: Some(root_with_two_groups()),
            groups: vec![
                parsed_group(
                    0x2000 | 0x1000,
                    15,
                    vec![[1.0, 1.0, 1.0], [2.0, 2.0, 2.0], [50.0, 50.0, 50.0]],
                    WmoGroupLiquid::Grid(grid),
                ),
                parsed_group(0x1000 | 0x8, 0, vec![[1.0, 1.0, 1.0]], WmoGroupLiquid::None),
            ],
            group_bytes: vec![(300, group_file(100, 0)), (301, group_file(100, 1))],
            root_bytes: Some(mohd_bytes(0)),
            ..FakeInputs::default()
        };
        let findings = observe_wmo_root(&inputs, 77, &HashSet::new(), true);
        let obs = &findings.observations;
        assert_eq!(tally(obs, "R9", "max_groups"), 2);
        assert_eq!(tally(obs, "R9", "faces_total"), 6);
        assert_eq!(tally(obs, "R12", "groups"), 2);
        assert_eq!(tally(obs, "R12", "groups_skipped"), 1);
        assert_eq!(tally(obs, "R12", "named_antiportal"), 1);
        assert_eq!(tally(obs, "R11", "vertices"), 4);
        assert_eq!(tally(obs, "R11", "inside_slot_bounds"), 3);
        assert_eq!(tally(obs, "R13", "groups"), 2);
        assert_eq!(tally(obs, "R13", "off_diagonal"), 1);
        assert_eq!(tally(obs, "R13", "unresolved"), 1);
        assert_eq!(tally(obs, "R13", "mliq_vertices"), 4);
        assert_eq!(tally(obs, "R13", "mliq_inside_bbox"), 4);
        assert_eq!(tally(obs, "R14", "groups_gl15"), 1);
        assert_eq!(tally(obs, "R14", "gl15_multi_nibble"), 1);
        assert_eq!(tally(obs, "R24", "groups_interior"), 1);
        assert_eq!(tally(obs, "R24", "kept_faces_interior"), 1);
        assert_eq!(tally(obs, "R24", "groups_exterior"), 1);
        assert_eq!(tally(obs, "R10", "faces"), 200);
        assert_eq!(tally(obs, "R10", "agreeing"), 199);
        assert_eq!(findings.unresolved_groups, vec![1]);
        let mut report = CheckReport::new(1);
        report.add_observations(obs);
        let document = report.finish();
        assert_eq!(document["R10"]["pass"], true);
        assert_eq!(document["R11"]["pass"], false);
        assert_eq!(document["R13"]["pass"], false);
        assert_eq!(document["R14"]["pass"], false);
    }

    #[test]
    fn one_flipped_face_in_a_hundred_fails_r10_and_skipping_normals_leaves_no_counters() {
        let mut inputs = FakeInputs {
            root: Some(root_with_two_groups()),
            groups: vec![
                parsed_group(0, 0, Vec::new(), WmoGroupLiquid::None),
                parsed_group(0, 0, Vec::new(), WmoGroupLiquid::None),
            ],
            group_bytes: vec![(300, group_file(98, 1)), (301, group_file(2, 0))],
            ..FakeInputs::default()
        };
        let obs = observe_wmo_root(&inputs, 77, &HashSet::new(), true).observations;
        assert_eq!(tally(&obs, "R10", "faces"), 100);
        assert_eq!(tally(&obs, "R10", "agreeing"), 99);
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        assert_eq!(report.finish()["R10"]["pass"], true);
        inputs.group_bytes = vec![(300, group_file(98, 2)), (301, group_file(2, 0))];
        let obs = observe_wmo_root(&inputs, 77, &HashSet::new(), true).observations;
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        assert_eq!(report.finish()["R10"]["pass"], false);
        let obs = observe_wmo_root(&inputs, 77, &HashSet::new(), false).observations;
        assert_eq!(tally(&obs, "R10", "faces"), 0);
    }

    #[test]
    fn a_failed_neighbour_is_counted_and_an_absent_one_is_not() {
        let failing = FakeInputs {
            adt_fails: true,
            ..FakeInputs::default()
        };
        let east = AdtCoord::new(tile().x + 1, tile().y).ok();
        let mut errors = 0;
        assert!(load_neighbour(&failing, 1, tile(), east, &mut errors).is_none());
        assert_eq!(errors, 1);
        assert!(load_neighbour(&failing, 1, tile(), Some(tile()), &mut errors).is_none());
        assert!(load_neighbour(&failing, 1, tile(), None, &mut errors).is_none());
        assert_eq!(errors, 1);
        let absent = FakeInputs::default();
        assert!(load_neighbour(&absent, 1, tile(), east, &mut errors).is_none());
        assert_eq!(errors, 1);
    }

    #[test]
    fn a_check_with_no_data_has_no_verdict() {
        assert_eq!(verdict("R7", &CheckData::default(), true), None);
        assert_eq!(verdict("R20", &CheckData::default(), true), Some(true));
    }

    #[test]
    fn an_index_slower_than_its_budget_fails_t1() {
        let mut report = CheckReport::new(1);
        report.add_index(&index_report(), T1_INDEX_MS + 1);
        assert_eq!(report.finish()["T1"]["pass"], false);
    }

    #[test]
    fn a_tile_heap_above_the_peak_fails_t1() {
        let mut report = CheckReport::new(1);
        report.add_index(&index_report(), 10);
        let mut obs = TileObservations::default();
        obs.max("T1", "heap_bytes_max", TILE_COLLISION_PEAK_BYTES as u64 + 1);
        report.add_observations(&obs);
        assert_eq!(report.finish()["T1"]["pass"], false);
    }

    #[test]
    fn a_tile_heap_at_the_peak_keeps_t1_passing() {
        let mut report = CheckReport::new(1);
        report.add_index(&index_report(), 10);
        let mut obs = TileObservations::default();
        obs.max("T1", "heap_bytes_max", TILE_COLLISION_PEAK_BYTES as u64);
        report.add_observations(&obs);
        assert_eq!(report.finish()["T1"]["pass"], true);
    }

    #[test]
    fn an_m2_base_three_yards_above_the_terrain_fails_r17() {
        let mut collision = synthetic_collision();
        for vertex in &mut collision.vertices[3..6] {
            vertex[2] += 3.0;
        }
        let obs = observe_m2_bases(&collision);
        assert_eq!(tally(&obs, "R17", "m2_upright"), 1);
        assert_eq!(tally(&obs, "R17", "within_2yd"), 0);
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        assert_eq!(report.finish()["R17"]["pass"], false);
    }

    #[test]
    fn an_m2_resting_on_the_terrain_passes_r17() {
        let mut report = CheckReport::new(1);
        report.add_observations(&observe_m2_bases(&synthetic_collision()));
        assert_eq!(report.finish()["R17"]["pass"], true);
    }

    fn liquid_instance(
        chunk: u8,
        liquid_type: u16,
        format: wowread::mh2o::VertexFormat,
    ) -> wowread::mh2o::LiquidInstance {
        wowread::mh2o::LiquidInstance {
            chunk,
            layer: 0,
            liquid_type,
            liquid_object: None,
            min_height: 1.0,
            max_height: 1.0,
            rect: [0, 0, 8, 8],
            exists: u64::MAX,
            format: Some(format),
            heights: None,
            attributes: None,
        }
    }

    #[test]
    fn two_formats_under_one_material_fail_r18() {
        use wowread::mh2o::VertexFormat;
        let liquids = AdtLiquids {
            instances: vec![
                liquid_instance(0, 1, VertexFormat::HeightDepth),
                liquid_instance(1, 2, VertexFormat::HeightUv),
            ],
            stats: wowread::mh2o::Mh2oStats::default(),
        };
        let context = LiquidContext {
            material_by_type: HashMap::from([(1, 7), (2, 7)]),
        };
        let mut report = CheckReport::new(1);
        report.add_observations(&observe_adt_liquids(tile(), &liquids, &context));
        let document = report.finish();
        assert_eq!(document["R18"]["pass"], false);
        assert_eq!(document["R19"]["pass"], true);
        assert_eq!(document["R19"]["counts"]["mh2o_type_1"], 1);
    }

    #[test]
    fn one_format_per_material_passes_r18_and_a_missing_row_fails_r19() {
        use wowread::mh2o::VertexFormat;
        let liquids = AdtLiquids {
            instances: vec![
                liquid_instance(0, 1, VertexFormat::HeightDepth),
                liquid_instance(1, 2, VertexFormat::HeightDepth),
                liquid_instance(2, 99, VertexFormat::HeightDepth),
            ],
            stats: wowread::mh2o::Mh2oStats::default(),
        };
        let context = LiquidContext {
            material_by_type: HashMap::from([(1, 7), (2, 7)]),
        };
        let mut report = CheckReport::new(1);
        report.add_observations(&observe_adt_liquids(tile(), &liquids, &context));
        let document = report.finish();
        assert_eq!(document["R18"]["pass"], true);
        assert_eq!(document["R19"]["pass"], false);
        assert_eq!(document["R19"]["counts"]["ids_without_row"], 1);
        assert_eq!(document["R19"]["worst"][0], "99");
    }

    fn slot_with_bounds(
        low: [f32; 3],
        high: [f32; 3],
        fdid: u32,
    ) -> wowread::wmo_collision::WmoGroupSlot {
        wowread::wmo_collision::WmoGroupSlot {
            flags: 0,
            bounds: (low, high),
            name: None,
            lod0_fdid: Some(fdid),
        }
    }

    /// A WMO root of two groups whose union box is larger than the root `MOHD` box.
    fn root_with_group_union_larger_than_mohd() -> Arc<bakers::collision::WmoRootInput> {
        Arc::new(bakers::collision::WmoRootInput {
            file: file_key(77),
            root: wowread::wmo_collision::WmoCollisionRoot {
                flags: 0,
                bounds: ([-4.0, -10.0, 0.0], [10.0, 20.0, 30.0]),
                groups: vec![
                    slot_with_bounds([0.0, 0.0, 0.0], [10.0, 20.0, 5.0], 300),
                    slot_with_bounds([-4.0, 0.0, 0.0], [0.0, 8.0, 9.0], 301),
                ],
                doodad_sets: Vec::new(),
                doodads: Vec::new(),
            },
            group_files: vec![Some(file_key(300)), Some(file_key(301))],
        })
    }

    /// A WMO placement at file position `(17000, 100, 17500)` with yaw 90, as the index stores it (position in F).
    fn rotated_wmo_row() -> PlacementRow {
        use wowread::world_frame::HALF_MAP_YD;
        let mut row = placement_row(5, PlacementKind::Wmo);
        row.position = [HALF_MAP_YD - 17500.0, HALF_MAP_YD - 17000.0, 100.0];
        row.rotation_deg = [0.0, 90.0, 0.0];
        row.stored_bounds = Some((
            [HALF_MAP_YD - 17500.0, HALF_MAP_YD - 17000.0 - 10.0, 100.0],
            [
                HALF_MAP_YD - 17500.0 + 20.0,
                HALF_MAP_YD - 17000.0 + 4.0,
                109.0,
            ],
        ));
        row
    }

    #[test]
    fn r7_compares_the_group_union_of_a_rotated_placement_in_frame_f() {
        let inputs = FakeInputs {
            root: Some(root_with_group_union_larger_than_mohd()),
            ..FakeInputs::default()
        };
        let (obs, _) = observe_wmo_placement(&inputs, &rotated_wmo_row());
        assert_eq!(tally(&obs, "R7", "faces"), 6);
        assert_eq!(tally(&obs, "R7", "faces_within_1yd"), 6);
        assert!(obs.mentions.iter().all(|m| m.check != "R7"));
    }

    #[test]
    fn r7_falls_back_to_the_root_box_when_the_root_has_no_group() {
        let mut root = (*root_with_group_union_larger_than_mohd()).clone();
        root.root.groups.clear();
        let inputs = FakeInputs {
            root: Some(Arc::new(root)),
            ..FakeInputs::default()
        };
        let (obs, _) = observe_wmo_placement(&inputs, &rotated_wmo_row());
        assert_eq!(tally(&obs, "R7", "faces"), 6);
        assert!(tally(&obs, "R7", "faces_within_1yd") < 6);
    }

    /// A one-group root whose only group is `group`.
    fn observe_one_group(
        group: Arc<wowread::wmo_collision::WmoGroupCollision>,
    ) -> TileObservations {
        let root = Arc::new(bakers::collision::WmoRootInput {
            file: file_key(77),
            root: wowread::wmo_collision::WmoCollisionRoot {
                flags: 0,
                bounds: ([0.0; 3], [10.0; 3]),
                groups: vec![group_slot(0, None, 300)],
                doodad_sets: Vec::new(),
                doodads: Vec::new(),
            },
            group_files: vec![Some(file_key(300))],
        });
        let inputs = FakeInputs {
            root: Some(root),
            groups: vec![group],
            root_bytes: Some(mohd_bytes(0)),
            ..FakeInputs::default()
        };
        observe_wmo_root(&inputs, 77, &HashSet::new(), false).observations
    }

    #[test]
    fn a_default_liquid_id_without_flag_or_grid_is_not_off_diagonal_and_resolves_no_type() {
        let obs = observe_one_group(parsed_group(0, 15, Vec::new(), WmoGroupLiquid::None));
        assert_eq!(tally(&obs, "R13", "off_diagonal"), 0);
        assert_eq!(tally(&obs, "R13", "default_id_without_liquid"), 1);
        let resolved = obs
            .tallies
            .iter()
            .any(|t| t.name.starts_with("resolved_type_") || t.name.starts_with("wmo_type_"));
        assert!(!resolved);
        assert!(obs.mentions.iter().all(|m| m.check != "R13"));
    }

    #[test]
    fn a_flagged_group_without_a_grid_is_still_off_diagonal() {
        let obs = observe_one_group(parsed_group(0x1000, 0, Vec::new(), WmoGroupLiquid::None));
        assert_eq!(tally(&obs, "R13", "off_diagonal"), 1);
        assert_eq!(tally(&obs, "R13", "default_id_without_liquid"), 0);
    }

    #[test]
    fn a_usable_grid_without_the_flag_is_off_diagonal() {
        let grid = wowread::wmo_collision::WmoLiquidGrid {
            verts: [2, 2],
            tiles: [1, 1],
            corner: [1.0, 1.0, 0.0],
            heights: vec![0.5; 4],
            tile_flags: vec![0x0F],
            non_finite_heights: 0,
        };
        let obs = observe_one_group(parsed_group(0, 3, Vec::new(), WmoGroupLiquid::Grid(grid)));
        assert_eq!(tally(&obs, "R13", "off_diagonal"), 1);
        assert!(obs.mentions.iter().any(|m| m.check == "R13"));
    }

    /// A flagged group with a 3 x 3 vertex grid of 2 x 2 tiles where only tile 0 is active.
    fn one_active_tile_group(corner: [f32; 3]) -> Arc<wowread::wmo_collision::WmoGroupCollision> {
        let grid = wowread::wmo_collision::WmoLiquidGrid {
            verts: [3, 3],
            tiles: [2, 2],
            corner,
            heights: vec![0.5, 0.5, 0.0, 0.5, 0.5, 0.0, 0.0, 0.0, 0.0],
            tile_flags: vec![0x01, 0x0F, 0x0F, 0x0F],
            non_finite_heights: 0,
        };
        parsed_group(0x1000, 3, Vec::new(), WmoGroupLiquid::Grid(grid))
    }

    #[test]
    fn mliq_counts_only_the_vertices_an_active_tile_touches() {
        let obs = observe_one_group(one_active_tile_group([1.0, 1.0, 0.0]));
        assert_eq!(tally(&obs, "R13", "mliq_vertices"), 4);
        assert_eq!(tally(&obs, "R13", "mliq_inside_bbox"), 4);
        assert_eq!(tally(&obs, "R13", "mliq_inside_one_cell"), 4);
        assert_eq!(tally(&obs, "R13", "mliq_inside_three_cells"), 4);
        assert_eq!(tally(&obs, "R13", "mliq_padding_vertices"), 5);
    }

    #[test]
    fn an_active_corner_three_yards_outside_counts_in_the_wider_boxes_only() {
        let obs = observe_one_group(one_active_tile_group([-3.0, 1.0, 0.0]));
        assert_eq!(tally(&obs, "R13", "mliq_vertices"), 4);
        assert_eq!(tally(&obs, "R13", "mliq_inside_bbox"), 2);
        assert_eq!(tally(&obs, "R13", "mliq_inside_one_cell"), 4);
        assert_eq!(tally(&obs, "R13", "mliq_inside_three_cells"), 4);
        assert!(obs.mentions.iter().any(|m| m.check == "R13"));
    }

    #[test]
    fn a_corner_far_outside_is_in_no_box() {
        let obs = observe_one_group(one_active_tile_group([-30.0, 1.0, 0.0]));
        assert_eq!(tally(&obs, "R13", "mliq_inside_one_cell"), 0);
        assert_eq!(tally(&obs, "R13", "mliq_inside_three_cells"), 0);
    }

    /// The `(x, y)` of the lowest vertex of the synthetic M2 and a row that places the M2 origin at height `z`.
    fn m2_row_at(collision: &mut TileCollision, z: f64) {
        let bounds = tile().bounds();
        let (x, y) = (bounds.max_x - 10.0, bounds.max_y - 10.0);
        collision.placements[0].position = [x - 1.0, y - 1.0, z];
    }

    #[test]
    fn a_tree_whose_base_is_below_the_terrain_is_counted_below_with_its_origin_close() {
        let mut collision = synthetic_collision();
        for vertex in &mut collision.vertices[3..6] {
            vertex[2] -= 5.5;
        }
        m2_row_at(&mut collision, 10.3);
        let obs = observe_m2_bases(&collision);
        assert_eq!(tally(&obs, "R17", "within_2yd"), 0);
        assert_eq!(tally(&obs, "R17", "fail_base_below_terrain"), 1);
        assert_eq!(tally(&obs, "R17", "fail_base_above_terrain"), 0);
        assert_eq!(tally(&obs, "R17", "fail_origin_within_2yd"), 1);
        assert_eq!(tally(&obs, "R17", "fail_inside_wmo_box"), 0);
    }

    #[test]
    fn a_torch_six_yards_above_the_terrain_is_counted_above() {
        let mut collision = synthetic_collision();
        for vertex in &mut collision.vertices[3..6] {
            vertex[2] += 6.0;
        }
        m2_row_at(&mut collision, 16.5);
        let obs = observe_m2_bases(&collision);
        assert_eq!(tally(&obs, "R17", "within_2yd"), 0);
        assert_eq!(tally(&obs, "R17", "fail_base_above_terrain"), 1);
        assert_eq!(tally(&obs, "R17", "fail_base_below_terrain"), 0);
        assert_eq!(tally(&obs, "R17", "fail_origin_within_2yd"), 0);
        assert_eq!(tally(&obs, "R17", "fail_inside_wmo_box"), 0);
    }

    #[test]
    fn a_model_on_a_wmo_floor_is_counted_inside_the_wmo_box() {
        let mut collision = synthetic_collision();
        for vertex in &mut collision.vertices[3..6] {
            vertex[2] += 3.0;
        }
        m2_row_at(&mut collision, 13.5);
        let bounds = tile().bounds();
        let (x, y) = (bounds.max_x - 10.0, bounds.max_y - 10.0);
        let mut wmo = placement_row(9002, PlacementKind::Wmo);
        wmo.collision_bounds = ([x - 5.0, y - 5.0, 0.0], [x + 1.0, y + 1.0, 20.0]);
        collision.placements.push(wmo);
        let obs = observe_m2_bases(&collision);
        assert_eq!(tally(&obs, "R17", "fail_inside_wmo_box"), 1);
        assert_eq!(tally(&obs, "R17", "fail_base_above_terrain"), 1);
    }

    #[test]
    fn a_passing_m2_adds_no_failure_class_and_within_2yd_is_unchanged() {
        let obs = observe_m2_bases(&synthetic_collision());
        assert_eq!(tally(&obs, "R17", "within_2yd"), 1);
        assert!(obs.tallies.iter().all(|t| !t.name.starts_with("fail_")));
    }

    /// A tile whose one WMO liquid cell has four fallback corners under placement 0.
    fn collision_with_fallback_cell() -> TileCollision {
        let mut collision = synthetic_collision();
        collision.liquids.clear();
        collision.liquids.push(LiquidCell {
            outline: [[0.0; 2]; 4],
            surface_z: [8.0; 4],
            floor_z: [6.0; 4],
            floor_source: [FloorSource::Fallback; 4],
            liquid_type: 1,
            class: LiquidClass::Water,
            fatigue: false,
            source: LiquidSource::Wmo {
                placement: 0,
                group: 0,
                tile: 0,
            },
        });
        collision.stats.liquid_floor_fallbacks = 4;
        collision.stats.liquid_fallback_face_above_surface = 4;
        collision
    }

    #[test]
    fn r23_lists_the_placements_with_a_fallback_floor_and_splits_the_corners() {
        let collision = collision_with_fallback_cell();
        let mut report = CheckReport::new(1);
        report.add_tile(&collision, &TileObservations::default());
        report.add_tile(&collision, &TileObservations::default());
        let document = report.finish();
        let counts = &document["R23"]["counts"];
        assert_eq!(counts["floor_fallbacks"], 8);
        assert_eq!(counts["fallback_face_above_surface"], 8);
        assert_eq!(counts["fallback_no_face"], 0);
        assert_eq!(counts["placements_with_fallback"], 1);
        assert_eq!(document["R23"]["worst"], json!(["9001"]));
        assert_eq!(document["R23"]["pass"], false);
    }

    #[test]
    fn a_tile_with_no_fallback_lists_no_placement() {
        let mut collision = collision_with_fallback_cell();
        collision.liquids[0].floor_source = [FloorSource::Terrain; 4];
        collision.stats.liquid_floor_fallbacks = 0;
        collision.stats.liquid_fallback_face_above_surface = 0;
        let mut report = CheckReport::new(1);
        report.add_tile(&collision, &TileObservations::default());
        let document = report.finish();
        assert_eq!(document["R23"]["worst"], json!([]));
        assert_eq!(document["R23"]["counts"]["placements_with_fallback"], 0);
        assert_eq!(document["R23"]["pass"], true);
    }

    #[test]
    fn the_checks_with_a_complete_list_keep_every_sorted_id_and_the_others_keep_ten() {
        let mut obs = TileObservations::default();
        for chunk in (0..25).rev() {
            obs.mention("R4", format!("30_31:{chunk}"));
            obs.mention("R5", format!("{chunk}"));
        }
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        let document = report.finish();
        let mut expected: Vec<String> = (0..25).map(|chunk| format!("30_31:{chunk}")).collect();
        expected.sort();
        assert_eq!(document["R4"]["worst"], json!(expected));
        assert_eq!(document["R5"]["worst"].as_array().map(Vec::len), Some(10));
    }

    #[test]
    fn every_complete_list_check_lists_all_ids_without_duplicates() {
        let mut obs = TileObservations::default();
        for key in ["R4", "R7", "R8", "R13", "R15", "R22", "R23"] {
            for id in (0..12).rev() {
                obs.mention(key, format!("id{id:02}"));
                obs.mention(key, format!("id{id:02}"));
            }
        }
        let mut report = CheckReport::new(1);
        report.add_observations(&obs);
        let document = report.finish();
        for key in ["R4", "R7", "R8", "R13", "R15", "R22", "R23"] {
            let worst = document[key]["worst"].as_array().unwrap();
            assert_eq!(worst.len(), 12, "{key}");
            assert_eq!(worst[0], "id00", "{key}");
        }
    }

    #[test]
    fn r8_names_each_listing_miss_with_kind_ids_and_cell() {
        let mut index = index_report();
        index.listing_misses = 2;
        index.listing_miss_records = vec![
            bakers::collision::ListingMiss {
                kind: PlacementKind::M2,
                unique_id: 7,
                file_id: 400,
                cell: AdtCoord { x: 11, y: 10 },
            },
            bakers::collision::ListingMiss {
                kind: PlacementKind::Wmo,
                unique_id: 8,
                file_id: 100,
                cell: AdtCoord { x: 9, y: 10 },
            },
        ];
        let mut report = CheckReport::new(1);
        report.add_index(&index, 5);
        let document = report.finish();
        let worst = document["R8"]["worst"].as_array().unwrap();
        assert!(worst.contains(&json!("m2:7:400:11_10")));
        assert!(worst.contains(&json!("wmo:8:100:9_10")));
        assert_eq!(document["R8"]["counts"]["listing_misses"], 2);
    }

    #[test]
    fn warm_tiles_are_forty_evenly_spaced_and_include_the_first() {
        let tiles: Vec<AdtCoord> = (0..20u8)
            .flat_map(|y| (0..20u8).map(move |x| AdtCoord { x, y }))
            .collect();
        assert_eq!(tiles.len(), 400);
        let warm = warm_tiles(&tiles);
        assert_eq!(warm.len(), 40);
        assert!(warm.contains(&tiles[0]));
        for slot in 0..40 {
            assert!(warm.contains(&tiles[slot * 10]), "slot {slot}");
        }
    }

    #[test]
    fn a_short_tile_list_is_warmed_whole() {
        let tiles: Vec<AdtCoord> = (0..5u8).map(|x| AdtCoord { x, y: 0 }).collect();
        assert_eq!(warm_tiles(&tiles).len(), 5);
        assert!(warm_tiles(&[]).is_empty());
    }
}
