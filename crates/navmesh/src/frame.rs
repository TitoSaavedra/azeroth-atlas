//! World frame, keys and the only frame converters of the crate.
//!
//! Frame F: `x` north, `y` west, `z` up, raw yards; the origin is the north-west corner of ADT `(32, 32)`.
//! The library frame is `recast = (y, z, x)`.

use crate::error::NavError;

/// Width of one ADT in yards.
pub const TILE_YD: f64 = 1600.0 / 3.0;
/// Half the width of the 64 by 64 ADT grid in yards.
pub const HALF_MAP_YD: f64 = 32.0 * TILE_YD;

/// A point in frame F.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WorldPoint {
    /// North, in yards.
    pub x: f32,
    /// West, in yards.
    pub y: f32,
    /// Up, in yards.
    pub z: f32,
}

/// Key of one ADT in the 64 by 64 grid.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct AdtKey {
    /// Column, 0 to 63, growing to the east.
    pub ax: u8,
    /// Row, 0 to 63, growing to the south.
    pub ay: u8,
}

/// Key of one sub-tile of an ADT.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct SubtileKey {
    /// The ADT that holds the sub-tile.
    pub adt: AdtKey,
    /// Sub-tile column inside the ADT, growing to the east.
    pub sc: u8,
    /// Sub-tile row inside the ADT, growing to the south.
    pub sr: u8,
}

/// Axis-aligned box in frame F, in yards.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BakeBox {
    /// Smallest `x` (south edge).
    pub min_x: f64,
    /// Smallest `y` (east edge).
    pub min_y: f64,
    /// Largest `x` (north edge).
    pub max_x: f64,
    /// Largest `y` (west edge).
    pub max_y: f64,
}

/// Checks that `k` is a supported sub-tile count.
fn check_k(k: u8) -> Result<(), NavError> {
    let is_supported = k == 4 || k == 8;
    if is_supported {
        Ok(())
    } else {
        Err(NavError::InvalidArgument("k must be 4 or 8"))
    }
}

/// Grid index of the cell that holds the coordinate `v`, with shared edges going to the south or east cell.
fn grid_index(v: f64) -> Result<u8, NavError> {
    if !v.is_finite() {
        return Err(NavError::InvalidArgument("coordinate must be finite"));
    }
    let raw = ((HALF_MAP_YD - v) / TILE_YD).floor();
    if !(0.0..64.0).contains(&raw) {
        return Err(NavError::InvalidArgument("coordinate outside the ADT grid"));
    }
    // Range checked above, so the conversion is exact.
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "raw is within 0..64"
    )]
    let mut index = raw as u8;
    // Correct rounding so a point computed from `corner` lands on the cell it is the corner of.
    let next_edge = HALF_MAP_YD - f64::from(index + 1) * TILE_YD;
    if index < 63 && v <= next_edge {
        index += 1;
    }
    Ok(index)
}

impl AdtKey {
    /// Builds a key.
    ///
    /// # Errors
    /// `NavError::InvalidArgument` when `ax` or `ay` is above 63.
    pub fn new(ax: u8, ay: u8) -> Result<Self, NavError> {
        if ax > 63 || ay > 63 {
            return Err(NavError::InvalidArgument("ADT index above 63"));
        }
        Ok(Self { ax, ay })
    }

    /// North-west corner in F: `(HALF_MAP_YD - ay * TILE_YD, HALF_MAP_YD - ax * TILE_YD)`.
    #[must_use]
    pub fn corner(&self) -> (f64, f64) {
        (
            HALF_MAP_YD - f64::from(self.ay) * TILE_YD,
            HALF_MAP_YD - f64::from(self.ax) * TILE_YD,
        )
    }

    /// The box covered by the ADT.
    #[must_use]
    pub fn bounds(&self) -> BakeBox {
        let (cx, cy) = self.corner();
        BakeBox {
            min_x: cx - TILE_YD,
            min_y: cy - TILE_YD,
            max_x: cx,
            max_y: cy,
        }
    }

    /// The ADT that holds the point `(x, y)`. Points on a shared edge belong to the ADT to the south and east.
    ///
    /// # Errors
    /// `NavError::InvalidArgument` when the point is outside the grid or not finite.
    pub fn containing(x: f64, y: f64) -> Result<Self, NavError> {
        let ay = grid_index(x)?;
        let ax = grid_index(y)?;
        Ok(Self { ax, ay })
    }
}

