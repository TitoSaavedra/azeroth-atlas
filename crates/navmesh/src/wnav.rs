//! The `WNAV` v1 tile file of one ADT: encoder, header reader and structural parser.
//!
//! All integers are little-endian. The file is a 64-byte header, `n` records of 24 bytes sorted by `(sr, sc)`, the
//! DNAV blobs in record order, each padded with zeros to a multiple of 4 bytes, and, when the indoor flag is set,
//! one bit chunk per record (`ceil(polyCount / 8)` bytes, bit `i` is polygon `i`, LSB first), each padded the same
//! way. The file ends at the end of its last section.

use crate::bake::AdtBake;
use crate::dnav::{Cursor, align4, read_dnav_header};
use crate::error::NavError;
use crate::frame::{AdtKey, SubtileKey};
use crate::settings::NavSettings;

/// Version of the `WNAV` format this crate writes and reads.
pub const WNAV_VERSION: u16 = 1;

/// The file magic.
const MAGIC: &[u8; 4] = b"WNAV";
/// Size of the fixed header in bytes.
const HEADER_SIZE: usize = 64;
/// The header size as written in the header field.
const HEADER_SIZE_FIELD: u16 = 64;
/// Size of one sub-tile record in bytes.
const RECORD_SIZE: usize = 24;
/// Library tag of the pinned navigation library, `0x0002_0006`.
const LIBRARY_TAG: u32 = 0x0002_0006;
/// Flag bit 0: the polygon references are 64-bit.
const FLAG_POLYREF64: u8 = 1;
/// Flag bit 1: the indoor section is present.
const FLAG_INDOOR: u8 = 2;

/// The fixed header of a `WNAV` file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WnavHeader {
    /// Map id of the ADT.
    pub map_id: u32,
    /// The ADT the file holds.
    pub adt: AdtKey,
    /// Sub-tiles per ADT edge (4 or 8).
    pub k: u8,
    /// Hash of the bake settings.
    pub settings_hash: u64,
    /// Input hash of the bake.
    pub input_hash: [u8; 16],
    /// Number of sub-tile records.
    pub subtiles: u16,
    /// Off-mesh links baked in this file.
    pub links: u16,
    /// Total polygon count over the records.
    pub polys: u32,
    /// Whether the indoor section is present.
    pub has_indoor: bool,
}

/// The raw fixed header: the public header plus the two fields the structural parse needs.
#[derive(Clone, Copy, Debug)]
struct RawHeader {
    /// The public part.
    public: WnavHeader,
    /// Offset of the indoor section, 0 when absent.
    indoor_offset: u32,
    /// Length of the indoor section in bytes.
    indoor_len: u32,
}

/// One sub-tile record with the slices it points to.
#[allow(dead_code, reason = "used by navmesh-world")]
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct WnavRecord<'a> {
    /// Sub-tile column.
    pub(crate) sc: u8,
    /// Sub-tile row.
    pub(crate) sr: u8,
    /// Lowest polygon and detail vertex height.
    pub(crate) z_min: f32,
    /// Highest polygon and detail vertex height.
    pub(crate) z_max: f32,
    /// Polygons of the sub-tile.
    pub(crate) poly_count: u32,
    /// The DNAV bytes of the sub-tile, without padding.
    pub(crate) dnav: &'a [u8],
    /// The indoor bits of the sub-tile, without padding, when the section is present.
    pub(crate) indoor: Option<&'a [u8]>,
}

/// A structurally valid `WNAV` file.
#[allow(dead_code, reason = "used by navmesh-world")]
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ParsedWnav<'a> {
    /// The fixed header.
    pub(crate) header: WnavHeader,
    /// The records in file order, sorted by `(sr, sc)`.
    pub(crate) records: Vec<WnavRecord<'a>>,
}

/// Bytes of the indoor chunk of a record with `polys` polygons, without padding.
fn indoor_chunk_len(polys: u32) -> usize {
    let polys = usize::try_from(polys).unwrap_or(usize::MAX);
    polys / 8 + usize::from(polys % 8 != 0)
}

/// `value` as `u32`.
///
/// # Errors
/// `NavError::InvalidArgument` naming `rule` when it does not fit.
fn to_u32(value: usize, rule: &'static str) -> Result<u32, NavError> {
    u32::try_from(value).map_err(|_| NavError::InvalidArgument(rule))
}

/// Maps a failure of the self-check of the encoder to the argument error that names the rule.
fn as_argument_error(error: &NavError) -> NavError {
    match error {
        NavError::BadLayout(rule) => NavError::InvalidArgument(rule),
        NavError::Truncated => NavError::InvalidArgument("dnav blob truncated"),
        _ => NavError::InvalidArgument("bake does not encode to a valid file"),
    }
}

/// Everything the writer needs, computed and checked before a byte is written.
struct EncodePlan {
    /// Indices of `bake.subtiles` sorted by `(sr, sc)`.
    order: Vec<usize>,
    /// Offset of the DNAV blob of each entry of `order`.
    offsets: Vec<u32>,
    /// Total polygon count.
    total_polys: u32,
    /// Offset of the indoor section, 0 when absent.
    indoor_offset: u32,
    /// Length of the indoor section in bytes.
    indoor_len: u32,
    /// Length of the whole file in bytes.
    file_len: usize,
}

