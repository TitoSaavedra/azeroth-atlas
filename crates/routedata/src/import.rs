//! Client-table inputs of the route snapshot and [`build_snapshot`], the pure builder.
//!
//! The input structs carry one field per column the importer reads from the client tables (floats widened to
//! `f64`); the `cli` crate maps rows into them. [`build_snapshot`] reads no file and logs nothing: it returns the
//! [`Snapshot`] and the warnings the stage prints, or every [`ImportError`] it found.

use std::collections::{BTreeMap, BTreeSet};

use crate::curated::{
    CuratedFile, HubFaction, NodeFaction, TransportRoute, elevator_geometry_hash,
};
use crate::grid::{AreaGrid, NO_ADT};
use crate::hubs::{HubRules, ResolvedHub, resolve_hubs};
use crate::levels::{LevelInputs, ResolvedLevel, resolve_levels};
use crate::settings::{
    LEVEL_SOURCE_ORDER, TAXI_COST_COPPER_PER_UNIT, TAXI_DELAY_SECONDS_PER_UNIT, TAXI_UNITS_VERIFIED,
};
use crate::snapshot::{
    Area, ElevatorRecord, FactionSource, HubSource, ImportSummary, Snapshot, SnapshotHop,
    SnapshotRoute, SnapshotStop, TaxiNode, TaxiPath, TaxiPoint, Units,
};

/// Taxi node flag bit of the Alliance.
const NODE_ALLIANCE_BIT: u32 = 0x1;

/// Taxi node flag bit of the Horde.
const NODE_HORDE_BIT: u32 = 0x2;

/// Taxi path point flag: the path jumps to this point, so the segment that ends here has no length.
const POINT_TELEPORT_FLAG: u32 = 0x1;

/// Taxi path point flag: the path stops at this point.
const POINT_STOP_FLAG: u32 = 0x2;

/// Chunks along one edge of an ADT tile.
const CHUNKS_PER_ADT: u32 = 16;

/// One row of the taxi node table.
#[derive(Debug, Clone, PartialEq)]
pub struct TaxiNodeIn {
    /// Row id.
    pub id: u32,
    /// Name of the node.
    pub name: String,
    /// Map the node lies on.
    pub map_id: u32,
    /// Position `[x, y, z]` in yards.
    pub pos: [f64; 3],
    /// Raw flags; bit `0x1` marks Alliance, `0x2` Horde.
    pub flags: u32,
}

/// One row of the taxi path table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaxiPathIn {
    /// Row id.
    pub id: u32,
    /// Id of the node the path starts at.
    pub from_node: u32,
    /// Id of the node the path ends at.
    pub to_node: u32,
    /// Cost in client units.
    pub cost: u32,
}

/// One row of the taxi path node table.
#[derive(Debug, Clone, PartialEq)]
pub struct TaxiPathNodeIn {
    /// Row id.
    pub id: u32,
    /// Id of the path the point belongs to.
    pub path_id: u32,
    /// Position of the point inside its path.
    pub node_index: u32,
    /// Map the point lies on.
    pub map_id: u32,
    /// Position `[x, y, z]` in yards.
    pub loc: [f64; 3],
    /// Raw flags; bit `0x1` teleports, bit `0x2` stops.
    pub flags: u32,
    /// Delay in client units.
    pub delay: u32,
}

/// One row of the area table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AreaIn {
    /// Row id.
    pub id: u32,
    /// Name of the area.
    pub name: String,
    /// Map the area lies on.
    pub map_id: u32,
    /// Id of the parent area, `0` for none.
    pub parent_id: u32,
    /// Exploration level.
    pub exploration_level: u32,
    /// Faction group mask; bit `0x2` Alliance, bit `0x4` Horde.
    pub faction_group_mask: u32,
    /// Id of the content tuning row of the area, `0` for none.
    pub content_tuning_id: u32,
    /// The two flag words of the area.
    pub flags: [u32; 2],
}

