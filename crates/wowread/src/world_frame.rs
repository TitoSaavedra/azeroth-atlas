//! The per-map world frame F and the transforms into it.
//!
//! F has `x` north, `y` west and `z` up, in unscaled yards, with its origin at the map centre (the north-west corner of
//! ADT `(32, 32)`). It is right-handed. The ADT key `(ax, ay)` grows east in `ax` and south in `ay`. Every transform
//! runs in `f64` and subtracts no baseline, compensates nothing and clamps nothing.

use crate::Key;
use crate::error::{Result, format_error};

/// Side of one ADT in yards.
pub const TILE_YD: f64 = 1600.0 / 3.0;

/// Side of one `MCNK` chunk in yards.
pub const CHUNK_YD: f64 = TILE_YD / 16.0;

/// Terrain and liquid cell side in yards.
pub const UNIT_YD: f64 = CHUNK_YD / 8.0;

/// Distance from the map centre to the map's north and west edges.
pub const HALF_MAP_YD: f64 = 32.0 * TILE_YD;

/// Number of ADTs along each side of a map.
const GRID_SIDE: u8 = 64;

/// ADT on a map's 64 x 64 grid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AdtCoord {
    /// Column, `0..=63`, growing east.
    pub x: u8,
    /// Row, `0..=63`, growing south.
    pub y: u8,
}

impl AdtCoord {
    /// Builds a validated ADT coordinate.
    ///
    /// # Arguments
    ///
    /// * `x` - Column, growing east.
    /// * `y` - Row, growing south.
    ///
    /// # Returns
    ///
    /// The coordinate.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when `x` or `y` is 64 or more.
    pub fn new(x: u8, y: u8) -> Result<Self> {
        if x >= GRID_SIDE || y >= GRID_SIDE {
            return Err(format_error(format!(
                "ADT coordinate ({x}, {y}) is outside the 64 x 64 grid"
            )));
        }
        Ok(Self { x, y })
    }

    /// Gives the north-west corner of the tile in F.
    ///
    /// # Returns
    ///
    /// `(HALF_MAP_YD - y * TILE_YD, HALF_MAP_YD - x * TILE_YD)`, the F `x` and `y` of the corner.
    #[must_use]
    pub fn corner(&self) -> (f64, f64) {
        (
            HALF_MAP_YD - f64::from(self.y) * TILE_YD,
            HALF_MAP_YD - f64::from(self.x) * TILE_YD,
        )
    }

    /// Gives the horizontal box of the tile in F.
    ///
    /// # Returns
    ///
    /// The box whose north-west corner is [`AdtCoord::corner`] and whose sides are `TILE_YD`.
    #[must_use]
    pub fn bounds(&self) -> HorizontalBox {
        let (max_x, max_y) = self.corner();
        HorizontalBox {
            min_x: max_x - TILE_YD,
            min_y: max_y - TILE_YD,
            max_x,
            max_y,
        }
    }

    /// Lists the neighbouring tiles that lie inside the grid.
    ///
    /// # Returns
    ///
    /// Up to 8 coordinates, ascending by `(y, x)`.
    #[must_use]
    pub fn neighbours(&self) -> Vec<AdtCoord> {
        let mut result = Vec::with_capacity(8);
        for y in self.y.saturating_sub(1)..=self.y.saturating_add(1).min(GRID_SIDE - 1) {
            for x in self.x.saturating_sub(1)..=self.x.saturating_add(1).min(GRID_SIDE - 1) {
                let is_self = x == self.x && y == self.y;
                if !is_self {
                    result.push(AdtCoord { x, y });
                }
            }
        }
        result
    }
}

/// A point in frame F.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WorldYards {
    /// North, in yards.
    pub x: f64,
    /// West, in yards.
    pub y: f64,
    /// Up, in yards.
    pub z: f64,
}

/// Axis-aligned horizontal box in F; `min_* <= max_*`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HorizontalBox {
    /// Smallest `x` (southern edge).
    pub min_x: f64,
    /// Smallest `y` (eastern edge).
    pub min_y: f64,
    /// Largest `x` (northern edge).
    pub max_x: f64,
    /// Largest `y` (western edge).
    pub max_y: f64,
}

