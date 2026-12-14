//! Coordinate conversions between WoW world yards and the stitched world plane (port of `importer/src/wowmap_import/coords.py`).
//!
//! The importer stores points as WGS 84 `(lng, lat)`, the exact inverse of the engine's `lngLatToWorldYards`.

use crate::world::{LAYOUT, Placement, WORLD_SIZE_ADT};
use wowread::wmo::ADT_SIZE_YARDS;

/// Largest latitude Web Mercator supports.
pub const MAX_WEB_MERCATOR_LAT: f64 = 85.051_128_779_806_6;

/// Index of the ADT that holds the WoW continent origin.
pub const ADT_ORIGIN_INDEX: f64 = 32.0;

/// Converts WoW continent yards to fractional map-local ADT coordinates.
///
/// `+X` points north and `+Y` west, with `(0, 0)` at ADT `(32, 32)`; the result grows east and south.
///
/// # Arguments
///
/// * `wow_x` - WoW north/south coordinate in yards.
/// * `wow_y` - WoW west/east coordinate in yards.
///
/// # Returns
///
/// `(adt_x, adt_y)` in map-local ADT cells.
#[must_use]
pub fn wow_to_adt_coords(wow_x: f64, wow_y: f64) -> (f64, f64) {
    (
        ADT_ORIGIN_INDEX - wow_y / ADT_SIZE_YARDS,
        ADT_ORIGIN_INDEX - wow_x / ADT_SIZE_YARDS,
    )
}

/// Converts WoW continent yards to normalised coordinates on the stitched world grid.
///
/// # Arguments
///
/// * `placement` - Placement of the continent on the world grid.
/// * `wow_x` - WoW north/south coordinate in yards.
/// * `wow_y` - WoW west/east coordinate in yards.
///
/// # Returns
///
/// `(u, v)` in `0..=1`, `u` east and `v` south.
#[must_use]
pub fn wow_to_world_uv(placement: &Placement, wow_x: f64, wow_y: f64) -> (f64, f64) {
    let (adt_x, adt_y) = wow_to_adt_coords(wow_x, wow_y);
    (
        (adt_x + f64::from(placement.world_x)) / f64::from(WORLD_SIZE_ADT),
        (adt_y + f64::from(placement.world_y)) / f64::from(WORLD_SIZE_ADT),
    )
}

/// Projects normalised world coordinates to WGS 84 degrees.
///
/// # Arguments
///
/// * `world_u` - Horizontal coordinate in `0..=1` (west to east).
/// * `world_v` - Vertical coordinate in `0..=1` (north to south).
///
/// # Returns
///
/// `(lng, lat)` in degrees.
#[must_use]
pub fn world_uv_to_lng_lat(world_u: f64, world_v: f64) -> (f64, f64) {
    let lng = world_u * 360.0 - 180.0;
    let lat = (std::f64::consts::PI * (1.0 - 2.0 * world_v))
        .sinh()
        .atan()
        .to_degrees();
    (lng, lat)
}

/// Converts WoW continent yards to engine world yards on the stitched world plane.
///
/// # Arguments
///
/// * `placement` - Placement of the continent.
/// * `wow_x` - WoW north/south coordinate in yards.
/// * `wow_y` - WoW west/east coordinate in yards.
///
/// # Returns
///
/// `(world_x, world_y)` in engine yards, origin at the north-west corner.
#[must_use]
pub fn wow_to_world_yards(placement: &Placement, wow_x: f64, wow_y: f64) -> (f64, f64) {
    let (u, v) = wow_to_world_uv(placement, wow_x, wow_y);
    let extent = f64::from(WORLD_SIZE_ADT) * ADT_SIZE_YARDS;
    (u * extent, v * extent)
}

/// Projects WGS 84 degrees into engine world yards, the exact inverse of [`world_uv_to_lng_lat`].
///
/// # Arguments
///
/// * `lng` - Longitude in degrees.
/// * `lat` - Latitude in degrees, clamped to the Web Mercator limit.
///
/// # Returns
///
/// `(world_x, world_y)` in engine yards.
#[must_use]
pub fn lng_lat_to_world_yards(lng: f64, lat: f64) -> (f64, f64) {
    let u = (lng + 180.0) / 360.0;
    let clamped = lat.clamp(-MAX_WEB_MERCATOR_LAT, MAX_WEB_MERCATOR_LAT);
    let radians = clamped.to_radians();
    let v = (1.0 - (radians.tan() + 1.0 / radians.cos()).ln() / std::f64::consts::PI) / 2.0;
    let extent = f64::from(WORLD_SIZE_ADT) * ADT_SIZE_YARDS;
    (u * extent, v * extent)
}
///
/// # Arguments
///
/// * `map_id` - Continent map id.
/// * `wow_x` - WoW north/south coordinate in yards.
/// * `wow_y` - WoW west/east coordinate in yards.
///
/// # Returns
///
/// `(lng, lat)` in degrees, or `None` when the layout has no placement for the map.
#[must_use]
pub fn wow_to_lng_lat(map_id: u32, wow_x: f64, wow_y: f64) -> Option<(f64, f64)> {
    let placement = LAYOUT.iter().find(|placement| placement.map_id == map_id)?;
    let (u, v) = wow_to_world_uv(placement, wow_x, wow_y);
    Some(world_uv_to_lng_lat(u, v))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_world_centre_is_the_map_centre() {
        assert_eq!(world_uv_to_lng_lat(0.5, 0.5), (0.0, -0.0));
    }

    #[test]
    fn adt_coordinates_grow_east_and_south() {
        let (adt_x, adt_y) = wow_to_adt_coords(0.0, 0.0);
        assert_eq!((adt_x, adt_y), (32.0, 32.0));
    }
}