/// Checks `bake` against `settings` and lays out the file.
///
/// # Errors
/// `NavError::InvalidArgument` naming the rule, see [`encode_wnav`].
fn plan_encode(bake: &AdtBake, settings: &NavSettings) -> Result<EncodePlan, NavError> {
    if bake.k != 4 && bake.k != 8 {
        return Err(NavError::InvalidArgument("k must be 4 or 8"));
    }
    if settings.subtiles_per_adt != bake.k {
        return Err(NavError::InvalidArgument("settings and bake differ in k"));
    }
    let has_indoor = settings.indoor_bits;

    let mut order: Vec<usize> = (0..bake.subtiles.len()).collect();
    order.sort_by_key(|&i| (bake.subtiles[i].sr, bake.subtiles[i].sc));

    let mut total_polys: u32 = 0;
    let mut offsets = Vec::with_capacity(order.len());
    let mut cursor = HEADER_SIZE + RECORD_SIZE * order.len();
    for &i in &order {
        let blob = &bake.subtiles[i];
        if blob.polys == 0 {
            return Err(NavError::InvalidArgument("empty sub-tile"));
        }
        total_polys = total_polys
            .checked_add(blob.polys)
            .ok_or(NavError::InvalidArgument("polygon total overflows"))?;
        offsets.push(to_u32(cursor, "file above 4 GiB")?);
        let padded = align4(blob.dnav.len()).ok_or(NavError::InvalidArgument("blob too long"))?;
        cursor = cursor
            .checked_add(padded)
            .ok_or(NavError::InvalidArgument("file above 4 GiB"))?;
    }
    if total_polys != bake.stats.polys {
        return Err(NavError::InvalidArgument(
            "stats polys differ from the sub-tile polygons",
        ));
    }

    let mut indoor_len = 0usize;
    if has_indoor {
        for &i in &order {
            let blob = &bake.subtiles[i];
            let bits = blob
                .indoor
                .as_ref()
                .ok_or(NavError::InvalidArgument("indoor bits missing"))?;
            if bits.len() != indoor_chunk_len(blob.polys) {
                return Err(NavError::InvalidArgument("indoor bits of the wrong length"));
            }
            let padded =
                align4(bits.len()).ok_or(NavError::InvalidArgument("indoor bits too long"))?;
            indoor_len += padded;
        }
    } else if bake.subtiles.iter().any(|blob| blob.indoor.is_some()) {
        return Err(NavError::InvalidArgument(
            "indoor bits given but not enabled in the settings",
        ));
    }
    let indoor_offset = if has_indoor {
        to_u32(cursor, "file above 4 GiB")?
    } else {
        0
    };
    let file_len = cursor + indoor_len;
    to_u32(file_len, "file above 4 GiB")?;
    Ok(EncodePlan {
        order,
        offsets,
        total_polys,
        indoor_offset,
        indoor_len: to_u32(indoor_len, "file above 4 GiB")?,
        file_len,
    })
}

/// Encodes one ADT's `WNAV` v1 file; deterministic: the same inputs give the same bytes.
///
/// The records are written sorted by `(sr, sc)` whatever the order of `bake.subtiles`. The indoor section is
/// written when `settings.indoor_bits` is set. The output is parsed again before it is returned, so every file this
/// function returns passes the structural rules of the format.
///
/// # Arguments
/// `bake` is the bake result of the ADT, `settings` the settings it was baked with (their hash goes into the header)
/// and `input_hash` the input hash of the bake.
///
/// # Errors
/// `NavError::InvalidArgument` naming the rule when `bake` is inconsistent: `k` not 4 or 8, `settings` with another
/// sub-tile count, a duplicated sub-tile or one outside the `k` by `k` grid, a sub-tile without polygons or with a
/// DNAV blob that does not match its record, indoor bits missing, present when the settings do not ask for them or of
/// the wrong length, a polygon total that differs from `bake.stats.polys`, too many links or a file above 4 GiB.
pub fn encode_wnav(
    bake: &AdtBake,
    settings: &NavSettings,
    input_hash: [u8; 16],
) -> Result<Vec<u8>, NavError> {
    let links =
        u16::try_from(bake.links.len()).map_err(|_| NavError::InvalidArgument("too many links"))?;
    let subtiles = u16::try_from(bake.subtiles.len())
        .map_err(|_| NavError::InvalidArgument("too many sub-tiles"))?;
    let plan = plan_encode(bake, settings)?;
    let has_indoor = settings.indoor_bits;

    let mut out = Vec::with_capacity(plan.file_len);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&WNAV_VERSION.to_le_bytes());
    out.extend_from_slice(&HEADER_SIZE_FIELD.to_le_bytes());
    out.extend_from_slice(&bake.map_id.to_le_bytes());
    out.push(bake.adt.ax);
    out.push(bake.adt.ay);
    out.push(bake.k);
    let flags = FLAG_POLYREF64 | if has_indoor { FLAG_INDOOR } else { 0 };
    out.push(flags);
    out.extend_from_slice(&settings.settings_hash().to_le_bytes());
    out.extend_from_slice(&input_hash);
    out.extend_from_slice(&LIBRARY_TAG.to_le_bytes());
    out.extend_from_slice(&subtiles.to_le_bytes());
    out.extend_from_slice(&links.to_le_bytes());
    out.extend_from_slice(&plan.indoor_offset.to_le_bytes());
    out.extend_from_slice(&plan.total_polys.to_le_bytes());
    out.extend_from_slice(&plan.indoor_len.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes());

    for (&i, &offset) in plan.order.iter().zip(&plan.offsets) {
        let blob = &bake.subtiles[i];
        out.push(blob.sc);
        out.push(blob.sr);
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&blob.z_min.to_le_bytes());
        out.extend_from_slice(&blob.z_max.to_le_bytes());
        out.extend_from_slice(&offset.to_le_bytes());
        out.extend_from_slice(&to_u32(blob.dnav.len(), "blob too long")?.to_le_bytes());
        out.extend_from_slice(&blob.polys.to_le_bytes());
    }
    for &i in &plan.order {
        out.extend_from_slice(&bake.subtiles[i].dnav);
        pad_to_four(&mut out);
    }
    if has_indoor {
        for &i in &plan.order {
            if let Some(bits) = &bake.subtiles[i].indoor {
                out.extend_from_slice(bits);
                pad_to_four(&mut out);
            }
        }
    }

    parse_wnav(&out).map_err(|error| as_argument_error(&error))?;
    Ok(out)
}