/// One row of the content tuning table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentTuningIn {
    /// Row id.
    pub id: u32,
    /// Raw flags; bit `0x2` marks a range that scales with the player.
    pub flags: u32,
    /// Lowest level of the range.
    pub min_level_squish: i32,
    /// Highest level of the range.
    pub max_level_squish: i32,
    /// Scaling offset of the lowest level.
    pub min_level_scaling_offset: i32,
    /// Scaling offset of the highest level.
    pub max_level_scaling_offset: i32,
}

/// One row of the UI map table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UiMapIn {
    /// Row id.
    pub id: u32,
    /// Id of the content tuning row of the UI map, `0` for none.
    pub content_tuning_id: u32,
}

/// One row of the UI map assignment table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UiMapAssignmentIn {
    /// Row id.
    pub id: u32,
    /// Id of the UI map.
    pub ui_map_id: u32,
    /// Order of the assignment among the ones of an area; the lowest is used.
    pub order_index: i32,
    /// Map of the assignment.
    pub map_id: i32,
    /// Area of the assignment.
    pub area_id: i32,
}

/// Every client table the builder reads.
#[derive(Debug, Clone, Copy)]
pub struct ClientTables<'a> {
    /// Client build, such as `1.15.8.63829`.
    pub build: &'a str,
    /// Taxi node rows.
    pub taxi_nodes: &'a [TaxiNodeIn],
    /// Taxi path rows.
    pub taxi_paths: &'a [TaxiPathIn],
    /// Taxi path node rows.
    pub taxi_path_nodes: &'a [TaxiPathNodeIn],
    /// Area rows that could be decoded.
    pub areas: &'a [AreaIn],
    /// Ids of the area rows that are encrypted and could not be decoded.
    pub encrypted_area_ids: &'a [u32],
    /// Content tuning rows.
    pub content_tuning: &'a [ContentTuningIn],
    /// UI map rows.
    pub ui_maps: &'a [UiMapIn],
    /// UI map assignment rows.
    pub ui_map_assignments: &'a [UiMapAssignmentIn],
}

/// The factions a quest NPC is hostile to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostileTo {
    /// Hostile to the Alliance only.
    Alliance,
    /// Hostile to the Horde only.
    Horde,
    /// Hostile to both factions.
    Both,
    /// Hostile to neither faction.
    Neither,
}

/// Level range of one NPC of the quest database, the input of the `questie_npcs` level source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuestieNpcLevel {
    /// Lowest level of the NPC.
    pub min_level: u8,
    /// Highest level of the NPC.
    pub max_level: u8,
    /// Factions the NPC is hostile to.
    pub hostile_to: HostileTo,
    /// Whether the NPC is an elite.
    pub elite: bool,
    /// Ids of the areas the NPC spawns in.
    pub zone_ids: Vec<u32>,
}

/// A snapshot with the warnings found while building it.
#[derive(Debug, Clone, PartialEq)]
pub struct BuiltSnapshot {
    /// The snapshot.
    pub snapshot: Snapshot,
    /// What the stage should log, in a fixed order.
    pub warnings: Vec<ImportWarning>,
}

/// A problem that does not stop the import.
#[derive(Debug, Clone, PartialEq)]
pub enum ImportWarning {
    /// The curated file names another client build than the tables.
    CuratedBuildMismatch {
        /// Build named by the curated file.
        curated: String,
        /// Build of the client tables.
        client: String,
    },
    /// A stop of a route with a taxi path lies farther than its board radius from every stop point of the path.
    StopOffPath {
        /// Key of the route.
        route: String,
        /// Key of the stop.
        stop: String,
        /// 3D distance in yards to the nearest stop point of the path on the map of the stop; `f64::MAX`
        /// when the path has none there.
        distance_yd: f64,
    },
    /// A stop of a route lies where the area grids have no ADT.
    StopOffGrid {
        /// Key of the route.
        route: String,
        /// Key of the stop.
        stop: String,
    },
}

impl ImportWarning {
    /// Returns the constant name of the warning for the log line: `curated_build_mismatch`, `stop_off_path` or
    /// `stop_off_grid`.
    #[must_use]
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::CuratedBuildMismatch { .. } => "curated_build_mismatch",
            Self::StopOffPath { .. } => "stop_off_path",
            Self::StopOffGrid { .. } => "stop_off_grid",
        }
    }
}

