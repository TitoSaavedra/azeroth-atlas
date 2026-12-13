//! R6 and the fuzz property of the route index, through the public API.

use routedata::index::{
    AreaFileRef, FileRef, IndexError, RouteIndex, generation_input, hex16, hex64,
};
use serde_json::{Value, json};

/// A 64-hex value made of one repeated 8-character pattern.
fn hash(pattern: &str) -> String {
    pattern.repeat(8)
}

const SNAPSHOT_PATTERN: &str = "0c2f9a1b";
const AREA_A_PATTERN: &str = "1d3e0b2c";
const AREA_B_PATTERN: &str = "2e4f1c3d";

fn sample() -> RouteIndex {
    RouteIndex {
        generation: "0123456789abcdef".to_owned(),
        build: "0.0.0.00000".to_owned(),
        curated_version: 1,
        curated_revision: 2,
        snapshot: FileRef {
            file: "snapshot-0c2f9a1b0c2f9a1b.json".to_owned(),
            bytes: 1234,
            sha256: hash(SNAPSHOT_PATTERN),
        },
        areas: vec![
            AreaFileRef {
                map_id: 9001,
                file: "areas/9001-1d3e0b2c1d3e0b2c.warg".to_owned(),
                bytes: 1052,
                sha256: hash(AREA_A_PATTERN),
                cells: 256,
            },
            AreaFileRef {
                map_id: 9002,
                file: "areas/9002-2e4f1c3d2e4f1c3d.warg".to_owned(),
                bytes: 28,
                sha256: hash(AREA_B_PATTERN),
                cells: 0,
            },
        ],
    }
}

#[test]
fn hex16_and_hex64_format_a_digest() {
    let mut digest = [0_u8; 32];
    for (index, byte) in digest.iter_mut().enumerate() {
        *byte = [0x0c, 0x2f, 0x9a, 0x1b][index % 4];
    }
    assert_eq!(hex64(&digest), hash(SNAPSHOT_PATTERN));
    assert_eq!(hex16(&digest), "0c2f9a1b0c2f9a1b");
    assert_eq!(hex16(&[0xAB; 32]), "abababababababab");
}

#[test]
fn generation_input_golden_bytes_sort_areas_by_map_id() {
    let snapshot = hash(SNAPSHOT_PATTERN);
    let area_a = hash(AREA_A_PATTERN);
    let area_b = hash(AREA_B_PATTERN);
    let expected = [
        "wowmap-route-generation 1".to_owned(),
        format!("snapshot {snapshot}"),
        format!("area 9001 {area_a}"),
        format!("area 9002 {area_b}"),
        "curated 1 2".to_owned(),
    ]
    .join("\n")
        + "\n";
    let sorted =
        generation_input(&snapshot, &[(9001, &area_a), (9002, &area_b)], 1, 2).expect("valid");
    let reversed =
        generation_input(&snapshot, &[(9002, &area_b), (9001, &area_a)], 1, 2).expect("valid");
    assert_eq!(sorted, expected.as_bytes());
    assert_eq!(reversed, expected.as_bytes());
}

#[test]
fn generation_input_without_areas_has_three_lines() {
    let snapshot = hash(SNAPSHOT_PATTERN);
    let bytes = generation_input(&snapshot, &[], 3, 4).expect("valid");
    let expected = format!("wowmap-route-generation 1\nsnapshot {snapshot}\ncurated 3 4\n");
    assert_eq!(bytes, expected.as_bytes());
}

#[test]
fn generation_input_collects_bad_hashes_and_duplicate_maps() {
    let good = hash(AREA_A_PATTERN);
    let errors = generation_input(
        "short",
        &[(9001, &good), (9001, "UPPER"), (9002, &good.to_uppercase())],
        1,
        1,
    )
    .expect_err("invalid");
    assert_eq!(
        errors.errors,
        vec![
            IndexError::BadHash {
                pointer: "/snapshot/sha256".to_owned()
            },
            IndexError::BadHash {
                pointer: "/areas/1/sha256".to_owned()
            },
            IndexError::DuplicateMap {
                pointer: "/areas/1/mapId".to_owned()
            },
            IndexError::BadHash {
                pointer: "/areas/2/sha256".to_owned()
            },
        ]
    );
}