/// Appends zero bytes until the length of `out` is a multiple of 4.
fn pad_to_four(out: &mut Vec<u8>) {
    while out.len() % 4 != 0 {
        out.push(0);
    }
}

/// Reads the fixed header of a `WNAV` file, for `--explain` and tests.
///
/// Only the first 64 bytes are read; the records and sections are not checked, use the structural parse for that.
///
/// # Errors
/// `NavError::BadMagic` for another magic, `NavError::UnsupportedVersion` for a version other than 1,
/// `NavError::Truncated` for fewer than 64 bytes, `NavError::BadLayout` naming the rule for a header size other than
/// 64, unknown flag bits or bit 0 clear, an ADT index above 63, `k` not 4 or 8, a library tag other than
/// `0x0002_0006` or a reserved field that is not 0.
pub fn read_wnav_header(bytes: &[u8]) -> Result<WnavHeader, NavError> {
    let raw = read_raw_header(bytes)?;
    Ok(raw.public)
}

/// Reads and checks the fixed header, with the fields of the indoor section.
fn read_raw_header(bytes: &[u8]) -> Result<RawHeader, NavError> {
    let mut c = Cursor::new(bytes, 0);
    let magic = c.array::<4>().map_err(|_| NavError::BadMagic)?;
    if &magic != MAGIC {
        return Err(NavError::BadMagic);
    }
    let version = c.u16()?;
    if version != WNAV_VERSION {
        return Err(NavError::UnsupportedVersion(version));
    }
    if bytes.len() < HEADER_SIZE {
        return Err(NavError::Truncated);
    }
    let header_size = c.u16()?;
    if usize::from(header_size) != HEADER_SIZE {
        return Err(NavError::BadLayout("header size"));
    }
    let map_id = c.u32()?;
    let ax = c.u8()?;
    let ay = c.u8()?;
    let k = c.u8()?;
    let flags = c.u8()?;
    let known_flags = FLAG_POLYREF64 | FLAG_INDOOR;
    if flags & !known_flags != 0 {
        return Err(NavError::BadLayout("unknown flag bits"));
    }
    if flags & FLAG_POLYREF64 == 0 {
        return Err(NavError::BadLayout("polyref64 flag clear"));
    }
    let settings_hash = c.u64()?;
    let input_hash = c.array::<16>()?;
    let tag = c.u32()?;
    let subtiles = c.u16()?;
    let links = c.u16()?;
    let indoor_offset = c.u32()?;
    let polys = c.u32()?;
    let indoor_len = c.u32()?;
    let reserved = c.u32()?;

    if k != 4 && k != 8 {
        return Err(NavError::BadLayout("k not 4 or 8"));
    }
    if tag != LIBRARY_TAG {
        return Err(NavError::BadLayout("library tag"));
    }
    if reserved != 0 {
        return Err(NavError::BadLayout("reserved field not 0"));
    }
    let adt = AdtKey::new(ax, ay).map_err(|_| NavError::BadLayout("ADT index above 63"))?;
    let has_indoor = flags & FLAG_INDOOR != 0;
    let public = WnavHeader {
        map_id,
        adt,
        k,
        settings_hash,
        input_hash,
        subtiles,
        links,
        polys,
        has_indoor,
    };
    Ok(RawHeader {
        public,
        indoor_offset,
        indoor_len,
    })
}

/// Checks the zero padding after `len` bytes at `start` up to the next multiple of 4.
fn check_padding(bytes: &[u8], start: usize, len: usize) -> Result<usize, NavError> {
    let end = start
        .checked_add(len)
        .ok_or(NavError::BadLayout("blob outside file"))?;
    let padded_end = align4(end).ok_or(NavError::BadLayout("blob outside file"))?;
    let padding = bytes
        .get(end..padded_end)
        .ok_or(NavError::BadLayout("blob outside file"))?;
    if padding.iter().any(|b| *b != 0) {
        return Err(NavError::BadLayout("padding not zero"));
    }
    Ok(padded_end)
}

/// One record as read from the table, before its slices are resolved.
struct RawRecord {
    /// Sub-tile column.
    sc: u8,
    /// Sub-tile row.
    sr: u8,
    /// Lowest height.
    z_min: f32,
    /// Highest height.
    z_max: f32,
    /// Offset of the DNAV blob.
    dnav_offset: u32,
    /// Length of the DNAV blob.
    dnav_len: u32,
    /// Polygon count.
    poly_count: u32,
}

