"""Print Markdown tables for findings.md from the probe JSON files in an `out/` folder.

Usage:
    python summarize.py [out_folder]

Reads `tables.json`, `terrain.json` and `models.json` when present and prints one Markdown section for each. It only
reads the JSON files and prints to stdout.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

EXIT_OK = 0
EXIT_NO_FILES = 4


def md_table(headers: list[str], rows: list[list[Any]]) -> str:
    """Render a Markdown table.

    Args:
        headers: Column titles.
        rows: Table rows. Values are converted with `str`.

    Returns:
        The table text, or an italic note when there are no rows.
    """
    if not rows:
        return "_no rows_\n"
    lines = ["| " + " | ".join(headers) + " |", "|" + "|".join("---" for _ in headers) + "|"]
    for row in rows:
        lines.append("| " + " | ".join(str(value) for value in row) + " |")
    return "\n".join(lines) + "\n"


def hist_text(histogram: dict[str, Any] | None, limit: int = 12) -> str:
    """Write a histogram dict on one line.

    Args:
        histogram: Key to count, or None.
        limit: Maximum number of entries shown.

    Returns:
        `key: count; key: count`, with `...` when entries were cut.
    """
    if not histogram:
        return "-"
    items = list(histogram.items())
    shown = "; ".join(f"{key}: {value}" for key, value in items[:limit])
    if len(items) > limit:
        shown += f"; ... (+{len(items) - limit})"
    return shown


def hex32(value: Any) -> str:
    """Format an unsigned 32-bit value as hex.

    Args:
        value: An int, or anything else (returned as text).

    Returns:
        `0x%08x` for ints.
    """
    if isinstance(value, int):
        return f"0x{value:08x}"
    return str(value)


def render_tables(doc: dict[str, Any]) -> str:
    """Render the result of `probe_tables.py`.

    Args:
        doc: The parsed `tables.json`.

    Returns:
        Markdown text.
    """
    out = [f"### Tables (build {doc.get('build')}, limit {doc.get('limit')})\n"]
    tables = doc.get("tables", {})
    rows = []
    for name, entry in tables.items():
        header = entry.get("header", {})
        rows.append(
            [
                name,
                entry.get("scout_fdid"),
                entry.get("status"),
                entry.get("resolves_in_root_and_encoding"),
                entry.get("resolves_to_a_local_variant"),
                header.get("magic", "-"),
                hex32(header["layout_hash"]) if header else "-",
                entry.get("layout_hash_matches_scout", "-"),
                hex32(header["table_hash"]) if header else "-",
                header.get("record_count", "-"),
                header.get("record_size", "-"),
                header.get("field_count", "-"),
                header.get("section_count", "-"),
                entry.get("listfile_matches_scout", "-"),
            ]
        )
    out.append(
        md_table(
            [
                "table",
                "scout fdid",
                "status",
                "in root",
                "local variant",
                "magic",
                "layout hash",
                "matches scout",
                "table hash",
                "records",
                "record size",
                "fields",
                "sections",
                "listfile fdid ok",
            ],
            rows,
        )
    )
    out.append("#### Sections\n")
    rows = []
    for name, entry in tables.items():
        for section in entry.get("sections", []):
            rows.append(
                [
                    name,
                    section["index"],
                    section["record_count"],
                    section["string_table_size"],
                    f"0x{section['tact_key_hash']:016x}",
                    section["key_is_zero"],
                    section["importer_knows_key"],
                ]
            )
    out.append(md_table(["table", "section", "records", "string table", "key lookup", "key is zero", "importer knows key"], rows))
    out.append("#### Header arithmetic (settles the field meta count)\n")
    rows = []
    for name, entry in tables.items():
        if "header_arithmetic" not in entry:
            continue
        arithmetic = entry["header_arithmetic"]
        header = entry["header"]
        rows.append(
            [
                name,
                header["field_count"],
                header["total_field_count"],
                arithmetic["storage_info_entries"],
                header["pallet_data_size"],
                header["common_data_size"],
                arithmetic["first_section_file_offset"],
                arithmetic["delta_with_field_count"],
                arithmetic["delta_with_total_field_count"],
            ]
        )
    out.append(
        md_table(
            ["table", "field_count", "total_field_count", "storage entries", "pallet bytes", "common bytes", "first section offset", "delta (field_count)", "delta (total)"],
            rows,
        )
    )
    out.append("#### Field storage types\n")
    rows = [
        [name, entry["storage"]["entries"], hist_text(entry["storage"]["by_type"])]
        for name, entry in tables.items()
        if "storage" in entry
    ]
    out.append(md_table(["table", "entries", "count by storage type"], rows))
    out.append("#### Decoded columns\n")
    rows = []
    notes = []
    for name, entry in tables.items():
        decode = entry.get("decode")
        if decode is None:
            continue
        notes.append(
            [
                name,
                decode["rows_total_unencrypted"],
                decode["rows_decoded"],
                ", ".join(decode["problems"]) or "-",
                "; ".join(f"{col}: {info['reason']}" for col, info in decode["undecodable_columns"].items()) or "-",
            ]
        )
        for column, stats in decode["columns"].items():
            if "components" in stats:
                text = " ".join(f"[{part['min']:.4g}..{part['max']:.4g}]" for part in stats["components"])
                rows.append([name, column, text, "-", "-", "-"])
            else:
                rows.append(
                    [name, column, f"{stats.get('min')}..{stats.get('max')}", stats.get("nonzero"), stats.get("distinct", "-"), hist_text(stats.get("histogram"), 8)]
                )
    out.append(md_table(["table", "rows in unencrypted sections", "rows decoded", "problems", "undecodable columns"], notes))
    out.append(md_table(["table", "column", "min..max", "non-zero", "distinct", "histogram"], rows))
    liquid = tables.get("LiquidType", {}).get("decode", {})
    if liquid.get("rows"):
        out.append("#### LiquidType rows\n")
        out.append(md_table(liquid["row_columns"], liquid["rows"]))
    checks = doc.get("taxi_foreign_keys", {})
    if checks:
        out.append("#### Taxi references\n")
        out.append(md_table(["check", "count"], [[key, value] for key, value in checks.items()]))
    return "\n".join(out)


def render_section(title: str, section: dict[str, Any]) -> str:
    """Render a flat result section as one two-column table.

    Args:
        title: Heading text.
        section: Key to value. Dicts become one-line histograms; lists of rows become a count.

    Returns:
        Markdown text.
    """
    rows = []
    for key, value in section.items():
        if isinstance(value, dict):
            rows.append([key, hist_text(value, 16)])
        elif isinstance(value, list) and value and isinstance(value[0], list):
            rows.append([key, "; ".join(",".join(str(item) for item in row) for row in value[:16])])
        else:
            rows.append([key, value])
    return f"#### {title}\n\n" + md_table(["measure", "value"], rows)


def render_terrain(doc: dict[str, Any]) -> str:
    """Render the result of `probe_terrain.py`.

    Args:
        doc: The parsed `terrain.json`.

    Returns:
        Markdown text.
    """
    head = [
        ["build", doc.get("build")],
        ["seed", doc.get("seed")],
        ["tiles sampled", doc.get("tiles_sampled")],
        ["maps sampled", doc.get("maps_sampled")],
        ["tiles per map", hist_text(doc.get("tiles_per_map"))],
        ["adjacent tile pairs", doc.get("adjacent_tile_pairs")],
        ["root files read", doc.get("root_files_read")],
        ["read failures", hist_text(doc.get("read_failures"))],
        ["stopped by deadline", doc.get("stopped_by_deadline")],
    ]
    parts = ["### Terrain\n", md_table(["item", "value"], head)]
    for key, title in (("mcnk", "MCNK"), ("mh2o", "MH2O"), ("modf", "MODF"), ("mddf", "MDDF")):
        parts.append(render_section(title, doc.get(key, {})))
    parts.append(f"#### Chunk ids\n\n{hist_text(doc.get('chunks'), 40)}\n")
    return "\n".join(parts)


def render_models(doc: dict[str, Any]) -> str:
    """Render the result of `probe_models.py`.

    Args:
        doc: The parsed `models.json`.

    Returns:
        Markdown text.
    """
    head = [
        ["build", doc.get("build")],
        ["seed", doc.get("seed")],
        ["tiles sampled", doc.get("tiles_sampled")],
        ["maps sampled", doc.get("maps_sampled")],
        ["adjacent tile pairs", doc.get("adjacent_tile_pairs")],
        ["placements", hist_text(doc.get("placements"))],
        ["distinct WMO roots placed", doc.get("distinct_wmo_roots_placed")],
        ["distinct M2 placed", doc.get("distinct_m2_placed")],
        ["WMO roots sampled", doc.get("wmo_roots_sampled")],
        ["WMO groups sampled (pool)", f"{doc.get('wmo_groups_sampled')} ({doc.get('wmo_group_pool')})"],
        ["M2 sampled", doc.get("m2_sampled")],
        ["unreadable", hist_text(doc.get("unreadable"))],
        ["read failures", hist_text(doc.get("read_failures"))],
        ["stopped by deadline", doc.get("stopped_by_deadline")],
    ]
    parts = ["### Models\n", md_table(["item", "value"], head)]
    parts.append(render_section("M2", doc.get("m2", {})))
    groups = dict(doc.get("wmo_groups", {}))
    pair_rows = groups.pop("face_pair_rows_kind_flags_material_class_faces", [])
    parts.append(render_section("WMO groups", groups))
    parts.append("#### WMO group faces: (chunk, flags, material class) joint histogram\n")
    parts.append(md_table(["chunk", "flags", "material", "faces"], [[kind, f"0x{flags:x}", mat, faces] for kind, flags, mat, faces in pair_rows]))
    parts.append(render_section("WMO roots", doc.get("wmo_roots", {})))
    return "\n".join(parts)


def render_folder(folder: Path) -> tuple[str, int]:
    """Render every known JSON file of a folder.

    Args:
        folder: The `out/` folder.

    Returns:
        `(markdown, files_found)`.
    """
    renderers = (("tables.json", render_tables), ("terrain.json", render_terrain), ("models.json", render_models))
    parts = []
    found = 0
    for name, render in renderers:
        path = folder / name
        if not path.is_file():
            continue
        found += 1
        document = json.loads(path.read_text(encoding="utf-8"))
        parts.append(render(document))
    return "\n".join(parts), found


def main(argv: list[str] | None = None) -> int:
    """Command-line entry point.

    Args:
        argv: Arguments (defaults to `sys.argv[1:]`).

    Returns:
        The exit code: 0 done, 4 when no JSON file was found.
    """
    args = sys.argv[1:] if argv is None else argv
    folder = Path(args[0]) if args else Path(__file__).resolve().parent.parent / "out"
    text, found = render_folder(folder)
    if found == 0:
        print(f"no probe JSON files in {folder}", file=sys.stderr)
        return EXIT_NO_FILES
    print(text)
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
