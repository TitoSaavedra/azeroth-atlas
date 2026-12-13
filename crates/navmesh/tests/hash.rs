//! Hash behavior through the public API.

use navmesh::{
    BAKE_CODE_VERSION, InputHashParts, LinkRecord, fnv1a64, hex, hex16, input_hash, sha256,
};

#[test]
fn sha256_matches_the_published_vectors() {
    assert_eq!(
        hex(&sha256(b"abc")),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        hex(&sha256(b"")),
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
}

#[test]
fn fnv1a64_matches_the_published_vectors() {
    assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
    assert_eq!(fnv1a64(b"a"), 0xaf63_dc4c_8601_ec8c);
    assert_eq!(fnv1a64(b"foobar"), 0x8594_4171_f739_67e8);
}

#[test]
fn hex_handles_empty_and_every_nibble() {
    assert_eq!(hex(&[]), "");
    assert_eq!(hex(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
    assert_eq!(
        hex(&[0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef]),
        "0123456789abcdef"
    );
    assert_eq!(
        hex(&[0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32, 0x10]),
        "fedcba9876543210"
    );
}

#[test]
fn hex16_is_sixteen_characters_of_the_digest_start() {
    let digest = sha256(b"abc");
    let text = hex16(&digest);
    assert_eq!(text.len(), 16);
    assert_eq!(text, "ba7816bf8f01cfea");
}

fn base<'a>(files: &'a [(u32, [u8; 16])], links: &'a [LinkRecord]) -> InputHashParts<'a> {
    InputHashParts {
        wnav_version: 1,
        wwlk_version: 1,
        settings_hash: 7,
        bake_code_version: BAKE_CODE_VERSION,
        collision_rules_version: 3,
        input_files: files,
        links,
    }
}

fn link(id: u32, hash: &str) -> LinkRecord {
    LinkRecord {
        link_id: id,
        geometry_hash: hash.to_owned(),
    }
}

#[test]
fn input_hash_changes_with_each_part() {
    let files = [(1u32, [1u8; 16]), (2, [2; 16])];
    let links = [link(1, "0123456789abcdef")];
    let reference = input_hash(&base(&files, &links));
    let other_files = [(1u32, [1u8; 16]), (2, [9; 16])];
    let other_links = [link(1, "0123456789abcdee")];
    let mut variants = Vec::new();
    variants.push(InputHashParts {
        wnav_version: 2,
        ..base(&files, &links)
    });
    variants.push(InputHashParts {
        wwlk_version: 2,
        ..base(&files, &links)
    });
    variants.push(InputHashParts {
        settings_hash: 8,
        ..base(&files, &links)
    });
    variants.push(InputHashParts {
        bake_code_version: 2,
        ..base(&files, &links)
    });
    variants.push(InputHashParts {
        collision_rules_version: 4,
        ..base(&files, &links)
    });
    variants.push(base(&other_files, &links));
    variants.push(base(&files[..1], &links));
    variants.push(base(&files, &other_links));
    variants.push(base(&files, &[]));
    for v in &variants {
        assert_ne!(input_hash(v), reference);
    }
}

#[test]
fn input_hash_ignores_input_order() {
    let files = [(1u32, [1u8; 16]), (2, [2; 16]), (3, [3; 16])];
    let shuffled = [files[2], files[0], files[1]];
    let links = [link(1, "aaaaaaaaaaaaaaaa"), link(2, "bbbbbbbbbbbbbbbb")];
    let swapped = [links[1].clone(), links[0].clone()];
    assert_eq!(
        input_hash(&base(&files, &links)),
        input_hash(&base(&shuffled, &swapped))
    );
}

#[test]
fn input_hash_never_fails_on_odd_geometry_hashes() {
    let files: [(u32, [u8; 16]); 0] = [];
    let short = [link(1, "ab")];
    let long = [link(1, "0123456789abcdefXXXX")];
    let empty = [link(1, "")];
    let a = input_hash(&base(&files, &short));
    let b = input_hash(&base(&files, &long));
    let c = input_hash(&base(&files, &empty));
    assert_ne!(a, c);
    assert_ne!(b, c);
}

#[test]
fn input_hash_is_stable() {
    let files: [(u32, [u8; 16]); 0] = [];
    let links: [LinkRecord; 0] = [];
    assert_eq!(
        input_hash(&base(&files, &links)),
        input_hash(&base(&files, &links))
    );
}

#[test]
fn input_hash_matches_the_golden_layout() {
    let files = [(9u32, [0x22u8; 16]), (5, [0x11; 16])];
    let links = [link(7, "0123456789abcdef"), link(3, "ab")];
    let parts = InputHashParts {
        wnav_version: 0x0102,
        wwlk_version: 0x0304,
        settings_hash: 0x1112_1314_1516_1718,
        bake_code_version: 0x2122_2324,
        collision_rules_version: 0x3132_3334,
        input_files: &files,
        links: &links,
    };
    let mut expected: Vec<u8> = Vec::new();
    expected.extend_from_slice(&0x0102u16.to_le_bytes());
    expected.extend_from_slice(&0x0304u16.to_le_bytes());
    expected.extend_from_slice(&0x1112_1314_1516_1718u64.to_le_bytes());
    expected.extend_from_slice(&0x2122_2324u32.to_le_bytes());
    expected.extend_from_slice(&0x3132_3334u32.to_le_bytes());
    // Files sorted by id.
    expected.extend_from_slice(&2u32.to_le_bytes());
    expected.extend_from_slice(&5u32.to_le_bytes());
    expected.extend_from_slice(&[0x11; 16]);
    expected.extend_from_slice(&9u32.to_le_bytes());
    expected.extend_from_slice(&[0x22; 16]);
    // Links sorted by id, geometry hash zero-padded to 16 bytes.
    expected.extend_from_slice(&2u32.to_le_bytes());
    expected.extend_from_slice(&3u32.to_le_bytes());
    expected.extend_from_slice(b"ab");
    expected.extend_from_slice(&[0u8; 14]);
    expected.extend_from_slice(&7u32.to_le_bytes());
    expected.extend_from_slice(b"0123456789abcdef");

    let digest = sha256(&expected);
    assert_eq!(input_hash(&parts), digest[..16]);
}
