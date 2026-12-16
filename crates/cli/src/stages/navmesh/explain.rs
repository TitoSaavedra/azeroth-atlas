//! The `--explain` diagnostic path: prints one ADT's input manifest and its diff against the last bake as canonical
//! JSON on stdout, without taking a lock, gathering geometry or writing any file.

use std::collections::{BTreeMap, BTreeSet};

use navmesh::hex;
use navmesh::index::{AdtStatus, NavIndex};
use serde_json::Value;
use wowread::world_frame::AdtCoord;

use super::plan::{Manifest, build_manifest, canonical_bytes, parse_manifest, sorted_object};
use super::publish::read_optional;
use super::{MapContext, MapOutcome, manifest_path, read_previous};
use crate::error::CliError;

/// The index status label of one ADT, or `"absent"` when the index is missing or has no entry for it.
///
/// # Arguments
///
/// * `index` - The previous nav index, if any.
/// * `coord` - The ADT to look up.
///
/// # Returns
///
/// One of `"baked"`, `"empty"`, `"failed"`, `"pending"` or `"absent"`.
pub(crate) fn adt_status_label(index: Option<&NavIndex>, coord: AdtCoord) -> &'static str {
    let entry = index.and_then(|nav| {
        nav.adts
            .iter()
            .find(|candidate| candidate.ax == coord.x && candidate.ay == coord.y)
    });
    match entry.map(|found| &found.status) {
        Some(AdtStatus::Baked(_)) => "baked",
        Some(AdtStatus::Empty) => "empty",
        Some(AdtStatus::Failed(_)) => "failed",
        Some(AdtStatus::Pending) => "pending",
        None => "absent",
    }
}

/// Computes the diff object between the current manifest of an ADT and the manifest of its previous bake.
///
/// When `previous` is `None`, `"previous"` is `false`, `"settingsChanged"` and `"inputHashChanged"` are `false`, and
/// every diff list is empty. A moved link (same id, different geometry hash) appears in both `"linksRemoved"` (old
/// hash) and `"linksAdded"` (new hash).
///
/// # Arguments
///
/// * `current` - The manifest computed for this run.
/// * `previous` - The manifest read from `inputs/{ax}_{ay}.json` of the last bake, if any.
///
/// # Returns
///
/// A canonical JSON object with sorted keys: `added`, `changed`, `inputHashChanged`, `linksAdded`, `linksRemoved`,
/// `previous`, `removed`, `settingsChanged`.
pub(crate) fn diff_manifest(current: &Manifest, previous: Option<&Manifest>) -> Value {
    let Some(prev) = previous else {
        return sorted_object(vec![
            ("previous", Value::from(false)),
            ("settingsChanged", Value::from(false)),
            ("added", Value::Array(Vec::new())),
            ("removed", Value::Array(Vec::new())),
            ("changed", Value::Array(Vec::new())),
            ("linksAdded", Value::Array(Vec::new())),
            ("linksRemoved", Value::Array(Vec::new())),
            ("inputHashChanged", Value::from(false)),
        ]);
    };

    let old_files: BTreeMap<u32, [u8; 16]> = prev.input_files.iter().copied().collect();
    let new_files: BTreeMap<u32, [u8; 16]> = current.input_files.iter().copied().collect();

    let added: Vec<Value> = new_files
        .iter()
        .filter(|(id, _)| !old_files.contains_key(id))
        .map(|(id, key)| Value::Array(vec![Value::from(*id), Value::from(hex(key))]))
        .collect();

    let removed: Vec<Value> = old_files
        .iter()
        .filter(|(id, _)| !new_files.contains_key(id))
        .map(|(id, key)| Value::Array(vec![Value::from(*id), Value::from(hex(key))]))
        .collect();

    let changed: Vec<Value> = new_files
        .iter()
        .filter_map(|(id, new_key)| {
            let old_key = old_files.get(id)?;
            if old_key == new_key {
                return None;
            }
            Some(Value::Array(vec![
                Value::from(*id),
                Value::from(hex(old_key)),
                Value::from(hex(new_key)),
            ]))
        })
        .collect();

    let old_links: BTreeSet<(u32, &str)> = prev
        .links
        .iter()
        .map(|link| (link.link_id, link.geometry_hash.as_str()))
        .collect();
    let new_links: BTreeSet<(u32, &str)> = current
        .links
        .iter()
        .map(|link| (link.link_id, link.geometry_hash.as_str()))
        .collect();

    let links_added: Vec<Value> = new_links
        .difference(&old_links)
        .map(|(id, hash)| Value::Array(vec![Value::from(*id), Value::from(*hash)]))
        .collect();

    let links_removed: Vec<Value> = old_links
        .difference(&new_links)
        .map(|(id, hash)| Value::Array(vec![Value::from(*id), Value::from(*hash)]))
        .collect();

    let settings_changed = prev.settings_hash != current.settings_hash;
    let input_hash_changed = prev.input_hash != current.input_hash;

    sorted_object(vec![
        ("previous", Value::from(true)),
        ("settingsChanged", Value::from(settings_changed)),
        ("added", Value::Array(added)),
        ("removed", Value::Array(removed)),
        ("changed", Value::Array(changed)),
        ("linksAdded", Value::Array(links_added)),
        ("linksRemoved", Value::Array(links_removed)),
        ("inputHashChanged", Value::from(input_hash_changed)),
    ])
}

