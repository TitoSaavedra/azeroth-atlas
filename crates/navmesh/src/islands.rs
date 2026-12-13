//! The in-memory islands table of a map: the island id of every polygon of every baked ADT, as runs per sub-tile.
//!
//! Labelling and the file format of the table belong to other modules; this module holds the type a world carries and
//! the checks that keep it consistent with the `WNAV` files it describes.

use std::mem::size_of;

use crate::error::NavError;
use crate::frame::{AdtKey, SubtileKey};
use crate::hash::sha256;
use crate::wnav::parse_wnav;

/// Largest sub-tile index plus one: `k` is at most 8.
const MAX_SUBTILES_PER_EDGE: u8 = 8;

/// The islands of one sub-tile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct IslandSubtile {
    /// Sub-tile column inside the ADT.
    pub(crate) sc: u8,
    /// Sub-tile row inside the ADT.
    pub(crate) sr: u8,
    /// Polygons of the sub-tile.
    pub(crate) poly_count: u32,
    /// Runs of `(island, count)` over the polygons in order; the counts sum to `poly_count`.
    pub(crate) runs: Vec<(u32, u32)>,
}

/// The islands of one ADT with the SHA-256 of the `WNAV` file they were computed from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct IslandAdt {
    /// The ADT.
    pub(crate) adt: AdtKey,
    /// SHA-256 of the `WNAV` file of the ADT.
    pub(crate) sha256: [u8; 32],
    /// The sub-tiles in `WNAV` record order, sorted by `(sr, sc)`.
    pub(crate) subtiles: Vec<IslandSubtile>,
}

/// Map-wide island id of every polygon of every baked ADT, run-length coded per sub-tile.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IslandTable {
    /// Number of islands; every island id is below it.
    count: u32,
    /// The ADTs sorted by `(ay, ax)`.
    adts: Vec<IslandAdt>,
}

/// The sort key of an ADT in the table: row first, then column.
fn adt_order(adt: AdtKey) -> (u8, u8) {
    (adt.ay, adt.ax)
}

impl IslandTable {
    /// Builds a table from its parts and checks it.
    ///
    /// # Arguments
    /// `count` is the number of islands and `adts` the records sorted by `(ay, ax)`, each with its sub-tiles sorted
    /// by `(sr, sc)`.
    ///
    /// # Errors
    /// `NavError::BadLayout` when the ADTs are unsorted or repeated, the sub-tiles of an ADT are unsorted, repeated
    /// or outside the 8 by 8 grid, an island id is not below `count`, or the runs of a sub-tile do not sum to its
    /// polygon count.
    pub(crate) fn from_runs(count: u32, adts: Vec<IslandAdt>) -> Result<Self, NavError> {
        let mut previous: Option<(u8, u8)> = None;
        for record in &adts {
            let key = adt_order(record.adt);
            let is_ordered = previous.is_none_or(|before| before < key);
            if !is_ordered {
                return Err(NavError::BadLayout("islands ADTs unsorted or repeated"));
            }
            previous = Some(key);
            check_subtiles(count, record)?;
        }
        Ok(Self { count, adts })
    }

    /// A provisional table that puts every polygon of the given `WNAV` files on island 0, for the bake stage's verify
    /// pass, which runs before the islands are labelled, and for tests of other crates. It is never published.
    ///
    /// # Arguments
    /// `map_id` is the map every file must belong to; `files` pairs each ADT with the bytes of its `WNAV` file. The
    /// SHA-256 of every file and the polygon count of every sub-tile are computed here.
    ///
    /// # Errors
    /// The structural errors of the `WNAV` parse; `NavError::InvalidArgument` for a duplicate ADT;
    /// `NavError::WrongMap` or `NavError::WrongAdt` when a file names another map or ADT than expected.
    pub fn single_island(map_id: u32, files: &[(AdtKey, &[u8])]) -> Result<Self, NavError> {
        let mut ordered: Vec<(AdtKey, &[u8])> = files.to_vec();
        ordered.sort_by_key(|entry| adt_order(entry.0));
        let has_duplicate = ordered.windows(2).any(|pair| pair[0].0 == pair[1].0);
        if has_duplicate {
            return Err(NavError::InvalidArgument("duplicate ADT"));
        }
        let mut adts = Vec::with_capacity(ordered.len());
        for (adt, bytes) in ordered {
            let parsed = parse_wnav(bytes)?;
            if parsed.header.map_id != map_id {
                return Err(NavError::WrongMap);
            }
            if parsed.header.adt != adt {
                return Err(NavError::WrongAdt);
            }
            let subtiles = parsed
                .records
                .iter()
                .map(|record| IslandSubtile {
                    sc: record.sc,
                    sr: record.sr,
                    poly_count: record.poly_count,
                    runs: if record.poly_count == 0 {
                        Vec::new()
                    } else {
                        vec![(0, record.poly_count)]
                    },
                })
                .collect();
            adts.push(IslandAdt {
                adt,
                sha256: sha256(bytes),
                subtiles,
            });
        }
        Self::from_runs(1, adts)
    }