/// Reads the record table that follows the header.
fn read_records(bytes: &[u8], header: &WnavHeader) -> Result<Vec<RawRecord>, NavError> {
    let mut c = Cursor::new(bytes, HEADER_SIZE);
    let mut records: Vec<RawRecord> = Vec::new();
    for _ in 0..header.subtiles {
        let sc = c.u8()?;
        let sr = c.u8()?;
        if c.u16()? != 0 {
            return Err(NavError::BadLayout("record padding not 0"));
        }
        let record = RawRecord {
            sc,
            sr,
            z_min: c.f32()?,
            z_max: c.f32()?,
            dnav_offset: c.u32()?,
            dnav_len: c.u32()?,
            poly_count: c.u32()?,
        };
        if sc >= header.k || sr >= header.k {
            return Err(NavError::BadLayout("sub-tile index not below k"));
        }
        if let Some(previous) = records.last() {
            let previous_key = (previous.sr, previous.sc);
            if previous_key == (sr, sc) {
                return Err(NavError::BadLayout("records duplicated"));
            }
            if previous_key > (sr, sc) {
                return Err(NavError::BadLayout("records unsorted"));
            }
        }
        let heights_ordered =
            record.z_min.is_finite() && record.z_max.is_finite() && record.z_min <= record.z_max;
        if !heights_ordered {
            return Err(NavError::BadLayout("record height range"));
        }
        records.push(record);
    }
    Ok(records)
}

/// Parses the structure of a `WNAV` file: the header, the records, the DNAV blob slices and the indoor slices.
///
/// The context rules (map, ADT, `k` and settings hash of the world, SHA-256 of the file) are not checked here.
///
/// # Errors
/// The errors of [`read_wnav_header`]; `NavError::Truncated` when the record table does not fit the input;
/// `NavError::BadLayout` naming the rule for records unsorted, duplicated or with an index not below `k`, a blob
/// outside the file or overlapping another section or leaving a gap, padding that is not zero, a DNAV header whose
/// tile coordinates differ from the Detour tile of its record or whose polygon count differs from the record's, a
/// polygon total that differs from the header's, an indoor flag that disagrees with the indoor offset, a wrong indoor
/// offset or length, or trailing bytes.
#[allow(dead_code, reason = "used by navmesh-world")]
pub(crate) fn parse_wnav(bytes: &[u8]) -> Result<ParsedWnav<'_>, NavError> {
    let raw = read_raw_header(bytes)?;
    let header = raw.public;
    let table_len = usize::from(header.subtiles) * RECORD_SIZE;
    let table_end = HEADER_SIZE + table_len;
    if bytes.len() < table_end {
        return Err(NavError::Truncated);
    }
    let table = read_records(bytes, &header)?;

    let mut cursor = table_end;
    let mut total_polys: u32 = 0;
    let mut records = Vec::with_capacity(table.len());
    for record in &table {
        let offset = usize::try_from(record.dnav_offset).unwrap_or(usize::MAX);
        let len = usize::try_from(record.dnav_len).unwrap_or(usize::MAX);
        let end = offset
            .checked_add(len)
            .ok_or(NavError::BadLayout("blob outside file"))?;
        if end > bytes.len() {
            return Err(NavError::BadLayout("blob outside file"));
        }
        if offset < cursor {
            return Err(NavError::BadLayout("blob overlaps another section"));
        }
        if offset > cursor {
            return Err(NavError::BadLayout("gap before blob"));
        }
        let dnav = bytes
            .get(offset..end)
            .ok_or(NavError::BadLayout("blob outside file"))?;
        cursor = check_padding(bytes, offset, len)?;

        let dnav_header = read_dnav_header(dnav)?;
        let key = SubtileKey {
            adt: header.adt,
            sc: record.sc,
            sr: record.sr,
        };
        let tile = key
            .detour_tile(header.k)
            .map_err(|_| NavError::BadLayout("sub-tile index not below k"))?;
        if (dnav_header.x, dnav_header.y) != tile {
            return Err(NavError::BadLayout("dnav tile coordinates"));
        }
        if dnav_header.poly_count != record.poly_count {
            return Err(NavError::BadLayout("dnav polygon count"));
        }
        total_polys = total_polys
            .checked_add(record.poly_count)
            .ok_or(NavError::BadLayout("polygon total"))?;
        records.push(WnavRecord {
            sc: record.sc,
            sr: record.sr,
            z_min: record.z_min,
            z_max: record.z_max,
            poly_count: record.poly_count,
            dnav,
            indoor: None,
        });
    }
    if total_polys != header.polys {
        return Err(NavError::BadLayout("polygon total"));
    }

    let end = parse_indoor(bytes, &raw, cursor, &mut records)?;
    if end != bytes.len() {
        return Err(NavError::BadLayout("trailing bytes"));
    }
    Ok(ParsedWnav { header, records })
}

/// Resolves the indoor slices of `records` and returns the end of the last section.
///
/// `blobs_end` is where the DNAV blobs end, which is where the indoor section must start.
fn parse_indoor<'a>(
    bytes: &'a [u8],
    raw: &RawHeader,
    blobs_end: usize,
    records: &mut [WnavRecord<'a>],
) -> Result<usize, NavError> {
    let has_offset = raw.indoor_offset != 0;
    if raw.public.has_indoor != has_offset {
        return Err(NavError::BadLayout("indoor flag and offset disagree"));
    }
    let mut expected_len = 0usize;
    if raw.public.has_indoor {
        for record in records.iter() {
            let padded = align4(indoor_chunk_len(record.poly_count))
                .ok_or(NavError::BadLayout("indoor length"))?;
            expected_len = expected_len
                .checked_add(padded)
                .ok_or(NavError::BadLayout("indoor length"))?;
        }
    }
    let indoor_len = usize::try_from(raw.indoor_len).unwrap_or(usize::MAX);
    if indoor_len != expected_len {
        return Err(NavError::BadLayout("indoor length"));
    }
    if !raw.public.has_indoor {
        return Ok(blobs_end);
    }
    let offset = usize::try_from(raw.indoor_offset).unwrap_or(usize::MAX);
    if offset != blobs_end {
        return Err(NavError::BadLayout("indoor offset"));
    }
    let end = offset
        .checked_add(indoor_len)
        .ok_or(NavError::BadLayout("indoor outside file"))?;
    if end > bytes.len() {
        return Err(NavError::BadLayout("indoor outside file"));
    }
    let mut cursor = offset;
    for record in records.iter_mut() {
        let chunk_len = indoor_chunk_len(record.poly_count);
        let chunk_end = cursor
            .checked_add(chunk_len)
            .ok_or(NavError::BadLayout("indoor outside file"))?;
        let chunk = bytes
            .get(cursor..chunk_end)
            .ok_or(NavError::BadLayout("indoor outside file"))?;
        record.indoor = Some(chunk);
        cursor = check_padding(bytes, cursor, chunk_len)?;
    }
    Ok(cursor)
}

