//! The placement index of a map: which tiles exist and which files each tile's gather may read.
//!
//! In this stage the index holds the root ADT key and the `_obj0.adt` key of every tile. Model placements arrive with
//! the model gather; until then a tile that carries a `MODF` or `MDDF` record is rejected.

use std::collections::BTreeMap;

use wowread::m2::MddfEntry;
use wowread::wmo::ModfEntry;
use wowread::world_frame::{AdtCoord, FileKey};

use super::{CollisionError, TileRequest};

/// One tile of the map as the index builder sees it.
#[derive(Debug, Clone, PartialEq)]
pub struct ObjectTile {
    /// The tile.
    pub tile: AdtCoord,
    /// The root `.adt` file.
    pub root: FileKey,
    /// The `_obj0.adt` file, `None` when the tile has none.
    pub obj0: Option<FileKey>,
    /// The `MODF` records of the tile. Must be empty until the model gather exists.
    pub wmo: Vec<ModfEntry>,
    /// The `MDDF` records of the tile. Must be empty until the model gather exists.
    pub m2: Vec<MddfEntry>,
}

/// The file keys of one indexed tile.
#[derive(Debug, Clone, Copy)]
struct TileKeys {
    /// The root `.adt` file.
    root: FileKey,
    /// The `_obj0.adt` file.
    obj0: Option<FileKey>,
}

/// The tiles of one map and their file keys.
#[derive(Debug, Clone)]
pub struct PlacementIndex {
    /// The map the index describes.
    map_id: u32,
    /// The keys of every indexed tile.
    tiles: BTreeMap<AdtCoord, TileKeys>,
}

impl PlacementIndex {
    /// Builds the index of a map from the keys of its tiles.
    ///
    /// # Arguments
    ///
    /// * `map_id` - The map.
    /// * `tiles` - One entry per tile that exists in the map.
    ///
    /// # Returns
    ///
    /// The index.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::InvalidRequest`] listing every problem when a tile carries a `MODF` or `MDDF` record
    /// or two entries name the same tile.
    pub fn from_tile_keys(map_id: u32, tiles: &[ObjectTile]) -> Result<Self, CollisionError> {
        let mut problems = Vec::new();
        let mut keys = BTreeMap::new();
        for entry in tiles {
            let has_records = !entry.wmo.is_empty() || !entry.m2.is_empty();
            if has_records {
                problems.push(format!(
                    "tile ({}, {}) carries MODF or MDDF records, which this index cannot hold yet",
                    entry.tile.x, entry.tile.y
                ));
            }
            let value = TileKeys {
                root: entry.root,
                obj0: entry.obj0,
            };
            if keys.insert(entry.tile, value).is_some() {
                problems.push(format!(
                    "tile ({}, {}) appears more than once",
                    entry.tile.x, entry.tile.y
                ));
            }
        }
        if !problems.is_empty() {
            return Err(CollisionError::InvalidRequest(problems.join("; ")));
        }
        Ok(Self {
            map_id,
            tiles: keys,
        })
    }

    /// Gives the map of the index.
    ///
    /// # Returns
    ///
    /// The map id.
    #[must_use]
    pub fn map_id(&self) -> u32 {
        self.map_id
    }

    /// Tells whether a tile is in the index.
    ///
    /// # Arguments
    ///
    /// * `tile` - The tile.
    ///
    /// # Returns
    ///
    /// True when the tile exists in the map.
    #[must_use]
    pub fn contains(&self, tile: AdtCoord) -> bool {
        self.tiles.contains_key(&tile)
    }

    /// Lists the files a gather of a request may read.
    ///
    /// These are the root ADT and the `_obj0.adt` of the request tile and of each of its 8 neighbours that the index
    /// holds, whatever the border is, so the list is a superset of what the gather reads.
    ///
    /// # Arguments
    ///
    /// * `request` - The request.
    ///
    /// # Returns
    ///
    /// The keys sorted by `(file_id, content_key)` and deduplicated.
    ///
    /// # Errors
    ///
    /// Returns [`CollisionError::InvalidRequest`] when the map id differs from the index's, the tile is not in the
    /// index, or the border is not finite and inside `0..=TILE_YD`.
    pub fn input_files(&self, request: &TileRequest) -> Result<Vec<FileKey>, CollisionError> {
        let mut problems = Vec::new();
        if request.map_id != self.map_id {
            problems.push(format!(
                "map id {} differs from the index's map id {}",
                request.map_id, self.map_id
            ));
        }
        if let Some(problem) = request.border_problem() {
            problems.push(problem);
        }
        if !self.contains(request.tile) {
            problems.push(format!(
                "tile ({}, {}) is not in the index",
                request.tile.x, request.tile.y
            ));
        }
        if !problems.is_empty() {
            return Err(CollisionError::InvalidRequest(problems.join("; ")));
        }
        let mut files = Vec::new();
        let mut wanted = request.tile.neighbours();
        wanted.push(request.tile);
        for tile in wanted {
            if let Some(keys) = self.tiles.get(&tile) {
                files.push(keys.root);
                files.extend(keys.obj0);
            }
        }
        files.sort();
        files.dedup();
        Ok(files)
    }
}

#[cfg(test)]
mod tests;
