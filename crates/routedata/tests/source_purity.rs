//! The library stays pure: no I/O, process, thread or logging path under `src`.

use std::fs;
use std::path::Path;

/// Path fragments that must not appear in any source file under `src`.
const FORBIDDEN: [&str; 12] = [
    "std::fs",
    "std::net",
    "std::env",
    "std::io",
    "std::process",
    "std::thread",
    "tracing",
    "log::",
    "println!",
    "eprintln!",
    "env!(",
    "extern crate log",
];

/// Standard-library modules that must not be imported, also through a grouped `use std::{...}`.
const FORBIDDEN_STD_MODULES: [&str; 5] = ["fs", "net", "env", "io", "process"];

/// Returns the forbidden items found in `text`, one description per hit.
fn scan_source(text: &str) -> Vec<String> {
    let mut hits = Vec::new();
    for word in FORBIDDEN {
        if text.contains(word) {
            hits.push(word.to_string());
        }
    }
    if text.contains("use log;") {
        hits.push("use log;".to_string());
    }
    // Grouped imports: `std::{fs, path::Path}` hides the `std::fs` substring.
    let mut rest = text;
    while let Some(start) = rest.find("std::{") {
        let after = &rest[start + "std::{".len()..];
        // Walk to the matching closing brace, collecting the top-level items of the group.
        let mut depth = 1usize;
        let mut group_end = after.len();
        let mut item_start = 0usize;
        let mut items: Vec<&str> = Vec::new();
        for (index, ch) in after.char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => {
                    depth -= 1;
                    if depth == 0 {
                        items.push(&after[item_start..index]);
                        group_end = index;
                        break;
                    }
                }
                ',' if depth == 1 => {
                    items.push(&after[item_start..index]);
                    item_start = index + 1;
                }
                _ => {}
            }
        }
        if depth > 0 {
            items.push(&after[item_start..]);
        }
        for item in items {
            let module = item.trim().split("::").next().unwrap_or("").trim();
            let is_thread = module == "thread";
            if FORBIDDEN_STD_MODULES.contains(&module) || is_thread {
                hits.push(format!("std::{{{module}}}"));
            }
        }
        rest = &after[group_end..];
    }
    hits
}

/// Collects the `.rs` files under `dir`.
fn rust_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            rust_files(&path, out);
        } else if path.extension().is_some_and(|ext| ext == "rs") {
            out.push(path);
        }
    }
}

#[test]
fn no_source_file_uses_io_process_thread_or_logging_paths() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    rust_files(&src, &mut files);
    assert!(!files.is_empty());
    let mut hits = Vec::new();
    for file in files {
        let text = fs::read_to_string(&file).unwrap();
        for word in scan_source(&text) {
            hits.push(format!("{}: {word}", file.display()));
        }
    }
    assert!(hits.is_empty(), "{hits:?}");
}

/// Timing words no test file may contain.
const TIMING_WORDS: [&str; 6] = [
    "Instant",
    "SystemTime",
    "elapsed",
    "sleep",
    "as_millis",
    "as_secs",
];

#[test]
fn no_test_file_asserts_time() {
    let tests = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests");
    let mut files = Vec::new();
    rust_files(&tests, &mut files);
    assert!(files.len() > 1);
    let mut hits = Vec::new();
    for file in files {
        // This file lists the words, so it cannot be scanned for them.
        let is_this_file = file
            .file_name()
            .is_some_and(|name| name == "source_purity.rs");
        if is_this_file {
            continue;
        }
        let text = fs::read_to_string(&file).unwrap();
        for word in TIMING_WORDS {
            if text.contains(word) {
                hits.push(format!("{}: {word}", file.display()));
            }
        }
    }
    assert!(hits.is_empty(), "{hits:?}");
}

#[test]
fn scanner_flags_every_hidden_form() {
    let forms = [
        "use std::fs;",
        "use std::{fs, path::Path};",
        "use std::{path::Path, thread};",
        "use std::{io::Write};",
        "use std::{collections::{HashMap}, fs};",
        "use std::{collections::{HashMap, HashSet}, path::Path, thread};",
        "let x = env!(\"X\");",
        "let x = option_env!(\"X\");",
        "extern crate log;",
        "use log;",
        "std::io::stdout();",
        "println!(\"x\");",
        "eprintln!(\"x\");",
    ];
    for form in forms {
        assert!(!scan_source(form).is_empty(), "not flagged: {form}");
    }
    assert!(scan_source("use std::{fmt, path::Path};").is_empty());
}
