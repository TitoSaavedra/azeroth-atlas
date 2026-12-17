//! Planning of one map: the input manifest and `inputHash` of each ADT, the skip or bake decision, the diff of two
//! manifests and the `--dry-run` output.

use std::collections::BTreeMap;
use std::path::Path;

use bakers::collision::{COLLISION_RULES_VERSION, PlacementIndex, TileRequest};
use bakers::walk::WWLK_VERSION;
use navmesh::index::{AdtEntry, AdtStatus, NavIndex, WalkIndex};
use navmesh::{
    AdtKey, BAKE_CODE_VERSION, InputHashParts, LinkRecord, NavSettings, WNAV_VERSION, hex,
    input_hash,
};
use serde_json::{Map, Value};
use wowread::world_frame::{AdtCoord, HorizontalBox};

use super::{MapContext, MapLink};
use crate::error::CliError;

/// Version of the manifest file.
const MANIFEST_VERSION: u64 = 1;

/// Why an ADT is baked or skipped; the text is the `reason` of the dry-run output.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reason {
    /// The index has no entry that was baked or empty.
    New,
    /// The input hash differs from the stored one.
    InputChanged,
    /// The settings hash of the index differs from the run's.
    SettingsChanged,
    /// The previous bake of the ADT failed.
    FailedBefore,
    /// A file the entry names is missing.
    FileMissing,
    /// `--force`, or the placement index reported listing misses.
    Forced,
    /// Nothing changed: the ADT is skipped.
    Unchanged,
}

impl Reason {
    /// The `reason` text of the dry-run output.
    ///
    /// # Returns
    ///
    /// The fixed text of the reason.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::InputChanged => "input_changed",
            Self::SettingsChanged => "settings_changed",
            Self::FailedBefore => "failed_before",
            Self::FileMissing => "file_missing",
            Self::Forced => "forced",
            Self::Unchanged => "unchanged",
        }
    }

    /// Whether the ADT is baked for this reason.
    ///
    /// # Returns
    ///
    /// False only for [`Reason::Unchanged`].
    pub(crate) fn bakes(self) -> bool {
        self != Self::Unchanged
    }
}

/// Everything the bake of one ADT reads, as written to `inputs/{ax}_{ay}.json`.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Manifest {
    /// The map.
    pub map_id: u32,
    /// ADT column.
    pub ax: u8,
    /// ADT row.
    pub ay: u8,
    /// The core box `[min_x, min_y, max_x, max_y]`.
    pub core: [f64; 4],
    /// Width of the halo around the core in yards.
    pub border_yd: f64,
    /// Hash of the bake settings.
    pub settings_hash: u64,
    /// The input files `(file_id, content key)`, sorted.
    pub input_files: Vec<(u32, [u8; 16])>,
    /// The link records with an end in the bordered box, sorted.
    pub links: Vec<LinkRecord>,
    /// The input hash.
    pub input_hash: [u8; 16],
}

/// Counts of what changed between two manifests of one ADT.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) struct ManifestDiff {
    /// Files only the new manifest lists.
    pub files_added: u32,
    /// Files only the old manifest lists.
    pub files_removed: u32,
    /// Files both list with another content key.
    pub files_changed: u32,
    /// Links only the new manifest lists.
    pub links_added: u32,
    /// Links only the old manifest lists.
    pub links_removed: u32,
    /// Links both list with another geometry hash.
    pub links_changed: u32,
}

/// What the plan does with one selected ADT.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PlanEntry {
    /// The ADT.
    pub coord: AdtCoord,
    /// Its manifest.
    pub manifest: Manifest,
    /// Why it is baked, or [`Reason::Unchanged`] when it is skipped.
    pub reason: Reason,
}

/// The border of the bake request in yards: the border cells of the settings times the cell size.
///
/// # Arguments
///
/// * `settings` - The bake settings.
///
/// # Returns
///
/// `(agent radius + 3) * cell size`.
pub(crate) fn border_yd(settings: &NavSettings) -> f64 {
    f64::from(u32::from(settings.agent_radius_cells) + 3) * settings.cell_size_yd()
}

