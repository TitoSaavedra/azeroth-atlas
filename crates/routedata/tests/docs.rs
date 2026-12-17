//! The documentation of the formats keeps its sections and its rows in the architecture table.

use std::fs;
use std::path::PathBuf;

fn docs_file(name: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("docs")
        .join(name);
    fs::read_to_string(&path).expect("the docs file is readable")
}

#[test]
fn route_data_doc_has_the_four_format_sections() {
    let text = docs_file("route-data.md");
    for heading in [
        "## 1. Curated file",
        "## 2. `WARG` v1 area grid",
        "## 3. Route snapshot",
        "## 4. Route index",
    ] {
        let found = text.lines().any(|line| line.trim_end() == heading);
        assert!(found, "missing heading: {heading}");
    }
}

#[test]
fn architecture_table_has_the_four_route_data_rows() {
    let text = docs_file("webgpu-architecture.md");
    let start = text
        .find("## 13. Asset formats")
        .expect("section 13 exists");
    let end = text.find("## 14.").expect("section 14 exists");
    assert!(start < end);
    let section = &text[start..end];
    for (label, path, format, version) in [
        (
            "| Area grid",
            "route/v1/areas/{mapId}-{h}.warg",
            "`WARG`",
            "`u32 version=1`",
        ),
        (
            "| Route snapshot",
            "route/v1/snapshot-{h}.json",
            "`wowmap-route-snapshot`",
            "`version` 1",
        ),
        (
            "| Route index",
            "route/v1/index.json",
            "`wowmap-route-data`",
            "`version` 1",
        ),
        (
            "| Curated transports",
            "data/routing/transports.json",
            "`wowmap-transports`",
            "`version` 1",
        ),
    ] {
        let found = section.lines().any(|line| {
            let cells: Vec<&str> = line.split('|').map(str::trim).collect();
            let has_four_columns = cells.len() >= 6;
            has_four_columns
                && cells[1] == label.trim_start_matches("| ")
                && cells[2].contains(format)
                && cells[2].contains(version)
                && cells[2].contains("owner part 03 / `routedata`")
                && cells[2].contains("docs/route-data.md")
                && cells[3].starts_with(&format!("`{path}`"))
        });
        assert!(found, "missing or incomplete row in section 13: {label}");
    }
}
