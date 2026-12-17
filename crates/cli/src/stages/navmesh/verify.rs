//! The verify pass: every ADT baked in this run is read back through a world of itself and its baked neighbours, its
//! links must attach to ground and its sub-tile borders must be linked.

use std::collections::BTreeMap;
use std::fs;

use navmesh::audit::{BorderReport, border, link_ends};
use navmesh::index::{AdtFailure, FailureKind, IndexSubtile};
use navmesh::{
    AdtKey, BakedAdtSpec, Generation, IslandTable, NavError, NavWorld, SubtileKey, WorldSpec,
    sha256,
};

use super::MapContext;

/// A baked ADT as the verify pass and the publish step see it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct CurrentAdt {
    /// File name under the map folder.
    pub file: String,
    /// SHA-256 of the file.
    pub sha256: [u8; 32],
    /// The non-empty sub-tiles.
    pub subtiles: Vec<IndexSubtile>,
}

/// Something the verify pass found and the coordinator logs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum VerifyEvent {
    /// A link end found no ground.
    LinkUnattached {
        /// The link.
        link_id: u32,
        /// `a` or `b`.
        end: &'static str,
    },
    /// Matched border edges of a sub-tile lack a link.
    BorderUnlinked {
        /// Sub-tile column.
        sc: u8,
        /// Sub-tile row.
        sr: u8,
        /// Unlinked edge pairs.
        edges: u32,
    },
}

/// The verdict on one ADT.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct VerifyOutcome {
    /// The ADT.
    pub adt: AdtKey,
    /// The first failure, `None` when the ADT passed.
    pub failure: Option<AdtFailure>,
    /// Every finding, in the order found.
    pub events: Vec<VerifyEvent>,
    /// Matched and unlinked border edge pairs of each sub-tile of the ADT, by `(sc, sr)`.
    pub borders: BTreeMap<(u8, u8), (u32, u32)>,
    /// The attachment of both ends of each link with an end in the ADT, by link id.
    pub link_ends: Vec<(u32, [bool; 2])>,
}

/// The failure of a read-back problem.
///
/// # Arguments
///
/// * `error` - The error of the read back.
///
/// # Returns
///
/// A failure of kind `reread` with the text of the error.
fn reread(error: &NavError) -> AdtFailure {
    AdtFailure {
        kind: FailureKind::Reread,
        sc: None,
        sr: None,
        detail: error.to_string().chars().take(200).collect(),
    }
}

/// The failure of a file that cannot be read back.
///
/// # Arguments
///
/// * `error` - The I/O error; its path is never copied.
///
/// # Returns
///
/// A failure of kind `reread`.
fn reread_io(error: &std::io::Error) -> AdtFailure {
    AdtFailure {
        kind: FailureKind::Reread,
        sc: None,
        sr: None,
        detail: format!("a baked file could not be read back: {}", error.kind()),
    }
}

/// Whether a link has an end in an ADT.
///
/// # Arguments
///
/// * `link` - The link.
/// * `adt` - The ADT.
///
/// # Returns
///
/// `(has end a, has end b)` for the half-open ADT boxes.
fn ends_in(link: &navmesh::OffMeshLink, adt: AdtKey) -> (bool, bool) {
    let holds = |point: navmesh::WorldPoint| {
        AdtKey::containing(f64::from(point.x), f64::from(point.y)).is_ok_and(|key| key == adt)
    };
    (holds(link.a), holds(link.b))
}

/// The world of an ADT and its baked neighbours, every ADT resident.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `adt` - The ADT in the middle.
/// * `current` - Every baked ADT of the new index.
///
/// # Returns
///
/// The world.
///
/// # Errors
///
/// Returns a `reread` failure when a file cannot be read or a world refuses it.
fn build_world(
    ctx: &MapContext<'_>,
    adt: AdtKey,
    current: &BTreeMap<AdtKey, CurrentAdt>,
) -> Result<NavWorld, AdtFailure> {
    let mut files: Vec<(AdtKey, Vec<u8>)> = Vec::new();
    for ay in adt.ay.saturating_sub(1)..=adt.ay.saturating_add(1).min(63) {
        for ax in adt.ax.saturating_sub(1)..=adt.ax.saturating_add(1).min(63) {
            let key = AdtKey { ax, ay };
            let Some(entry) = current.get(&key) else {
                continue;
            };
            let bytes =
                fs::read(ctx.nav_dir.join(&entry.file)).map_err(|error| reread_io(&error))?;
            files.push((key, bytes));
        }
    }
    let refs: Vec<(AdtKey, &[u8])> = files
        .iter()
        .map(|(key, bytes)| (*key, bytes.as_slice()))
        .collect();
    let islands = IslandTable::single_island(ctx.map_id, &refs).map_err(|error| reread(&error))?;
    let mut baked = Vec::with_capacity(files.len());
    let (mut low, mut high) = (f32::MAX, f32::MIN);
    for (key, bytes) in &files {
        let Some(entry) = current.get(key) else {
            continue;
        };
        for subtile in &entry.subtiles {
            low = low.min(subtile.z_min);
            high = high.max(subtile.z_max);
        }
        baked.push(BakedAdtSpec {
            adt: *key,
            sha256: sha256(bytes),
            subtiles: entry
                .subtiles
                .iter()
                .map(|subtile| (subtile.sc, subtile.sr))
                .collect(),
        });
    }
    let spec = WorldSpec {
        map_id: ctx.map_id,
        settings: ctx.nav,
        generation: Generation(0),
        z_min: low,
        z_max: high,
        baked,
        islands,
    };
    let mut world = NavWorld::new(spec).map_err(|error| reread(&error))?;
    for (key, bytes) in files {
        let prepared = world.prepare(key, bytes).map_err(|error| reread(&error))?;
        world.commit(prepared).map_err(|error| reread(&error))?;
    }
    Ok(world)
}

