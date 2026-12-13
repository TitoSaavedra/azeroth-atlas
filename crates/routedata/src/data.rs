//! The router's assembled view of one route-data generation: index, snapshot and area grids with id lookups.

use crate::grid::{AreaGrid, NO_ADT};
use crate::index::RouteIndex;
use crate::snapshot::{Area, ElevatorRecord, Snapshot, TaxiNode};
use std::collections::{BTreeMap, BTreeSet};

/// What lies at a world position, by the area grid of its map.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AreaAt {
    /// The map has no grid, or the position is outside its box.
    NoGrid,
    /// The cell exists but no ADT does (or it could not be read).
    NoAdt,
    /// The `MCNK` area id of the cell.
    Area(u32),
}

/// One problem found when assembling the data.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RouteDataError {
    /// The index and the snapshot name different builds.
    BuildMismatch {
        /// Build in the index.
        index: String,
        /// Build in the snapshot.
        snapshot: String,
    },
    /// The index and the snapshot name different curated versions.
    CuratedVersionMismatch {
        /// Version in the index.
        index: u32,
        /// Version in the snapshot.
        snapshot: u32,
    },
    /// The index and the snapshot name different curated revisions.
    CuratedRevisionMismatch {
        /// Revision in the index.
        index: u32,
        /// Revision in the snapshot.
        snapshot: u32,
    },
    /// The index lists a grid that was not supplied.
    MissingGrid {
        /// Map of the grid.
        map_id: u32,
    },
    /// A grid was supplied that the index does not list.
    ExtraGrid {
        /// Map of the grid.
        map_id: u32,
    },
    /// Two grids were supplied for one map.
    DuplicateGrid {
        /// Map of the grids.
        map_id: u32,
    },
    /// The grid has another cell count than the index says.
    CellCountMismatch {
        /// Map of the grid.
        map_id: u32,
        /// Cells in the index.
        index: u32,
        /// Cells in the grid.
        grid: u32,
    },
}

/// Every problem of an assembly, never empty.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{} route data problem(s)", .errors.len())]
pub struct RouteDataErrors {
    /// The problems.
    pub errors: Vec<RouteDataError>,
}

/// One generation of route data, as the router reads it.
#[derive(Debug, Clone, PartialEq)]
pub struct RouteData {
    pub(crate) index: RouteIndex,
    pub(crate) snapshot: Snapshot,
    pub(crate) grids: BTreeMap<u32, AreaGrid>,
    pub(crate) area_slots: BTreeMap<u32, usize>,
    pub(crate) node_slots: BTreeMap<u32, usize>,
    pub(crate) elevator_slots: BTreeMap<u32, usize>,
}

/// Maps the id of each record to its position.
fn slots<T>(items: &[T], id: impl Fn(&T) -> u32) -> BTreeMap<u32, usize> {
    items
        .iter()
        .enumerate()
        .map(|(position, item)| (id(item), position))
        .collect()
}

impl RouteData {
    /// Joins the three parts of a generation. The caller has verified every `sha256` and the generation already.
    /// Checks equal `build`, `curatedVersion` and `curatedRevision` in index and snapshot, and one grid per index
    /// entry with equal map id and `cells`.
    ///
    /// # Errors
    /// [`RouteDataErrors`] with every problem.
    pub fn assemble(
        index: RouteIndex,
        snapshot: Snapshot,
        grids: Vec<AreaGrid>,
    ) -> Result<RouteData, RouteDataErrors> {
        let mut errors = Vec::new();
        if index.build != snapshot.build {
            errors.push(RouteDataError::BuildMismatch {
                index: index.build.clone(),
                snapshot: snapshot.build.clone(),
            });
        }
        if index.curated_version != snapshot.curated_version {
            errors.push(RouteDataError::CuratedVersionMismatch {
                index: index.curated_version,
                snapshot: snapshot.curated_version,
            });
        }
        if index.curated_revision != snapshot.curated_revision {
            errors.push(RouteDataError::CuratedRevisionMismatch {
                index: index.curated_revision,
                snapshot: snapshot.curated_revision,
            });
        }
        let mut by_map = BTreeMap::new();
        for grid in grids {
            let map_id = grid.map_id();
            if let std::collections::btree_map::Entry::Vacant(slot) = by_map.entry(map_id) {
                slot.insert(grid);
            } else {
                errors.push(RouteDataError::DuplicateGrid { map_id });
            }
        }
        let mut listed = BTreeSet::new();
        for entry in &index.areas {
            listed.insert(entry.map_id);
            match by_map.get(&entry.map_id) {
                None => errors.push(RouteDataError::MissingGrid {
                    map_id: entry.map_id,
                }),
                Some(grid) if grid.cell_count() != entry.cells => {
                    errors.push(RouteDataError::CellCountMismatch {
                        map_id: entry.map_id,
                        index: entry.cells,
                        grid: grid.cell_count(),
                    });
                }
                Some(_) => {}
            }
        }
        for map_id in by_map.keys().filter(|map_id| !listed.contains(map_id)) {
            errors.push(RouteDataError::ExtraGrid { map_id: *map_id });
        }
        if !errors.is_empty() {
            return Err(RouteDataErrors { errors });
        }
        Ok(RouteData {
            area_slots: slots(&snapshot.areas, |area| area.id),
            node_slots: slots(&snapshot.taxi_nodes, |node| node.id),
            elevator_slots: slots(&snapshot.elevators, |elevator| elevator.link_id),
            index,
            snapshot,
            grids: by_map,
        })
    }

    /// Returns the generation id of the index.
    #[must_use]
    pub fn generation(&self) -> &str {
        &self.index.generation
    }

    /// Returns the snapshot.
    #[must_use]
    pub fn snapshot(&self) -> &Snapshot {
        &self.snapshot
    }

    /// Returns the area grid of a map, `None` when the map has none.
    #[must_use]
    pub fn grid(&self, map_id: u32) -> Option<&AreaGrid> {
        self.grids.get(&map_id)
    }

    /// Returns the area with an id.
    #[must_use]
    pub fn area(&self, area_id: u32) -> Option<&Area> {
        let slot = *self.area_slots.get(&area_id)?;
        self.snapshot.areas.get(slot)
    }

    /// Returns the taxi node with an id.
    #[must_use]
    pub fn taxi_node(&self, node_id: u32) -> Option<&TaxiNode> {
        let slot = *self.node_slots.get(&node_id)?;
        self.snapshot.taxi_nodes.get(slot)
    }

    /// Returns the elevator with a link id.
    #[must_use]
    pub fn elevator(&self, link_id: u32) -> Option<&ElevatorRecord> {
        let slot = *self.elevator_slots.get(&link_id)?;
        self.snapshot.elevators.get(slot)
    }

    /// Returns what the grid of `map_id` holds at the world position `(x, y)`: [`AreaAt::NoGrid`] when the map has
    /// no grid or the position is outside its box, [`AreaAt::NoAdt`] for a [`NO_ADT`] cell, else the area id.
    #[must_use]
    pub fn area_at(&self, map_id: u32, x: f64, y: f64) -> AreaAt {
        let Some(cell) = self.grid(map_id).and_then(|grid| grid.cell_at(x, y)) else {
            return AreaAt::NoGrid;
        };
        if cell.value == NO_ADT {
            return AreaAt::NoAdt;
        }
        AreaAt::Area(cell.value)
    }
}