/// A problem that stops the import.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ImportError {
    /// The curated file names an area or taxi node that no table holds.
    #[error("curated file {pointer} names unknown id {id}")]
    CuratedUnknownId {
        /// JSON Pointer of the id inside the curated file.
        pointer: String,
        /// The unknown id.
        id: u32,
    },
    /// The curated file names a taxi path that no table holds.
    #[error("curated file {pointer} names unknown taxi path {id}")]
    CuratedUnknownTaxiPath {
        /// JSON Pointer of the id inside the curated file.
        pointer: String,
        /// The unknown taxi path id.
        id: u32,
    },
    /// The parent links of an area lead back to an area already on the way up.
    #[error("area {area_id} has a parent cycle")]
    AreaParentCycle {
        /// The area whose parent walk cycles.
        area_id: u32,
    },
    /// The parent chain of an area has more than 8 ancestors.
    #[error("area {area_id} has more than 8 ancestors")]
    AreaParentTooDeep {
        /// The area whose parent chain is too long.
        area_id: u32,
    },
}

/// Returns a length as the `u32` of a count, saturating.
fn count_of(length: usize) -> u32 {
    u32::try_from(length).unwrap_or(u32::MAX)
}

/// Returns the grid of a map; the first wins when a map has two.
fn grid_of(grids: &[AreaGrid], map_id: u32) -> Option<&AreaGrid> {
    grids.iter().find(|grid| grid.map_id() == map_id)
}

/// Returns whether the map has a grid and the cell at `(x, y)` holds an ADT.
fn is_on_grid(grids: &[AreaGrid], map_id: u32, x: f64, y: f64) -> bool {
    let cell = grid_of(grids, map_id).and_then(|grid| grid.cell_at(x, y));
    cell.is_some_and(|found| found.value != NO_ADT)
}

/// Checks every id the curated file names against the tables.
fn curated_errors(tables: &ClientTables<'_>, curated: &CuratedFile) -> Vec<ImportError> {
    let mut known_areas: BTreeSet<u32> = tables.areas.iter().map(|area| area.id).collect();
    known_areas.extend(tables.encrypted_area_ids.iter().copied());
    let known_nodes: BTreeSet<u32> = tables.taxi_nodes.iter().map(|node| node.id).collect();
    let known_paths: BTreeSet<u32> = tables.taxi_paths.iter().map(|path| path.id).collect();
    let mut errors = Vec::new();
    for (index, entry) in curated.area_levels.iter().enumerate() {
        if !known_areas.contains(&entry.area_id) {
            errors.push(ImportError::CuratedUnknownId {
                pointer: format!("/areaLevels/{index}/areaId"),
                id: entry.area_id,
            });
        }
    }
    for (index, entry) in curated.area_hubs.iter().enumerate() {
        if !known_areas.contains(&entry.area_id) {
            errors.push(ImportError::CuratedUnknownId {
                pointer: format!("/areaHubs/{index}/areaId"),
                id: entry.area_id,
            });
        }
    }
    for (index, entry) in curated.taxi_node_faction.iter().enumerate() {
        if !known_nodes.contains(&entry.node_id) {
            errors.push(ImportError::CuratedUnknownId {
                pointer: format!("/taxiNodeFaction/{index}/nodeId"),
                id: entry.node_id,
            });
        }
    }
    for (index, route) in curated.routes.iter().enumerate() {
        let unknown_path = route
            .taxi_path_id
            .filter(|path_id| !known_paths.contains(path_id));
        if let Some(id) = unknown_path {
            errors.push(ImportError::CuratedUnknownTaxiPath {
                pointer: format!("/routes/{index}/taxiPathId"),
                id,
            });
        }
    }
    errors
}