/// The gather request of one ADT: its box as the core and the border of the settings as the halo.
///
/// # Arguments
///
/// * `map_id` - The map.
/// * `coord` - The ADT.
/// * `settings` - The bake settings.
///
/// # Returns
///
/// The request.
pub(crate) fn request_of(map_id: u32, coord: AdtCoord, settings: &NavSettings) -> TileRequest {
    TileRequest {
        map_id,
        tile: coord,
        core: coord.bounds(),
        border_yd: border_yd(settings),
    }
}

/// Converts the coordinate of the collision crates to the key of the navmesh crate.
///
/// # Arguments
///
/// * `coord` - The ADT coordinate.
///
/// # Returns
///
/// The key with the same column and row.
pub(crate) fn key_of(coord: AdtCoord) -> AdtKey {
    AdtKey {
        ax: coord.x,
        ay: coord.y,
    }
}

/// Whether a link has an end inside a closed box.
///
/// # Arguments
///
/// * `link` - The link.
/// * `bounds` - The box in frame F.
///
/// # Returns
///
/// True when end `a` or end `b` lies in the box.
fn has_end_in(link: &MapLink, bounds: &HorizontalBox) -> bool {
    [link.link.a, link.link.b].iter().any(|end| {
        let x = f64::from(end.x);
        let y = f64::from(end.y);
        x >= bounds.min_x && x <= bounds.max_x && y >= bounds.min_y && y <= bounds.max_y
    })
}

/// The link records with an end inside the bordered box of a request, sorted by id.
///
/// # Arguments
///
/// * `links` - The links of the map.
/// * `request` - The request of the ADT.
///
/// # Returns
///
/// The records.
///
/// # Errors
///
/// Returns [`CliError::Navmesh`] when the border cannot be applied to the core box.
fn link_records(links: &[MapLink], request: &TileRequest) -> Result<Vec<LinkRecord>, CliError> {
    let bounds = request
        .core
        .expanded(request.border_yd)
        .map_err(|error| CliError::Navmesh(format!("bordered box failed: {error}")))?;
    let mut records: Vec<LinkRecord> = links
        .iter()
        .filter(|link| has_end_in(link, &bounds))
        .map(|link| LinkRecord {
            link_id: link.link.link_id,
            geometry_hash: link.geometry_hash.clone(),
        })
        .collect();
    records.sort();
    Ok(records)
}

/// Builds the manifest and the input hash of one ADT.
///
/// # Arguments
///
/// * `map_id` - The map.
/// * `coord` - The ADT.
/// * `settings` - The bake settings.
/// * `index` - The placement index of the map.
/// * `links` - The curated links of the map.
///
/// # Returns
///
/// The manifest.
///
/// # Errors
///
/// Returns [`CliError::Navmesh`] when the placement index cannot list the input files of the ADT.
pub(crate) fn build_manifest(
    map_id: u32,
    coord: AdtCoord,
    settings: &NavSettings,
    index: &PlacementIndex,
    links: &[MapLink],
) -> Result<Manifest, CliError> {
    let request = request_of(map_id, coord, settings);
    let files = index.input_files(&request).map_err(|error| {
        CliError::Navmesh(format!(
            "input files of ADT {}_{} failed: {error}",
            coord.x, coord.y
        ))
    })?;
    let input_files: Vec<(u32, [u8; 16])> = files
        .iter()
        .map(|file| (file.file_id, file.content_key))
        .collect();
    let records = link_records(links, &request)?;
    let settings_hash = settings.settings_hash();
    let parts = InputHashParts {
        wnav_version: WNAV_VERSION,
        wwlk_version: WWLK_VERSION,
        settings_hash,
        bake_code_version: BAKE_CODE_VERSION,
        collision_rules_version: COLLISION_RULES_VERSION,
        input_files: &input_files,
        links: &records,
    };
    let hash = input_hash(&parts);
    Ok(Manifest {
        map_id,
        ax: coord.x,
        ay: coord.y,
        core: [
            request.core.min_x,
            request.core.min_y,
            request.core.max_x,
            request.core.max_y,
        ],
        border_yd: request.border_yd,
        settings_hash,
        input_files,
        links: records,
        input_hash: hash,
    })
}