/// Formats the canonical `--explain` JSON document of one ADT with a trailing newline.
///
/// # Arguments
///
/// * `manifest` - The manifest computed for this run.
/// * `status` - The current index status of the ADT, or `"absent"`.
/// * `previous` - The manifest of the previous bake, if any.
///
/// # Returns
///
/// Compact JSON bytes with sorted object keys and one trailing newline.
pub(crate) fn explain_json(
    manifest: &Manifest,
    status: &str,
    previous: Option<&Manifest>,
) -> Vec<u8> {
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
    let diff = diff_manifest(manifest, previous);
    let value = sorted_object(vec![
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
        ("status", Value::from(status)),
        ("diff", diff),
    ]);
    canonical_bytes(&value)
}

/// Runs the lock-free `--explain` path for one ADT: reads the previous index and manifest read-only, computes the
/// manifest and diff, writes the canonical JSON to stdout (via `ctx.dry_run_out`) and logs `navmesh.explain.end`.
///
/// # Arguments
///
/// * `ctx` - The run context.
/// * `coord` - The ADT to explain.
///
/// # Returns
///
/// A [`MapOutcome`] with zero counts and `generation: None`.
///
/// # Errors
///
/// Returns [`CliError::Usage`] when `coord` is not in the WDT of the map; [`CliError::Navmesh`] when the previous
/// index or previous manifest is malformed or the placement index cannot list the input files; and [`CliError::Io`]
/// when reading the previous files or writing stdout fails.
pub(crate) fn run_explain(ctx: &MapContext<'_>, coord: AdtCoord) -> Result<MapOutcome, CliError> {
    if !ctx.wdt_adts.contains(&coord) {
        return Err(CliError::Usage(format!(
            "--explain entry {:02}_{:02} is not in the WDT of map {}",
            coord.x, coord.y, ctx.map_id
        )));
    }
    let previous = read_previous(ctx)?;
    let manifest = build_manifest(ctx.map_id, coord, &ctx.nav, ctx.index, &ctx.links)?;
    let prev_path = manifest_path(&ctx.nav_dir, coord);
    let prev_manifest = match read_optional(&prev_path)? {
        None => None,
        Some(bytes) => {
            let parsed = parse_manifest(&bytes).map_err(|error| {
                CliError::Navmesh(format!(
                    "previous manifest of ADT {:02}_{:02} is malformed: {error}",
                    coord.x, coord.y
                ))
            })?;
            Some(parsed)
        }
    };
    let status = adt_status_label(previous.nav.as_ref(), coord);
    let bytes = explain_json(&manifest, status, prev_manifest.as_ref());
    (ctx.dry_run_out)(&bytes).map_err(|source| CliError::Io {
        path: "stdout".to_owned(),
        source,
    })?;
    let input_hash_changed = prev_manifest
        .as_ref()
        .is_some_and(|prev| prev.input_hash != manifest.input_hash);
    tracing::info!(
        event = "navmesh.explain.end",
        map_id = ctx.map_id,
        ax = coord.x,
        ay = coord.y,
        input_hash_changed
    );
    Ok(MapOutcome {
        map_id: ctx.map_id,
        generation: None,
        baked: 0,
        skipped: 0,
        empty: 0,
        failed: 0,
        pending: 0,
    })
}