/// Returns the faction mask and its source of a taxi node. A curated override always wins.
fn node_faction(flags: u32, curated: Option<NodeFaction>) -> (u8, FactionSource) {
    if let Some(faction) = curated {
        let mask = match faction {
            NodeFaction::Alliance => 1,
            NodeFaction::Horde => 2,
            NodeFaction::Both => 3,
            NodeFaction::None => 0,
        };
        return (mask, FactionSource::Curated);
    }
    let has_alliance = flags & NODE_ALLIANCE_BIT != 0;
    let has_horde = flags & NODE_HORDE_BIT != 0;
    match (has_alliance, has_horde) {
        (false, false) => (0, FactionSource::None),
        (true, false) => (1, FactionSource::Client),
        (false, true) => (2, FactionSource::Client),
        (true, true) => (3, FactionSource::Client),
    }
}

/// Builds the taxi nodes, sorted by id; the first row of an id wins.
fn build_nodes(
    tables: &ClientTables<'_>,
    curated: &CuratedFile,
    grids: &[AreaGrid],
) -> Vec<TaxiNode> {
    let overrides: BTreeMap<u32, NodeFaction> = curated
        .taxi_node_faction
        .iter()
        .map(|entry| (entry.node_id, entry.faction))
        .collect();
    let mut seen = BTreeSet::new();
    let mut nodes: Vec<TaxiNode> = tables
        .taxi_nodes
        .iter()
        .filter(|row| seen.insert(row.id))
        .map(|row| {
            let (faction_mask, faction_source) =
                node_faction(row.flags, overrides.get(&row.id).copied());
            TaxiNode {
                id: row.id,
                map_id: row.map_id,
                name: row.name.clone(),
                x: row.pos[0],
                y: row.pos[1],
                z: row.pos[2],
                raw_flags: row.flags,
                faction_mask,
                faction_source,
                on_grid: is_on_grid(grids, row.map_id, row.pos[0], row.pos[1]),
            }
        })
        .collect();
    nodes.sort_by_key(|node| node.id);
    nodes
}

/// Returns the length in yards of a path: the 3D segments between consecutive points on the same map, without a
/// segment that ends at a teleport point.
fn path_length(points: &[TaxiPoint]) -> f64 {
    let mut length = 0.0;
    for pair in points.windows(2) {
        let is_same_map = pair[0].map_id == pair[1].map_id;
        let is_teleport = pair[1].flags & POINT_TELEPORT_FLAG != 0;
        if is_same_map && !is_teleport {
            let dx = pair[1].x - pair[0].x;
            let dy = pair[1].y - pair[0].y;
            let dz = pair[1].z - pair[0].z;
            length += (dx * dx + dy * dy + dz * dz).sqrt();
        }
    }
    length
}

/// Groups the path node rows by path, each group in node order.
fn points_by_path(rows: &[TaxiPathNodeIn]) -> BTreeMap<u32, Vec<&TaxiPathNodeIn>> {
    let mut groups: BTreeMap<u32, Vec<&TaxiPathNodeIn>> = BTreeMap::new();
    for row in rows {
        groups.entry(row.path_id).or_default().push(row);
    }
    for group in groups.values_mut() {
        group.sort_by_key(|row| (row.node_index, row.id));
    }
    groups
}

/// Builds the taxi paths and the sorted ids of the dropped ones. A path stays when both of its nodes exist and
/// it has at least two points.
fn build_paths(
    tables: &ClientTables<'_>,
    points: &BTreeMap<u32, Vec<&TaxiPathNodeIn>>,
) -> (Vec<TaxiPath>, Vec<u32>) {
    let node_ids: BTreeSet<u32> = tables.taxi_nodes.iter().map(|node| node.id).collect();
    let mut kept = Vec::new();
    let mut dropped = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for row in tables.taxi_paths {
        if !seen.insert(row.id) {
            continue;
        }
        let rows = points.get(&row.id).map_or(&[][..], Vec::as_slice);
        let has_nodes = node_ids.contains(&row.from_node) && node_ids.contains(&row.to_node);
        if !has_nodes || rows.len() < 2 {
            dropped.insert(row.id);
            continue;
        }
        let path_points: Vec<TaxiPoint> = rows
            .iter()
            .map(|node| TaxiPoint {
                map_id: node.map_id,
                x: node.loc[0],
                y: node.loc[1],
                z: node.loc[2],
                flags: node.flags,
                delay_s: f64::from(node.delay) * TAXI_DELAY_SECONDS_PER_UNIT,
            })
            .collect();
        kept.push(TaxiPath {
            id: row.id,
            from: row.from_node,
            to: row.to_node,
            cost_copper: u64::from(row.cost).saturating_mul(TAXI_COST_COPPER_PER_UNIT),
            fare_is_estimated: !TAXI_UNITS_VERIFIED,
            length_yd: path_length(&path_points),
            stop_delay_s: path_points.iter().map(|point| point.delay_s).sum(),
            delay_is_estimated: !TAXI_UNITS_VERIFIED,
            points: path_points,
        });
    }
    kept.sort_by_key(|path| path.id);
    (kept, dropped.into_iter().collect())
}