/// A JSON object whose keys are inserted in ascending order, so equal content gives equal bytes.
///
/// # Arguments
///
/// * `pairs` - The members.
///
/// # Returns
///
/// The object.
pub(crate) fn sorted_object(mut pairs: Vec<(&str, Value)>) -> Value {
    pairs.sort_by(|left, right| left.0.cmp(right.0));
    let mut map = Map::new();
    for (key, value) in pairs {
        map.insert(key.to_owned(), value);
    }
    Value::Object(map)
}

/// The compact canonical bytes of a value with one trailing newline.
///
/// # Arguments
///
/// * `value` - The value.
///
/// # Returns
///
/// The bytes.
pub(crate) fn canonical_bytes(value: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(value).unwrap_or_default();
    bytes.push(b'\n');
    bytes
}

/// The canonical bytes of a manifest.
///
/// # Arguments
///
/// * `manifest` - The manifest.
///
/// # Returns
///
/// Compact JSON with sorted keys and one trailing newline.
pub(crate) fn manifest_json(manifest: &Manifest) -> Vec<u8> {
    let files: Vec<Value> = manifest
        .input_files
        .iter()
        .map(|(id, key)| Value::Array(vec![Value::from(*id), Value::from(hex(key))]))
        .collect();
    let links: Vec<Value> = manifest
        .links
        .iter()
        .map(|link| {
            Value::Array(vec![
                Value::from(link.link_id),
                Value::from(link.geometry_hash.as_str()),
            ])
        })
        .collect();
    let value = sorted_object(vec![
        ("version", Value::from(MANIFEST_VERSION)),
        ("mapId", Value::from(manifest.map_id)),
        ("ax", Value::from(manifest.ax)),
        ("ay", Value::from(manifest.ay)),
        (
            "core",
            Value::Array(manifest.core.iter().map(|v| Value::from(*v)).collect()),
        ),
        ("borderYd", Value::from(manifest.border_yd)),
        (
            "settingsHash",
            Value::from(format!("{:016x}", manifest.settings_hash)),
        ),
        ("inputFiles", Value::Array(files)),
        ("links", Value::Array(links)),
        ("inputHash", Value::from(hex(&manifest.input_hash))),
    ]);
    canonical_bytes(&value)
}

/// Reads `N` bytes from `2 * N` lowercase hexadecimal characters.
///
/// # Arguments
///
/// * `text` - The text.
///
/// # Returns
///
/// The bytes, or `None` for another length or a character outside `0-9a-f`.
fn unhex<const N: usize>(text: &str) -> Option<[u8; N]> {
    let digits = text.as_bytes();
    if digits.len() != N * 2 {
        return None;
    }
    let mut out = [0u8; N];
    for (slot, pair) in out.iter_mut().zip(digits.chunks_exact(2)) {
        let high = char::from(pair[0]).to_digit(16)?;
        let low = char::from(pair[1]).to_digit(16)?;
        let has_upper = pair.iter().any(u8::is_ascii_uppercase);
        if has_upper {
            return None;
        }
        *slot = u8::try_from(high * 16 + low).ok()?;
    }
    Some(out)
}

/// Reads an unsigned member of an object.
///
/// # Arguments
///
/// * `object` - The object.
/// * `key` - The member name.
///
/// # Returns
///
/// The number.
///
/// # Errors
///
/// Returns the text of the problem when the member is missing or not an unsigned number.
fn member_u64(object: &Map<String, Value>, key: &str) -> Result<u64, String> {
    object
        .get(key)
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("{key} is missing or not an unsigned number"))
}

