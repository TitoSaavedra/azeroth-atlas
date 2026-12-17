//! Placement records of the `_obj0.adt` files: the `MODF` (WMO) and `MDDF` (M2) chunks and the string tables they index.
//!
//! Top-level chunks use the reversed-ID framing of the WDT and ADT files; `ChunkIter` returns the readable IDs. A
//! placement whose flag says the name is a `FileDataID` (`0x0008` for WMO, `0x0040` for M2) stores that ID directly.
//! Otherwise the record indexes a legacy string table: `MWID` then `MWMO` for WMO names, `MMID` then `MMDX` for M2 names.

use crate::bytes::{ChunkIter, le_u16_at, read_c_string, read_vec3};
use crate::error::{Result, format_error, le_u32_at};
use crate::m2::{MDDF_ENTRY_SIZE, MDDF_FLAG_USE_FILEDATAID, MddfEntry};
use crate::wmo::{MODF_ENTRY_SIZE, MODF_FLAG_USE_FILEDATAID, MODF_FLAG_USE_SCALE, ModfEntry};

/// Parses the WMO placements of an `_obj0.adt` file (`MODF`, with the optional `MWID` and `MWMO` tables).
///
/// Every `MODF` payload is read in file order. The walk covers the whole file, so a framing error anywhere fails the
/// parse.
///
/// # Arguments
///
/// * `data` - Raw bytes of the `_obj0.adt` file.
///
/// # Returns
///
/// The placements in file order. Empty when the file has no `MODF` chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk framing is malformed, a `MODF` payload is not a multiple of
/// 64 bytes, or a legacy placement lacks a valid `MWID` or `MWMO` entry.
pub fn parse_obj0_modf(data: &[u8]) -> Result<Vec<ModfEntry>> {
    let mut mwmo: Option<&[u8]> = None;
    let mut mwid: Option<&[u8]> = None;
    let mut modf_payloads: Vec<&[u8]> = Vec::new();
    for chunk in ChunkIter::new(data) {
        let chunk = chunk?;
        match &chunk.id {
            b"MWMO" => mwmo = Some(chunk.payload),
            b"MWID" => mwid = Some(chunk.payload),
            b"MODF" => modf_payloads.push(chunk.payload),
            _ => {}
        }
    }
    if modf_payloads.is_empty() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();
    for modf in modf_payloads {
        if modf.len() % MODF_ENTRY_SIZE != 0 {
            return Err(format_error(format!(
                "MODF payload is {} bytes, expected a multiple of {MODF_ENTRY_SIZE}",
                modf.len()
            )));
        }
        for record in modf.chunks_exact(MODF_ENTRY_SIZE) {
            entries.push(parse_modf_record(record, mwid, mwmo)?);
        }
    }
    Ok(entries)
}

/// Resolves the uniform scale of a `MODF` record.
///
/// # Arguments
///
/// * `flags` - The record flags.
/// * `raw_scale` - The stored 16-bit scale.
///
/// # Returns
///
/// `raw_scale / 1024` when flag `0x0004` is set and `raw_scale` is not `0`, else `1.0`.
fn modf_scale(flags: u16, raw_scale: u16) -> f64 {
    let has_scale = flags & MODF_FLAG_USE_SCALE != 0 && raw_scale != 0;
    if has_scale {
        f64::from(raw_scale) / 1024.0
    } else {
        1.0
    }
}

/// Resolves the uniform scale of a `MDDF` record.
///
/// # Arguments
///
/// * `raw_scale` - The stored 16-bit scale.
///
/// # Returns
///
/// `raw_scale / 1024`, or `1.0` when `raw_scale` is `0`.
fn mddf_scale(raw_scale: u16) -> f64 {
    if raw_scale != 0 {
        f64::from(raw_scale) / 1024.0
    } else {
        1.0
    }
}