#[test]
fn canonical_bytes_are_golden_and_end_in_one_newline() {
    let area_a = hash(AREA_A_PATTERN);
    let area_b = hash(AREA_B_PATTERN);
    let snapshot = hash(SNAPSHOT_PATTERN);
    let expected = format!(
        "{{\"areas\":[{{\"bytes\":1052,\"cells\":256,\"file\":\"areas/9001-1d3e0b2c1d3e0b2c.warg\",\"mapId\":9001,\"sha256\":\"{area_a}\"}},{{\"bytes\":28,\"cells\":0,\"file\":\"areas/9002-2e4f1c3d2e4f1c3d.warg\",\"mapId\":9002,\"sha256\":\"{area_b}\"}}],\"build\":\"0.0.0.00000\",\"curatedRevision\":2,\"curatedVersion\":1,\"format\":\"wowmap-route-data\",\"generation\":\"0123456789abcdef\",\"snapshot\":{{\"bytes\":1234,\"file\":\"snapshot-0c2f9a1b0c2f9a1b.json\",\"sha256\":\"{snapshot}\"}},\"version\":1}}\n"
    );
    let bytes = sample().to_canonical_bytes();
    assert_eq!(bytes, expected.as_bytes());
    assert_eq!(bytes.split(|byte| *byte == b'\n').count(), 2);
}

#[test]
fn canonical_bytes_sort_areas_and_parse_back() {
    let mut shuffled = sample();
    shuffled.areas.reverse();
    assert_eq!(shuffled.to_canonical_bytes(), sample().to_canonical_bytes());
    let parsed = RouteIndex::parse(&sample().to_canonical_bytes()).expect("parses");
    assert_eq!(parsed, sample());
}

fn document() -> Value {
    serde_json::from_slice(&sample().to_canonical_bytes()).expect("JSON")
}

fn errors_after(edit: impl FnOnce(&mut Value)) -> Vec<IndexError> {
    let mut value = document();
    edit(&mut value);
    let bytes = serde_json::to_vec(&value).expect("serializes");
    RouteIndex::parse(&bytes)
        .expect_err("must be rejected")
        .errors
}

fn pointer(text: &str) -> String {
    text.to_owned()
}

#[test]
fn every_rule_violation_is_reported_in_one_list() {
    let errors = errors_after(|value| {
        value["generation"] = json!("0123456789ABCDEF");
        value["snapshot"]["file"] = json!("snapshot-ffffffffffffffff.json");
        value["areas"] = json!([
            { "mapId": 9002, "file": "areas/9002-2e4f1c3d2e4f1c3d.warg", "bytes": 1, "sha256": hash(AREA_B_PATTERN), "cells": 1 },
            { "mapId": 9001, "file": "areas/9001-0000000000000000.warg", "bytes": 1, "sha256": hash(AREA_A_PATTERN), "cells": 1 },
            { "mapId": 9001, "file": "areas/9001-1d3e0b2c1d3e0b2c.warg", "bytes": 1, "sha256": hash(AREA_A_PATTERN), "cells": 1 },
            { "mapId": 9003, "file": "areas/9003-x.warg", "bytes": 1, "sha256": "not-hex", "cells": 1 },
            { "mapId": 9004, "file": "areas/9004-1D3E0B2C1D3E0B2C.warg", "bytes": 1, "sha256": hash(AREA_A_PATTERN).to_uppercase(), "cells": 1 },
        ]);
    });
    assert_eq!(
        errors,
        vec![
            IndexError::BadGeneration {
                pointer: pointer("/generation")
            },
            IndexError::NameMismatch {
                pointer: pointer("/snapshot/file")
            },
            IndexError::NameMismatch {
                pointer: pointer("/areas/1/file")
            },
            IndexError::Unsorted {
                pointer: pointer("/areas/1/mapId")
            },
            IndexError::DuplicateMap {
                pointer: pointer("/areas/2/mapId")
            },
            IndexError::BadHash {
                pointer: pointer("/areas/3/sha256")
            },
            IndexError::BadHash {
                pointer: pointer("/areas/4/sha256")
            },
        ]
    );
}

#[test]
fn a_path_that_escapes_the_folder_is_a_name_mismatch() {
    let errors = errors_after(|value| {
        value["snapshot"]["file"] = json!("../snapshot-0c2f9a1b0c2f9a1b.json");
        value["areas"][0]["file"] = json!("areas/../9001-1d3e0b2c1d3e0b2c.warg");
    });
    assert_eq!(
        errors,
        vec![
            IndexError::NameMismatch {
                pointer: pointer("/snapshot/file")
            },
            IndexError::NameMismatch {
                pointer: pointer("/areas/0/file")
            },
        ]
    );
}

