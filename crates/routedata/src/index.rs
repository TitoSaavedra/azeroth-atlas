//! The route index: the one small JSON file that names the files of a route-data generation.
//!
//! [`RouteIndex::parse`] checks the rules of `docs/route-data.md` and collects every problem. The generation id is
//! the first 16 hex characters of the SHA-256 of [`generation_input`]; the crate hashes nothing, so the caller
//! computes the digest and checks the id.

use std::collections::BTreeSet;
use std::fmt::Write;

use serde_json::{Map, Value, json};

/// Value of the `format` field.
pub const FORMAT_NAME: &str = "wowmap-route-data";

/// Version written and accepted.
pub const VERSION: u64 = 1;

/// A file of the generation: name inside `route/v1/`, size and full digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRef {
    /// File name relative to `route/v1/`.
    pub file: String,
    /// Size in bytes.
    pub bytes: u64,
    /// 64 lowercase hex characters of the SHA-256 of the file.
    pub sha256: String,
}

/// An area grid file of the generation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AreaFileRef {
    /// Map of the grid.
    pub map_id: u32,
    /// File name relative to `route/v1/`.
    pub file: String,
    /// Size in bytes.
    pub bytes: u64,
    /// 64 lowercase hex characters of the SHA-256 of the file.
    pub sha256: String,
    /// Number of cells of the grid.
    pub cells: u32,
}

/// The route index.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteIndex {
    /// 16 lowercase hex characters naming the generation.
    pub generation: String,
    /// Client build of the data.
    pub build: String,
    /// Version of the curated file.
    pub curated_version: u32,
    /// Revision of the curated file.
    pub curated_revision: u32,
    /// The snapshot file.
    pub snapshot: FileRef,
    /// The area grid files, sorted by map id.
    pub areas: Vec<AreaFileRef>,
}

/// One problem of an index or of a generation input.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IndexError {
    /// The bytes are not valid JSON.
    #[error("the index is not valid JSON")]
    NotJson,
    /// `format` is not `wowmap-route-data`.
    #[error("the index format is not wowmap-route-data")]
    UnknownFormat,
    /// `version` is an integer other than 1.
    #[error("unsupported index version {found}")]
    UnsupportedVersion {
        /// The version found.
        found: u64,
    },
    /// A required field is absent.
    #[error("missing field at {pointer}")]
    Missing {
        /// JSON Pointer of the missing field.
        pointer: String,
    },
    /// A value has the wrong JSON type or is out of range.
    #[error("wrong type at {pointer}")]
    WrongType {
        /// JSON Pointer of the value.
        pointer: String,
    },
    /// A key the format does not define.
    #[error("unknown field at {pointer}")]
    UnknownField {
        /// JSON Pointer of the key.
        pointer: String,
    },
    /// `generation` is not 16 lowercase hex characters.
    #[error("bad generation at {pointer}")]
    BadGeneration {
        /// JSON Pointer of the value.
        pointer: String,
    },
    /// A digest is not 64 lowercase hex characters.
    #[error("bad sha256 at {pointer}")]
    BadHash {
        /// JSON Pointer of the value.
        pointer: String,
    },
    /// A file name is not the one its digest gives.
    #[error("file name does not match its sha256 at {pointer}")]
    NameMismatch {
        /// JSON Pointer of the file name.
        pointer: String,
    },
    /// The area list is not ascending by map id.
    #[error("areas are not sorted by map id at {pointer}")]
    Unsorted {
        /// JSON Pointer of the map id that breaks the order.
        pointer: String,
    },
    /// A map id repeats.
    #[error("map id repeats at {pointer}")]
    DuplicateMap {
        /// JSON Pointer of the repeated map id.
        pointer: String,
    },
}

/// Every problem of an index, in the order the parser visits it.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{} route index problem(s)", .errors.len())]
pub struct IndexErrors {
    /// The problems, never empty.
    pub errors: Vec<IndexError>,
}

/// Returns the first 16 lowercase hex characters of a digest.
#[must_use]
pub fn hex16(digest: &[u8; 32]) -> String {
    hex64(digest)[..16].to_owned()
}