#[cfg(test)]
mod tests {
    use super::{
        HEADER_SIZE, LIBRARY_TAG, RECORD_SIZE, WNAV_VERSION, encode_wnav, parse_wnav,
        read_wnav_header,
    };
    use crate::bake::{AdtBake, AdtStats, SubtileBlob, SubtileStats};
    use crate::dnav::test_support::tile_with_polys;
    use crate::error::NavError;
    use crate::frame::{AdtKey, SubtileKey};
    use crate::settings::NavSettings;

    const INPUT_HASH: [u8; 16] = [7; 16];

    /// Settings with indoor bits off, for `k` sub-tiles.
    fn settings(k: u8, indoor_bits: bool) -> NavSettings {
        NavSettings {
            indoor_bits,
            ..NavSettings::product(k).unwrap()
        }
    }

    /// A sub-tile blob of `polys` polygons for the cell `(sc, sr)` of `adt`.
    fn blob(adt: AdtKey, k: u8, sc: u8, sr: u8, polys: u32, indoor: bool) -> SubtileBlob {
        let key = SubtileKey { adt, sc, sr };
        let (tx, tz) = key.detour_tile(k).unwrap();
        let indoor_bits = if indoor {
            let bytes = usize::try_from(polys.div_ceil(8)).unwrap();
            Some(vec![0xA5; bytes])
        } else {
            None
        };
        SubtileBlob {
            sc,
            sr,
            z_min: 1.0,
            z_max: 4.0,
            polys,
            dnav: tile_with_polys(tx, tz, polys),
            indoor: indoor_bits,
            stats: SubtileStats::default(),
        }
    }

    /// A bake of the sub-tiles `cells` as `(sc, sr, polys)`.
    fn bake(k: u8, cells: &[(u8, u8, u32)], indoor: bool) -> AdtBake {
        let adt = AdtKey::new(30, 41).unwrap();
        let subtiles: Vec<SubtileBlob> = cells
            .iter()
            .map(|&(sc, sr, polys)| blob(adt, k, sc, sr, polys, indoor))
            .collect();
        let polys = cells.iter().map(|c| c.2).sum();
        AdtBake {
            map_id: 530,
            adt,
            k,
            subtiles,
            links: Vec::new(),
            stats: AdtStats {
                polys,
                ..AdtStats::default()
            },
        }
    }

    /// The bytes of a valid file with three sub-tiles given out of order.
    fn valid_file() -> Vec<u8> {
        let b = bake(4, &[(2, 1, 3), (0, 0, 1), (1, 1, 9)], false);
        encode_wnav(&b, &settings(4, false), INPUT_HASH).unwrap()
    }

    /// The bytes of a valid file with the indoor section.
    fn valid_indoor_file() -> Vec<u8> {
        let b = bake(4, &[(2, 1, 3), (0, 0, 1), (1, 1, 9)], true);
        encode_wnav(&b, &settings(4, true), INPUT_HASH).unwrap()
    }

    /// Overwrites `bytes` at `at` with `value`.
    fn patch(bytes: &mut [u8], at: usize, value: &[u8]) {
        bytes[at..at + value.len()].copy_from_slice(value);
    }

    /// The offset of field `field` of record `index`.
    fn record_at(index: usize, field: usize) -> usize {
        HEADER_SIZE + index * RECORD_SIZE + field
    }

    #[track_caller]
    fn assert_rule(bytes: &[u8], rule: &str) {
        match parse_wnav(bytes) {
            Err(NavError::BadLayout(found)) => assert_eq!(found, rule),
            other => panic!("expected BadLayout({rule}), got {other:?}"),
        }
    }

    #[test]
    fn parse_reads_what_encode_wrote() {
        let b = bake(4, &[(2, 1, 3), (0, 0, 1), (1, 1, 9)], false);
        let bytes = encode_wnav(&b, &settings(4, false), INPUT_HASH).unwrap();
        let parsed = parse_wnav(&bytes).unwrap();
        assert_eq!(parsed.header, read_wnav_header(&bytes).unwrap());
        let keys: Vec<(u8, u8)> = parsed.records.iter().map(|r| (r.sr, r.sc)).collect();
        assert_eq!(keys, vec![(0, 0), (1, 1), (1, 2)]);
        assert_eq!(parsed.records[0].dnav, b.subtiles[1].dnav.as_slice());
        assert_eq!(parsed.records[1].dnav, b.subtiles[2].dnav.as_slice());
        assert_eq!(parsed.records[2].dnav, b.subtiles[0].dnav.as_slice());
        assert_eq!(parsed.records[1].poly_count, 9);
        assert_eq!(
            (parsed.records[0].z_min, parsed.records[0].z_max),
            (1.0, 4.0)
        );
        assert!(parsed.records.iter().all(|r| r.indoor.is_none()));
    }