    /// Number of islands.
    #[must_use]
    pub fn count(&self) -> u32 {
        self.count
    }

    /// The island of polygon `poly` of the sub-tile `sub`, `None` when the ADT, the sub-tile or the polygon is not in
    /// the table.
    #[must_use]
    pub fn island(&self, sub: SubtileKey, poly: u32) -> Option<u32> {
        let record = self.record(sub.adt)?;
        let at = record
            .subtiles
            .binary_search_by_key(&(sub.sr, sub.sc), |entry| (entry.sr, entry.sc))
            .ok()?;
        let subtile = record.subtiles.get(at)?;
        if poly >= subtile.poly_count {
            return None;
        }
        let mut end: u64 = 0;
        for &(island, run) in &subtile.runs {
            end += u64::from(run);
            if u64::from(poly) < end {
                return Some(island);
            }
        }
        None
    }

    /// Heap bytes held by the table.
    #[must_use]
    pub fn heap_bytes(&self) -> usize {
        let mut bytes = self.adts.capacity() * size_of::<IslandAdt>();
        for record in &self.adts {
            bytes += record.subtiles.capacity() * size_of::<IslandSubtile>();
            for subtile in &record.subtiles {
                bytes += subtile.runs.capacity() * size_of::<(u32, u32)>();
            }
        }
        bytes
    }

    /// The SHA-256 of the `WNAV` file the table holds for `adt`, `None` when the ADT has no record.
    pub(crate) fn sha256_of(&self, adt: AdtKey) -> Option<[u8; 32]> {
        self.record(adt).map(|record| record.sha256)
    }

    /// The record of `adt`.
    fn record(&self, adt: AdtKey) -> Option<&IslandAdt> {
        let at = self
            .adts
            .binary_search_by_key(&adt_order(adt), |entry| adt_order(entry.adt))
            .ok()?;
        self.adts.get(at)
    }
}