#[test]
fn a_wrong_format_is_reported() {
    let errors = errors_after(|value| {
        value["format"] = json!("wowmap-route-snapshot");
    });
    assert_eq!(errors, vec![IndexError::UnknownFormat]);
}

#[test]
fn an_unsupported_version_is_reported() {
    let errors = errors_after(|value| {
        value["version"] = json!(2);
    });
    assert_eq!(errors, vec![IndexError::UnsupportedVersion { found: 2 }]);
}

#[test]
fn unknown_fields_are_reported_at_every_level() {
    let errors = errors_after(|value| {
        value["extra"] = json!(0);
        value["snapshot"]["extra"] = json!(0);
        value["areas"][0]["extra"] = json!(0);
    });
    assert_eq!(
        errors,
        vec![
            IndexError::UnknownField {
                pointer: pointer("/extra")
            },
            IndexError::UnknownField {
                pointer: pointer("/snapshot/extra")
            },
            IndexError::UnknownField {
                pointer: pointer("/areas/0/extra")
            },
        ]
    );
}

#[test]
fn a_missing_field_is_reported_with_its_pointer() {
    let errors = errors_after(|value| {
        value.as_object_mut().expect("object").remove("build");
    });
    assert_eq!(
        errors,
        vec![IndexError::Missing {
            pointer: pointer("/build")
        }]
    );
}

#[test]
fn mistyped_and_out_of_range_fields_are_reported_with_their_pointers() {
    let errors = errors_after(|value| {
        value["curatedVersion"] = json!("1");
        value["snapshot"]["bytes"] = json!(-1);
    });
    assert_eq!(
        errors,
        vec![
            IndexError::WrongType {
                pointer: pointer("/curatedVersion")
            },
            IndexError::WrongType {
                pointer: pointer("/snapshot/bytes")
            },
        ]
    );
}

#[test]
fn every_pointer_carrying_error_names_its_pointer_in_its_message() {
    let at = || pointer("/areas/1/mapId");
    let with_pointer = [
        IndexError::Missing { pointer: at() },
        IndexError::WrongType { pointer: at() },
        IndexError::UnknownField { pointer: at() },
        IndexError::BadGeneration { pointer: at() },
        IndexError::BadHash { pointer: at() },
        IndexError::NameMismatch { pointer: at() },
        IndexError::Unsorted { pointer: at() },
        IndexError::DuplicateMap { pointer: at() },
    ];
    for error in with_pointer {
        assert!(error.to_string().contains("/areas/1/mapId"), "{error:?}");
    }
    assert!(!IndexError::NotJson.to_string().is_empty());
    assert!(!IndexError::UnknownFormat.to_string().is_empty());
    assert!(
        IndexError::UnsupportedVersion { found: 7 }
            .to_string()
            .contains('7')
    );
}

#[test]
fn bytes_that_are_not_an_index_are_rejected() {
    let not_json = RouteIndex::parse(b"nope").expect_err("not JSON");
    assert_eq!(not_json.errors, vec![IndexError::NotJson]);
    let not_object = RouteIndex::parse(b"[]").expect_err("not an object");
    assert_eq!(
        not_object.errors,
        vec![IndexError::WrongType {
            pointer: String::new()
        }]
    );
    assert_eq!(not_json.to_string(), "1 route index problem(s)");
    assert!(
        IndexError::Unsorted {
            pointer: pointer("/areas/1/mapId")
        }
        .to_string()
        .contains("/areas/1/mapId")
    );
}

/// A seeded generator (xorshift64*), so a failure replays.
struct Seeded(u64);

impl Seeded {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    fn below(&mut self, limit: usize) -> usize {
        usize::try_from(self.next() % u64::try_from(limit).expect("small")).expect("small")
    }
}

#[test]
fn parse_never_panics_on_mutated_bytes() {
    let original = sample().to_canonical_bytes();
    let mut random = Seeded(0x0FED_CBA9_8765_4321);
    let alphabet = b"{}[]\",:0123456789-.eE tfnul\\/\x00\xffAF";
    for _ in 0..2000 {
        let mut bytes = original.clone();
        for _ in 0..=random.below(5) {
            let at = random.below(bytes.len());
            match random.below(3) {
                0 => bytes[at] = alphabet[random.below(alphabet.len())],
                1 => {
                    bytes.remove(at);
                }
                _ => bytes.insert(at, alphabet[random.below(alphabet.len())]),
            }
        }
        if random.below(8) == 0 {
            bytes.truncate(random.below(bytes.len() + 1));
        }
        let _ = RouteIndex::parse(&bytes);
    }
}