    #[test]
    fn parse_resolves_the_indoor_slices() {
        let bytes = valid_indoor_file();
        let parsed = parse_wnav(&bytes).unwrap();
        assert!(parsed.header.has_indoor);
        let lengths: Vec<usize> = parsed
            .records
            .iter()
            .map(|r| r.indoor.unwrap().len())
            .collect();
        assert_eq!(lengths, vec![1, 2, 1]);
        assert!(parsed.records[1].indoor.unwrap().iter().all(|b| *b == 0xA5));
    }

    #[test]
    fn library_tag_matches_the_settings_hash_input() {
        let hashed = settings(4, false).canonical_bytes();
        let tag = LIBRARY_TAG.to_le_bytes();
        assert!(hashed.windows(4).any(|w| w == tag));
        let written = valid_file();
        assert_eq!(written[40..44], tag);
    }

    #[test]
    fn version_constant_is_one() {
        assert_eq!(WNAV_VERSION, 1);
    }

    #[test]
    fn an_adt_without_sub_tiles_round_trips() {
        let b = bake(8, &[], false);
        let bytes = encode_wnav(&b, &settings(8, false), INPUT_HASH).unwrap();
        assert_eq!(bytes.len(), HEADER_SIZE);
        assert!(parse_wnav(&bytes).unwrap().records.is_empty());
    }

    #[test]
    fn reject_wrong_magic() {
        let mut bytes = valid_file();
        bytes[0] = b'X';
        assert!(matches!(parse_wnav(&bytes), Err(NavError::BadMagic)));
    }

    #[test]
    fn reject_other_version() {
        let mut bytes = valid_file();
        patch(&mut bytes, 4, &2u16.to_le_bytes());
        assert!(matches!(
            parse_wnav(&bytes),
            Err(NavError::UnsupportedVersion(2))
        ));
    }

    #[test]
    fn reject_short_input() {
        let bytes = valid_file();
        assert!(matches!(
            parse_wnav(&bytes[..HEADER_SIZE - 1]),
            Err(NavError::Truncated)
        ));
        assert!(matches!(
            parse_wnav(&bytes[..HEADER_SIZE + 5]),
            Err(NavError::Truncated)
        ));
        assert!(matches!(parse_wnav(&[]), Err(NavError::BadMagic)));
    }

    #[test]
    fn reject_other_header_size() {
        let mut bytes = valid_file();
        patch(&mut bytes, 6, &72u16.to_le_bytes());
        assert_rule(&bytes, "header size");
    }

    #[test]
    fn reject_unknown_flag_bits() {
        let mut bytes = valid_file();
        bytes[15] |= 0x04;
        assert_rule(&bytes, "unknown flag bits");
    }

    #[test]
    fn reject_polyref64_flag_clear() {
        let mut bytes = valid_file();
        bytes[15] &= !1;
        assert_rule(&bytes, "polyref64 flag clear");
    }

    #[test]
    fn reject_k_not_four_or_eight() {
        let mut bytes = valid_file();
        bytes[14] = 5;
        assert_rule(&bytes, "k not 4 or 8");
    }

    #[test]
    fn reject_other_library_tag() {
        let mut bytes = valid_file();
        patch(&mut bytes, 40, &0x0002_0007u32.to_le_bytes());
        assert_rule(&bytes, "library tag");
    }

    #[test]
    fn reject_reserved_field_not_zero() {
        let mut bytes = valid_file();
        bytes[60] = 1;
        assert_rule(&bytes, "reserved field not 0");
    }

    #[test]
    fn reject_adt_index_above_63() {
        let mut bytes = valid_file();
        bytes[12] = 64;
        assert_rule(&bytes, "ADT index above 63");
    }

    #[test]
    fn reject_unsorted_records() {
        let mut bytes = valid_file();
        let first = bytes[record_at(0, 0)..record_at(0, 0) + RECORD_SIZE].to_vec();
        let second = bytes[record_at(1, 0)..record_at(1, 0) + RECORD_SIZE].to_vec();
        patch(&mut bytes, record_at(0, 0), &second);
        patch(&mut bytes, record_at(1, 0), &first);
        assert_rule(&bytes, "records unsorted");
    }

    #[test]
    fn reject_duplicated_records() {
        let mut bytes = valid_file();
        let first = bytes[record_at(0, 0)..record_at(0, 0) + 2].to_vec();
        patch(&mut bytes, record_at(1, 0), &first);
        assert_rule(&bytes, "records duplicated");
    }

    #[test]
    fn reject_record_index_not_below_k() {
        let mut bytes = valid_file();
        bytes[record_at(2, 0)] = 4;
        assert_rule(&bytes, "sub-tile index not below k");
    }

    #[test]
    fn reject_record_row_index_not_below_k() {
        let mut bytes = valid_file();
        bytes[record_at(2, 1)] = 4;
        assert_rule(&bytes, "sub-tile index not below k");
        // The blob of this record lies outside the file: the index rule must win over the blob rule.
        let mut bytes = valid_file();
        bytes[record_at(2, 1)] = 4;
        let len = u32::try_from(bytes.len()).unwrap();
        patch(&mut bytes, record_at(2, 12), &len.to_le_bytes());
        assert_rule(&bytes, "sub-tile index not below k");
    }