/// Whether a sub-tile exists in a baked ADT.
///
/// # Arguments
///
/// * `current` - The baked ADTs.
/// * `adt` - The ADT.
/// * `sc` - Sub-tile column.
/// * `sr` - Sub-tile row.
///
/// # Returns
///
/// True when the ADT is baked and has a polygon-holding sub-tile there.
fn has_subtile(current: &BTreeMap<AdtKey, CurrentAdt>, adt: AdtKey, sc: u8, sr: u8) -> bool {
    current.get(&adt).is_some_and(|entry| {
        entry
            .subtiles
            .iter()
            .any(|subtile| subtile.sc == sc && subtile.sr == sr)
    })
}

/// The pairs of adjacent sub-tiles to audit for one ADT: inside the ADT and across its four edges.
///
/// # Arguments
///
/// * `current` - The baked ADTs.
/// * `adt` - The ADT.
/// * `k` - Sub-tiles per ADT edge.
///
/// # Returns
///
/// `(own sub-tile, other sub-tile)` pairs, where both exist; a pair inside the ADT appears once.
fn border_pairs(
    current: &BTreeMap<AdtKey, CurrentAdt>,
    adt: AdtKey,
    k: u8,
) -> Vec<(SubtileKey, SubtileKey)> {
    let mut pairs = Vec::new();
    let key = |adt: AdtKey, sc: u8, sr: u8| SubtileKey { adt, sc, sr };
    let Some(own) = current.get(&adt) else {
        return pairs;
    };
    for subtile in &own.subtiles {
        let (sc, sr) = (subtile.sc, subtile.sr);
        let here = key(adt, sc, sr);
        if sc + 1 < k {
            if has_subtile(current, adt, sc + 1, sr) {
                pairs.push((here, key(adt, sc + 1, sr)));
            }
        } else if adt.ax < 63 {
            let east = AdtKey {
                ax: adt.ax + 1,
                ay: adt.ay,
            };
            if has_subtile(current, east, 0, sr) {
                pairs.push((here, key(east, 0, sr)));
            }
        }
        if sr + 1 < k {
            if has_subtile(current, adt, sc, sr + 1) {
                pairs.push((here, key(adt, sc, sr + 1)));
            }
        } else if adt.ay < 63 {
            let south = AdtKey {
                ax: adt.ax,
                ay: adt.ay + 1,
            };
            if has_subtile(current, south, sc, 0) {
                pairs.push((here, key(south, sc, 0)));
            }
        }
        if sc == 0 && adt.ax > 0 {
            let west = AdtKey {
                ax: adt.ax - 1,
                ay: adt.ay,
            };
            if has_subtile(current, west, k - 1, sr) {
                pairs.push((here, key(west, k - 1, sr)));
            }
        }
        if sr == 0 && adt.ay > 0 {
            let north = AdtKey {
                ax: adt.ax,
                ay: adt.ay - 1,
            };
            if has_subtile(current, north, sc, k - 1) {
                pairs.push((here, key(north, sc, k - 1)));
            }
        }
    }
    pairs
}

/// Keeps the first failure of a verdict.
///
/// # Arguments
///
/// * `outcome` - The verdict.
/// * `failure` - The failure; ignored when the verdict already has one.
fn note_failure(outcome: &mut VerifyOutcome, failure: AdtFailure) {
    if outcome.failure.is_none() {
        outcome.failure = Some(failure);
    }
}

