//! The `npcs` stage: decodes the QuestieDB Forever NPCs and upserts them into the `npcs` table.
//!
//! Port of `run_npcs_import` and of the `npcs` subcommand's flags in `importer/src/wowmap_import/npcs.py` and `cli.py`.
//! Only NPC rows are written. The Python run passes no map points, so `map_points` is left as it is.

use std::path::PathBuf;

use clap::Args;
use wowread::addon_questiedb::NpcRecord;

use crate::addons::questiedb::load_npcs;
use crate::db::npcs::upsert_npcs_and_points;
use crate::error::CliError;
use crate::settings::Settings;

/// Categories kept when enemies are not included: services and flight masters.
const SERVICE_CATEGORIES: [&str; 2] = ["service", "flight_master"];

/// Flags of the `npcs` subcommand.
#[derive(Debug, Clone, PartialEq, Eq, Args)]
pub struct NpcsArgs {
    /// Skip writing NPC rows to Postgres.
    #[arg(long)]
    pub no_db: bool,
    /// Include normal, elite, rare and boss NPCs in addition to services and flight masters.
    #[arg(long)]
    pub include_enemies: bool,
    /// Also append the JSON log lines to this file. Unlike the other subcommands, this flag has no environment default.
    #[arg(long, value_name = "PATH")]
    pub log_file: Option<PathBuf>,
}

/// Counters of one `npcs` run, the Python importer's summary dictionary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NpcsSummary {
    /// NPCs decoded from the TOC, before any filter.
    pub decoded: usize,
    /// NPCs kept by the category filter (all of them with `include_enemies`).
    pub selected: usize,
    /// NPCs written to the database; 0 when `--no-db` is set.
    pub upserted: usize,
}

/// Decodes the QuestieDB NPCs and, when `write_db` is set, upserts the selected ones into Postgres.
///
/// The selection keeps the `service` and `flight_master` categories unless `include_enemies` is set. The `npcs.summary`
/// event carries the three counters. The Python code logs the same counters through a logger outside the importer's
/// handler, so the line never reached the output; here it is emitted.
///
/// # Arguments
///
/// * `settings` - The run settings: the install root for the TOC, and the connection string when writing.
/// * `write_db` - Whether to write the NPC rows (`!--no-db`).
/// * `include_enemies` - Whether to keep the non-service categories as well.
///
/// # Returns
///
/// The counters of the run.
///
/// # Errors
///
/// Returns [`CliError::Import`] when `QuestieDB_Forever.toc` is missing or is not UTF-8, [`CliError::Io`] when it cannot be
/// read, [`CliError::Read`] when an entry fails to decode, and [`CliError::Import`] carrying the database message when the
/// write fails.
pub fn run_npcs_import(settings: &Settings, write_db: bool, include_enemies: bool) -> Result<NpcsSummary, CliError> {
    let all: Vec<NpcRecord> = load_npcs(&settings.wow_root)?;
    let decoded = all.len();
    let selected: Vec<NpcRecord> = if include_enemies {
        all
    } else {
        all.into_iter().filter(|npc| SERVICE_CATEGORIES.contains(&npc.category)).collect()
    };
    let selected_count = selected.len();

    let mut upserted = 0usize;
    if write_db {
        if let Some(database_url) = settings.database_url.as_deref() {
            let (npcs_written, _points_written) = upsert_npcs_and_points(database_url, &selected, &[])?;
            upserted = npcs_written;
        }
    }

    tracing::info!(
        event = "npcs.summary",
        decoded = decoded as u64,
        selected = selected_count as u64,
        upserted = upserted as u64,
    );
    Ok(NpcsSummary { decoded, selected: selected_count, upserted })
}