    #[test]
    fn reject_record_padding_not_zero() {
        let mut bytes = valid_file();
        bytes[record_at(0, 2)] = 1;
        assert_rule(&bytes, "record padding not 0");
    }

    #[test]
    fn reject_unordered_height_range() {
        let mut bytes = valid_file();
        patch(&mut bytes, record_at(0, 4), &9.0f32.to_le_bytes());
        assert_rule(&bytes, "record height range");
        let mut bytes = valid_file();
        patch(&mut bytes, record_at(0, 8), &f32::NAN.to_le_bytes());
        assert_rule(&bytes, "record height range");
    }

    #[test]
    fn reject_blob_outside_file() {
        let mut bytes = valid_file();
        let len = u32::try_from(bytes.len()).unwrap();
        patch(&mut bytes, record_at(2, 16), &len.to_le_bytes());
        assert_rule(&bytes, "blob outside file");
    }

    #[test]
    fn reject_blob_overlapping_another() {
        let mut bytes = valid_file();
        let first_offset = bytes[record_at(0, 12)..record_at(0, 16)].to_vec();
        patch(&mut bytes, record_at(1, 12), &first_offset);
        assert_rule(&bytes, "blob overlaps another section");
    }

    #[test]
    fn reject_gap_before_blob() {
        let mut bytes = valid_file();
        let offset = u32::from_le_bytes(
            bytes[record_at(2, 12)..record_at(2, 16)]
                .try_into()
                .unwrap(),
        );
        patch(&mut bytes, record_at(2, 12), &(offset + 4).to_le_bytes());
        patch(&mut bytes, record_at(2, 16), &8u32.to_le_bytes());
        assert_rule(&bytes, "gap before blob");
    }

    #[test]
    fn reject_padding_that_is_not_zero() {
        let mut bytes = valid_file();
        let offset = usize::try_from(u32::from_le_bytes(
            bytes[record_at(0, 12)..record_at(0, 16)]
                .try_into()
                .unwrap(),
        ))
        .unwrap();
        let len = usize::try_from(u32::from_le_bytes(
            bytes[record_at(0, 16)..record_at(0, 20)]
                .try_into()
                .unwrap(),
        ))
        .unwrap();
        // The test tile length is a multiple of 4, so shorten the record by one byte to create padding.
        assert_eq!(len % 4, 0);
        patch(
            &mut bytes,
            record_at(0, 16),
            &u32::try_from(len - 1).unwrap().to_le_bytes(),
        );
        bytes[offset + len - 1] = 1;
        assert_rule(&bytes, "padding not zero");
    }

    #[test]
    fn reject_dnav_with_other_tile_coordinates() {
        let mut bytes = valid_file();
        let offset = usize::try_from(u32::from_le_bytes(
            bytes[record_at(0, 12)..record_at(0, 16)]
                .try_into()
                .unwrap(),
        ))
        .unwrap();
        patch(&mut bytes, offset + 8, &0i32.to_le_bytes());
        assert_rule(&bytes, "dnav tile coordinates");
    }

    #[test]
    fn reject_dnav_with_other_tile_row() {
        let mut bytes = valid_file();
        let offset = usize::try_from(u32::from_le_bytes(
            bytes[record_at(0, 12)..record_at(0, 16)]
                .try_into()
                .unwrap(),
        ))
        .unwrap();
        patch(&mut bytes, offset + 12, &0i32.to_le_bytes());
        assert_rule(&bytes, "dnav tile coordinates");
    }

    #[test]
    fn reject_dnav_with_other_polygon_count() {
        let mut bytes = valid_file();
        patch(&mut bytes, record_at(1, 20), &8u32.to_le_bytes());
        assert_rule(&bytes, "dnav polygon count");
    }

    #[test]
    fn reject_dnav_that_is_not_a_tile() {
        let mut bytes = valid_file();
        let offset = usize::try_from(u32::from_le_bytes(
            bytes[record_at(0, 12)..record_at(0, 16)]
                .try_into()
                .unwrap(),
        ))
        .unwrap();
        bytes[offset] ^= 0xff;
        assert_rule(&bytes, "dnav magic");
    }

    #[test]
    fn reject_polygon_total_that_differs_from_the_header() {
        let mut bytes = valid_file();
        patch(&mut bytes, 52, &99u32.to_le_bytes());
        assert_rule(&bytes, "polygon total");
    }

    #[test]
    fn reject_indoor_flag_without_offset() {
        let mut bytes = valid_file();
        bytes[15] |= 2;
        assert_rule(&bytes, "indoor flag and offset disagree");
    }

    #[test]
    fn reject_indoor_offset_without_flag() {
        let mut bytes = valid_indoor_file();
        bytes[15] &= !2;
        assert_rule(&bytes, "indoor flag and offset disagree");
    }

    #[test]
    fn reject_wrong_indoor_length() {
        let mut bytes = valid_indoor_file();
        patch(&mut bytes, 56, &8u32.to_le_bytes());
        assert_rule(&bytes, "indoor length");
    }

    #[test]
    fn reject_indoor_length_without_the_section() {
        let mut bytes = valid_file();
        patch(&mut bytes, 56, &4u32.to_le_bytes());
        assert_rule(&bytes, "indoor length");
    }

    #[test]
    fn reject_wrong_indoor_offset() {
        let mut bytes = valid_indoor_file();
        let offset = u32::from_le_bytes(bytes[48..52].try_into().unwrap());
        patch(&mut bytes, 48, &(offset + 4).to_le_bytes());
        assert_rule(&bytes, "indoor offset");
    }

