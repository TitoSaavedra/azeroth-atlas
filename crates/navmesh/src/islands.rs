//! The in-memory islands table of a map: the island id of every polygon of every baked ADT, as runs per sub-tile.
//!
//! This module holds the type a world carries, the reader and the writer of the `WISL` file
//! ([`IslandTable::decode`], [`IslandTable::encode`]), the labelling pass ([`label_islands`]) and the checks that keep
//! the table consistent with the `WNAV` files it describes.

use std::mem::size_of;

use crate::error::NavError;
use crate::frame::{AdtKey, SubtileKey};
use crate::hash::sha256;
use crate::settings::NavSettings;
use crate::wnav::parse_wnav;
use crate::world::{BakedAdtSpec, Generation, NavWorld, WorldSpec};

/// Largest sub-tile index plus one: `k` is at most 8.
const MAX_SUBTILES_PER_EDGE: u8 = 8;

/// Most sub-tiles one ADT can hold: an 8 by 8 grid.
const MAX_SUBTILES_PER_ADT: u16 = 64;

/// The magic of a `WISL` file.
const WISL_MAGIC: &[u8; 4] = b"WISL";

/// The version of the `WISL` format this crate reads.
const WISL_VERSION: u16 = 1;

/// Size of the `WISL` header in bytes.
const WISL_HEADER_BYTES: usize = 32;

/// Size of one ADT record of a `WISL` file in bytes.
const WISL_ADT_RECORD_BYTES: usize = 44;

/// Size of one island run of a `WISL` ADT body in bytes.
const WISL_RUN_BYTES: usize = 8;

/// A bounds-checked little-endian reader over a byte slice.
struct ByteReader<'a> {
    /// The bytes being read.
    bytes: &'a [u8],
    /// The offset of the next byte.
    at: usize,
}

impl<'a> ByteReader<'a> {
    /// A reader at the start of `bytes`.
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, at: 0 }
    }

    /// Bytes left to read.
    fn remaining(&self) -> usize {
        self.bytes.len() - self.at
    }

    /// The next `len` bytes.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than `len` bytes are left.
    fn take(&mut self, len: usize) -> Result<&'a [u8], NavError> {
        let end = self.at.checked_add(len).ok_or(NavError::Truncated)?;
        let slice = self.bytes.get(self.at..end).ok_or(NavError::Truncated)?;
        self.at = end;
        Ok(slice)
    }

    /// The next `N` bytes as an array.
    ///
    /// # Errors
    /// `NavError::Truncated` when fewer than `N` bytes are left.
    fn array<const N: usize>(&mut self) -> Result<[u8; N], NavError> {
        let slice = self.take(N)?;
        let mut out = [0u8; N];
        out.copy_from_slice(slice);
        Ok(out)
    }

    /// The next byte.
    fn u8(&mut self) -> Result<u8, NavError> {
        Ok(self.array::<1>()?[0])
    }

    /// The next little-endian `u16`.
    fn u16(&mut self) -> Result<u16, NavError> {
        Ok(u16::from_le_bytes(self.array()?))
    }

    /// The next little-endian `u32`.
    fn u32(&mut self) -> Result<u32, NavError> {
        Ok(u32::from_le_bytes(self.array()?))
    }

    /// The next little-endian `u64`.
    fn u64(&mut self) -> Result<u64, NavError> {
        Ok(u64::from_le_bytes(self.array()?))
    }
}

