//! The bake job of one ADT: gather, source, bake, `WNAV`, probe, `WWLK`, the report samples and the file writes.

use std::time::Instant;

use bakers::collision::{CollisionError, TileCollision, gather_tile};
use bakers::navsource::{InputSource, NavInputItems, NavSource};
use bakers::walk::{WalkError, WalkInput, encode_wwlk};
use bakers::world::world_cell;
use navmesh::index::{AdtFailure, FailureKind, IndexSubtile, WalkFile};
use navmesh::{
    AdtBake, AdtBakeOutcome, AdtProbe, BakeBox, BakeLimits, NavError, NavSettings, OffMeshLink,
    WorldPoint, bake_adt, classify_slope, encode_wnav, hex16, sha256,
};
use wowread::world_frame::AdtCoord;

use super::dump::write_adt_dump;
use super::plan::{PlanEntry, key_of, request_of};
use super::report::{AdtReport, HeightBias, LinkReport, SteepSample, SubtileReport};
use super::{MapContext, write_new};
use crate::error::CliError;

/// Points sampled on the input surface for the height bias of one ADT.
const HEIGHT_BIAS_POINTS: usize = 64;

/// Most steep triangles sampled for one ADT.
const STEEP_SAMPLES: usize = 5;

/// Longest `detail` text of a failure.
const MAX_DETAIL_CHARS: usize = 200;

/// The `WWLK` file of one ADT and the world cell it belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct WalkCellFile {
    /// World cell column.
    pub wx: u16,
    /// World cell row.
    pub wy: u16,
    /// The written file.
    pub file: WalkFile,
}

/// What a baked ADT left on disk and in the index.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct BakedOutput {
    /// File name under the map folder.
    pub file: String,
    /// SHA-256 of the file.
    pub sha256: [u8; 32],
    /// Size of the file.
    pub bytes: u64,
    /// Polygons of the ADT.
    pub polys: u32,
    /// The non-empty sub-tiles.
    pub subtiles: Vec<IndexSubtile>,
}

/// The result of the bake of one ADT.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum JobOutcome {
    /// The ADT has a `WNAV` file.
    Baked(BakedOutput),
    /// No sub-tile has a polygon.
    Empty,
    /// The job failed.
    Failed(AdtFailure),
}

/// One finished job.
#[derive(Debug)]
pub(crate) struct JobResult {
    /// The plan entry the job ran for.
    pub plan: PlanEntry,
    /// What happened.
    pub outcome: JobOutcome,
    /// The `WWLK` file, for a baked or empty ADT of a map with a walk overlay.
    pub walk: Option<WalkCellFile>,
    /// Number of OBJ dump files written for this ADT when `--debug-dump` is set.
    pub dump_files: Option<u32>,
    /// The numbers of the report.
    pub report: AdtReport,
}

/// Cuts a text to [`MAX_DETAIL_CHARS`] characters.
///
/// # Arguments
///
/// * `text` - The text.
///
/// # Returns
///
/// The text, or its first characters.
fn clipped(text: &str) -> String {
    text.chars().take(MAX_DETAIL_CHARS).collect()
}

/// Maps an error of the navmesh crate to the failure of an ADT.
///
/// # Arguments
///
/// * `error` - The error.
///
/// # Returns
///
/// The failure: the kind of the error, the sub-tile when the error names one, and the text of the error.
pub(crate) fn failure_of_nav(error: &NavError) -> AdtFailure {
    let (kind, sub) = match error {
        NavError::TileCap { sub, .. } => (FailureKind::TileCap, Some(*sub)),
        NavError::VerticalSpan { sub, .. } => (FailureKind::VerticalSpan, Some(*sub)),
        NavError::MemoryCap { sub } => (FailureKind::MemoryCap, Some(*sub)),
        NavError::LinkOutOfReach { .. } => (FailureKind::LinkOutOfReach, None),
        NavError::Input(_) => (FailureKind::Input, None),
        _ => (FailureKind::Library, None),
    };
    AdtFailure {
        kind,
        sc: sub.map(|key| key.sc),
        sr: sub.map(|key| key.sr),
        detail: clipped(&error.to_string()),
    }
}