    #[test]
    fn reject_indoor_section_outside_the_file() {
        let bytes = valid_indoor_file();
        assert_rule(&bytes[..bytes.len() - 4], "indoor outside file");
    }

    #[test]
    fn reject_indoor_padding_that_is_not_zero() {
        let mut bytes = valid_indoor_file();
        let last = bytes.len() - 1;
        bytes[last] = 1;
        assert_rule(&bytes, "padding not zero");
    }

    #[test]
    fn reject_trailing_bytes() {
        let mut bytes = valid_file();
        bytes.extend_from_slice(&[0; 4]);
        assert_rule(&bytes, "trailing bytes");
        let mut bytes = valid_indoor_file();
        bytes.push(0);
        assert_rule(&bytes, "trailing bytes");
    }

    #[test]
    fn encode_is_deterministic_and_independent_of_input_order() {
        let a = bake(4, &[(2, 1, 3), (0, 0, 1), (1, 1, 9)], false);
        let b = bake(4, &[(0, 0, 1), (1, 1, 9), (2, 1, 3)], false);
        let first = encode_wnav(&a, &settings(4, false), INPUT_HASH).unwrap();
        let again = encode_wnav(&a, &settings(4, false), INPUT_HASH).unwrap();
        let reordered = encode_wnav(&b, &settings(4, false), INPUT_HASH).unwrap();
        assert_eq!(first, again);
        assert_eq!(first, reordered);
    }

    #[test]
    fn encode_rejects_an_inconsistent_bake() {
        let good = bake(4, &[(0, 0, 1), (1, 0, 2)], false);
        let s = settings(4, false);

        let mut b = good.clone();
        b.k = 5;
        assert!(encode_wnav(&b, &s, INPUT_HASH).is_err());
        assert!(encode_wnav(&good, &settings(8, false), INPUT_HASH).is_err());

        let mut b = good.clone();
        b.subtiles[1].sc = 0;
        assert!(encode_wnav(&b, &s, INPUT_HASH).is_err());

        let mut b = good.clone();
        b.subtiles[1].polys = 7;
        assert!(encode_wnav(&b, &s, INPUT_HASH).is_err());

        let mut b = good.clone();
        b.stats.polys = 99;
        assert!(encode_wnav(&b, &s, INPUT_HASH).is_err());

        let mut b = good.clone();
        b.subtiles[0].dnav.truncate(10);
        assert!(encode_wnav(&b, &s, INPUT_HASH).is_err());

        let mut b = good.clone();
        b.subtiles[0].indoor = Some(vec![0]);
        assert!(encode_wnav(&b, &s, INPUT_HASH).is_err());

        let indoor = bake(4, &[(0, 0, 9)], true);
        let mut b = indoor.clone();
        b.subtiles[0].indoor = None;
        assert!(encode_wnav(&b, &settings(4, true), INPUT_HASH).is_err());
        let mut b = indoor;
        b.subtiles[0].indoor = Some(vec![0]);
        assert!(encode_wnav(&b, &settings(4, true), INPUT_HASH).is_err());
    }

    #[test]
    fn encode_rejects_a_sub_tile_without_polygons() {
        let adt = AdtKey::new(30, 41).unwrap();
        let mut b = bake(4, &[], false);
        b.subtiles.push(blob(adt, 4, 0, 0, 0, false));
        let result = encode_wnav(&b, &settings(4, false), INPUT_HASH);
        assert!(matches!(
            result,
            Err(NavError::InvalidArgument("empty sub-tile"))
        ));
    }

    /// A xorshift generator so the fuzz tests need no dependency and repeat exactly.
    struct Rng(u64);

    impl Rng {
        fn next_u64(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        fn below(&mut self, n: usize) -> usize {
            usize::try_from(self.next_u64() % u64::try_from(n).unwrap()).unwrap()
        }
    }

    #[test]
    fn fuzz_mutated_files_never_panic_and_accepted_ones_re_parse() {
        let seeds = [valid_file(), valid_indoor_file()];
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        for round in 0..6000usize {
            let mut bytes = seeds[round % 2].clone();
            let edits = 1 + rng.below(4);
            for _ in 0..edits {
                let at = rng.below(bytes.len());
                bytes[at] = u8::try_from(rng.below(256)).unwrap();
            }
            if rng.below(4) == 0 {
                let keep = rng.below(bytes.len() + 1);
                bytes.truncate(keep);
            }
            let header = read_wnav_header(&bytes);
            if let Ok(parsed) = parse_wnav(&bytes) {
                assert_eq!(header.unwrap(), parsed.header);
                assert_eq!(parsed.records.len(), usize::from(parsed.header.subtiles));
                let total: u32 = parsed.records.iter().map(|r| r.poly_count).sum();
                assert_eq!(total, parsed.header.polys);
            }
        }
    }

    #[test]
    fn fuzz_random_bytes_never_panic() {
        let mut rng = Rng(0x1234_5678_9abc_def1);
        for round in 0..3000usize {
            let len = rng.below(200);
            let mut bytes: Vec<u8> = (0..len)
                .map(|_| u8::try_from(rng.below(256)).unwrap())
                .collect();
            if round % 2 == 0 && bytes.len() >= 8 {
                bytes[..4].copy_from_slice(b"WNAV");
                bytes[4..6].copy_from_slice(&1u16.to_le_bytes());
                bytes[6..8].copy_from_slice(&64u16.to_le_bytes());
            }
            let _ = parse_wnav(&bytes);
            let _ = read_wnav_header(&bytes);
        }
    }
}
