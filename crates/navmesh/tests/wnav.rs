//! `WNAV` encoding and header reading through the public API.

use navmesh::{
    AdtBake, AdtKey, AdtStats, BakedLink, NavError, NavSettings, SubtileBlob, SubtileKey,
    SubtileStats, WNAV_VERSION, encode_wnav, read_wnav_header,
};

const INPUT_HASH: [u8; 16] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];

/// A synthetic Detour tile: the 100-byte header of `polys` polygons at tile `(x, y)` and zeroed polygon records.
fn tile(x: i32, y: i32, polys: u32) -> Vec<u8> {
    let mut out = Vec::new();
    let count = i32::try_from(polys).unwrap();
    for value in [0x444e_4156, 7, x, y, 0, 0, count] {
        out.extend_from_slice(&i32::to_le_bytes(value));
    }
    // vertices, links, detail meshes, detail vertices, detail triangles, tree nodes, off-mesh connections.
    for _ in 0..7 {
        out.extend_from_slice(&0i32.to_le_bytes());
    }
    // off-mesh base
    out.extend_from_slice(&count.to_le_bytes());
    out.resize(100, 0);
    out.resize(100 + 32 * usize::try_from(polys).unwrap(), 0);
    out
}

fn settings(k: u8, indoor_bits: bool) -> NavSettings {
    NavSettings {
        indoor_bits,
        ..NavSettings::product(k).unwrap()
    }
}

fn blob(adt: AdtKey, k: u8, sc: u8, sr: u8, polys: u32, indoor: bool) -> SubtileBlob {
    let (tx, tz) = SubtileKey { adt, sc, sr }.detour_tile(k).unwrap();
    let indoor = indoor.then(|| vec![0b0000_0101; usize::try_from(polys.div_ceil(8)).unwrap()]);
    SubtileBlob {
        sc,
        sr,
        z_min: -2.5,
        z_max: 40.0,
        polys,
        dnav: tile(tx, tz, polys),
        indoor,
        stats: SubtileStats::default(),
    }
}

fn bake(k: u8, cells: &[(u8, u8, u32)], indoor: bool) -> AdtBake {
    let adt = AdtKey::new(12, 63).unwrap();
    AdtBake {
        map_id: 1,
        adt,
        k,
        subtiles: cells
            .iter()
            .map(|&(sc, sr, polys)| blob(adt, k, sc, sr, polys, indoor))
            .collect(),
        links: vec![
            BakedLink {
                link_id: 5,
                sc: 0,
                sr: 0,
            },
            BakedLink {
                link_id: 6,
                sc: 1,
                sr: 0,
            },
        ],
        stats: AdtStats {
            polys: cells.iter().map(|c| c.2).sum(),
            ..AdtStats::default()
        },
    }
}

fn file() -> Vec<u8> {
    let b = bake(8, &[(3, 2, 4), (1, 0, 2)], false);
    encode_wnav(&b, &settings(8, false), INPUT_HASH).unwrap()
}

#[test]
fn the_header_carries_every_field_of_the_bake() {
    let bytes = file();
    let header = read_wnav_header(&bytes).unwrap();
    assert_eq!(header.map_id, 1);
    assert_eq!(header.adt, AdtKey { ax: 12, ay: 63 });
    assert_eq!(header.k, 8);
    assert_eq!(header.settings_hash, settings(8, false).settings_hash());
    assert_eq!(header.input_hash, INPUT_HASH);
    assert_eq!((header.subtiles, header.links, header.polys), (2, 2, 6));
    assert!(!header.has_indoor);
}

#[test]
fn the_file_matches_the_published_layout() {
    let bytes = file();
    assert_eq!(&bytes[..4], b"WNAV");
    assert_eq!(u16::from_le_bytes([bytes[4], bytes[5]]), WNAV_VERSION);
    assert_eq!(u16::from_le_bytes([bytes[6], bytes[7]]), 64);
    assert_eq!(&bytes[8..12], &1u32.to_le_bytes());
    assert_eq!(&bytes[12..16], &[12, 63, 8, 1]);
    assert_eq!(&bytes[40..44], &0x0002_0006u32.to_le_bytes());
    assert_eq!(&bytes[44..48], &[2, 0, 2, 0]);
    // No indoor section: offset, then length 0, then the reserved word.
    assert_eq!(&bytes[48..52], &[0; 4]);
    assert_eq!(&bytes[56..64], &[0; 8]);
    // First record is sub-tile (sc 1, sr 0): the records are sorted by (sr, sc).
    assert_eq!(&bytes[64..68], &[1, 0, 0, 0]);
    let first_offset = u32::from_le_bytes(bytes[76..80].try_into().unwrap());
    assert_eq!(first_offset, 64 + 2 * 24);
    // 100-byte header plus two polygons, 4-byte aligned.
    assert_eq!(u32::from_le_bytes(bytes[80..84].try_into().unwrap()), 164);
    assert_eq!(bytes.len(), 64 + 2 * 24 + 164 + (100 + 4 * 32));
}

