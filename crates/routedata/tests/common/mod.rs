//! Synthetic builders shared by the route-data tests: client table rows, a curated file and assembled route data.

#![allow(
    dead_code,
    reason = "each test crate uses a different part of the helpers"
)]

use routedata::curated::{CuratedConstants, CuratedFile, Estimated};
use routedata::data::RouteData;
use routedata::grid::{AreaGrid, NO_ADT};
use routedata::import::{
    AreaIn, ClientTables, ContentTuningIn, TaxiNodeIn, TaxiPathIn, TaxiPathNodeIn,
    UiMapAssignmentIn, UiMapIn,
};
use routedata::index::{AreaFileRef, FileRef, RouteIndex};
use routedata::snapshot::Snapshot;

/// The client build of the synthetic tables.
pub const BUILD: &str = "0.0.0.00000";

/// Owner of the rows of every client table; [`Tables::view`] borrows them as the builder input.
#[derive(Default)]
pub struct Tables {
    pub taxi_nodes: Vec<TaxiNodeIn>,
    pub taxi_paths: Vec<TaxiPathIn>,
    pub taxi_path_nodes: Vec<TaxiPathNodeIn>,
    pub areas: Vec<AreaIn>,
    pub encrypted_area_ids: Vec<u32>,
    pub content_tuning: Vec<ContentTuningIn>,
    pub ui_maps: Vec<UiMapIn>,
    pub ui_map_assignments: Vec<UiMapAssignmentIn>,
}

impl Tables {
    /// Borrows the rows as builder input.
    pub fn view(&self) -> ClientTables<'_> {
        ClientTables {
            build: BUILD,
            taxi_nodes: &self.taxi_nodes,
            taxi_paths: &self.taxi_paths,
            taxi_path_nodes: &self.taxi_path_nodes,
            areas: &self.areas,
            encrypted_area_ids: &self.encrypted_area_ids,
            content_tuning: &self.content_tuning,
            ui_maps: &self.ui_maps,
            ui_map_assignments: &self.ui_map_assignments,
        }
    }
}

/// An area row with no level source, no faction and no flags.
pub fn area_row(id: u32, parent_id: u32) -> AreaIn {
    AreaIn {
        id,
        name: format!("Area {id}"),
        map_id: 9001,
        parent_id,
        exploration_level: 0,
        faction_group_mask: 0,
        content_tuning_id: 0,
        flags: [0, 0],
    }
}

/// A curated file with nothing in it.
pub fn empty_curated() -> CuratedFile {
    let constant = Estimated {
        value: 1.0,
        is_estimated: true,
    };
    CuratedFile {
        version: 1,
        revision: 1,
        build: None,
        constants: CuratedConstants {
            flight_speed_yd_s: constant.clone(),
            hearthstone_cast_s: constant.clone(),
            board_s: constant.clone(),
            alight_s: constant.clone(),
            flight_connect_s: constant.clone(),
            remount_s: constant,
        },
        routes: Vec::new(),
        elevators: Vec::new(),
        retired_link_ids: Vec::new(),
        taxi_node_faction: Vec::new(),
        area_levels: Vec::new(),
        area_hubs: Vec::new(),
    }
}

/// A grid of one ADT at (31, 31) of `map_id`: world `x` and `y` both inside `0..533.33`. Chunk `(col, row)` holds
/// `fill(col, row)`.
pub fn adt_grid(map_id: u32, fill: impl Fn(u32, u32) -> u32) -> AreaGrid {
    let mut grid = AreaGrid::new(map_id, 31, 31, 1, 1).expect("box");
    let mut ids = [NO_ADT; 256];
    for row in 0..16_u32 {
        for col in 0..16_u32 {
            ids[usize::try_from(row * 16 + col).expect("small")] = fill(col, row);
        }
    }
    grid.set_adt(31, 31, &ids).expect("inside");
    grid
}

/// The world position of the middle of a cell.
pub fn center(grid: &AreaGrid, col: u32, row: u32) -> [f64; 2] {
    let [x_min, y_min, x_max, y_max] = grid.cell_box(col, row);
    [f64::midpoint(x_min, x_max), f64::midpoint(y_min, y_max)]
}

/// Joins a snapshot and grids into route data; the index is made to fit.
pub fn assemble(snapshot: Snapshot, grids: Vec<AreaGrid>) -> RouteData {
    let index = RouteIndex {
        generation: "0123456789abcdef".to_owned(),
        build: snapshot.build.clone(),
        curated_version: snapshot.curated_version,
        curated_revision: snapshot.curated_revision,
        snapshot: FileRef {
            file: "snapshot-0000000000000000.json".to_owned(),
            bytes: 0,
            sha256: "0".repeat(64),
        },
        areas: grids
            .iter()
            .map(|grid| AreaFileRef {
                map_id: grid.map_id(),
                file: format!("areas/{}-0000000000000000.warg", grid.map_id()),
                bytes: 0,
                sha256: "0".repeat(64),
                cells: grid.cell_count(),
            })
            .collect(),
    };
    RouteData::assemble(index, snapshot, grids).expect("assembles")
}

/// A seeded xorshift generator for the property tests.
pub struct Rng(pub u64);

impl Rng {
    /// Returns the next 64 random bits.
    pub fn next_u64(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    /// Returns a number in `0..bound`.
    pub fn below(&mut self, bound: u32) -> u32 {
        u32::try_from(self.next_u64() % u64::from(bound)).expect("below a u32 bound")
    }

    /// Returns a number in `low..high`.
    pub fn float(&mut self, low: f64, high: f64) -> f64 {
        let unit = f64::from(self.below(1_000_000)) / 1_000_000.0;
        low + unit * (high - low)
    }
}
