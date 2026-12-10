//! The `maps` table: the row a terrain run writes, and the `imported_at` touch that buildings, foliage, liquids and DEM
//! runs make. Port of `importer/src/wowmap_import/maps_db.py`.

use postgres::types::{ToSql, Type};
use tracing::info_span;

use super::{DbError, connect, ensure_tables};

/// Table check of the `maps` write. The message is the Python importer's `MigrationMissingError` text.
const MAPS_TABLE_CHECK: &str = "SELECT to_regclass('public.maps') IS NOT NULL";

/// Message raised when the `maps` table is missing.
const MAPS_MISSING_MESSAGE: &str =
    "table public.maps does not exist: run `mise run up` first so the API applies db/migrations";

/// Insert-or-update of one `maps` row. Column order matches the Python `UPSERT_SQL`; `imported_at` is `now()` on every
/// write.
const UPSERT_MAP_SQL: &str = "INSERT INTO maps (
    id, internal_name, build, min_zoom, max_zoom, tile_size,
    adt_min_x, adt_max_x, adt_min_y, adt_max_y, world_x, world_y, imported_at
) VALUES (
    $1, $2, $3, $4, $5, $6,
    $7, $8, $9, $10, $11, $12, now()
)
ON CONFLICT (id) DO UPDATE SET
    internal_name = EXCLUDED.internal_name,
    build = EXCLUDED.build,
    min_zoom = EXCLUDED.min_zoom,
    max_zoom = EXCLUDED.max_zoom,
    tile_size = EXCLUDED.tile_size,
    adt_min_x = EXCLUDED.adt_min_x,
    adt_max_x = EXCLUDED.adt_max_x,
    adt_min_y = EXCLUDED.adt_min_y,
    adt_max_y = EXCLUDED.adt_max_y,
    world_x = EXCLUDED.world_x,
    world_y = EXCLUDED.world_y,
    imported_at = now()";

/// Refreshes `imported_at` of an existing `maps` row. A missing row is not inserted.
const TOUCH_MAP_SQL: &str = "UPDATE maps SET imported_at = now() WHERE id = $1";

/// One row of the `maps` table, as the importer writes it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapRow {
    /// Map id, the primary key.
    pub id: i32,
    /// Internal name, for example `azeroth`.
    pub internal_name: String,
    /// Client build the row was read from.
    pub build: String,
    /// Lowest tile zoom of the world pyramid.
    pub min_zoom: i32,
    /// Highest tile zoom of the world pyramid.
    pub max_zoom: i32,
    /// Tile side in pixels.
    pub tile_size: i32,
    /// Smallest ADT column of the map.
    pub adt_min_x: i32,
    /// Largest ADT column of the map.
    pub adt_max_x: i32,
    /// Smallest ADT row of the map.
    pub adt_min_y: i32,
    /// Largest ADT row of the map.
    pub adt_max_y: i32,
    /// Offset of the map's ADT (0, 0) on the world grid, in ADTs, column.
    pub world_x: i32,
    /// Offset of the map's ADT (0, 0) on the world grid, in ADTs, row.
    pub world_y: i32,
}

/// Bounding box of ADT coordinates.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct AdtBounds {
    /// Smallest ADT column.
    pub min_x: i32,
    /// Largest ADT column.
    pub max_x: i32,
    /// Smallest ADT row.
    pub min_y: i32,
    /// Largest ADT row.
    pub max_y: i32,
}

/// Bounding box of a set of ADT coordinates, as the Python importer's `_bounds`.
///
/// The terrain run passes the ADT `(x, y)` of every base tile it wrote. The importer then uses `(0, 0, 0, 0)` when the set
/// is empty, which is [`AdtBounds::default`].
///
/// # Arguments
///
/// * `tiles` - ADT coordinates as `(column, row)`.
///
/// # Returns
///
/// The bounds, or `None` when `tiles` is empty.
pub fn adt_bounds(tiles: impl IntoIterator<Item = (i32, i32)>) -> Option<AdtBounds> {
    let mut iter = tiles.into_iter();
    let (first_x, first_y) = iter.next()?;
    let mut bounds = AdtBounds {
        min_x: first_x,
        max_x: first_x,
        min_y: first_y,
        max_y: first_y,
    };
    for (x, y) in iter {
        bounds.min_x = bounds.min_x.min(x);
        bounds.max_x = bounds.max_x.max(x);
        bounds.min_y = bounds.min_y.min(y);
        bounds.max_y = bounds.max_y.max(y);
    }
    Some(bounds)
}