#[test]
fn the_indoor_section_sets_flag_bit_one_and_ends_the_file() {
    let b = bake(4, &[(0, 0, 9), (2, 1, 3)], true);
    let bytes = encode_wnav(&b, &settings(4, true), INPUT_HASH).unwrap();
    let header = read_wnav_header(&bytes).unwrap();
    assert!(header.has_indoor);
    assert_eq!(bytes[15], 3);
    let offset = usize::try_from(u32::from_le_bytes(bytes[48..52].try_into().unwrap())).unwrap();
    let length = usize::try_from(u32::from_le_bytes(bytes[56..60].try_into().unwrap())).unwrap();
    // 9 polygons need 2 bytes and 3 polygons 1 byte, each chunk padded to 4.
    assert_eq!(length, 8);
    assert_eq!(offset + length, bytes.len());
    assert_eq!(&bytes[offset..offset + 4], &[5, 5, 0, 0]);
    assert_eq!(&bytes[offset + 4..offset + 8], &[5, 0, 0, 0]);
}

#[test]
fn encoding_is_deterministic_and_ignores_the_order_of_sub_tiles() {
    let a = bake(8, &[(3, 2, 4), (1, 0, 2)], false);
    let b = bake(8, &[(1, 0, 2), (3, 2, 4)], false);
    let first = encode_wnav(&a, &settings(8, false), INPUT_HASH).unwrap();
    assert_eq!(
        first,
        encode_wnav(&a, &settings(8, false), INPUT_HASH).unwrap()
    );
    assert_eq!(
        first,
        encode_wnav(&b, &settings(8, false), INPUT_HASH).unwrap()
    );
}

#[test]
fn a_changed_input_hash_changes_only_the_header() {
    let b = bake(8, &[(3, 2, 4)], false);
    let one = encode_wnav(&b, &settings(8, false), [0; 16]).unwrap();
    let two = encode_wnav(&b, &settings(8, false), [9; 16]).unwrap();
    assert_ne!(one[24..40], two[24..40]);
    assert_eq!(one[..24], two[..24]);
    assert_eq!(one[40..], two[40..]);
}

/// A bake whose only sub-tile column is not below `k`.
fn outside_grid() -> AdtBake {
    let mut b = bake(8, &[(7, 0, 1)], false);
    b.subtiles[0].sc = 8;
    b
}

#[test]
fn encoding_rejects_an_inconsistent_bake() {
    let good = bake(8, &[(3, 2, 4), (1, 0, 2)], false);
    let s = settings(8, false);
    let cases: Vec<(&str, AdtBake, NavSettings)> = vec![
        (
            "k must be 4 or 8",
            AdtBake {
                k: 5,
                ..good.clone()
            },
            s,
        ),
        (
            "settings and bake differ in k",
            good.clone(),
            settings(4, false),
        ),
        (
            "stats polys differ from the sub-tile polygons",
            AdtBake {
                stats: AdtStats {
                    polys: 1,
                    ..good.stats
                },
                ..good.clone()
            },
            s,
        ),
        (
            "indoor bits given but not enabled in the settings",
            bake(8, &[(3, 2, 4)], true),
            s,
        ),
        ("indoor bits missing", good.clone(), settings(8, true)),
        ("empty sub-tile", bake(8, &[(3, 2, 0)], false), s),
        ("sub-tile index not below k", outside_grid(), s),
        (
            "records duplicated",
            AdtBake {
                subtiles: vec![good.subtiles[0].clone(), good.subtiles[0].clone()],
                stats: AdtStats {
                    polys: 8,
                    ..good.stats
                },
                ..good.clone()
            },
            s,
        ),
    ];
    for (rule, case, case_settings) in cases {
        let result = encode_wnav(&case, &case_settings, INPUT_HASH);
        assert!(
            matches!(&result, Err(NavError::InvalidArgument(found)) if *found == rule),
            "{rule}: {result:?}"
        );
    }
    assert!(encode_wnav(&good, &s, INPUT_HASH).is_ok());
}