/// Maps an error of the collision gather to the failure of an ADT.
///
/// # Arguments
///
/// * `error` - The error.
///
/// # Returns
///
/// Kind `gather` for an ADT or model that cannot be read, kind `input` for every other broken rule.
pub(crate) fn failure_of_collision(error: &CollisionError) -> AdtFailure {
    let kind = match error {
        CollisionError::Adt { .. }
        | CollisionError::MissingAdt { .. }
        | CollisionError::Read { .. } => FailureKind::Gather,
        _ => FailureKind::Input,
    };
    AdtFailure {
        kind,
        sc: None,
        sr: None,
        detail: clipped(&error.to_string()),
    }
}

/// Builds the failure of an I/O error while a job writes a file.
///
/// # Arguments
///
/// * `error` - The error of the write; its path is never copied.
///
/// # Returns
///
/// A failure of kind `input` with a fixed text.
fn failure_of_write(error: &CliError) -> AdtFailure {
    let detail = match error {
        CliError::Io { source, .. } => format!("a file could not be written: {}", source.kind()),
        _ => "a file could not be written".to_owned(),
    };
    AdtFailure {
        kind: FailureKind::Input,
        sc: None,
        sr: None,
        detail,
    }
}

/// Milliseconds since `started`, saturating.
///
/// # Arguments
///
/// * `started` - The start instant.
///
/// # Returns
///
/// Whole milliseconds.
fn whole_ms(started: Instant) -> u64 {
    u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// A seeded xorshift64 generator.
struct Xorshift(u64);

impl Xorshift {
    /// Builds the generator of one ADT: the seed is `map_id << 16 | ax << 8 | ay`, and a zero seed (map 0, ADT
    /// `0_0`) is replaced by a fixed constant because xorshift never leaves zero.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `coord` - The ADT.
    ///
    /// # Returns
    ///
    /// The generator.
    fn new(map_id: u32, coord: AdtCoord) -> Self {
        let seed = (u64::from(map_id) << 16) | (u64::from(coord.x) << 8) | u64::from(coord.y);
        Self(if seed == 0 {
            0x9E37_79B9_7F4A_7C15
        } else {
            seed
        })
    }

    /// The next 64-bit value.
    ///
    /// # Returns
    ///
    /// The value.
    fn next_u64(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    /// The next value as a fraction in `[0, 1)`.
    ///
    /// # Returns
    ///
    /// The fraction, from the top 16 bits.
    fn next_unit(&mut self) -> f32 {
        let top = u16::try_from(self.next_u64() >> 48).unwrap_or(0);
        f32::from(top) / 65_536.0
    }

    /// The next index below `bound`.
    ///
    /// # Arguments
    ///
    /// * `bound` - The exclusive bound, at least 1.
    ///
    /// # Returns
    ///
    /// The index.
    fn below(&mut self, bound: usize) -> usize {
        let wide = u64::try_from(bound.max(1)).unwrap_or(1);
        usize::try_from(self.next_u64() % wide).unwrap_or(0)
    }
}

/// Whether a point lies in the box of an ADT.
///
/// # Arguments
///
/// * `core` - The box.
/// * `x` - North coordinate.
/// * `y` - West coordinate.
///
/// # Returns
///
/// True for a point inside the closed box.
fn in_core(core: &BakeBox, x: f32, y: f32) -> bool {
    let (x, y) = (f64::from(x), f64::from(y));
    x >= core.min_x && x <= core.max_x && y >= core.min_y && y <= core.max_y
}

/// The unit normal height of a triangle: `|nz| / |n|`.
///
/// # Arguments
///
/// * `v` - The corners.
///
/// # Returns
///
/// The cosine of the slope angle, 1 for flat ground, 0 for a degenerate triangle.
fn normal_cosine(v: &[WorldPoint; 3]) -> f32 {
    let a = [v[1].x - v[0].x, v[1].y - v[0].y, v[1].z - v[0].z];
    let b = [v[2].x - v[0].x, v[2].y - v[0].y, v[2].z - v[0].z];
    let n = [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ];
    let length = (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt();
    if length > 0.0 {
        (n[2] / length).abs()
    } else {
        0.0
    }
}

/// The 95th percentile of sorted values by the nearest-rank rule.
///
/// # Arguments
///
/// * `sorted` - The values, ascending and not empty.
///
/// # Returns
///
/// The value at rank `ceil(0.95 * n)`.
fn percentile_95(sorted: &[f32]) -> f32 {
    let rank = (sorted.len() * 95).div_ceil(100).max(1);
    sorted[rank - 1]
}

/// Measures how far the navmesh surface lies from the input surface, on seeded points of walkable input triangles.
///
/// # Arguments
///
/// * `items` - The input items of the ADT box.
/// * `probe` - The probe of the baked ADT.
/// * `core` - The box of the ADT.
/// * `settings` - The bake settings.
/// * `map_id` - The map, for the seed.
/// * `coord` - The ADT, for the seed.
///
/// # Returns
///
/// Mean, 95th percentile and maximum of `|navmesh z - input z|` over the points that found a polygon, or `None`
/// when no point did.
fn height_bias(
    items: &NavInputItems,
    probe: &AdtProbe,
    core: &BakeBox,
    settings: &NavSettings,
    map_id: u32,
    coord: AdtCoord,
) -> Option<HeightBias> {
    let walkable: Vec<&[WorldPoint; 3]> = items
        .triangles
        .iter()
        .filter(|triangle| {
            triangle.forced.is_none() && classify_slope(&triangle.v, settings).is_some()
        })
        .map(|triangle| &triangle.v)
        .collect();
    if walkable.is_empty() {
        return None;
    }
    let reach = f32::from(settings.climb_cells) * settings.cell_height_yd + 0.5;
    let mut rng = Xorshift::new(map_id, coord);
    let mut errors: Vec<f32> = Vec::with_capacity(HEIGHT_BIAS_POINTS);
    let mut attempts = 0usize;
    while errors.len() < HEIGHT_BIAS_POINTS && attempts < HEIGHT_BIAS_POINTS * 4 {
        attempts += 1;
        let corners = walkable[rng.below(walkable.len())];
        let (mut weight_b, mut weight_c) = (rng.next_unit(), rng.next_unit());
        if weight_b + weight_c > 1.0 {
            weight_b = 1.0 - weight_b;
            weight_c = 1.0 - weight_c;
        }
        let weight_a = 1.0 - weight_b - weight_c;
        let blend = |pick: fn(&WorldPoint) -> f32| {
            weight_a * pick(&corners[0])
                + weight_b * pick(&corners[1])
                + weight_c * pick(&corners[2])
        };
        let (px, py, pz) = (blend(|c| c.x), blend(|c| c.y), blend(|c| c.z));
        if !in_core(core, px, py) {
            continue;
        }
        if let Some(hit) = probe.surface_at(px, py, pz, reach, reach) {
            errors.push((hit.z - pz).abs());
        }
    }
    if errors.is_empty() {
        return None;
    }
    errors.sort_by(f32::total_cmp);
    let sum: f32 = errors.iter().sum();
    let count = f32::from(u16::try_from(errors.len()).unwrap_or(u16::MAX));
    Some(HeightBias {
        mean: sum / count,
        p95: percentile_95(&errors),
        max: errors[errors.len() - 1],
    })
}

/// Samples input triangles on the steep band and records the area the bake gave them.
///
/// # Arguments
///
/// * `items` - The input items of the ADT box.
/// * `probe` - The probe of the baked ADT.
/// * `core` - The box of the ADT.
/// * `settings` - The bake settings.
///
/// # Returns
///
/// Up to [`STEEP_SAMPLES`] samples of triangles whose slope lies in `(steep_from_deg, max_slope_deg]`, in input
/// order, each with the area found within the climb.
fn steep_samples(
    items: &NavInputItems,
    probe: &AdtProbe,
    core: &BakeBox,
    settings: &NavSettings,
) -> Vec<SteepSample> {
    let reach = f32::from(settings.climb_cells) * settings.cell_height_yd + 0.5;
    let mut samples = Vec::new();
    for triangle in &items.triangles {
        if samples.len() >= STEEP_SAMPLES {
            break;
        }
        let is_input = matches!(triangle.source, InputSource::Collision(_));
        if triangle.forced.is_some() || !is_input {
            continue;
        }
        let slope_deg = normal_cosine(&triangle.v)
            .clamp(0.0, 1.0)
            .acos()
            .to_degrees();
        let is_steep = slope_deg > settings.steep_from_deg && slope_deg <= settings.max_slope_deg;
        let v = &triangle.v;
        let x = (v[0].x + v[1].x + v[2].x) / 3.0;
        let y = (v[0].y + v[1].y + v[2].y) / 3.0;
        let z = (v[0].z + v[1].z + v[2].z) / 3.0;
        if !is_steep || !in_core(core, x, y) {
            continue;
        }
        let area = probe
            .surface_at(x, y, z, reach, reach)
            .map(|hit| hit.area as u8);
        samples.push(SteepSample { slope_deg, area });
    }
    samples
}

/// The sub-tile and index numbers of a bake.
///
/// # Arguments
///
/// * `bake` - The bake of the ADT.
///
/// # Returns
///
/// The index sub-tiles sorted by `(sr, sc)`, and the report rows in the same order.
fn subtile_rows(bake: &AdtBake) -> (Vec<IndexSubtile>, Vec<SubtileReport>) {
    let mut blobs: Vec<_> = bake.subtiles.iter().collect();
    blobs.sort_by_key(|blob| (blob.sr, blob.sc));
    let index = blobs
        .iter()
        .map(|blob| IndexSubtile {
            sc: blob.sc,
            sr: blob.sr,
            z_min: blob.z_min,
            z_max: blob.z_max,
            polys: blob.polys,
        })
        .collect();
    let report = blobs
        .iter()
        .map(|blob| SubtileReport {
            sc: blob.sc,
            sr: blob.sr,
            polys: blob.polys,
            verts: blob.stats.verts,
            detail_tris: blob.stats.detail_tris,
            polys_by_area: blob.stats.polys_by_area,
            cap_ratio: blob.stats.cap_ratio,
            z_min: blob.z_min,
            z_max: blob.z_max,
            bytes: u64::try_from(blob.dnav.len()).unwrap_or(u64::MAX),
            bake_ms: blob.stats.bake_ms,
            border_edges: 0,
            border_unlinked: 0,
            partial_contours: blob.stats.partial_contours,
        })
        .collect();
    (index, report)
}

/// Resolves the world cell of an ADT.
///
/// # Arguments
///
/// * `ctx` - The run context; its placement must exist.
/// * `coord` - The ADT.
///
/// # Returns
///
/// `Ok(None)` for a map with no placement, else the world cell.
///
/// # Errors
///
/// Returns a failure of kind `input` when the ADT lies outside the footprint or its world cell does not fit `u16`.
fn world_cell_of(ctx: &MapContext<'_>, coord: AdtCoord) -> Result<Option<(u16, u16)>, AdtFailure> {
    let Some(placement) = &ctx.placement else {
        return Ok(None);
    };
    let input_failure = |detail: &str| AdtFailure {
        kind: FailureKind::Input,
        sc: None,
        sr: None,
        detail: detail.to_owned(),
    };
    let cell = world_cell(placement, i32::from(coord.x), i32::from(coord.y))
        .map_err(|error| input_failure(&clipped(&error.to_string())))?;
    let wx = u16::try_from(cell.0).map_err(|_| input_failure("world cell column out of range"))?;
    let wy = u16::try_from(cell.1).map_err(|_| input_failure("world cell row out of range"))?;
    Ok(Some((wx, wy)))
}

/// Encodes and writes the `WWLK` file of an ADT.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `tc` - The gather of the ADT.
/// * `probe` - The probe of the baked ADT, `None` for an empty ADT.
/// * `links` - The links of the map.
/// * `wnav_sha` - SHA-256 of the `WNAV` file, `None` for an empty ADT.
/// * `report` - Receives the walk counts and bytes.
///
/// # Returns
///
/// The written file, or `None` for a map with no placement.
///
/// # Errors
///
/// Returns the failure of the world cell, of the encoder or of the write.
fn walk_file(
    ctx: &MapContext<'_>,
    tc: &TileCollision,
    probe: Option<&AdtProbe>,
    links: &[OffMeshLink],
    wnav_sha: Option<[u8; 32]>,
    report: &mut AdtReport,
) -> Result<Option<WalkCellFile>, AdtFailure> {
    let coord = tc.tile;
    let Some((wx, wy)) = world_cell_of(ctx, coord)? else {
        return Ok(None);
    };
    let input = WalkInput {
        map_id: ctx.map_id,
        adt: key_of(coord),
        world_cell: (wx, wy),
        tc,
        probe,
        links,
        wnav_sha256: wnav_sha,
        settings: &ctx.nav,
    };
    let output = encode_wwlk(&input).map_err(|error: WalkError| AdtFailure {
        kind: FailureKind::Input,
        sc: None,
        sr: None,
        detail: clipped(&error.to_string()),
    })?;
    let sha = sha256(&output.bytes);
    let name = format!("{wx}_{wy}-{}.wwlk", hex16(&sha));
    write_new(&ctx.walk_dir.join(&name), &output.bytes)
        .map_err(|error| failure_of_write(&error))?;
    let bytes = u64::try_from(output.bytes.len()).unwrap_or(u64::MAX);
    report.walk_bytes = bytes;
    report.surface_vertices_unsnapped = output.stats.surface_vertices_unsnapped;
    report.surface_source_misses = output.stats.surface_source_misses;
    report.water_under_terrain = output.stats.water_under_terrain;
    Ok(Some(WalkCellFile {
        wx,
        wy,
        file: WalkFile {
            name,
            bytes,
            sha256: sha,
        },
    }))
}

/// Bakes one ADT up to its files.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `entry` - The plan entry of the ADT.
/// * `links` - The links of the map.
/// * `report` - Receives the numbers of the report.
/// * `dump_files` - Receives the number of OBJ dump files written when `--debug-dump` is set.
///
/// # Returns
///
/// The outcome and the walk file.
///
/// # Errors
///
/// Returns the failure of the first step that broke.
fn bake_one(
    ctx: &MapContext<'_>,
    entry: &PlanEntry,
    links: &[OffMeshLink],
    report: &mut AdtReport,
    dump_files: &mut Option<u32>,
) -> Result<(JobOutcome, Option<WalkCellFile>), AdtFailure> {
    let coord = entry.coord;
    let key = key_of(coord);
    let started = Instant::now();
    let request = request_of(ctx.map_id, coord, &ctx.nav);
    let tc = gather_tile(ctx.inputs, ctx.index, &request, ctx.gather)
        .map_err(|error| failure_of_collision(&error))?;
    report.gather_ms = whole_ms(started);
    report.tile_collision_bytes = u64::try_from(tc.heap_bytes()).unwrap_or(u64::MAX);
    report.c1 = Some(tc.stats.clone());

    let baking = Instant::now();
    let src = NavSource::new(&tc, links, &ctx.nav).map_err(|error| failure_of_nav(&error))?;
    let outcome = bake_adt(
        &src,
        src.indoor(),
        ctx.map_id,
        key,
        &ctx.nav,
        &BakeLimits::default(),
    )
    .map_err(|error| failure_of_nav(&error))?;
    report.bake_ms = whole_ms(baking);
    let bake = match outcome {
        AdtBakeOutcome::Empty => {
            if let Some(dump_dir) = &ctx.flags.debug_dump {
                let files = write_adt_dump(dump_dir, coord, &tc, &src, None, &ctx.nav)
                    .map_err(|error| failure_of_write(&error))?;
                *dump_files = Some(files);
            }
            let walk = walk_file(ctx, &tc, None, links, None, report)?;
            return Ok((JobOutcome::Empty, walk));
        }
        AdtBakeOutcome::Baked(bake) => bake,
    };

    let bytes = encode_wnav(&bake, &ctx.nav, entry.manifest.input_hash)
        .map_err(|error| failure_of_nav(&error))?;
    let sha = sha256(&bytes);
    let probe = AdtProbe::new(&bake, &ctx.nav).map_err(|error| failure_of_nav(&error))?;
    if let Some(dump_dir) = &ctx.flags.debug_dump {
        let files = write_adt_dump(dump_dir, coord, &tc, &src, Some(&probe), &ctx.nav)
            .map_err(|error| failure_of_write(&error))?;
        *dump_files = Some(files);
    }
    let core = coord_box(coord);
    if let Ok(items) = src.input_items(&core) {
        report.height_bias = height_bias(&items, &probe, &core, &ctx.nav, ctx.map_id, coord);
        report.steep_samples = steep_samples(&items, &probe, &core, &ctx.nav);
    }
    let walk = walk_file(ctx, &tc, Some(&probe), links, Some(sha), report)?;

    let name = format!("t/{:02}_{:02}-{}.wnav", coord.x, coord.y, hex16(&sha));
    write_new(&ctx.nav_dir.join(&name), &bytes).map_err(|error| failure_of_write(&error))?;
    let (index_subtiles, subtile_reports) = subtile_rows(&bake);
    report.bytes = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    report.degenerate_dropped = bake
        .subtiles
        .iter()
        .map(|blob| blob.stats.degenerate_dropped)
        .sum();
    report.polys_by_area = bake.stats.polys_by_area;
    report.subtiles = subtile_reports;
    report.links = bake
        .links
        .iter()
        .map(|link| LinkReport {
            link_id: link.link_id,
            sc: link.sc,
            sr: link.sr,
            attached: None,
        })
        .collect();
    let output = BakedOutput {
        file: name,
        sha256: sha,
        bytes: report.bytes,
        polys: bake.stats.polys,
        subtiles: index_subtiles,
    };
    Ok((JobOutcome::Baked(output), walk))
}

/// The box of an ADT in the key type of the navmesh crate.
///
/// # Arguments
///
/// * `coord` - The ADT.
///
/// # Returns
///
/// The box.
fn coord_box(coord: AdtCoord) -> BakeBox {
    key_of(coord).bounds()
}

/// Runs the job of one planned ADT. It never panics on bad input: every failure becomes the outcome.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `entry` - The plan entry of the ADT.
///
/// # Returns
///
/// The finished job.
pub(crate) fn run_job(ctx: &MapContext<'_>, entry: &PlanEntry) -> JobResult {
    let links: Vec<OffMeshLink> = ctx.links.iter().map(|link| link.link.clone()).collect();
    let mut report = AdtReport::default();
    let mut dump_files = None;
    let (outcome, walk) = match bake_one(ctx, entry, &links, &mut report, &mut dump_files) {
        Ok(done) => done,
        Err(failure) => (JobOutcome::Failed(failure), None),
    };
    JobResult {
        plan: entry.clone(),
        outcome,
        walk,
        dump_files,
        report,
    }
}