/// Inserts the `maps` row of a map, or updates it when it exists.
///
/// The Python importer calls this after a terrain run with no failed tiles. The connection string is never logged.
///
/// # Arguments
///
/// * `database_url` - The Postgres connection string (`DATABASE_URL`).
/// * `row` - The row to write.
///
/// # Errors
///
/// Returns [`DbError::MigrationMissing`] when the `maps` table does not exist, [`DbError::Connect`] when the connection
/// fails, and [`DbError::Statement`] when a statement fails. Nothing is written on error.
pub fn upsert_map(database_url: &str, row: &MapRow) -> Result<(), DbError> {
    let _span = info_span!("db", operation = "upsert_map", table = "maps").entered();
    let mut client = connect(database_url)?;
    let mut transaction = client.transaction().map_err(DbError::Statement)?;
    ensure_tables(&mut transaction, MAPS_TABLE_CHECK, MAPS_MISSING_MESSAGE)?;
    let statement = transaction
        .prepare_typed(
            UPSERT_MAP_SQL,
            &[
                Type::INT4,
                Type::TEXT,
                Type::TEXT,
                Type::INT4,
                Type::INT4,
                Type::INT4,
                Type::INT4,
                Type::INT4,
                Type::INT4,
                Type::INT4,
                Type::INT4,
                Type::INT4,
            ],
        )
        .map_err(DbError::Statement)?;
    let params: [&(dyn ToSql + Sync); 12] = [
        &row.id,
        &row.internal_name,
        &row.build,
        &row.min_zoom,
        &row.max_zoom,
        &row.tile_size,
        &row.adt_min_x,
        &row.adt_max_x,
        &row.adt_min_y,
        &row.adt_max_y,
        &row.world_x,
        &row.world_y,
    ];
    transaction
        .execute(&statement, &params)
        .map_err(DbError::Statement)?;
    transaction.commit().map_err(DbError::Statement)
}

/// Sets `imported_at = now()` on an existing `maps` row, so that browser cache-busted URLs (`?v=`) change.
///
/// A map with no row yet is left alone: nothing is inserted and `false` is returned.
///
/// # Arguments
///
/// * `database_url` - The Postgres connection string (`DATABASE_URL`).
/// * `map_id` - The map whose row is touched.
///
/// # Returns
///
/// `true` when an existing row was updated, `false` when no row has that id.
///
/// # Errors
///
/// Returns [`DbError::MigrationMissing`] when the `maps` table does not exist, [`DbError::Connect`] when the connection
/// fails, and [`DbError::Statement`] when a statement fails.
pub fn touch_map_imported_at(database_url: &str, map_id: i32) -> Result<bool, DbError> {
    let _span = info_span!("db", operation = "touch_map_imported_at", table = "maps").entered();
    let mut client = connect(database_url)?;
    let mut transaction = client.transaction().map_err(DbError::Statement)?;
    ensure_tables(&mut transaction, MAPS_TABLE_CHECK, MAPS_MISSING_MESSAGE)?;
    let updated = transaction
        .execute(TOUCH_MAP_SQL, &[&map_id])
        .map_err(DbError::Statement)?;
    transaction.commit().map_err(DbError::Statement)?;
    Ok(updated > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adt_bounds_of_no_tiles_is_none() {
        assert_eq!(adt_bounds(std::iter::empty()), None);
    }

    #[test]
    fn adt_bounds_of_one_tile_is_that_tile() {
        let bounds = adt_bounds([(3, 7)]).expect("one tile has bounds");
        assert_eq!(
            bounds,
            AdtBounds {
                min_x: 3,
                max_x: 3,
                min_y: 7,
                max_y: 7
            }
        );
    }

    #[test]
    fn adt_bounds_spans_all_tiles_including_negative_coordinates() {
        let bounds = adt_bounds([(2, 5), (-4, 1), (9, -3), (0, 0)]).expect("tiles have bounds");
        assert_eq!(
            bounds,
            AdtBounds {
                min_x: -4,
                max_x: 9,
                min_y: -3,
                max_y: 5
            }
        );
    }
}
