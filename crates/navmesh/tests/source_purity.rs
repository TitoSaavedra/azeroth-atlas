//! The library stays pure: no I/O, process, thread or logging path under `src`, and the navigation library is named
//! only by the bake module and never by a public item.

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

#[test]
fn no_source_file_carries_a_dead_code_allowance() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    rust_files(&src, &mut files);
    assert!(!files.is_empty());
    let hits: Vec<String> = files
        .iter()
        .filter(|file| {
            let text = fs::read_to_string(file).unwrap();
            text.contains("dead_code")
        })
        .map(|file| file.display().to_string())
        .collect();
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

/// Source files that may name the navigation library: the bake module with its tests, the world module and the
/// query module.
const LIBRARY_FILES: [&str; 4] = ["bake.rs", "bake_tests.rs", "query.rs", "world.rs"];

#[test]
fn only_the_bake_module_names_the_library_and_no_public_item_does() {
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let mut files = Vec::new();
    rust_files(&src, &mut files);
    let mut hits = Vec::new();
    for file in files {
        let name = file.file_name().unwrap().to_string_lossy().to_string();
        let text = fs::read_to_string(&file).unwrap();
        let is_allowed = LIBRARY_FILES.contains(&name.as_str());
        for (number, line) in text.lines().enumerate() {
            if line.contains("navmesh_rs") && !is_allowed {
                hits.push(format!("{name}:{}: {}", number + 1, line.trim_start()));
            }
        }
        for (number, head) in public_heads_naming_library(&text, &imported_library_names(&text)) {
            hits.push(format!("{name}:{number}: public {head}"));
        }
    }
    assert!(hits.is_empty(), "{hits:?}");
}

/// Every identifier that `use navmesh_rs...;` statements of `text` bring into scope, aliases included, so a public
/// item that names the library through a `use ... as Alias` is found as well.
fn imported_library_names(text: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find("use navmesh_rs") {
        let tail = &rest[at..];
        let end = tail.find(';').unwrap_or(tail.len());
        let statement = &tail[..end];
        for word in statement.split(|c: char| !c.is_alphanumeric() && c != '_') {
            let is_name = word.chars().next().is_some_and(char::is_uppercase);
            if is_name && !names.iter().any(|known| known == word) {
                names.push(word.to_string());
            }
        }
        rest = &tail[end..];
    }
    names
}

/// The head of every public item of `text` (from its `pub ` line to the `{`, `;` or closing `,` that ends it) that
/// names the navigation library, with the line number where the head starts. `pub(crate)` and other restricted items
/// are not public.
fn public_heads_naming_library(text: &str, imported: &[String]) -> Vec<(usize, String)> {
    let lines: Vec<&str> = text.lines().collect();
    let mut hits = Vec::new();
    let mut at = 0;
    while at < lines.len() {
        if !lines[at].trim_start().starts_with("pub ") {
            at += 1;
            continue;
        }
        let start = at;
        let mut head = String::new();
        let mut depth = 0i32;
        loop {
            let line = lines[at];
            head.push_str(line);
            head.push(' ');
            depth += i32::try_from(line.matches('(').count()).unwrap();
            depth -= i32::try_from(line.matches(')').count()).unwrap();
            let ends_item = line.contains('{') || line.contains(';');
            let ends_field = depth <= 0 && line.trim_end().ends_with(',');
            at += 1;
            if ends_item || ends_field || at >= lines.len() {
                break;
            }
        }
        let end = head.find(['{', ';']).unwrap_or(head.len());
        let head_words: Vec<&str> = head[..end]
            .split(|c: char| !c.is_alphanumeric() && c != '_')
            .collect();
        let names_alias = imported
            .iter()
            .any(|name| head_words.contains(&name.as_str()));
        if head[..end].contains("navmesh_rs") || names_alias {
            hits.push((start + 1, head.trim().to_string()));
        }
    }
    hits
}

/// Scans `text` the way the guard scans a source file: its own `use navmesh_rs` names are the aliases to look for.
fn scan_public_heads(text: &str) -> Vec<(usize, String)> {
    public_heads_naming_library(text, &imported_library_names(text))
}

#[test]
fn the_public_item_scan_flags_every_form_of_a_public_library_type() {
    let flagged = [
        "pub fn a() -> navmesh_rs::Error {}",
        "pub fn a(\n    x: navmesh_rs::Budget,\n) {}",
        "pub fn a(x: u8)\n    -> navmesh_rs::Error\n{}",
        "pub use navmesh_rs::Error;",
        "pub struct S {\n    pub inner: navmesh_rs::Budget,\n}",
        "use navmesh_rs::{Budget, Error as LibraryError};\npub fn a() -> LibraryError {}",
        "use navmesh_rs::Budget;\npub fn a(x: Budget) {}",
    ];
    for form in flagged {
        assert!(!scan_public_heads(form).is_empty(), "not flagged: {form}");
    }
    let allowed = [
        "pub(crate) fn a() -> navmesh_rs::Error {}",
        "fn a() -> navmesh_rs::Error {}",
        "pub fn a() -> u8 { navmesh_rs::x() }",
        "use navmesh_rs::Budget;\nfn a(x: Budget) {}\npub fn b() -> u8 {}",
    ];
    for form in allowed {
        assert!(scan_public_heads(form).is_empty(), "flagged: {form}");
    }
}