/// Decodes one 64-byte `MODF` record.
///
/// # Arguments
///
/// * `record` - The 64 bytes of the record.
/// * `mwid` - The `MWID` table, when the file has one.
/// * `mwmo` - The `MWMO` table, when the file has one.
///
/// # Returns
///
/// The placement. `scale` is `raw_scale / 1024` when flag `0x0004` is set and `raw_scale` is not `0`, else `1.0`.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a legacy name lacks a valid `MWID` or `MWMO` entry.
fn parse_modf_record(record: &[u8], mwid: Option<&[u8]>, mwmo: Option<&[u8]>) -> Result<ModfEntry> {
    let name_id = le_u32_at(record, 0)?;
    let unique_id = le_u32_at(record, 4)?;
    let position = read_vec3(record, 8)?;
    let rotation_deg = read_vec3(record, 20)?;
    let bounds_min = read_vec3(record, 32)?;
    let bounds_max = read_vec3(record, 44)?;
    let flags = le_u16_at(record, 56)?;
    let doodad_set = le_u16_at(record, 58)?;
    let name_set = le_u16_at(record, 60)?;
    let raw_scale = le_u16_at(record, 62)?;

    let (file_data_id, name_path) = if flags & MODF_FLAG_USE_FILEDATAID != 0 {
        (Some(name_id), None)
    } else {
        let (Some(mwid), Some(mwmo)) = (mwid, mwmo) else {
            return Err(format_error(
                "MODF placement without modf_use_filedataid (0x0008) requires MWID and MWMO",
            ));
        };
        let mwid_off = name_id as usize * 4;
        if mwid_off + 4 > mwid.len() {
            return Err(format_error(format!(
                "MODF name_id {name_id} exceeds MWID entries ({})",
                mwid.len() / 4
            )));
        }
        let str_offset = le_u32_at(mwid, mwid_off)?;
        let name = read_c_string(mwmo, str_offset as usize, "MWMO")?.replace('\\', "/");
        (None, Some(name))
    };

    Ok(ModfEntry {
        file_data_id,
        name_path,
        unique_id,
        position,
        rotation_deg,
        bounds_min,
        bounds_max,
        scale: modf_scale(flags, raw_scale),
        raw_scale,
        flags,
        doodad_set,
        name_set,
    })
}

/// Parses the M2 placements of an `_obj0.adt` file (`MDDF`, with the optional `MMID` and `MMDX` tables).
///
/// # Arguments
///
/// * `data` - Raw bytes of the `_obj0.adt` file.
///
/// # Returns
///
/// The placements in file order. Empty when the file has no `MDDF` chunk.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when the chunk framing is malformed, a `MDDF` payload is not a multiple of 36
/// bytes, or a legacy placement lacks a valid `MMID` or `MMDX` entry.
pub fn parse_obj0_mddf(data: &[u8]) -> Result<Vec<MddfEntry>> {
    let mut mmdx: Option<&[u8]> = None;
    let mut mmid: Option<&[u8]> = None;
    let mut mddf_payloads: Vec<&[u8]> = Vec::new();
    for chunk in ChunkIter::new(data) {
        let chunk = chunk?;
        match &chunk.id {
            b"MMDX" => mmdx = Some(chunk.payload),
            b"MMID" => mmid = Some(chunk.payload),
            b"MDDF" => mddf_payloads.push(chunk.payload),
            _ => {}
        }
    }
    if mddf_payloads.is_empty() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();
    for mddf in mddf_payloads {
        if mddf.len() % MDDF_ENTRY_SIZE != 0 {
            return Err(format_error(format!(
                "MDDF payload is {} bytes, expected a multiple of {MDDF_ENTRY_SIZE}",
                mddf.len()
            )));
        }
        for record in mddf.chunks_exact(MDDF_ENTRY_SIZE) {
            entries.push(parse_mddf_record(record, mmid, mmdx)?);
        }
    }
    Ok(entries)
}