/// Checks the sub-tiles of one ADT record against `count`.
///
/// # Errors
/// `NavError::BadLayout`, see [`IslandTable::from_runs`].
fn check_subtiles(count: u32, record: &IslandAdt) -> Result<(), NavError> {
    let mut previous: Option<(u8, u8)> = None;
    for subtile in &record.subtiles {
        let key = (subtile.sr, subtile.sc);
        let is_inside = subtile.sc < MAX_SUBTILES_PER_EDGE && subtile.sr < MAX_SUBTILES_PER_EDGE;
        if !is_inside {
            return Err(NavError::BadLayout("islands sub-tile index"));
        }
        let is_ordered = previous.is_none_or(|before| before < key);
        if !is_ordered {
            return Err(NavError::BadLayout(
                "islands sub-tiles unsorted or repeated",
            ));
        }
        previous = Some(key);
        let mut total: u64 = 0;
        for &(island, run) in &subtile.runs {
            if island >= count {
                return Err(NavError::BadLayout("islands island id"));
            }
            total += u64::from(run);
        }
        if total != u64::from(subtile.poly_count) {
            return Err(NavError::BadLayout("islands runs do not sum"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{IslandAdt, IslandSubtile, IslandTable};
    use crate::error::NavError;
    use crate::frame::{AdtKey, SubtileKey};
    use crate::hash::sha256;
    use crate::testkit;

    /// An ADT key.
    fn key(ax: u8, ay: u8) -> AdtKey {
        AdtKey { ax, ay }
    }

    /// A sub-tile record.
    fn subtile(sc: u8, sr: u8, poly_count: u32, runs: &[(u32, u32)]) -> IslandSubtile {
        IslandSubtile {
            sc,
            sr,
            poly_count,
            runs: runs.to_vec(),
        }
    }

    /// An ADT record with a fixed hash.
    fn record(adt: AdtKey, subtiles: Vec<IslandSubtile>) -> IslandAdt {
        IslandAdt {
            adt,
            sha256: [3; 32],
            subtiles,
        }
    }

    /// A one-ADT table of one sub-tile with the given runs, for `count` islands.
    fn table_of(count: u32, poly_count: u32, runs: &[(u32, u32)]) -> Result<IslandTable, NavError> {
        let adt = record(key(5, 5), vec![subtile(0, 0, poly_count, runs)]);
        IslandTable::from_runs(count, vec![adt])
    }

    #[test]
    fn runs_that_do_not_sum_to_the_polygon_count_are_refused() {
        let short = table_of(2, 5, &[(0, 2), (1, 2)]).unwrap_err();
        assert!(matches!(
            short,
            NavError::BadLayout("islands runs do not sum")
        ));
        let long = table_of(2, 3, &[(0, 2), (1, 2)]).unwrap_err();
        assert!(matches!(
            long,
            NavError::BadLayout("islands runs do not sum")
        ));
        assert!(table_of(2, 4, &[(0, 2), (1, 2)]).is_ok());
    }

    #[test]
    fn an_island_id_at_or_above_the_count_is_refused() {
        let at_count = table_of(2, 3, &[(0, 1), (2, 2)]).unwrap_err();
        assert!(matches!(at_count, NavError::BadLayout("islands island id")));
        assert!(table_of(3, 3, &[(0, 1), (2, 2)]).is_ok());
    }

    #[test]
    fn adts_must_be_sorted_by_row_then_column_and_unique() {
        let first = record(key(9, 1), Vec::new());
        let second = record(key(2, 2), Vec::new());
        assert!(IslandTable::from_runs(1, vec![first.clone(), second.clone()]).is_ok());
        let reversed = IslandTable::from_runs(1, vec![second.clone(), first.clone()]);
        assert!(matches!(
            reversed.unwrap_err(),
            NavError::BadLayout("islands ADTs unsorted or repeated")
        ));
        let repeated = IslandTable::from_runs(1, vec![first.clone(), first]);
        assert!(matches!(
            repeated.unwrap_err(),
            NavError::BadLayout("islands ADTs unsorted or repeated")
        ));
        // The same row sorts by column.
        let same_row = [record(key(4, 3), Vec::new()), record(key(7, 3), Vec::new())];
        assert!(IslandTable::from_runs(1, same_row.to_vec()).is_ok());
    }

    #[test]
    fn sub_tiles_must_be_sorted_unique_and_inside_the_grid() {
        let unsorted = record(
            key(1, 1),
            vec![subtile(1, 0, 0, &[]), subtile(0, 0, 0, &[])],
        );
        assert!(matches!(
            IslandTable::from_runs(1, vec![unsorted]).unwrap_err(),
            NavError::BadLayout("islands sub-tiles unsorted or repeated")
        ));
        let repeated = record(
            key(1, 1),
            vec![subtile(0, 0, 0, &[]), subtile(0, 0, 0, &[])],
        );
        assert!(IslandTable::from_runs(1, vec![repeated]).is_err());
        let outside = record(key(1, 1), vec![subtile(8, 0, 0, &[])]);
        assert!(matches!(
            IslandTable::from_runs(1, vec![outside]).unwrap_err(),
            NavError::BadLayout("islands sub-tile index")
        ));
        let by_row = record(
            key(1, 1),
            vec![subtile(1, 0, 0, &[]), subtile(0, 1, 0, &[])],
        );
        assert!(IslandTable::from_runs(1, vec![by_row]).is_ok());
    }

    #[test]
    fn the_island_of_a_polygon_follows_the_runs() {
        let table = table_of(3, 6, &[(0, 3), (2, 1), (1, 2)]).unwrap();
        let sub = SubtileKey {
            adt: key(5, 5),
            sc: 0,
            sr: 0,
        };
        let islands: Vec<Option<u32>> = (0..7).map(|poly| table.island(sub, poly)).collect();
        let expected = [Some(0), Some(0), Some(0), Some(2), Some(1), Some(1), None];
        assert_eq!(islands, expected);
        assert_eq!(table.count(), 3);
    }

    #[test]
    fn the_island_of_an_unknown_adt_or_sub_tile_is_none() {
        let table = table_of(1, 2, &[(0, 2)]).unwrap();
        let known = SubtileKey {
            adt: key(5, 5),
            sc: 0,
            sr: 0,
        };
        assert_eq!(table.island(known, 1), Some(0));
        let other_adt = SubtileKey {
            adt: key(5, 6),
            ..known
        };
        assert_eq!(table.island(other_adt, 0), None);
        let other_sub = SubtileKey { sc: 1, ..known };
        assert_eq!(table.island(other_sub, 0), None);
    }

    #[test]
    fn the_heap_bytes_grow_with_the_table() {
        let empty = IslandTable::from_runs(1, Vec::new()).unwrap();
        assert_eq!(empty.heap_bytes(), 0);
        let small = table_of(1, 1, &[(0, 1)]).unwrap();
        let larger = table_of(2, 4, &[(0, 1), (1, 1), (0, 1), (1, 1)]).unwrap();
        assert!(small.heap_bytes() > 0);
        assert!(larger.heap_bytes() > small.heap_bytes());
    }

    /// The file of one sub-tile of the given ADT of map 7.
    fn file(adt: AdtKey) -> Vec<u8> {
        testkit::wnav_file(7, adt, &[(0, 0)], &testkit::settings(1), None)
    }

    #[test]
    fn a_single_island_table_puts_every_polygon_on_island_zero() {
        let first = key(32, 32);
        let second = key(33, 32);
        let first_file = file(first);
        let second_file = file(second);
        // Given out of order on purpose.
        let files = [
            (second, second_file.as_slice()),
            (first, first_file.as_slice()),
        ];
        let table = IslandTable::single_island(7, &files).unwrap();
        assert_eq!(table.count(), 1);
        assert_eq!(table.sha256_of(first), Some(sha256(&first_file)));
        assert_eq!(table.sha256_of(second), Some(sha256(&second_file)));
        assert_eq!(table.sha256_of(key(1, 1)), None);

        let parsed = crate::wnav::parse_wnav(&first_file).unwrap();
        for record in &parsed.records {
            let sub = SubtileKey {
                adt: first,
                sc: record.sc,
                sr: record.sr,
            };
            for poly in 0..record.poly_count {
                assert_eq!(table.island(sub, poly), Some(0));
            }
            assert_eq!(table.island(sub, record.poly_count), None);
        }
    }

    #[test]
    fn a_single_island_table_of_no_files_has_one_island() {
        let table = IslandTable::single_island(7, &[]).unwrap();
        assert_eq!(table.count(), 1);
    }

    #[test]
    fn a_single_island_table_refuses_a_duplicate_adt() {
        let adt = key(32, 32);
        let bytes = file(adt);
        let files = [(adt, bytes.as_slice()), (adt, bytes.as_slice())];
        let refused = IslandTable::single_island(7, &files).unwrap_err();
        assert!(matches!(
            refused,
            NavError::InvalidArgument("duplicate ADT")
        ));
    }

    #[test]
    fn a_single_island_table_refuses_a_broken_file() {
        let adt = key(32, 32);
        let mut bytes = file(adt);
        bytes.push(0);
        let refused = IslandTable::single_island(7, &[(adt, bytes.as_slice())]).unwrap_err();
        assert!(matches!(refused, NavError::BadLayout("trailing bytes")));
        let refused = IslandTable::single_island(7, &[(adt, &bytes[..3])]).unwrap_err();
        assert!(matches!(refused, NavError::BadMagic));
    }

    #[test]
    fn a_single_island_table_refuses_a_file_of_another_map_or_adt() {
        let adt = key(32, 32);
        let bytes = file(adt);
        let wrong_map = IslandTable::single_island(8, &[(adt, bytes.as_slice())]);
        assert!(matches!(wrong_map.unwrap_err(), NavError::WrongMap));
        let wrong_adt = IslandTable::single_island(7, &[(key(33, 32), bytes.as_slice())]);
        assert!(matches!(wrong_adt.unwrap_err(), NavError::WrongAdt));
    }
}