impl HorizontalBox {
    /// Grows the box on every side.
    ///
    /// # Arguments
    ///
    /// * `margin_yd` - Distance to add on every side, in yards.
    ///
    /// # Returns
    ///
    /// The grown box.
    ///
    /// # Errors
    ///
    /// Returns [`crate::WowReadError::Format`] when `margin_yd` is negative or not finite.
    pub fn expanded(&self, margin_yd: f64) -> Result<Self> {
        let is_valid = margin_yd.is_finite() && margin_yd >= 0.0;
        if !is_valid {
            return Err(format_error(format!(
                "box margin {margin_yd} must be finite and not negative"
            )));
        }
        Ok(Self {
            min_x: self.min_x - margin_yd,
            min_y: self.min_y - margin_yd,
            max_x: self.max_x + margin_yd,
            max_y: self.max_y + margin_yd,
        })
    }

    /// Tells whether two closed boxes share at least one point.
    ///
    /// # Arguments
    ///
    /// * `other` - The box to compare with.
    ///
    /// # Returns
    ///
    /// True when the boxes overlap or touch.
    #[must_use]
    pub fn intersects(&self, other: &HorizontalBox) -> bool {
        let overlaps_x = self.min_x <= other.max_x && other.min_x <= self.max_x;
        let overlaps_y = self.min_y <= other.max_y && other.min_y <= self.max_y;
        overlaps_x && overlaps_y
    }
}

/// Maps a file-frame position to F.
///
/// # Arguments
///
/// * `position` - `(east, up, south)` as stored in `MODF` and `MDDF`.
///
/// # Returns
///
/// The point in F: `x = HALF_MAP_YD - south`, `y = HALF_MAP_YD - east`, `z = up`.
#[must_use]
pub fn file_to_world(position: [f64; 3]) -> WorldYards {
    WorldYards {
        x: HALF_MAP_YD - position[2],
        y: HALF_MAP_YD - position[0],
        z: position[1],
    }
}

/// Maps a `MODF` AABB in the file frame to an AABB in F.
///
/// # Arguments
///
/// * `min` - File-frame minimum `(east, up, south)`.
/// * `max` - File-frame maximum `(east, up, south)`.
///
/// # Returns
///
/// The F minimum and maximum. Min and max swap on `x` and `y` because the mapping reverses those axes.
#[must_use]
pub fn file_aabb_to_world(min: [f64; 3], max: [f64; 3]) -> (WorldYards, WorldYards) {
    let low = file_to_world([max[0], min[1], max[2]]);
    let high = file_to_world([min[0], max[1], min[2]]);
    (low, high)
}

/// Model reference from a placement or a doodad definition, before `cli` resolves paths.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ModelRef {
    /// The model's `FileDataID`.
    FileDataId(u32),
    /// The model's client path.
    Path(String),
}

/// A file a reader consumed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct FileKey {
    /// The file's `FileDataID`.
    pub file_id: u32,
    /// The CASC content key of the variant that was read.
    pub content_key: Key,
}

#[cfg(test)]
mod tests {
    use super::{AdtCoord, HALF_MAP_YD, HorizontalBox, TILE_YD, file_aabb_to_world, file_to_world};
    use crate::WowReadError;

    #[test]
    fn coordinates_inside_the_grid_are_accepted_and_outside_fail() {
        assert!(AdtCoord::new(63, 63).is_ok());
        assert!(AdtCoord::new(0, 0).is_ok());
        assert!(matches!(AdtCoord::new(64, 0), Err(WowReadError::Format(_))));
        assert!(matches!(AdtCoord::new(0, 64), Err(WowReadError::Format(_))));
        assert!(matches!(
            AdtCoord::new(255, 255),
            Err(WowReadError::Format(_))
        ));
    }

    #[test]
    fn corner_follows_the_map_centre_convention() {
        assert_eq!(AdtCoord::new(32, 32).unwrap().corner(), (0.0, 0.0));
        assert_eq!(
            AdtCoord::new(0, 0).unwrap().corner(),
            (HALF_MAP_YD, HALF_MAP_YD)
        );
        let (x, y) = AdtCoord::new(5, 7).unwrap().corner();
        assert!((x - (HALF_MAP_YD - 7.0 * TILE_YD)).abs() < 1e-9);
        assert!((y - (HALF_MAP_YD - 5.0 * TILE_YD)).abs() < 1e-9);
    }

    #[test]
    fn bounds_span_exactly_one_tile() {
        let bounds = AdtCoord::new(10, 20).unwrap().bounds();
        assert!((bounds.max_x - bounds.min_x - TILE_YD).abs() < 1e-9);
        assert!((bounds.max_y - bounds.min_y - TILE_YD).abs() < 1e-9);
        let (corner_x, corner_y) = AdtCoord::new(10, 20).unwrap().corner();
        assert_eq!((bounds.max_x, bounds.max_y), (corner_x, corner_y));
    }