/// Decodes one 36-byte `MDDF` record.
///
/// # Arguments
///
/// * `record` - The 36 bytes of the record.
/// * `mmid` - The `MMID` table, when the file has one.
/// * `mmdx` - The `MMDX` table, when the file has one.
///
/// # Returns
///
/// The placement. `scale` is `raw_scale / 1024`, or `1.0` when `raw_scale` is `0`.
///
/// # Errors
///
/// Returns [`crate::WowReadError::Format`] when a legacy name lacks a valid `MMID` or `MMDX` entry.
fn parse_mddf_record(record: &[u8], mmid: Option<&[u8]>, mmdx: Option<&[u8]>) -> Result<MddfEntry> {
    let name_id = le_u32_at(record, 0)?;
    let unique_id = le_u32_at(record, 4)?;
    let position = read_vec3(record, 8)?;
    let rotation_deg = read_vec3(record, 20)?;
    let raw_scale = le_u16_at(record, 32)?;
    let flags = le_u16_at(record, 34)?;

    let (file_data_id, name_path) = if flags & MDDF_FLAG_USE_FILEDATAID != 0 {
        (Some(name_id), None)
    } else {
        let (Some(mmid), Some(mmdx)) = (mmid, mmdx) else {
            return Err(format_error(
                "MDDF placement without mddf_use_filedataid (0x0040) requires MMID and MMDX",
            ));
        };
        let mmid_off = name_id as usize * 4;
        if mmid_off + 4 > mmid.len() {
            return Err(format_error(format!(
                "MDDF name_id {name_id} exceeds MMID entries ({})",
                mmid.len() / 4
            )));
        }
        let str_offset = le_u32_at(mmid, mmid_off)?;
        let name = read_c_string(mmdx, str_offset as usize, "MMDX")?.replace('\\', "/");
        (None, Some(name))
    };

    Ok(MddfEntry {
        file_data_id,
        name_path,
        unique_id,
        position,
        rotation_deg,
        scale: mddf_scale(raw_scale),
        raw_scale,
        flags,
    })
}

#[cfg(test)]
mod tests {
    use super::{parse_obj0_mddf, parse_obj0_modf};
    use crate::WowReadError;
    use crate::m2::MddfEntry;
    use crate::test_fixtures::{
        MddfSpec, ModfSpec, assert_never_panics, chunk, mddf_record, modf_record, obj0,
    };

    const USE_FILEDATAID: u16 = 0x0008;
    const USE_SCALE: u16 = 0x0004;

    fn assert_close(actual: [f64; 3], expected: [f64; 3]) {
        for (a, e) in actual.iter().zip(expected) {
            assert!((a - e).abs() < 1e-6, "{actual:?} != {expected:?}");
        }
    }