impl SubtileKey {
    /// Checks `k` and the sub-tile indices.
    fn check(self, k: u8) -> Result<(), NavError> {
        check_k(k)?;
        if self.sc >= k || self.sr >= k {
            return Err(NavError::InvalidArgument("sub-tile index not below k"));
        }
        Ok(())
    }

    /// The box covered by the sub-tile when each ADT holds `k` by `k` sub-tiles.
    ///
    /// # Errors
    /// `NavError::InvalidArgument` when `k` is not 4 or 8, or `sc` or `sr >= k`.
    pub fn bounds(&self, k: u8) -> Result<BakeBox, NavError> {
        self.check(k)?;
        let width = TILE_YD / f64::from(k);
        let (cx, cy) = self.adt.corner();
        let max_x = cx - f64::from(self.sr) * width;
        let max_y = cy - f64::from(self.sc) * width;
        Ok(BakeBox {
            min_x: max_x - width,
            min_y: max_y - width,
            max_x,
            max_y,
        })
    }

    /// The Detour tile coordinates `(tx, tz) = ((63 - ax) * k + (k - 1 - sc), (63 - ay) * k + (k - 1 - sr))`.
    ///
    /// # Errors
    /// `NavError::InvalidArgument` when `k` is not 4 or 8, or `sc` or `sr >= k`.
    pub fn detour_tile(&self, k: u8) -> Result<(i32, i32), NavError> {
        self.check(k)?;
        let k = i32::from(k);
        let tx = (63 - i32::from(self.adt.ax)) * k + (k - 1 - i32::from(self.sc));
        let tz = (63 - i32::from(self.adt.ay)) * k + (k - 1 - i32::from(self.sr));
        Ok((tx, tz))
    }

    /// Inverse of [`SubtileKey::detour_tile`].
    ///
    /// # Errors
    /// `NavError::InvalidArgument` when `k` is not 4 or 8, or `tx` or `tz` is outside `0..64 * k`.
    pub fn from_detour_tile(tx: i32, tz: i32, k: u8) -> Result<Self, NavError> {
        check_k(k)?;
        let k = i32::from(k);
        let range = 0..64 * k;
        if !range.contains(&tx) || !range.contains(&tz) {
            return Err(NavError::InvalidArgument("Detour tile outside 0..64 * k"));
        }
        // All four values are in 0..64 or 0..k, so the conversions cannot fail.
        let narrow =
            |v: i32| u8::try_from(v).map_err(|_| NavError::InvalidArgument("index out of range"));
        let ax = narrow(63 - tx / k)?;
        let ay = narrow(63 - tz / k)?;
        let sc = narrow(k - 1 - tx % k)?;
        let sr = narrow(k - 1 - tz % k)?;
        Ok(Self {
            adt: AdtKey { ax, ay },
            sc,
            sr,
        })
    }
}

/// South and east offsets of `(x, y)` from the ADT's north-west corner.
#[must_use]
pub fn south_east(adt: AdtKey, x: f64, y: f64) -> (f64, f64) {
    let (cx, cy) = adt.corner();
    (cx - x, cy - y)
}

/// Converts a frame F point to the library frame `(y, z, x)`.
#[allow(dead_code, reason = "used by navmesh-bake")]
pub(crate) fn to_recast(p: WorldPoint) -> [f32; 3] {
    [p.y, p.z, p.x]
}

/// Converts a library frame vector back to frame F.
#[allow(dead_code, reason = "used by navmesh-bake")]
pub(crate) fn from_recast(v: [f32; 3]) -> WorldPoint {
    WorldPoint {
        x: v[2],
        y: v[0],
        z: v[1],
    }
}

#[cfg(test)]
mod tests {
    use super::{WorldPoint, from_recast, to_recast};

    #[allow(clippy::float_cmp, reason = "exact axis permutation")]
    #[test]
    fn recast_converters_round_trip_and_permute_axes() {
        let p = WorldPoint {
            x: 1.0,
            y: 2.0,
            z: 3.0,
        };
        assert_eq!(to_recast(p), [2.0, 3.0, 1.0]);
        assert_eq!(from_recast(to_recast(p)), p);
    }
}