/// Reads a text member of an object.
///
/// # Arguments
///
/// * `object` - The object.
/// * `key` - The member name.
///
/// # Returns
///
/// The text.
///
/// # Errors
///
/// Returns the text of the problem when the member is missing or not a string.
fn member_str<'a>(object: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("{key} is missing or not a string"))
}

/// Reads a pair `[number, text]` of an array member.
///
/// # Arguments
///
/// * `object` - The object.
/// * `key` - The member name of the array.
///
/// # Returns
///
/// The pairs in file order.
///
/// # Errors
///
/// Returns the text of the problem when the member is not an array of `[number, string]` pairs.
fn member_pairs(object: &Map<String, Value>, key: &str) -> Result<Vec<(u32, String)>, String> {
    let items = object
        .get(key)
        .and_then(Value::as_array)
        .ok_or_else(|| format!("{key} is missing or not an array"))?;
    let mut pairs = Vec::with_capacity(items.len());
    for item in items {
        let pair = item
            .as_array()
            .filter(|pair| pair.len() == 2)
            .ok_or_else(|| format!("{key} holds an entry that is not a pair"))?;
        let id = pair[0]
            .as_u64()
            .and_then(|value| u32::try_from(value).ok())
            .ok_or_else(|| format!("{key} holds an id that is not a u32"))?;
        let text = pair[1]
            .as_str()
            .ok_or_else(|| format!("{key} holds a value that is not a string"))?;
        pairs.push((id, text.to_owned()));
    }
    Ok(pairs)
}

/// Reads a manifest.
///
/// # Arguments
///
/// * `bytes` - The file content.
///
/// # Returns
///
/// The manifest.
///
/// # Errors
///
/// Returns the text of the first problem: bad JSON, another `version`, a missing or mistyped member, or a hash that
/// is not lowercase hexadecimal of the right length.
pub(crate) fn parse_manifest(bytes: &[u8]) -> Result<Manifest, String> {
    let value: Value =
        serde_json::from_slice(bytes).map_err(|error| format!("not valid JSON: {error}"))?;
    let object = value.as_object().ok_or("the document is not an object")?;
    if member_u64(object, "version")? != MANIFEST_VERSION {
        return Err("unsupported manifest version".to_owned());
    }
    let narrow = |key: &str, value: u64| {
        u8::try_from(value).map_err(|_| format!("{key} does not fit a byte"))
    };
    let map_id = u32::try_from(member_u64(object, "mapId")?)
        .map_err(|_| "mapId does not fit a u32".to_owned())?;
    let ax = narrow("ax", member_u64(object, "ax")?)?;
    let ay = narrow("ay", member_u64(object, "ay")?)?;
    let core_items = object
        .get("core")
        .and_then(Value::as_array)
        .filter(|items| items.len() == 4)
        .ok_or("core is missing or not four numbers")?;
    let mut core = [0.0f64; 4];
    for (slot, item) in core.iter_mut().zip(core_items) {
        *slot = item
            .as_f64()
            .ok_or("core holds a value that is not a number")?;
    }
    let border_yd = object
        .get("borderYd")
        .and_then(Value::as_f64)
        .ok_or("borderYd is missing or not a number")?;
    let settings_hash = u64::from_be_bytes(
        unhex::<8>(member_str(object, "settingsHash")?)
            .ok_or("settingsHash is not 16 lowercase hex characters")?,
    );
    let mut input_files = Vec::new();
    for (id, text) in member_pairs(object, "inputFiles")? {
        let key =
            unhex::<16>(&text).ok_or("an input file key is not 32 lowercase hex characters")?;
        input_files.push((id, key));
    }
    let links = member_pairs(object, "links")?
        .into_iter()
        .map(|(link_id, geometry_hash)| LinkRecord {
            link_id,
            geometry_hash,
        })
        .collect();
    let hash = unhex::<16>(member_str(object, "inputHash")?)
        .ok_or("inputHash is not 32 lowercase hex characters")?;
    Ok(Manifest {
        map_id,
        ax,
        ay,
        core,
        border_yd,
        settings_hash,
        input_files,
        links,
        input_hash: hash,
    })
}