/// Builds the snapshot areas, sorted by id: one per decoded row, the first row of an id wins.
fn build_areas(
    tables: &ClientTables<'_>,
    levels: &BTreeMap<u32, ResolvedLevel>,
    hubs: &BTreeMap<u32, ResolvedHub>,
) -> Vec<Area> {
    let mut by_id: BTreeMap<u32, Area> = BTreeMap::new();
    for row in tables.areas {
        let level = levels.get(&row.id).copied().unwrap_or(ResolvedLevel {
            min_level: None,
            max_level: None,
            source: None,
            is_estimated: false,
            from_area_id: None,
        });
        let hub = hubs.get(&row.id).copied().unwrap_or(ResolvedHub {
            hub_faction: None,
            hub_source: HubSource::None,
            hub_from_area_id: None,
            is_sanctuary: false,
        });
        by_id.entry(row.id).or_insert_with(|| Area {
            id: row.id,
            map_id: row.map_id,
            parent_id: row.parent_id,
            name: row.name.clone(),
            faction_group_mask: row.faction_group_mask,
            flags: row.flags,
            min_level: level.min_level,
            max_level: level.max_level,
            level_source: level.source,
            level_is_estimated: level.is_estimated,
            level_from_area_id: level.from_area_id,
            hub_faction: hub.hub_faction,
            hub_source: hub.hub_source,
            hub_from_area_id: hub.hub_from_area_id,
            is_sanctuary: hub.is_sanctuary,
        });
    }
    by_id.into_values().collect()
}

/// Builds the snapshot of one transport route; `onGrid` of each stop comes from the grids.
fn build_route(route: &TransportRoute, grids: &[AreaGrid]) -> SnapshotRoute {
    let stops = route
        .stops
        .iter()
        .map(|stop| SnapshotStop {
            key: stop.key.clone(),
            names: stop.names.clone(),
            map_id: stop.map_id,
            x: stop.at[0],
            y: stop.at[1],
            z: stop.at[2],
            board_radius_yd: stop.board_radius_yd,
            on_grid: is_on_grid(grids, stop.map_id, stop.at[0], stop.at[1]),
        })
        .collect();
    let hops = route
        .hops
        .iter()
        .map(|hop| SnapshotHop {
            from: hop.from.clone(),
            to: hop.to.clone(),
            ride_s: hop.ride_s.value,
            ride_is_estimated: hop.ride_s.is_estimated,
            wait_s: hop.wait_s.value,
            wait_is_estimated: hop.wait_s.is_estimated,
        })
        .collect();
    SnapshotRoute {
        key: route.key.clone(),
        kind: route.kind,
        names: route.names.clone(),
        faction: route.faction,
        fare_copper: route.fare_copper,
        fare_is_estimated: route.fare_is_estimated,
        min_level: route.min_level,
        taxi_path_id: route.taxi_path_id,
        stops,
        hops,
    }
}