/// Checks that every end of every link with an end in the ADT is attached to ground.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `world` - The world of the ADT and its baked neighbours.
/// * `outcome` - The verdict to fill.
fn audit_links(ctx: &MapContext<'_>, world: &NavWorld, outcome: &mut VerifyOutcome) {
    let adt = outcome.adt;
    let mut links: Vec<&super::MapLink> = ctx.links.iter().collect();
    links.sort_by_key(|link| link.link.link_id);
    for link in links {
        let (has_a, has_b) = ends_in(&link.link, adt);
        if !(has_a || has_b) {
            continue;
        }
        let id = link.link.link_id;
        let unattached = |end: &'static str, detail: String| {
            (
                VerifyEvent::LinkUnattached { link_id: id, end },
                AdtFailure {
                    kind: FailureKind::LinkUnattached,
                    sc: None,
                    sr: None,
                    detail,
                },
            )
        };
        match link_ends(world, id) {
            Ok(ends) => {
                outcome.link_ends.push((id, ends));
                for (attached, name) in ends.into_iter().zip(["a", "b"]) {
                    if !attached {
                        let (event, failure) =
                            unattached(name, format!("link {id} end {name} found no ground"));
                        outcome.events.push(event);
                        note_failure(outcome, failure);
                    }
                }
            }
            Err(NavError::UnknownLink(_)) if has_a => {
                outcome.link_ends.push((id, [false, false]));
                let (event, failure) = unattached("a", format!("link {id} was not baked"));
                outcome.events.push(event);
                note_failure(outcome, failure);
            }
            Err(NavError::UnknownLink(_)) => {}
            Err(error) => note_failure(outcome, reread(&error)),
        }
    }
}

/// Checks that the matched border edges of the ADT and its baked neighbours are linked.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `world` - The world of the ADT and its baked neighbours.
/// * `current` - Every baked ADT of the new index.
/// * `outcome` - The verdict to fill.
fn audit_borders(
    ctx: &MapContext<'_>,
    world: &NavWorld,
    current: &BTreeMap<AdtKey, CurrentAdt>,
    outcome: &mut VerifyOutcome,
) {
    for (own, other) in border_pairs(current, outcome.adt, ctx.nav.subtiles_per_adt) {
        let report = match border(world, own, other) {
            Ok(report) => report,
            Err(error) => {
                note_failure(outcome, reread(&error));
                continue;
            }
        };
        let entry = outcome.borders.entry((own.sc, own.sr)).or_insert((0, 0));
        entry.0 += report.matched_edges;
        entry.1 += report.unlinked_edges;
        if other.adt == own.adt {
            let second = outcome
                .borders
                .entry((other.sc, other.sr))
                .or_insert((0, 0));
            second.0 += report.matched_edges;
            second.1 += report.unlinked_edges;
        }
        if let Some((event, failure)) = unlinked_verdict(own, report) {
            outcome.events.push(event);
            note_failure(outcome, failure);
        }
    }
}

/// The finding of a border audit that left matched edges unlinked.
///
/// # Arguments
///
/// * `own` - The sub-tile the audit started from.
/// * `report` - The border report of the pair.
///
/// # Returns
///
/// The event and the `border_unlinked` failure, or `None` when every matched edge is linked.
pub(crate) fn unlinked_verdict(
    own: SubtileKey,
    report: BorderReport,
) -> Option<(VerifyEvent, AdtFailure)> {
    if report.unlinked_edges == 0 {
        return None;
    }
    let event = VerifyEvent::BorderUnlinked {
        sc: own.sc,
        sr: own.sr,
        edges: report.unlinked_edges,
    };
    let failure = AdtFailure {
        kind: FailureKind::BorderUnlinked,
        sc: Some(own.sc),
        sr: Some(own.sr),
        detail: format!("{} border edge pair(s) have no link", report.unlinked_edges),
    };
    Some((event, failure))
}

/// Verifies one ADT.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `adt` - The ADT, which must be in `current`.
/// * `current` - Every baked ADT of the new index, with the files of this run where an ADT was re-baked.
///
/// # Returns
///
/// The verdict: a `reread` failure when the files cannot be read back through a world, a `link_unattached` failure
/// when an end of a link with an end in the ADT found no ground, a `border_unlinked` failure when matched border
/// edges lack a link.
pub(crate) fn verify_adt(
    ctx: &MapContext<'_>,
    adt: AdtKey,
    current: &BTreeMap<AdtKey, CurrentAdt>,
) -> VerifyOutcome {
    let mut outcome = VerifyOutcome {
        adt,
        failure: None,
        events: Vec::new(),
        borders: BTreeMap::new(),
        link_ends: Vec::new(),
    };
    match build_world(ctx, adt, current) {
        Ok(world) => {
            audit_links(ctx, &world, &mut outcome);
            audit_borders(ctx, &world, current, &mut outcome);
        }
        Err(failure) => outcome.failure = Some(failure),
    }
    outcome
}