/// Returns the 64 lowercase hex characters of a digest.
#[must_use]
pub fn hex64(digest: &[u8; 32]) -> String {
    let mut text = String::with_capacity(64);
    for byte in digest {
        let _ = write!(text, "{byte:02x}");
    }
    text
}

/// Returns whether a string is exactly `length` lowercase hex characters.
fn is_lower_hex(text: &str, length: usize) -> bool {
    let has_length = text.len() == length;
    has_length
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Returns the bytes the generation id is hashed from: the ASCII lines `wowmap-route-generation 1`,
/// `snapshot <sha256>`, one `area <mapId> <sha256>` per grid sorted by map id, and `curated <version> <revision>`,
/// each ending in `\n`.
///
/// # Errors
/// [`IndexErrors`] with [`IndexError::BadHash`] (pointer `/snapshot/sha256` or `/areas/<i>/sha256`, `i` the position
/// in `areas`) for a digest that is not 64 lowercase hex characters and [`IndexError::DuplicateMap`] (pointer
/// `/areas/<i>/mapId`) for a repeated map id, all collected.
pub fn generation_input(
    snapshot_sha256: &str,
    areas: &[(u32, &str)],
    curated_version: u32,
    curated_revision: u32,
) -> Result<Vec<u8>, IndexErrors> {
    let mut errors = Vec::new();
    if !is_lower_hex(snapshot_sha256, 64) {
        errors.push(IndexError::BadHash {
            pointer: "/snapshot/sha256".to_owned(),
        });
    }
    let mut seen = BTreeSet::new();
    for (index, (map_id, sha256)) in areas.iter().enumerate() {
        if !is_lower_hex(sha256, 64) {
            errors.push(IndexError::BadHash {
                pointer: format!("/areas/{index}/sha256"),
            });
        }
        if !seen.insert(*map_id) {
            errors.push(IndexError::DuplicateMap {
                pointer: format!("/areas/{index}/mapId"),
            });
        }
    }
    if !errors.is_empty() {
        return Err(IndexErrors { errors });
    }
    let mut sorted = areas.to_vec();
    sorted.sort_by_key(|(map_id, _)| *map_id);
    let mut text = String::from("wowmap-route-generation 1\n");
    let _ = writeln!(text, "snapshot {snapshot_sha256}");
    for (map_id, sha256) in sorted {
        let _ = writeln!(text, "area {map_id} {sha256}");
    }
    let _ = writeln!(text, "curated {curated_version} {curated_revision}");
    Ok(text.into_bytes())
}

impl RouteIndex {
    /// Returns the canonical bytes: keys in ascending byte order, no whitespace, areas sorted by map id and one
    /// trailing `\n`.
    #[must_use]
    pub fn to_canonical_bytes(&self) -> Vec<u8> {
        let mut areas: Vec<&AreaFileRef> = self.areas.iter().collect();
        areas.sort_by_key(|area| area.map_id);
        let areas: Vec<Value> = areas
            .into_iter()
            .map(|area| {
                json!({
                    "mapId": area.map_id, "file": area.file, "bytes": area.bytes,
                    "sha256": area.sha256, "cells": area.cells,
                })
            })
            .collect();
        let document = json!({
            "version": VERSION,
            "format": FORMAT_NAME,
            "generation": self.generation,
            "build": self.build,
            "curatedVersion": self.curated_version,
            "curatedRevision": self.curated_revision,
            "snapshot": {
                "file": self.snapshot.file,
                "bytes": self.snapshot.bytes,
                "sha256": self.snapshot.sha256,
            },
            "areas": areas,
        });
        let mut bytes = serde_json::to_vec(&document).unwrap_or_default();
        bytes.push(b'\n');
        bytes
    }

    /// Reads an index: `version` 1 and `format` exact, `generation` 16 lowercase hex, `sha256` 64 lowercase hex,
    /// each `file` equal to the name its digest gives (`snapshot-{h}.json`, `areas/{mapId}-{h}.warg`, `h` the first
    /// 16 hex characters), `areas` ascending and unique by map id. The generation is not recomputed: that needs a
    /// hash.
    ///
    /// # Errors
    /// [`IndexErrors`] with every problem, never empty.
    pub fn parse(bytes: &[u8]) -> Result<RouteIndex, IndexErrors> {
        let Ok(root) = serde_json::from_slice::<Value>(bytes) else {
            return Err(IndexErrors {
                errors: vec![IndexError::NotJson],
            });
        };
        let mut reader = Reader { errors: Vec::new() };
        let parsed = reader.index(&root);
        match parsed {
            Some(index) if reader.errors.is_empty() => Ok(index),
            _ => {
                let mut errors = reader.errors;
                if errors.is_empty() {
                    errors.push(IndexError::WrongType {
                        pointer: String::new(),
                    });
                }
                Err(IndexErrors { errors })
            }
        }
    }
}

type Fields = Map<String, Value>;

/// Walks a parsed index and collects the problems.
struct Reader {
    errors: Vec<IndexError>,
}

impl Reader {
    fn object<'a>(
        &mut self,
        value: &'a Value,
        pointer: &str,
        allowed: &[&str],
    ) -> Option<&'a Fields> {
        let Some(map) = value.as_object() else {
            self.errors.push(IndexError::WrongType {
                pointer: pointer.to_owned(),
            });
            return None;
        };
        for key in map.keys() {
            if !allowed.contains(&key.as_str()) {
                self.errors.push(IndexError::UnknownField {
                    pointer: format!("{pointer}/{key}"),
                });
            }
        }
        Some(map)
    }

    fn field<'a>(&mut self, map: &'a Fields, pointer: &str, key: &str) -> Option<&'a Value> {
        let found = map.get(key);
        if found.is_none() {
            self.errors.push(IndexError::Missing {
                pointer: format!("{pointer}/{key}"),
            });
        }
        found
    }

    fn wrong_type(&mut self, pointer: &str) {
        self.errors.push(IndexError::WrongType {
            pointer: pointer.to_owned(),
        });
    }

    fn string(&mut self, map: &Fields, pointer: &str, key: &str) -> Option<String> {
        let value = self.field(map, pointer, key)?;
        let found = value.as_str().map(str::to_owned);
        if found.is_none() {
            self.wrong_type(&format!("{pointer}/{key}"));
        }
        found
    }

    fn uint(&mut self, map: &Fields, pointer: &str, key: &str, max: u64) -> Option<u64> {
        let value = self.field(map, pointer, key)?;
        let found = value.as_u64().filter(|number| *number <= max);
        if found.is_none() {
            self.wrong_type(&format!("{pointer}/{key}"));
        }
        found
    }

    fn hash(&mut self, map: &Fields, pointer: &str) -> Option<String> {
        let sha256 = self.string(map, pointer, "sha256")?;
        if is_lower_hex(&sha256, 64) {
            return Some(sha256);
        }
        self.errors.push(IndexError::BadHash {
            pointer: format!("{pointer}/sha256"),
        });
        None
    }

    /// Checks that `file` equals `expected` when the digest was valid.
    fn file_name(&mut self, file: Option<&String>, expected: Option<String>, pointer: &str) {
        if let (Some(found), Some(wanted)) = (file, expected) {
            if *found != wanted {
                self.errors.push(IndexError::NameMismatch {
                    pointer: format!("{pointer}/file"),
                });
            }
        }
    }

    fn snapshot_ref(&mut self, root: &Fields) -> Option<FileRef> {
        let value = self.field(root, "", "snapshot")?;
        let inner = self.object(value, "/snapshot", &["file", "bytes", "sha256"])?;
        let file = self.string(inner, "/snapshot", "file");
        let bytes = self.uint(inner, "/snapshot", "bytes", u64::MAX);
        let sha256 = self.hash(inner, "/snapshot");
        let expected = sha256
            .as_ref()
            .map(|hash| format!("snapshot-{}.json", &hash[..16]));
        self.file_name(file.as_ref(), expected, "/snapshot");
        Some(FileRef {
            file: file?,
            bytes: bytes?,
            sha256: sha256?,
        })
    }

    fn area_ref(&mut self, value: &Value, at: &str) -> Option<AreaFileRef> {
        let keys = ["mapId", "file", "bytes", "sha256", "cells"];
        let inner = self.object(value, at, &keys)?;
        let map_id = self.uint(inner, at, "mapId", u64::from(u32::MAX));
        let file = self.string(inner, at, "file");
        let bytes = self.uint(inner, at, "bytes", u64::MAX);
        let sha256 = self.hash(inner, at);
        let cells = self.uint(inner, at, "cells", u64::from(u32::MAX));
        let expected = match (map_id, sha256.as_ref()) {
            (Some(map), Some(hash)) => Some(format!("areas/{map}-{}.warg", &hash[..16])),
            _ => None,
        };
        self.file_name(file.as_ref(), expected, at);
        Some(AreaFileRef {
            map_id: u32::try_from(map_id?).ok()?,
            file: file?,
            bytes: bytes?,
            sha256: sha256?,
            cells: u32::try_from(cells?).ok()?,
        })
    }

    fn area_refs(&mut self, root: &Fields) -> Option<Vec<AreaFileRef>> {
        let value = self.field(root, "", "areas")?;
        let Some(items) = value.as_array() else {
            self.wrong_type("/areas");
            return None;
        };
        let mut previous: Option<u32> = None;
        let mut parsed = Vec::new();
        for (index, item) in items.iter().enumerate() {
            let at = format!("/areas/{index}");
            let area = self.area_ref(item, &at);
            if let Some(found) = &area {
                let pointer = format!("{at}/mapId");
                match previous {
                    Some(before) if found.map_id == before => {
                        self.errors.push(IndexError::DuplicateMap { pointer });
                    }
                    Some(before) if found.map_id < before => {
                        self.errors.push(IndexError::Unsorted { pointer });
                    }
                    _ => {}
                }
                previous = Some(found.map_id);
            }
            parsed.push(area);
        }
        parsed.into_iter().collect()
    }

    fn header(&mut self, root: &Fields) {
        match root.get("format") {
            None => self.errors.push(IndexError::Missing {
                pointer: "/format".to_owned(),
            }),
            Some(value) if value.as_str().is_none() => self.wrong_type("/format"),
            Some(value) if value.as_str() != Some(FORMAT_NAME) => {
                self.errors.push(IndexError::UnknownFormat);
            }
            Some(_) => {}
        }
        match root.get("version") {
            None => self.errors.push(IndexError::Missing {
                pointer: "/version".to_owned(),
            }),
            Some(value) => match value.as_u64() {
                None => self.wrong_type("/version"),
                Some(found) if found != VERSION => {
                    self.errors.push(IndexError::UnsupportedVersion { found });
                }
                Some(_) => {}
            },
        }
    }

    fn index(&mut self, value: &Value) -> Option<RouteIndex> {
        let keys = [
            "version",
            "format",
            "generation",
            "build",
            "curatedVersion",
            "curatedRevision",
            "snapshot",
            "areas",
        ];
        let root = self.object(value, "", &keys)?;
        self.header(root);
        let generation = self.string(root, "", "generation");
        if generation
            .as_ref()
            .is_some_and(|text| !is_lower_hex(text, 16))
        {
            self.errors.push(IndexError::BadGeneration {
                pointer: "/generation".to_owned(),
            });
        }
        let build = self.string(root, "", "build");
        let curated_version = self.uint(root, "", "curatedVersion", u64::from(u32::MAX));
        let curated_revision = self.uint(root, "", "curatedRevision", u64::from(u32::MAX));
        let snapshot = self.snapshot_ref(root);
        let areas = self.area_refs(root);
        Some(RouteIndex {
            generation: generation?,
            build: build?,
            curated_version: u32::try_from(curated_version?).ok()?,
            curated_revision: u32::try_from(curated_revision?).ok()?,
            snapshot: snapshot?,
            areas: areas?,
        })
    }
}