/// Counts what changed between the manifests of one ADT.
///
/// # Arguments
///
/// * `old` - The manifest of the previous bake.
/// * `new` - The manifest of this run.
///
/// # Returns
///
/// The counts of added, removed and changed files and links.
pub(crate) fn diff_manifests(old: &Manifest, new: &Manifest) -> ManifestDiff {
    let old_files: BTreeMap<u32, [u8; 16]> = old.input_files.iter().copied().collect();
    let new_files: BTreeMap<u32, [u8; 16]> = new.input_files.iter().copied().collect();
    let old_links: BTreeMap<u32, &str> = old
        .links
        .iter()
        .map(|link| (link.link_id, link.geometry_hash.as_str()))
        .collect();
    let new_links: BTreeMap<u32, &str> = new
        .links
        .iter()
        .map(|link| (link.link_id, link.geometry_hash.as_str()))
        .collect();
    let count = |value: usize| u32::try_from(value).unwrap_or(u32::MAX);
    let files_added = new_files
        .keys()
        .filter(|id| !old_files.contains_key(id))
        .count();
    let files_removed = old_files
        .keys()
        .filter(|id| !new_files.contains_key(id))
        .count();
    let files_changed = new_files
        .iter()
        .filter(|(id, key)| old_files.get(id).is_some_and(|before| before != *key))
        .count();
    let links_added = new_links
        .keys()
        .filter(|id| !old_links.contains_key(id))
        .count();
    let links_removed = old_links
        .keys()
        .filter(|id| !new_links.contains_key(id))
        .count();
    let links_changed = new_links
        .iter()
        .filter(|(id, hash)| old_links.get(id).is_some_and(|before| before != *hash))
        .count();
    ManifestDiff {
        files_added: count(files_added),
        files_removed: count(files_removed),
        files_changed: count(files_changed),
        links_added: count(links_added),
        links_removed: count(links_removed),
        links_changed: count(links_changed),
    }
}

/// Decides whether an ADT is baked and why.
///
/// # Arguments
///
/// * `previous` - The entry of the previous index, if any.
/// * `previous_settings_hash` - The `settingsHash` of the previous index.
/// * `settings_hash` - The settings hash of this run.
/// * `hash` - The input hash of this run.
/// * `force` - Whether stored hashes are ignored.
/// * `files_present` - Whether every file the previous entry needs exists (the `WNAV` file of a baked entry and, for
///   a map with a walk overlay, the `WWLK` file).
///
/// # Returns
///
/// The reason; [`Reason::Unchanged`] means skip.
pub(crate) fn decide(
    previous: Option<&AdtEntry>,
    previous_settings_hash: Option<u64>,
    settings_hash: u64,
    hash: [u8; 16],
    force: bool,
    files_present: bool,
) -> Reason {
    if force {
        return Reason::Forced;
    }
    let Some(entry) = previous else {
        return Reason::New;
    };
    match &entry.status {
        AdtStatus::Pending => Reason::New,
        AdtStatus::Failed(_) => Reason::FailedBefore,
        AdtStatus::Baked(_) | AdtStatus::Empty => {
            if previous_settings_hash != Some(settings_hash) {
                Reason::SettingsChanged
            } else if entry.input_hash != Some(hash) {
                Reason::InputChanged
            } else if !files_present {
                Reason::FileMissing
            } else {
                Reason::Unchanged
            }
        }
    }
}