/// Builds the transport routes sorted by key and the elevators sorted by link id.
fn build_transports(
    curated: &CuratedFile,
    grids: &[AreaGrid],
) -> (Vec<SnapshotRoute>, Vec<ElevatorRecord>) {
    let mut routes: Vec<SnapshotRoute> = curated
        .routes
        .iter()
        .map(|route| build_route(route, grids))
        .collect();
    routes.sort_by(|first, second| first.key.cmp(&second.key));
    let mut elevators: Vec<ElevatorRecord> = curated
        .elevators
        .iter()
        .map(|elevator| ElevatorRecord {
            link_id: elevator.link_id,
            key: elevator.key.clone(),
            geometry_hash: elevator_geometry_hash(elevator),
            names: elevator.names.clone(),
            map_id: elevator.map_id,
            bottom: elevator.bottom,
            top: elevator.top,
            radius_yd: elevator.radius_yd,
            bidirectional: elevator.bidirectional,
            ride_s: elevator.ride_s.value,
            ride_is_estimated: elevator.ride_s.is_estimated,
            wait_s: elevator.wait_s.value,
            wait_is_estimated: elevator.wait_s.is_estimated,
        })
        .collect();
    elevators.sort_by_key(|elevator| elevator.link_id);
    (routes, elevators)
}

/// Returns the 3D distance in yards from a stop to the nearest stop point of a path on the stop's map;
/// `f64::MAX` when there is none.
fn distance_to_path_stops(path: &[&TaxiPathNodeIn], map_id: u32, at: [f64; 3]) -> f64 {
    path.iter()
        .filter(|node| node.map_id == map_id && node.flags & POINT_STOP_FLAG != 0)
        .map(|node| {
            let dx = node.loc[0] - at[0];
            let dy = node.loc[1] - at[1];
            let dz = node.loc[2] - at[2];
            (dx * dx + dy * dy + dz * dz).sqrt()
        })
        .fold(f64::MAX, f64::min)
}

/// Collects the warnings, in a fixed order: the build mismatch, then per route in key order, per stop in route
/// order, the off-path warning before the off-grid one.
fn build_warnings(
    tables: &ClientTables<'_>,
    curated: &CuratedFile,
    routes: &[SnapshotRoute],
    points: &BTreeMap<u32, Vec<&TaxiPathNodeIn>>,
) -> Vec<ImportWarning> {
    let mut warnings = Vec::new();
    if let Some(build) = &curated.build {
        if build != tables.build {
            warnings.push(ImportWarning::CuratedBuildMismatch {
                curated: build.clone(),
                client: tables.build.to_owned(),
            });
        }
    }
    for route in routes {
        let path = route
            .taxi_path_id
            .map(|path_id| points.get(&path_id).map_or(&[][..], Vec::as_slice));
        for stop in &route.stops {
            if let Some(path_points) = path {
                let at = [stop.x, stop.y, stop.z];
                let distance_yd = distance_to_path_stops(path_points, stop.map_id, at);
                if distance_yd > stop.board_radius_yd {
                    warnings.push(ImportWarning::StopOffPath {
                        route: route.key.clone(),
                        stop: stop.key.clone(),
                        distance_yd,
                    });
                }
            }
            if !stop.on_grid {
                warnings.push(ImportWarning::StopOffGrid {
                    route: route.key.clone(),
                    stop: stop.key.clone(),
                });
            }
        }
    }
    warnings
}

/// Returns the number of ADT blocks of a grid that hold at least one cell with an ADT.
fn gridded_adts(grid: &AreaGrid) -> u32 {
    let mut gridded = 0;
    for adt_row in 0..grid.rows() / CHUNKS_PER_ADT {
        for adt_col in 0..grid.cols() / CHUNKS_PER_ADT {
            let has_adt = (0..CHUNKS_PER_ADT).any(|row| {
                (0..CHUNKS_PER_ADT).any(|col| {
                    let cell = grid.cell(
                        adt_col * CHUNKS_PER_ADT + col,
                        adt_row * CHUNKS_PER_ADT + row,
                    );
                    cell.is_some_and(|value| value != NO_ADT)
                })
            });
            if has_adt {
                gridded += 1;
            }
        }
    }
    gridded
}

/// Counts the areas by the stored name of their level source, `none` for no source; sources without an area are
/// left out.
fn areas_by_level_source(areas: &[Area]) -> BTreeMap<String, u32> {
    let mut counts = BTreeMap::new();
    for area in areas {
        let name = area.level_source.map_or("none", |source| source.as_str());
        *counts.entry(name.to_owned()).or_insert(0) += 1;
    }
    counts
}