    #[test]
    fn modf_filedataid_records_keep_scale_only_with_the_scale_flag() {
        let first = ModfSpec {
            name_id: 7_962_574,
            unique_id: 10_047,
            position: [16_000.0, 85.5, 25_600.0],
            rotation: [0.0, 38.5, 0.0],
            flags: USE_FILEDATAID | USE_SCALE,
            raw_scale: 0,
            ..ModfSpec::default()
        };
        let second = ModfSpec {
            name_id: 106_965,
            unique_id: 64_340,
            position: [17_000.0, 70.0, 26_000.0],
            rotation: [1.5, 224.5, -2.0],
            flags: USE_FILEDATAID,
            raw_scale: 2048,
            ..ModfSpec::default()
        };
        let modf = [modf_record(&first), modf_record(&second)].concat();
        let data = obj0(&modf, &[], &[], &[], &[], &[]);

        let entries = parse_obj0_modf(&data).unwrap();

        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].file_data_id, Some(7_962_574));
        assert_eq!(entries[0].name_path, None);
        assert_eq!(entries[0].unique_id, 10_047);
        assert_close(entries[0].position, [16_000.0, 85.5, 25_600.0]);
        assert_close(entries[0].rotation_deg, [0.0, 38.5, 0.0]);
        assert!((entries[0].scale - 1.0).abs() < 1e-9);
        assert_eq!(entries[0].raw_scale, 0);
        assert_eq!(entries[1].file_data_id, Some(106_965));
        assert_close(entries[1].rotation_deg, [1.5, 224.5, -2.0]);
        assert!((entries[1].scale - 1.0).abs() < 1e-9);
        assert_eq!(entries[1].raw_scale, 2048);
    }

    #[test]
    fn modf_scale_follows_flag_0x4() {
        let with_flag = ModfSpec {
            flags: USE_FILEDATAID | USE_SCALE,
            raw_scale: 2048,
            ..ModfSpec::default()
        };
        let without_flag = ModfSpec {
            flags: USE_FILEDATAID,
            raw_scale: 2048,
            ..ModfSpec::default()
        };
        let flag_zero_scale = ModfSpec {
            flags: USE_FILEDATAID | USE_SCALE,
            raw_scale: 0,
            ..ModfSpec::default()
        };
        let modf = [
            modf_record(&with_flag),
            modf_record(&without_flag),
            modf_record(&flag_zero_scale),
        ]
        .concat();

        let entries = parse_obj0_modf(&obj0(&modf, &[], &[], &[], &[], &[])).unwrap();

        assert!((entries[0].scale - 2.0).abs() < 1e-9);
        assert_eq!(entries[0].raw_scale, 2048);
        assert!((entries[1].scale - 1.0).abs() < 1e-9);
        assert_eq!(entries[1].raw_scale, 2048);
        assert!((entries[2].scale - 1.0).abs() < 1e-9);
        assert_eq!(entries[2].raw_scale, 0);
    }

    #[test]
    fn modf_legacy_names_resolve_through_mwid_and_mwmo() {
        let mwmo = b"World\\wmo\\Azeroth\\Buildings\\Stormwind\\Stormwind.wmo\0World\\wmo\\Goldshire\\Inn.wmo\0";
        let second_offset = u32::try_from(
            mwmo.windows(b"World\\wmo\\Goldshire".len())
                .position(|w| w == b"World\\wmo\\Goldshire")
                .unwrap(),
        )
        .unwrap();
        let mwid = [0u32.to_le_bytes(), second_offset.to_le_bytes()].concat();
        let record = ModfSpec {
            name_id: 1,
            unique_id: 500,
            position: [17_000.0, 60.0, 26_000.0],
            flags: 0,
            ..ModfSpec::default()
        };

        let entries =
            parse_obj0_modf(&obj0(&modf_record(&record), &[], mwmo, &mwid, &[], &[])).unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].file_data_id, None);
        assert_eq!(
            entries[0].name_path.as_deref(),
            Some("World/wmo/Goldshire/Inn.wmo")
        );
    }

    #[test]
    fn modf_empty_and_malformed_inputs() {
        assert!(
            parse_obj0_modf(&chunk("MVER", &18u32.to_le_bytes()))
                .unwrap()
                .is_empty()
        );
        assert!(parse_obj0_modf(&[]).unwrap().is_empty());

        let short = parse_obj0_modf(&chunk("MODF", &[0u8; 10]));
        assert!(
            matches!(short, Err(WowReadError::Format(ref text)) if text.contains("multiple of 64"))
        );

        let record = ModfSpec {
            flags: 0,
            ..ModfSpec::default()
        };
        let legacy = parse_obj0_modf(&chunk("MODF", &modf_record(&record)));
        assert!(
            matches!(legacy, Err(WowReadError::Format(ref text)) if text.contains("requires MWID and MWMO"))
        );

        let truncated = parse_obj0_modf(b"FDO");
        assert!(matches!(truncated, Err(WowReadError::Format(_))));
        let overrun = [
            chunk("MODF", &[0u8; 64]).as_slice(),
            b"FDOM\xFF\xFF\xFF\xFFab",
        ]
        .concat();
        assert!(matches!(
            parse_obj0_modf(&overrun),
            Err(WowReadError::Format(_))
        ));
    }

    #[test]
    fn modf_name_index_past_mwid_is_a_format_error() {
        let record = ModfSpec {
            name_id: 5,
            flags: 0,
            ..ModfSpec::default()
        };
        let mwid = 0u32.to_le_bytes();
        let result = parse_obj0_modf(&obj0(
            &modf_record(&record),
            &[],
            b"a.wmo\0",
            &mwid,
            &[],
            &[],
        ));
        assert!(matches!(result, Err(WowReadError::Format(_))));
    }

    #[test]
    fn mddf_filedataid_records_default_scale_to_one() {
        let first = MddfSpec {
            name_id: 7_549_691,
            unique_id: 1001,
            position: [100.0, 25.5, 200.0],
            rotation: [1.0, 90.0, 2.0],
            raw_scale: 0,
            flags: 0x0040,
        };
        let second = MddfSpec {
            name_id: 201_936,
            unique_id: 1002,
            position: [150.0, 30.0, 250.0],
            rotation: [0.0, 45.0, 0.0],
            raw_scale: 2048,
            flags: 0x0040 | 0x0001,
        };
        let mddf = [mddf_record(&first), mddf_record(&second)].concat();

        let entries = parse_obj0_mddf(&obj0(&[], &mddf, &[], &[], &[], &[])).unwrap();

        assert_eq!(entries.len(), 2);
        assert_eq!(
            entries[0],
            MddfEntry {
                file_data_id: Some(7_549_691),
                name_path: None,
                unique_id: 1001,
                position: [100.0, 25.5, 200.0],
                rotation_deg: [1.0, 90.0, 2.0],
                scale: 1.0,
                raw_scale: 0,
                flags: 0x0040,
            }
        );
        assert_eq!(entries[1].file_data_id, Some(201_936));
        assert!((entries[1].scale - 2.0).abs() < 1e-9);
        assert_eq!(entries[1].raw_scale, 2048);
    }

    #[test]
    fn mddf_legacy_names_resolve_and_scale_512_is_half() {
        let mmdx = b"World\\Kalimdor\\Orgrimmar\\Hut.m2\0World\\Elwynn\\Tree.m2\0";
        let second_offset = u32::try_from(b"World\\Kalimdor\\Orgrimmar\\Hut.m2\0".len()).unwrap();
        let mmid = [0u32.to_le_bytes(), second_offset.to_le_bytes()].concat();
        let record = MddfSpec {
            name_id: 1,
            unique_id: 55,
            position: [10.0, 20.0, 30.0],
            raw_scale: 512,
            flags: 0,
            ..MddfSpec::default()
        };

        let entries =
            parse_obj0_mddf(&obj0(&[], &mddf_record(&record), &[], &[], mmdx, &mmid)).unwrap();

        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].file_data_id, None);
        assert_eq!(
            entries[0].name_path.as_deref(),
            Some("World/Elwynn/Tree.m2")
        );
        assert!((entries[0].scale - 0.5).abs() < 1e-9);
        assert_eq!(entries[0].raw_scale, 512);
    }

    #[test]
    fn mddf_empty_and_malformed_inputs() {
        assert!(
            parse_obj0_mddf(&chunk("MVER", &18u32.to_le_bytes()))
                .unwrap()
                .is_empty()
        );

        let short = parse_obj0_mddf(&chunk("MDDF", &[0u8; 10]));
        assert!(
            matches!(short, Err(WowReadError::Format(ref text)) if text.contains("multiple of 36"))
        );

        let record = MddfSpec {
            flags: 0,
            ..MddfSpec::default()
        };
        let legacy = parse_obj0_mddf(&chunk("MDDF", &mddf_record(&record)));
        assert!(
            matches!(legacy, Err(WowReadError::Format(ref text)) if text.contains("MMID and MMDX"))
        );
    }

    #[test]
    fn parse_obj0_modf_never_panics_on_mutated_files() {
        let mwmo = b"a.wmo\0b.wmo\0";
        let mwid = [0u32.to_le_bytes(), 6u32.to_le_bytes()].concat();
        let legacy = ModfSpec {
            name_id: 1,
            flags: 0,
            ..ModfSpec::default()
        };
        let direct = ModfSpec {
            name_id: 9,
            ..ModfSpec::default()
        };
        let modf = [modf_record(&legacy), modf_record(&direct)].concat();
        let valid = obj0(&modf, &[], mwmo, &mwid, &[], &[]);
        assert_eq!(parse_obj0_modf(&valid).unwrap().len(), 2);

        assert_never_panics(
            "parse_obj0_modf",
            0x0B1E_C701,
            10_000,
            &valid,
            parse_obj0_modf,
        );
    }

    #[test]
    fn parse_obj0_mddf_never_panics_on_mutated_files() {
        let mmdx = b"a.m2\0b.m2\0";
        let mmid = [0u32.to_le_bytes(), 5u32.to_le_bytes()].concat();
        let legacy = MddfSpec {
            name_id: 1,
            flags: 0,
            ..MddfSpec::default()
        };
        let direct = MddfSpec {
            name_id: 9,
            ..MddfSpec::default()
        };
        let mddf = [mddf_record(&legacy), mddf_record(&direct)].concat();
        let valid = obj0(&[], &mddf, &[], &[], mmdx, &mmid);
        assert_eq!(parse_obj0_mddf(&valid).unwrap().len(), 2);

        assert_never_panics(
            "parse_obj0_mddf",
            0x0B1E_C702,
            10_000,
            &valid,
            parse_obj0_mddf,
        );
    }
}
