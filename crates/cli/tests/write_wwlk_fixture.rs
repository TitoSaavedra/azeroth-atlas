//! Writes the committed `WWLK` golden fixture. Run it by name when the format changes on purpose:
//! `cargo test -p cli write_wwlk_fixture -- --ignored`.

use std::fs;
use std::path::{Path, PathBuf};

use bakers::walk::golden::{golden_json, golden_wwlk};

/// The directory of the committed fixture files.
///
/// # Returns
///
/// The path under the `bakers` crate.
fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../bakers/tests/fixtures/wwlk")
}

/// Writes a file through a `.part` file that is renamed on success.
///
/// # Arguments
///
/// * `path` - The final path.
/// * `bytes` - The content.
fn write_atomically(path: &Path, bytes: &[u8]) {
    let part = path.with_extension("part");
    fs::write(&part, bytes).expect("the part file is written");
    fs::rename(&part, path).expect("the part file is renamed");
}

/// Writes `synthetic-v1.wwlk` and `synthetic-v1.json` from the golden input.
#[test]
#[ignore = "writes the committed fixture; run it by name when the format changes"]
fn write_wwlk_fixture() {
    let dir = fixture_dir();
    fs::create_dir_all(&dir).expect("the fixture directory exists");
    let bytes = golden_wwlk();
    let json = golden_json(&bytes);
    write_atomically(&dir.join("synthetic-v1.wwlk"), &bytes);
    write_atomically(&dir.join("synthetic-v1.json"), json.as_bytes());
}