/// Counts the areas that are a hub of a faction.
fn hubs_of(areas: &[Area], faction: HubFaction) -> u32 {
    let hubs = areas
        .iter()
        .filter(|area| area.hub_faction == Some(faction))
        .count();
    count_of(hubs)
}

/// Builds the snapshot of a client build: taxi nodes and paths, areas with their levels and hubs, transport routes
/// and elevators of the curated file, and the counts. Levels use [`LEVEL_SOURCE_ORDER`]; hubs use
/// [`HubRules::from_settings`]. `questie` feeds the `questie_npcs` source, which runs only when the order names it.
/// `adts_unreadable` is the count of ADT files the grid stage could not read; it is copied to the summary.
///
/// Pure and deterministic: equal inputs give an equal snapshot and equal warnings.
///
/// # Errors
/// Every [`ImportError`] found, collected: curated ids unknown to the tables first, then area parent problems.
pub fn build_snapshot(
    tables: &ClientTables<'_>,
    curated: &CuratedFile,
    grids: &[AreaGrid],
    questie: Option<&[QuestieNpcLevel]>,
    adts_unreadable: u32,
) -> Result<BuiltSnapshot, Vec<ImportError>> {
    let mut errors = curated_errors(tables, curated);
    let inputs = LevelInputs {
        curated: &curated.area_levels,
        content_tuning: tables.content_tuning,
        ui_maps: tables.ui_maps,
        ui_map_assignments: tables.ui_map_assignments,
        questie_npcs: questie,
    };
    let levels = resolve_levels(tables.areas, &inputs, LEVEL_SOURCE_ORDER);
    if let Err(level_errors) = &levels {
        errors.extend(level_errors.iter().cloned());
    }
    let levels = match levels {
        Ok(resolved) if errors.is_empty() => resolved,
        _ => return Err(errors),
    };
    let hubs = resolve_hubs(tables.areas, &curated.area_hubs, HubRules::from_settings());
    let taxi_nodes = build_nodes(tables, curated, grids);
    let points = points_by_path(tables.taxi_path_nodes);
    let (taxi_paths, dropped_taxi_path_ids) = build_paths(tables, &points);
    let areas = build_areas(tables, &levels, &hubs);
    let mut encrypted_area_ids = tables.encrypted_area_ids.to_vec();
    encrypted_area_ids.sort_unstable();
    encrypted_area_ids.dedup();
    let (transport_routes, elevators) = build_transports(curated, grids);
    let warnings = build_warnings(tables, curated, &transport_routes, &points);
    let without_faction = taxi_nodes
        .iter()
        .filter(|node| node.faction_source == FactionSource::None)
        .count();
    let summary = ImportSummary {
        taxi_nodes: count_of(taxi_nodes.len()),
        taxi_nodes_without_faction: count_of(without_faction),
        taxi_paths: count_of(taxi_paths.len()),
        taxi_paths_dropped: count_of(dropped_taxi_path_ids.len()),
        areas: count_of(areas.len()),
        areas_encrypted: count_of(encrypted_area_ids.len()),
        areas_by_level_source: areas_by_level_source(&areas),
        hubs_alliance: hubs_of(&areas, HubFaction::Alliance),
        hubs_horde: hubs_of(&areas, HubFaction::Horde),
        transport_routes: count_of(transport_routes.len()),
        elevators: count_of(elevators.len()),
        adts_gridded: grids.iter().map(gridded_adts).sum(),
        adts_unreadable,
    };
    let snapshot = Snapshot {
        build: tables.build.to_owned(),
        curated_version: curated.version,
        curated_revision: curated.revision,
        units: Units {
            cost_copper_per_unit: TAXI_COST_COPPER_PER_UNIT,
            delay_seconds_per_unit: TAXI_DELAY_SECONDS_PER_UNIT,
            units_verified: TAXI_UNITS_VERIFIED,
        },
        constants: curated.constants.clone(),
        taxi_nodes,
        taxi_paths,
        dropped_taxi_path_ids,
        areas,
        encrypted_area_ids,
        transport_routes,
        elevators,
        summary,
    };
    Ok(BuiltSnapshot { snapshot, warnings })
}