/// Whether the files a previous entry needs exist.
///
/// # Arguments
///
/// * `nav_dir` - The `nav/v1/{mapId}` folder.
/// * `walk_dir` - The `walk/v1/{mapId}` folder.
/// * `entry` - The previous entry.
/// * `walk` - The previous walk index, when the map has a walk overlay.
/// * `has_walk` - Whether the map has a walk overlay.
///
/// # Returns
///
/// True when the `WNAV` file of a baked entry exists and, for a map with an overlay, the `WWLK` file of its cell.
pub(crate) fn files_present(
    nav_dir: &Path,
    walk_dir: &Path,
    entry: &AdtEntry,
    walk: Option<&WalkIndex>,
    has_walk: bool,
) -> bool {
    if let AdtStatus::Baked(baked) = &entry.status {
        if !nav_dir.join(&baked.file).is_file() {
            return false;
        }
    }
    if !has_walk {
        return true;
    }
    let cell = walk.and_then(|index| {
        index
            .cells
            .iter()
            .find(|cell| cell.ax == entry.ax && cell.ay == entry.ay)
    });
    cell.and_then(|cell| cell.file.as_ref())
        .is_some_and(|file| walk_dir.join(&file.name).is_file())
}

/// Plans the selected ADTs of a map.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `selected` - The ADTs to consider, ascending by `(y, x)`.
/// * `previous` - The previous nav index.
/// * `walk` - The previous walk index.
///
/// # Returns
///
/// One entry per selected ADT.
///
/// # Errors
///
/// Returns [`CliError::Navmesh`] when the input files of an ADT cannot be listed.
pub(crate) fn plan_adts(
    ctx: &MapContext<'_>,
    selected: &[AdtCoord],
    previous: Option<&NavIndex>,
    walk: Option<&WalkIndex>,
) -> Result<Vec<PlanEntry>, CliError> {
    let settings_hash = ctx.nav.settings_hash();
    let by_key: BTreeMap<(u8, u8), &AdtEntry> = previous
        .map(|index| {
            index
                .adts
                .iter()
                .map(|entry| ((entry.ax, entry.ay), entry))
                .collect()
        })
        .unwrap_or_default();
    let force = ctx.flags.force || ctx.listing_misses > 0;
    let mut plan = Vec::with_capacity(selected.len());
    for coord in selected {
        let manifest = build_manifest(ctx.map_id, *coord, &ctx.nav, ctx.index, &ctx.links)?;
        let entry = by_key.get(&(coord.x, coord.y)).copied();
        let present = entry.is_none_or(|entry| {
            files_present(
                &ctx.nav_dir,
                &ctx.walk_dir,
                entry,
                walk,
                ctx.placement.is_some(),
            )
        });
        let reason = decide(
            entry,
            previous.map(|index| index.settings_hash),
            settings_hash,
            manifest.input_hash,
            force,
            present,
        );
        plan.push(PlanEntry {
            coord: *coord,
            manifest,
            reason,
        });
    }
    Ok(plan)
}

/// The `--dry-run` output of one map: one canonical JSON object.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `plan` - The plan, ascending by `(y, x)`.
///
/// # Returns
///
/// `{ mapId, settingsHash, force, listingMisses, adts: [{ ax, ay, action, reason, inputHash }] }` as canonical JSON.
pub(crate) fn dry_run_json(ctx: &MapContext<'_>, plan: &[PlanEntry]) -> Vec<u8> {
    let adts: Vec<Value> = plan
        .iter()
        .map(|entry| {
            let action = if entry.reason.bakes() { "bake" } else { "skip" };
            sorted_object(vec![
                ("ax", Value::from(entry.coord.x)),
                ("ay", Value::from(entry.coord.y)),
                ("action", Value::from(action)),
                ("reason", Value::from(entry.reason.as_str())),
                ("inputHash", Value::from(hex(&entry.manifest.input_hash))),
            ])
        })
        .collect();
    let value = sorted_object(vec![
        ("mapId", Value::from(ctx.map_id)),
        (
            "settingsHash",
            Value::from(format!("{:016x}", ctx.nav.settings_hash())),
        ),
        ("force", Value::from(ctx.flags.force)),
        ("listingMisses", Value::from(ctx.listing_misses)),
        ("adts", Value::Array(adts)),
    ]);
    canonical_bytes(&value)
}