#[test]
fn encoding_rejects_a_blob_shorter_than_a_tile_header() {
    let mut b = bake(8, &[(3, 2, 4)], false);
    b.subtiles[0].dnav.truncate(10);
    let result = encode_wnav(&b, &settings(8, false), INPUT_HASH);
    assert!(matches!(
        result,
        Err(NavError::InvalidArgument("dnav blob truncated"))
    ));
}

#[test]
fn encoding_rejects_too_many_links() {
    let mut b = bake(8, &[(3, 2, 4)], false);
    let link = b.links[0];
    b.links = vec![link; usize::from(u16::MAX) + 1];
    let result = encode_wnav(&b, &settings(8, false), INPUT_HASH);
    assert!(matches!(
        result,
        Err(NavError::InvalidArgument("too many links"))
    ));
}

#[test]
fn encoding_rejects_a_blob_for_another_tile() {
    let mut b = bake(8, &[(3, 2, 4)], false);
    b.subtiles[0].sc = 4;
    let result = encode_wnav(&b, &settings(8, false), INPUT_HASH);
    assert!(matches!(
        result,
        Err(NavError::InvalidArgument("dnav tile coordinates"))
    ));
}

#[test]
fn encoding_rejects_a_blob_with_a_wrong_polygon_count() {
    let mut b = bake(8, &[(3, 2, 4)], false);
    b.subtiles[0].polys = 5;
    b.stats.polys = 5;
    let result = encode_wnav(&b, &settings(8, false), INPUT_HASH);
    assert!(matches!(
        result,
        Err(NavError::InvalidArgument("dnav polygon count"))
    ));
}

#[test]
fn the_header_reader_rejects_each_header_rule() {
    let bytes = file();
    let mutate = |at: usize, value: &[u8]| {
        let mut copy = bytes.clone();
        copy[at..at + value.len()].copy_from_slice(value);
        read_wnav_header(&copy)
    };
    assert!(matches!(mutate(0, b"X"), Err(NavError::BadMagic)));
    assert!(matches!(
        mutate(4, &[2, 0]),
        Err(NavError::UnsupportedVersion(2))
    ));
    assert!(matches!(
        mutate(6, &[65, 0]),
        Err(NavError::BadLayout("header size"))
    ));
    assert!(matches!(
        mutate(14, &[6]),
        Err(NavError::BadLayout("k not 4 or 8"))
    ));
    assert!(matches!(
        mutate(15, &[0x05]),
        Err(NavError::BadLayout("unknown flag bits"))
    ));
    assert!(matches!(
        mutate(15, &[0]),
        Err(NavError::BadLayout("polyref64 flag clear"))
    ));
    assert!(matches!(
        mutate(40, &[7]),
        Err(NavError::BadLayout("library tag"))
    ));
    assert!(matches!(
        mutate(60, &[1]),
        Err(NavError::BadLayout("reserved field not 0"))
    ));
    assert!(matches!(
        mutate(13, &[64]),
        Err(NavError::BadLayout("ADT index above 63"))
    ));
}

#[test]
fn the_header_reader_rejects_short_input() {
    let bytes = file();
    assert!(matches!(read_wnav_header(&[]), Err(NavError::BadMagic)));
    assert!(matches!(
        read_wnav_header(&bytes[..63]),
        Err(NavError::Truncated)
    ));
    assert!(matches!(
        read_wnav_header(&bytes[..5]),
        Err(NavError::Truncated)
    ));
    assert!(read_wnav_header(&bytes[..64]).is_ok());
}

#[test]
fn the_header_reader_survives_every_prefix_and_byte_change() {
    let bytes = file();
    for len in 0..bytes.len() {
        let _ = read_wnav_header(&bytes[..len]);
    }
    for at in 0..64 {
        for value in [0u8, 1, 0x7f, 0xff] {
            let mut copy = bytes.clone();
            copy[at] = value;
            let _ = read_wnav_header(&copy);
        }
    }
}