    #[test]
    fn neighbours_stay_inside_the_grid_and_ascend_by_row_then_column() {
        let corner = AdtCoord::new(0, 0).unwrap().neighbours();
        assert_eq!(
            corner,
            vec![
                AdtCoord { x: 1, y: 0 },
                AdtCoord { x: 0, y: 1 },
                AdtCoord { x: 1, y: 1 }
            ]
        );
        assert_eq!(AdtCoord::new(63, 63).unwrap().neighbours().len(), 3);
        assert_eq!(AdtCoord::new(0, 30).unwrap().neighbours().len(), 5);
        assert_eq!(AdtCoord::new(30, 63).unwrap().neighbours().len(), 5);
        let inside = AdtCoord::new(30, 30).unwrap().neighbours();
        assert_eq!(inside.len(), 8);
        let keys: Vec<(u8, u8)> = inside.iter().map(|tile| (tile.y, tile.x)).collect();
        let mut sorted = keys.clone();
        sorted.sort_unstable();
        assert_eq!(keys, sorted);
        assert!(!inside.contains(&AdtCoord { x: 30, y: 30 }));
    }

    #[test]
    fn expanded_grows_every_side_and_rejects_bad_margins() {
        let base = HorizontalBox {
            min_x: 0.0,
            min_y: 1.0,
            max_x: 2.0,
            max_y: 3.0,
        };
        let grown = base.expanded(0.5).unwrap();
        assert_eq!(
            grown,
            HorizontalBox {
                min_x: -0.5,
                min_y: 0.5,
                max_x: 2.5,
                max_y: 3.5
            }
        );
        assert_eq!(base.expanded(0.0).unwrap(), base);
        assert!(matches!(base.expanded(-1.0), Err(WowReadError::Format(_))));
        assert!(matches!(
            base.expanded(f64::NAN),
            Err(WowReadError::Format(_))
        ));
        assert!(matches!(
            base.expanded(f64::INFINITY),
            Err(WowReadError::Format(_))
        ));
    }

    #[test]
    fn intersects_counts_touching_edges_and_rejects_gaps() {
        let first = HorizontalBox {
            min_x: 0.0,
            min_y: 0.0,
            max_x: 1.0,
            max_y: 1.0,
        };
        let touching = HorizontalBox {
            min_x: 1.0,
            min_y: 0.0,
            max_x: 2.0,
            max_y: 1.0,
        };
        let corner = HorizontalBox {
            min_x: 1.0,
            min_y: 1.0,
            max_x: 2.0,
            max_y: 2.0,
        };
        let apart = HorizontalBox {
            min_x: 1.5,
            min_y: 0.0,
            max_x: 2.0,
            max_y: 1.0,
        };
        let apart_in_y = HorizontalBox {
            min_x: 0.0,
            min_y: 1.5,
            max_x: 1.0,
            max_y: 2.0,
        };
        assert!(first.intersects(&touching));
        assert!(touching.intersects(&first));
        assert!(first.intersects(&corner));
        assert!(!first.intersects(&apart));
        assert!(!first.intersects(&apart_in_y));
    }

    #[test]
    fn adjacent_tiles_touch_and_distant_tiles_do_not() {
        let tile = AdtCoord::new(10, 10).unwrap().bounds();
        let east = AdtCoord::new(11, 10).unwrap().bounds();
        let far = AdtCoord::new(13, 10).unwrap().bounds();
        assert!(tile.intersects(&east));
        assert!(!tile.intersects(&far));
    }

    #[test]
    fn file_positions_map_to_f() {
        let point = file_to_world([100.0, 25.0, 300.0]);
        assert_eq!(
            (point.x, point.y, point.z),
            (HALF_MAP_YD - 300.0, HALF_MAP_YD - 100.0, 25.0)
        );
        let origin = file_to_world([HALF_MAP_YD, 0.0, HALF_MAP_YD]);
        assert_eq!((origin.x, origin.y, origin.z), (0.0, 0.0, 0.0));
    }

    #[test]
    fn file_aabb_swaps_min_and_max_on_x_and_y() {
        let (low, high) = file_aabb_to_world([100.0, 5.0, 300.0], [200.0, 9.0, 340.0]);
        assert_eq!(
            (low.x, low.y, low.z),
            (HALF_MAP_YD - 340.0, HALF_MAP_YD - 200.0, 5.0)
        );
        assert_eq!(
            (high.x, high.y, high.z),
            (HALF_MAP_YD - 300.0, HALF_MAP_YD - 100.0, 9.0)
        );
        assert!(low.x <= high.x && low.y <= high.y && low.z <= high.z);
    }
}