/// One ADT record of a `WISL` file, before its body is read.
struct WislRecord {
    /// The ADT.
    adt: AdtKey,
    /// Number of sub-tiles in the body.
    subtile_count: u16,
    /// SHA-256 of the `WNAV` file of the ADT.
    sha256: [u8; 32],
    /// Offset of the body from the start of the file.
    offset: u32,
    /// Length of the body in bytes.
    length: u32,
}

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

    /// Reads a `WISL` v1 file (little-endian): a 32-byte header (magic `WISL`, `u16` version 1, `u16` header size 32,
    /// `u32` map id, `u32` island count, `u32` ADT count `m`, `u64` settings hash, `u32` reserved 0), then `m` ADT
    /// records of 44 bytes sorted by `(ay, ax)` (`u8 ax, u8 ay, u16` sub-tile count, `[u8; 32]` `WNAV` SHA-256, `u32`
    /// offset, `u32` length), then the ADT bodies, one after the other in record order and ending at the end of the
    /// file. A body holds, per sub-tile in the order of the `WNAV` records of its ADT, `u16` polygon count, `u16` run
    /// count and the runs `(u32 island, u16 count, u16 reserved 0)`.
    ///
    /// The file does not name the sub-tiles of an ADT, only how many there are. The table returned here places the
    /// `n` sub-tiles of an ADT on the 8 by 8 grid in row-major order of their record position, which is provisional:
    /// `NavIndex::world_spec`, which knows the real sub-tiles from the index, puts them in place. Read a table for
    /// queries through `world_spec`, not through this function.
    ///
    /// # Arguments
    /// `bytes` is the file, `map_id` the map it must belong to and `settings_hash` the hash of the bake settings it
    /// must have been labelled with.
    ///
    /// # Errors
    /// `NavError::BadMagic` when the file does not start with `WISL`; `NavError::UnsupportedVersion` for another
    /// version; `NavError::WrongMap` and `NavError::SettingsMismatch` when the header names another map or settings;
    /// `NavError::Truncated` when the header, the ADT records or a body end before the file says; `NavError::BadLayout`
    /// for a header size other than 32, a non-zero reserved field, an ADT index above 63, more than 64 sub-tiles in
    /// an ADT, a body that is not where the previous one ended or whose content does not fill its length, a non-zero
    /// run reserved field, bytes after the last body, and every rule of [`IslandTable::from_runs`].
    pub fn decode(bytes: &[u8], map_id: u32, settings_hash: u64) -> Result<Self, NavError> {
        let has_magic = bytes.get(..WISL_MAGIC.len()) == Some(WISL_MAGIC.as_slice());
        if !has_magic {
            return Err(NavError::BadMagic);
        }
        let mut reader = ByteReader::new(bytes);
        reader.take(WISL_MAGIC.len())?;
        let version = reader.u16()?;
        if version != WISL_VERSION {
            return Err(NavError::UnsupportedVersion(version));
        }
        let header_bytes = reader.u16()?;
        if usize::from(header_bytes) != WISL_HEADER_BYTES {
            return Err(NavError::BadLayout("islands header size"));
        }
        if reader.u32()? != map_id {
            return Err(NavError::WrongMap);
        }
        let count = reader.u32()?;
        let adt_count = reader.u32()?;
        if reader.u64()? != settings_hash {
            return Err(NavError::SettingsMismatch);
        }
        if reader.u32()? != 0 {
            return Err(NavError::BadLayout("islands reserved field"));
        }
        let records = read_wisl_records(&mut reader, adt_count)?;
        let mut expected_offset = reader.at;
        let mut adts = Vec::with_capacity(records.len());
        for record in &records {
            let at = usize::try_from(record.offset).map_err(|_| NavError::Truncated)?;
            if at != expected_offset {
                return Err(NavError::BadLayout("islands body offset"));
            }
            let length = usize::try_from(record.length).map_err(|_| NavError::Truncated)?;
            let body = bytes
                .get(at..at.saturating_add(length))
                .ok_or(NavError::Truncated)?;
            adts.push(IslandAdt {
                adt: record.adt,
                sha256: record.sha256,
                subtiles: read_wisl_body(body, record.subtile_count)?,
            });
            expected_offset = at + length;
        }
        if expected_offset != bytes.len() {
            return Err(NavError::BadLayout("islands trailing bytes"));
        }
        Self::from_runs(count, adts)
    }

    /// Puts the sub-tiles of the record of `adt` in place: the `n`-th sub-tile of the record becomes `subtiles[n]`.
    ///
    /// # Arguments
    /// `subtiles` lists `(sc, sr, polygon count)` of the ADT in `WNAV` record order, sorted by `(sr, sc)`.
    ///
    /// # Errors
    /// `NavError::BadLayout` when the table has no record of the ADT, the record has another number of sub-tiles,
    /// a polygon count differs, or the sub-tiles break the rules of [`IslandTable::from_runs`].
    pub(crate) fn rebind(
        &mut self,
        adt: AdtKey,
        subtiles: &[(u8, u8, u32)],
    ) -> Result<(), NavError> {
        let at = self
            .adts
            .binary_search_by_key(&adt_order(adt), |entry| adt_order(entry.adt))
            .map_err(|_| NavError::BadLayout("islands"))?;
        let record = self
            .adts
            .get_mut(at)
            .ok_or(NavError::BadLayout("islands"))?;
        if record.subtiles.len() != subtiles.len() {
            return Err(NavError::BadLayout("islands sub-tile count"));
        }
        for (slot, &(sc, sr, poly_count)) in record.subtiles.iter_mut().zip(subtiles) {
            if slot.poly_count != poly_count {
                return Err(NavError::BadLayout("islands polygon count"));
            }
            slot.sc = sc;
            slot.sr = sr;
        }
        check_subtiles(self.count, record)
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

/// Reads the `adt_count` ADT records that follow the header of a `WISL` file.
///
/// # Errors
/// `NavError::Truncated` when the records do not fit in the file; `NavError::BadLayout` for an ADT index above 63 or
/// more than 64 sub-tiles.
fn read_wisl_records(
    reader: &mut ByteReader<'_>,
    adt_count: u32,
) -> Result<Vec<WislRecord>, NavError> {
    let count = usize::try_from(adt_count).map_err(|_| NavError::Truncated)?;
    let table_bytes = count
        .checked_mul(WISL_ADT_RECORD_BYTES)
        .ok_or(NavError::Truncated)?;
    if table_bytes > reader.remaining() {
        return Err(NavError::Truncated);
    }
    let mut records = Vec::with_capacity(count);
    for _ in 0..count {
        let ax = reader.u8()?;
        let ay = reader.u8()?;
        let adt = AdtKey::new(ax, ay).map_err(|_| NavError::BadLayout("islands ADT index"))?;
        let subtile_count = reader.u16()?;
        if subtile_count > MAX_SUBTILES_PER_ADT {
            return Err(NavError::BadLayout("islands sub-tile count"));
        }
        records.push(WislRecord {
            adt,
            subtile_count,
            sha256: reader.array()?,
            offset: reader.u32()?,
            length: reader.u32()?,
        });
    }
    Ok(records)
}

/// Reads the body of one ADT of a `WISL` file: `subtile_count` sub-tiles placed on the grid by position.
///
/// # Errors
/// `NavError::BadLayout` when the body ends inside a sub-tile or a run, a run reserved field is not 0, or bytes are
/// left after the last sub-tile.
fn read_wisl_body(body: &[u8], subtile_count: u16) -> Result<Vec<IslandSubtile>, NavError> {
    let mut reader = ByteReader::new(body);
    let cut = |_: NavError| NavError::BadLayout("islands body");
    let mut subtiles = Vec::new();
    for position in 0..subtile_count {
        let poly_count = reader.u16().map_err(cut)?;
        let run_count = usize::from(reader.u16().map_err(cut)?);
        if run_count * WISL_RUN_BYTES > reader.remaining() {
            return Err(NavError::BadLayout("islands body"));
        }
        let mut runs = Vec::with_capacity(run_count);
        for _ in 0..run_count {
            let island = reader.u32().map_err(cut)?;
            let run = reader.u16().map_err(cut)?;
            if reader.u16().map_err(cut)? != 0 {
                return Err(NavError::BadLayout("islands run reserved field"));
            }
            runs.push((island, u32::from(run)));
        }
        // Row-major ordinal on the 8 by 8 grid; at most 64 sub-tiles, so both parts fit in a byte.
        let per_row = u16::from(MAX_SUBTILES_PER_EDGE);
        subtiles.push(IslandSubtile {
            sc: u8::try_from(position % per_row)
                .map_err(|_| NavError::BadLayout("islands body"))?,
            sr: u8::try_from(position / per_row)
                .map_err(|_| NavError::BadLayout("islands body"))?,
            poly_count: u32::from(poly_count),
            runs,
        });
    }
    if reader.remaining() != 0 {
        return Err(NavError::BadLayout("islands body"));
    }
    Ok(subtiles)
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
        let fits_file =
            u16::try_from(subtile.poly_count).is_ok() && u16::try_from(subtile.runs.len()).is_ok();
        if !fits_file {
            return Err(NavError::BadLayout("islands sub-tile size"));
        }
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

/// Reads the `WNAV` bytes of ADTs for the labelling pass; implemented by `cli` over the staged files.
pub trait AdtBytes: Sync {
    /// The whole `WNAV` file of `adt`.
    ///
    /// # Errors
    /// Any `NavError` the implementation chooses to report for a file it cannot give.
    fn read(&self, adt: AdtKey) -> Result<Vec<u8>, NavError>;
}

/// Appends `value` as a little-endian `u16`; a value over the range cannot occur in a checked table.
fn put_u16(out: &mut Vec<u8>, value: usize) {
    let narrow = u16::try_from(value).unwrap_or(u16::MAX);
    debug_assert!(usize::from(narrow) == value, "WISL field over 16 bits");
    out.extend_from_slice(&narrow.to_le_bytes());
}

/// Appends `value` as a little-endian `u32`; a value over the range cannot occur for a table that fits memory.
fn put_u32(out: &mut Vec<u8>, value: usize) {
    let narrow = u32::try_from(value).unwrap_or(u32::MAX);
    debug_assert!(
        usize::try_from(narrow).is_ok_and(|n| n == value),
        "WISL field over 32 bits"
    );
    out.extend_from_slice(&narrow.to_le_bytes());
}

impl IslandTable {
    /// Encodes the table as a `WISL` v1 file, the layout [`IslandTable::decode`] reads: records sorted by `(ay, ax)`,
    /// bodies contiguous in record order and ending at the end of the file, sub-tiles in `(sr, sc)` order, every
    /// reserved field 0. The position of a sub-tile inside its ADT is not written, only how many there are. The
    /// bytes depend only on the table, `map_id` and `settings_hash`.
    ///
    /// # Arguments
    /// `map_id` is the map the file belongs to and `settings_hash` the hash of the bake settings it was labelled
    /// with.
    #[must_use]
    pub fn encode(&self, map_id: u32, settings_hash: u64) -> Vec<u8> {
        let mut bodies: Vec<Vec<u8>> = Vec::with_capacity(self.adts.len());
        for record in &self.adts {
            let mut body = Vec::new();
            for subtile in &record.subtiles {
                put_u16(
                    &mut body,
                    usize::try_from(subtile.poly_count).unwrap_or(usize::MAX),
                );
                put_u16(&mut body, subtile.runs.len());
                for &(island, run) in &subtile.runs {
                    body.extend_from_slice(&island.to_le_bytes());
                    put_u16(&mut body, usize::try_from(run).unwrap_or(usize::MAX));
                    put_u16(&mut body, 0);
                }
            }
            bodies.push(body);
        }

        let mut out = Vec::new();
        out.extend_from_slice(WISL_MAGIC);
        out.extend_from_slice(&WISL_VERSION.to_le_bytes());
        put_u16(&mut out, WISL_HEADER_BYTES);
        out.extend_from_slice(&map_id.to_le_bytes());
        out.extend_from_slice(&self.count.to_le_bytes());
        put_u32(&mut out, self.adts.len());
        out.extend_from_slice(&settings_hash.to_le_bytes());
        out.extend_from_slice(&0u32.to_le_bytes());
        let mut offset = WISL_HEADER_BYTES + self.adts.len() * WISL_ADT_RECORD_BYTES;
        for (record, body) in self.adts.iter().zip(&bodies) {
            out.push(record.adt.ax);
            out.push(record.adt.ay);
            put_u16(&mut out, record.subtiles.len());
            out.extend_from_slice(&record.sha256);
            put_u32(&mut out, offset);
            put_u32(&mut out, body.len());
            offset += body.len();
        }
        for body in &bodies {
            out.extend_from_slice(body);
        }
        out
    }
}

/// What the labelling pass keeps of one baked ADT: where its polygons sit in the map-wide numbering.
struct AdtLayout {
    /// The ADT.
    adt: AdtKey,
    /// SHA-256 of its `WNAV` file.
    sha256: [u8; 32],
    /// Map-wide index of the first polygon of the ADT.
    base: u32,
    /// The sub-tiles in record order as `(sc, sr, polygon count, offset from the ADT base)`.
    subtiles: Vec<(u8, u8, u32, u32)>,
    /// Lowest and highest navmesh height of its sub-tiles.
    heights: Option<(f32, f32)>,
}

impl AdtLayout {
    /// The map-wide index of polygon `index` of the sub-tile `sub`, `None` when the ADT has no such polygon.
    fn global(&self, sub: SubtileKey, index: u32) -> Option<u32> {
        let at = self
            .subtiles
            .binary_search_by_key(&(sub.sr, sub.sc), |entry| (entry.1, entry.0))
            .ok()?;
        let &(_, _, poly_count, offset) = self.subtiles.get(at)?;
        if index >= poly_count {
            return None;
        }
        Some(self.base + offset + index)
    }
}

/// Reads the layout of one ADT and checks its file against the SHA-256 and the context of the run.
///
/// # Errors
/// The errors of the reader; `NavError::HashMismatch` for another SHA-256; the structural errors of the `WNAV`
/// parse; `NavError::WrongMap`, `NavError::WrongAdt` and `NavError::SettingsMismatch` for a header that names another
/// map, ADT, sub-tile count or settings; `NavError::InvalidArgument` when the map holds more than `u32::MAX`
/// polygons.
fn read_layout(
    map_id: u32,
    settings: &NavSettings,
    entry: (AdtKey, [u8; 32]),
    base: u64,
    source: &dyn AdtBytes,
) -> Result<AdtLayout, NavError> {
    let (adt, expected) = entry;
    let bytes = source.read(adt)?;
    if sha256(&bytes) != expected {
        return Err(NavError::HashMismatch { adt });
    }
    let parsed = parse_wnav(&bytes)?;
    if parsed.header.map_id != map_id {
        return Err(NavError::WrongMap);
    }
    if parsed.header.adt != adt {
        return Err(NavError::WrongAdt);
    }
    let is_same_context = parsed.header.k == settings.subtiles_per_adt
        && parsed.header.settings_hash == settings.settings_hash();
    if !is_same_context {
        return Err(NavError::SettingsMismatch);
    }
    let too_many = NavError::InvalidArgument("the map holds more than 4294967295 polygons");
    let base = u32::try_from(base).map_err(|_| too_many)?;
    let mut subtiles = Vec::with_capacity(parsed.records.len());
    let mut offset: u32 = 0;
    let mut heights: Option<(f32, f32)> = None;
    for record in &parsed.records {
        subtiles.push((record.sc, record.sr, record.poly_count, offset));
        offset = offset
            .checked_add(record.poly_count)
            .ok_or(NavError::InvalidArgument(
                "the map holds more than 4294967295 polygons",
            ))?;
        heights = Some(match heights {
            Some((low, high)) => (low.min(record.z_min), high.max(record.z_max)),
            None => (record.z_min, record.z_max),
        });
    }
    base.checked_add(offset).ok_or(NavError::InvalidArgument(
        "the map holds more than 4294967295 polygons",
    ))?;
    Ok(AdtLayout {
        adt,
        sha256: expected,
        base,
        subtiles,
        heights,
    })
}

/// The root of `at` in the union-find `parent`, halving the path on the way.
fn find_root(parent: &mut [u32], at: u32) -> u32 {
    let mut current = at;
    loop {
        let up = parent[current as usize];
        if up == current {
            return current;
        }
        let grand = parent[up as usize];
        parent[current as usize] = grand;
        current = grand;
    }
}

/// Joins the sets of `a` and `b`; the smaller root becomes the root.
fn union_roots(parent: &mut [u32], a: u32, b: u32) {
    let root_a = find_root(parent, a);
    let root_b = find_root(parent, b);
    if root_a < root_b {
        parent[root_b as usize] = root_a;
    } else {
        parent[root_a as usize] = root_b;
    }
}

/// The baked ADTs of `layouts` among the 8 neighbours of `adt`, as indices into `layouts`.
fn baked_neighbours(layouts: &[AdtLayout], adt: AdtKey) -> Vec<usize> {
    let mut found = Vec::new();
    for dy in [-1i16, 0, 1] {
        for dx in [-1i16, 0, 1] {
            if dx == 0 && dy == 0 {
                continue;
            }
            let ax = i16::from(adt.ax) + dx;
            let ay = i16::from(adt.ay) + dy;
            let (Ok(ax), Ok(ay)) = (u8::try_from(ax), u8::try_from(ay)) else {
                continue;
            };
            let key = AdtKey { ax, ay };
            let at = layouts.binary_search_by_key(&adt_order(key), |layout| adt_order(layout.adt));
            if let Ok(at) = at {
                found.push(at);
            }
        }
    }
    found
}

/// Unions the polygons of the ADT `layouts[center]` with every polygon their links reach, in a world of the ADT and
/// its baked neighbours.
///
/// # Errors
/// The errors of the reader, of `IslandTable::single_island`, `NavWorld::new`, `NavWorld::prepare` and
/// `NavWorld::commit`; `NavError::BadLayout` for a link that reaches a polygon the layouts do not hold.
fn union_adt(
    map_id: u32,
    settings: &NavSettings,
    layouts: &[AdtLayout],
    center: usize,
    source: &dyn AdtBytes,
    parent: &mut [u32],
) -> Result<(), NavError> {
    let mut members = baked_neighbours(layouts, layouts[center].adt);
    members.push(center);
    let mut files: Vec<(AdtKey, Vec<u8>)> = Vec::with_capacity(members.len());
    for &at in &members {
        let layout = &layouts[at];
        let bytes = source.read(layout.adt)?;
        if sha256(&bytes) != layout.sha256 {
            return Err(NavError::HashMismatch { adt: layout.adt });
        }
        files.push((layout.adt, bytes));
    }
    let borrowed: Vec<(AdtKey, &[u8])> = files
        .iter()
        .map(|(adt, bytes)| (*adt, bytes.as_slice()))
        .collect();
    let islands = IslandTable::single_island(map_id, &borrowed)?;
    let mut heights: Option<(f32, f32)> = None;
    let mut baked = Vec::with_capacity(members.len());
    for &at in &members {
        let layout = &layouts[at];
        if let Some((low, high)) = layout.heights {
            heights = Some(heights.map_or((low, high), |(l, h)| (l.min(low), h.max(high))));
        }
        baked.push(BakedAdtSpec {
            adt: layout.adt,
            sha256: layout.sha256,
            subtiles: layout
                .subtiles
                .iter()
                .map(|&(sc, sr, _, _)| (sc, sr))
                .collect(),
        });
    }
    let (z_min, z_max) = heights.unwrap_or((0.0, 0.0));
    let spec = WorldSpec {
        map_id,
        settings: *settings,
        generation: Generation(0),
        z_min,
        z_max,
        baked,
        islands,
    };
    let mut world = NavWorld::new(spec)?;
    for (adt, bytes) in files {
        let prepared = world.prepare(adt, bytes)?;
        world.commit(prepared)?;
    }

    let by_adt = |adt: AdtKey| {
        layouts
            .binary_search_by_key(&adt_order(adt), |layout| adt_order(layout.adt))
            .ok()
            .map(|at| &layouts[at])
    };
    for (from, to) in world.polygon_links(layouts[center].adt)? {
        let from_at = by_adt(from.sub.adt).and_then(|layout| layout.global(from.sub, from.index));
        let to_at = by_adt(to.sub.adt).and_then(|layout| layout.global(to.sub, to.index));
        let (Some(a), Some(b)) = (from_at, to_at) else {
            return Err(NavError::BadLayout("islands link target"));
        };
        union_roots(parent, a, b);
    }
    Ok(())
}

/// Labels the islands of a map: every polygon of every baked ADT gets a map-wide island id, the weak components over
/// polygon links and off-mesh links, ignoring areas, exclusions and link direction.
///
/// For each ADT in `(ay, ax)` order it builds a world of that ADT and its baked 8 neighbours with
/// [`IslandTable::single_island`], so the islands check of `NavWorld::new` stays in force, and unions each polygon of
/// the ADT with every polygon its links reach, cross-tile and off-mesh links included. Ids are dense, numbered in the
/// order of each component's smallest `(ay, ax, sr, sc, polygon)` key. Every ADT is read up to 10 times and prepared
/// up to 9 times; the peak is 9 resident ADTs plus 8 bytes per polygon of the map.
///
/// # Arguments
/// `map_id` is the map, `settings` the bake settings of the files, `adts` every baked ADT of the map with the SHA-256
/// of its `WNAV` file (in any order) and `bytes` the reader of the files.
///
/// # Errors
/// `NavError::InvalidSettings` for settings that break a rule; `NavError::InvalidArgument` for a duplicate ADT or
/// more than `u32::MAX` polygons; `NavError::HashMismatch` for a file that is not the one named; the errors of the
/// reader and of the `WNAV` parse; `NavError::WrongMap`, `NavError::WrongAdt` and `NavError::SettingsMismatch` for a
/// file of another map, ADT or settings; the errors of `NavWorld::prepare` and `NavWorld::commit`, including
/// `NavError::Library`.
pub fn label_islands(
    map_id: u32,
    settings: &NavSettings,
    adts: &[(AdtKey, [u8; 32])],
    bytes: &dyn AdtBytes,
) -> Result<IslandTable, NavError> {
    settings.validate()?;
    let mut ordered: Vec<(AdtKey, [u8; 32])> = adts.to_vec();
    ordered.sort_by_key(|entry| adt_order(entry.0));
    let has_duplicate = ordered.windows(2).any(|pair| pair[0].0 == pair[1].0);
    if has_duplicate {
        return Err(NavError::InvalidArgument("duplicate ADT"));
    }

    let mut layouts: Vec<AdtLayout> = Vec::with_capacity(ordered.len());
    let mut total: u64 = 0;
    for entry in ordered {
        let layout = read_layout(map_id, settings, entry, total, bytes)?;
        let size = layout
            .subtiles
            .last()
            .map_or(0, |&(_, _, poly_count, offset)| offset + poly_count);
        total = u64::from(layout.base) + u64::from(size);
        layouts.push(layout);
    }
    let polygons = usize::try_from(total)
        .map_err(|_| NavError::InvalidArgument("the map holds more than 4294967295 polygons"))?;
    let mut parent: Vec<u32> = (0..u32::try_from(total).unwrap_or(u32::MAX)).collect();
    debug_assert!(parent.len() == polygons, "one parent per polygon");
    for center in 0..layouts.len() {
        union_adt(map_id, settings, &layouts, center, bytes, &mut parent)?;
    }

    // Dense ids in the order of the smallest key of each component: the first polygon met names its root's id.
    let mut label: Vec<u32> = vec![u32::MAX; polygons];
    let mut count: u32 = 0;
    for at in 0..parent.len() {
        let at = u32::try_from(at).map_err(|_| NavError::BadLayout("islands"))?;
        let root = find_root(&mut parent, at);
        if label[root as usize] == u32::MAX {
            label[root as usize] = count;
            count += 1;
        }
    }

    let mut records = Vec::with_capacity(layouts.len());
    for layout in &layouts {
        let mut subtiles = Vec::with_capacity(layout.subtiles.len());
        for &(sc, sr, poly_count, offset) in &layout.subtiles {
            let mut runs: Vec<(u32, u32)> = Vec::new();
            for index in 0..poly_count {
                let root = find_root(&mut parent, layout.base + offset + index);
                let island = label[root as usize];
                match runs.last_mut() {
                    Some(last) if last.0 == island => last.1 += 1,
                    _ => runs.push((island, 1)),
                }
            }
            subtiles.push(IslandSubtile {
                sc,
                sr,
                poly_count,
                runs,
            });
        }
        records.push(IslandAdt {
            adt: layout.adt,
            sha256: layout.sha256,
            subtiles,
        });
    }
    IslandTable::from_runs(count, records)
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
