"""Compare the results files of the navmesh-rs leg and the C++ reference leg.

Reads ``results/navmesh-rs-linux.json``, ``results/reference-cpp-linux.json`` and
``results/navmesh-rs-windows.json`` from the research folder, applies the
tolerances of the library test brief, prints one row per quantity and writes
``results/comparison.json``. Exit code 0 when the files were read and written,
whatever the differences are: the script reports, it does not decide.

Run: ``python -I scripts/compare.py`` (the research folder is found from the
script path; ``--root`` overrides it).
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np

# Tolerances of the brief (section "Role compare").
POLY_REL = 0.02
POLY_ABS = 3
VERTEX_REL = 0.02
CORNER_ABS = 1
LENGTH_REL = 0.005
STRESS_REL = 0.05

# Checks whose outcome must be equal, plus the checks of the brief's "equal" row.
EQUAL_CHECKS = ["Slope band", "Step height", "Bridge", "Tunnel"]


def load(path):
    """Reads one results file.

    Args:
        path: Path of a JSON results file.

    Returns:
        The parsed object.

    Raises:
        OSError: When the file cannot be read.
        ValueError: When the file is not valid JSON.
    """
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def within(a, b, rel, absolute=0.0):
    """Tells whether two numbers agree within the larger of a relative and an absolute bound.

    Args:
        a: First number.
        b: Second number.
        rel: Relative tolerance against the larger magnitude.
        absolute: Absolute tolerance.

    Returns:
        True when ``abs(a - b)`` is at most ``max(rel * max(a, b), absolute)``.
    """
    bound = max(rel * max(abs(a), abs(b)), absolute)
    return abs(a - b) <= bound


def pct(a, b):
    """Returns the difference of ``a`` from ``b`` in percent of ``b`` (None when ``b`` is 0)."""
    if b == 0:
        return None
    return 100.0 * (a - b) / b


def ratio(a, b):
    """Returns ``a / b`` rounded to 3 digits, or None when either is missing or ``b`` is 0."""
    if a is None or b is None or b == 0:
        return None
    return round(a / b, 3)


def tile_rows(rust_world, cpp_world, normalize_links):
    """Compares the tiles of one world between two legs.

    Args:
        rust_world: ``worlds[]`` entry of the Rust leg.
        cpp_world: ``worlds[]`` entry of the other leg.
        normalize_links: When true, the Rust counts lose their off-mesh polygons
            and vertices (the C++ leg counts the polygon mesh before Detour adds them).

    Returns:
        A list of row dicts, one per tile and quantity group.
    """
    rows = []
    cpp_tiles = {(t["tx"], t["ty"]): t for t in cpp_world["tiles"]}
    for tile in rust_world["tiles"]:
        other = cpp_tiles.get((tile["tx"], tile["ty"]))
        if other is None:
            continue
        links = tile.get("offMeshCount", 0) if normalize_links else 0
        link_area = {}
        if normalize_links and links:
            # Off-mesh links of the scene all carry area 6 (Elevator).
            link_area = {"6": links}
        areas = sorted(set(tile["polyCountByArea"]) | set(other["polyCountByArea"]))
        by_area = {}
        all_ok = True
        for area in areas:
            a = tile["polyCountByArea"].get(area, 0) - link_area.get(area, 0)
            b = other["polyCountByArea"].get(area, 0)
            ok = within(a, b, POLY_REL, POLY_ABS)
            if a or b:
                by_area[area] = {"a": a, "b": b, "ok": ok}
            all_ok = all_ok and ok
        vertices_a = tile["vertexCount"] - 2 * links
        vertices_b = other["vertexCount"]
        vertex_ok = within(vertices_a, vertices_b, VERTEX_REL)
        rows.append(
            {
                "tile": [tile["tx"], tile["ty"]],
                "polysByArea": by_area,
                "polysOk": all_ok,
                "polysTotal": [
                    tile["polyCount"] - links,
                    other["polyCount"],
                ],
                "vertices": [vertices_a, vertices_b],
                "verticesPct": pct(vertices_a, vertices_b),
                "verticesOk": vertex_ok,
                "bytes": [tile["bytes"], other["bytes"]],
                "detailTris": [tile.get("detailTriCount"), other.get("detailTriCount")],
            }
        )
    return rows


def status_of(query):
    """Maps a query record of either leg to the common status vocabulary.

    The C++ harness reports ``SnapFailed``; the Rust leg reports ``Incomplete`` with
    a ``snapFailure`` text. Both are mapped to ``SnapFailed``.

    Args:
        query: One ``queries[]`` entry.

    Returns:
        One of ``Complete``, ``Incomplete``, ``NeedTiles``, ``SnapFailed``.
    """
    if query.get("snapFailure"):
        return "SnapFailed"
    return query["status"]


def query_rows(rust, cpp, corner_key_cpp):
    """Compares the named queries of two legs.

    Args:
        rust: Results object of the first leg (Rust).
        cpp: Results object of the second leg.
        corner_key_cpp: Key of the second leg that holds the corner count with the
            area-crossings option (``cornerCountAreaCrossings``), or None to use
            ``cornerCount`` of both.

    Returns:
        A list of row dicts, one per query present in both files.
    """
    other = {q["name"]: q for q in cpp["queries"]}
    rows = []
    for query in rust["queries"]:
        mate = other.get(query["name"])
        if mate is None:
            continue
        status_a = status_of(query)
        status_b = status_of(mate)
        status_ok = status_a == status_b
        link_ok = query.get("usesLink") == mate.get("usesLink")
        corners_a = query["cornerCount"]
        corners_b = mate["cornerCount"]
        corners_plain_ok = abs(corners_a - corners_b) <= CORNER_ABS
        corners_cross = None
        if corner_key_cpp:
            corners_cross = mate.get(corner_key_cpp)
        corners_cross_ok = None
        if corners_cross is not None and status_a == "Complete":
            corners_cross_ok = abs(corners_a - corners_cross) <= CORNER_ABS
        length_a = query["lengthYd"]
        length_b = mate["lengthYd"]
        both_complete = status_a == "Complete" and status_b == "Complete"
        length_ok = None
        if both_complete:
            length_ok = within(length_a, length_b, LENGTH_REL)
        rows.append(
            {
                "name": query["name"],
                "world": query["world"],
                "status": [status_a, status_b],
                "statusOk": status_ok,
                "usesLink": [query.get("usesLink"), mate.get("usesLink")],
                "usesLinkOk": link_ok,
                "corners": [corners_a, corners_b],
                "cornersOk": corners_plain_ok,
                "cornersCppWithAreaCrossings": corners_cross,
                "cornersVsCrossingsOk": corners_cross_ok,
                "lengthYd": [round(length_a, 4), round(length_b, 4)],
                "lengthPct": pct(length_a, length_b) if both_complete else None,
                "lengthOk": length_ok,
            }
        )
    return rows


def check_rows(rust, cpp):
    """Compares the pass flags of every check name present in both files.

    Args:
        rust: Results object of the first leg.
        cpp: Results object of the second leg.

    Returns:
        A list of row dicts.
    """
    other = {c["name"]: c for c in cpp["checks"]}
    rows = []
    for check in rust["checks"]:
        mate = other.get(check["name"])
        if mate is None:
            continue
        rows.append(
            {
                "name": check["name"],
                "pass": [check["pass"], mate["pass"]],
                "equal": (check["pass"] == mate["pass"]) if mate["pass"] is not None else None,
                "mustBeEqual": check["name"] in EQUAL_CHECKS,
            }
        )
    return rows


def bounds_diagnostic(scene, rust):
    """Computes the tile minimum corner of world 2 the way each leg does, in float32.

    The C++ leg takes ``boundsF`` of the scene file and subtracts the border
    (``bake.cpp:239-246``). The Rust crate computes ``origin + tile * extent - halo``
    in float32 (``bake/manifest.rs:289-303``). The two differ by float rounding.

    Args:
        scene: Parsed ``scene.json``.
        rust: Results object of the Rust leg (for the cell size and border).

    Returns:
        A list of dicts, one per tile of world 2, with both Recast x minima and the
        difference in cells.
    """
    world = scene["worlds"][1]
    cs = np.float32(scene["settings"]["cellSizeYd"])
    border = np.float32(scene["settings"]["borderSize"])
    cells = np.float32(scene["settings"]["cellsPerTileSide"])
    extent = cells * cs
    halo = border * cs
    origin = np.float32(world["origin"]["y"])
    out = []
    for tile in world["tiles"]:
        cpp_min = np.float32(tile["boundsF"]["yMin"]) - border * cs
        rust_min = origin + np.float32(tile["tx"]) * extent - halo
        out.append(
            {
                "tx": tile["tx"],
                "cppBminX": float(cpp_min),
                "rustBminX": float(rust_min),
                "differenceCells": float((rust_min - cpp_min) / cs),
            }
        )
    return out


def timing_rows(rust, cpp):
    """Builds the performance ratios Rust / C++ for the shared timings.

    Args:
        rust: Results object of the Rust leg.
        cpp: Results object of the C++ leg.

    Returns:
        A list of dicts with both values and the ratio.
    """
    names = [
        ("Bake time per tile, median (ms)", "bakeMsMedian"),
        ("Pair query, median (us)", "pairQueryUsMedian"),
        ("Pair query, p95 (us)", "pairQueryUsP95"),
        ("Long route, median (us)", "longRouteUsMedian"),
        ("Long route, p95 (us)", "longRouteUsP95"),
        ("Bake peak memory (bytes)", "bakePeakBytes"),
    ]
    rows = []
    for label, key in names:
        a = rust["timings"].get(key)
        b = cpp["timings"].get(key)
        rows.append({"quantity": label, "rust": a, "cpp": b, "ratio": ratio(a, b)})
    sweep_rust = {s["n"]: s for s in rust["timings"].get("sweep", [])}
    sweep_cpp = {s["cellsPerTileSide"]: s for s in cpp["timings"].get("sweep", [])}
    for n in (1280, 2000):
        a = sweep_rust.get(n)
        b = sweep_cpp.get(n)
        if a and b:
            rows.append(
                {
                    "quantity": f"Sweep n={n}, bake (ms)",
                    "rust": a["bakeMs"],
                    "cpp": b["bakeMs"],
                    "ratio": ratio(a["bakeMs"], b["bakeMs"]),
                }
            )
    return rows


def print_section(title):
    """Prints a section title."""
    print()
    print("== " + title)


def verdict(flag):
    """Maps True, False and None to ``ok``, ``DIFF`` and ``n/a``."""
    if flag is None:
        return "n/a"
    return "ok" if flag else "DIFF"


def followup_section(rust, cpp):
    """Builds the like-for-like follow-up tables from both legs' ``followup`` data.

    Args:
        rust: The Rust leg's results object (Linux).
        cpp: The C++ leg's results object.

    Returns:
        A dict with the pair timing variants, the trench exit lengths, the stress variants table, the
        height sampling and the per-tile area difference.
    """
    rust_f = rust["extra"]["followup"]
    cpp_f = cpp["extra"]["followup"]
    rust_pairs = rust["extra"]["pairs"]
    cpp_pairs = cpp["extra"]["pairQueryDetail"]
    pair_rows = []
    for label, rust_key, cpp_key in [
        ("plain straight path", "plainStraightPathUs", "plainStraightTotalUs"),
        ("with area crossings", "areaCrossingsStraightPathUs", "areaCrossingsTotalUs"),
    ]:
        for stat, rust_stat, cpp_stat in [("median", "median", "Median"), ("p95", "p95", "P95")]:
            rust_value = rust_pairs[rust_key][rust_stat]
            cpp_value = cpp_pairs[cpp_key + cpp_stat]
            pair_rows.append(
                {"variant": label, "statistic": stat, "rustUs": rust_value, "cppUs": cpp_value, "ratio": ratio(rust_value, cpp_value)}
            )
    exit_rust = rust_f["trenchExit"]
    exit_cpp = cpp_f["trenchExit"]
    trench = {}
    for label, key in [("plain", "plainLengthYd"), ("areaCrossings", "areaCrossingsLengthYd")]:
        trench[label] = {
            "rustYd": exit_rust[key],
            "cppYd": exit_cpp[key],
            "differencePct": pct(exit_rust[key], exit_cpp[key]),
        }
    large = {}
    stress_queries = {}
    for variant in ("a", "b"):
        rust_v = rust_f["stressVariants"][variant]
        cpp_v = cpp_f["stressVariants"][variant]
        rust_t = rust_v["pairTimings"]
        cpp_t = cpp_v["pairTimings"]
        large[variant] = {
            "polyCount": {"rust": rust_v["polyCount"], "cpp": cpp_v["polyCount"]},
            "bakeMs": {"rust": rust_v["bakeMs"], "cpp": cpp_v["bakeMs"]},
            "pairs": {"rust": rust_t["pairs"], "cpp": cpp_t["pairs"]},
            "complete": {"rust": rust_t["completeCount"], "cpp": cpp_t["complete"]},
            "incomplete": {"rust": rust_t["incompleteCount"], "cpp": cpp_t["incomplete"]},
            "snapFailures": {"rust": rust_t["snapFailureCount"], "cpp": cpp_t["snapOrTileFailures"]},
            "plainMedianUs": {"rust": rust_t["plainStraightPathUs"]["median"], "cpp": cpp_t["plainStraightTotalUsMedian"]},
            "plainP95Us": {"rust": rust_t["plainStraightPathUs"]["p95"], "cpp": cpp_t["plainStraightTotalUsP95"]},
            "crossingsMedianUs": {"rust": rust_t["areaCrossingsStraightPathUs"]["median"], "cpp": cpp_t["areaCrossingsTotalUsMedian"]},
            "crossingsP95Us": {"rust": rust_t["areaCrossingsStraightPathUs"]["p95"], "cpp": cpp_t["areaCrossingsTotalUsP95"]},
        }
        rust_status = {q["name"]: q["status"] for q in rust_v["queries"]}
        cpp_status = {q["name"]: q["status"] for q in cpp_v["queries"]}
        stress_queries[variant] = {"rust": rust_status, "cpp": cpp_status, "stairFloorsReached": {"rust": rust_v["stairFloorsReached"], "cpp": cpp_v["stairFloorsReached"]}}
    query_table = []
    for name in stress_queries["a"]["rust"]:
        query_table.append(
            {
                "query": name,
                "rustA": stress_queries["a"]["rust"][name],
                "rustB": stress_queries["b"]["rust"][name],
                "cppA": stress_queries["a"]["cpp"].get(name),
                "cppB": stress_queries["b"]["cpp"].get(name),
            }
        )
    heights = {"rust": rust_f["heightSampling"], "cpp": cpp_f["heightSampling"]}
    rust_areas = {(r["world"], r["tx"], r["ty"]): r for r in rust_f["tileAreas"]}
    area_rows = []
    for row in cpp_f["tileAreas"]:
        key = (row["world"], row["tx"], row["ty"])
        other = rust_areas.get(key)
        area_rows.append(
            {
                "world": row["world"],
                "tile": [row["tx"], row["ty"]],
                "rustAreaSqYd": other["areaSqYd"] if other else None,
                "cppAreaSqYd": row["areaSqYd"],
                "areaDifferencePct": pct(other["areaSqYd"], row["areaSqYd"]) if other else None,
                "rustGroundPolys": other["polyCount"] if other else None,
                "cppGroundPolys": row["polyCount"],
            }
        )
    return {
        "pairTimingsWorld1": pair_rows,
        "trenchExitLength": trench,
        "stressVariantsLargeMesh": large,
        "stressQueryTable": query_table,
        "stressStairsReached": {v: stress_queries[v]["stairFloorsReached"] for v in ("a", "b")},
        "heightSampling": heights,
        "tileAreas": area_rows,
    }


def print_followup(section):
    """Prints the follow-up section as short tables.

    Args:
        section: The dict built by ``followup_section``.
    """
    print_section("Follow-up: pair queries on world 1, same call sequence (Rust vs C++, microseconds)")
    for row in section["pairTimingsWorld1"]:
        print(f"{row['variant']:<22} {row['statistic']:<7} Rust {row['rustUs']} / C++ {row['cppUs']} = {row['ratio']}")
    print(f"w1_trench_exit length: {section['trenchExitLength']}")
    print_section("Follow-up: large navmesh pair queries (1,000 seeded pairs)")
    for variant, row in section["stressVariantsLargeMesh"].items():
        print(f"variant {variant}: {row}")
    print_section("Follow-up: stress queries per variant (status)")
    for row in section["stressQueryTable"]:
        print(f"{row['query']:<18} Rust a {row['rustA']:<10} b {row['rustB']:<10} C++ a {row['cppA']:<10} b {row['cppB']}")
    print_section("Follow-up: height sampling")
    for leg, stats in section["heightSampling"].items():
        print(f"{leg}: " + ", ".join(f"{k} {v}" for k, v in stats.items() if k != "method"))
    print_section("Follow-up: walkable area per tile (Rust vs C++)")
    for row in section["tileAreas"]:
        print(
            f"world {row['world']} tile {row['tile']}: Rust {row['rustAreaSqYd']:.1f} / C++ {row['cppAreaSqYd']:.1f}"
            f" = {row['areaDifferencePct']:+.3f}% (ground polys {row['rustGroundPolys']}/{row['cppGroundPolys']})"
        )


def main():
    """Entry point: loads the results, compares, prints and writes the comparison file.

    Returns:
        Process exit code.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=None, help="research folder (default: parent of scripts/)")
    args = parser.parse_args()
    root = Path(args.root) if args.root else Path(__file__).resolve().parent.parent
    results = root / "results"
    rust_linux = load(results / "navmesh-rs-linux.json")
    rust_windows = load(results / "navmesh-rs-windows.json")
    cpp_linux = load(results / "reference-cpp-linux.json")
    scene = load(root / "scene" / "scene.json")

    out = {"schema": 1, "inputs": ["navmesh-rs-linux.json", "reference-cpp-linux.json", "navmesh-rs-windows.json"]}

    # Rust vs C++ (Linux), worlds 1 and 2: tiles.
    print_section("Rust (Linux) vs C++ (Linux): tiles, worlds 1 and 2")
    print("polygons: Rust count minus its off-mesh polygons; vertices: minus 2 per off-mesh link")
    tiles_cross = {}
    for world_rust, world_cpp in zip(rust_linux["worlds"], cpp_linux["worlds"]):
        if world_rust["name"] == "world3":
            continue
        rows = tile_rows(world_rust, world_cpp, True)
        raw = tile_rows(world_rust, world_cpp, False)
        tiles_cross[world_rust["name"]] = {"normalized": rows, "raw": raw}
        for row, row_raw in zip(rows, raw):
            print(
                f"{world_rust['name']} tile {row['tile']}: polys {row['polysTotal'][0]} vs {row['polysTotal'][1]}"
                f" [{verdict(row['polysOk'])}] (raw Rust {row_raw['polysTotal'][0]});"
                f" vertices {row['vertices'][0]} vs {row['vertices'][1]} [{verdict(row['verticesOk'])}];"
                f" bytes {row['bytes'][0]} vs {row['bytes'][1]}"
            )
    out["tilesRustVsCpp"] = tiles_cross

    # Stress tile.
    print_section("Stress tile (world 3)")
    stress_rust = rust_linux["worlds"][2]["tiles"][0]
    stress_cpp = cpp_linux["worlds"][2]["tiles"][0]
    rust_baked = stress_rust["polyCount"] > 0
    cpp_baked = bool(stress_cpp.get("ok")) and stress_cpp["polyCount"] > 0
    print(
        f"Rust: plain bake error = {rust_linux['extra']['stressBake'].get('plainBakeError')!r};"
        f" numbers below are from the variant without the slivers group"
    )
    print(f"Rust polys {stress_rust['polyCount']} ({stress_rust['polyCountByArea']}); C++ bake ok = {cpp_baked}: {stress_cpp.get('error')}")
    stress_ok = rust_baked and cpp_baked
    print(f"both bake the full tile: {'yes' if stress_ok else 'NO'}")
    out["stress"] = {
        "rustPlainBakeError": rust_linux["extra"]["stressBake"].get("plainBakeError"),
        "rustVariant": rust_linux["extra"]["stressBake"].get("usedVariant"),
        "rustPolys": stress_rust["polyCountByArea"],
        "cppBaked": cpp_baked,
        "cppError": stress_cpp.get("error"),
        "bothBake": False if not stress_ok else True,
        "polysWithin5Percent": None,
    }

    # Queries.
    print_section("Rust (Linux) vs C++ (Linux): queries")
    print("corner columns: Rust always asks for area crossings; the C++ plain count and its count with the option are shown")
    queries = query_rows(rust_linux, cpp_linux, "cornerCountAreaCrossings")
    for row in queries:
        print(
            f"{row['name']:<26} status {row['status'][0]}/{row['status'][1]} [{verdict(row['statusOk'])}]"
            f" link {row['usesLink'][0]}/{row['usesLink'][1]} [{verdict(row['usesLinkOk'])}]"
            f" corners {row['corners'][0]}/{row['corners'][1]} (C++ with crossings {row['cornersCppWithAreaCrossings']})"
            f" [plain {verdict(row['cornersOk'])}, crossings {verdict(row['cornersVsCrossingsOk'])}]"
            f" length {row['lengthYd'][0]}/{row['lengthYd'][1]} [{verdict(row['lengthOk'])}]"
        )
    out["queriesRustVsCpp"] = queries

    # Checks.
    print_section("Rust (Linux) vs C++ (Linux): check outcomes")
    checks = check_rows(rust_linux, cpp_linux)
    for row in checks:
        print(f"{row['name']:<22} Rust {row['pass'][0]} / C++ {row['pass'][1]} [{verdict(row['equal'])}]")
    out["checksRustVsCpp"] = checks

    # Timings.
    print_section("Performance ratios Rust / C++ (Linux, provisional: the lead's rerun is the record)")
    timings = timing_rows(rust_linux, cpp_linux)
    for row in timings:
        print(f"{row['quantity']:<36} Rust {row['rust']} / C++ {row['cpp']} = {row['ratio']}")
    for row in timings:
        if row["quantity"].startswith("Pair query"):
            row["note"] = (
                "Rust times the straight path with area crossings, C++ the plain one; "
                "followup.pairTimingsWorld1 compares the same variant in both legs and supersedes this row"
            )
    out["timingRatios"] = timings

    # Rust Windows vs Linux.
    print_section("Rust Windows vs Rust Linux")
    win_tiles = {}
    win_diff = 0
    byte_diff = 0
    for world_win, world_lin in zip(rust_windows["worlds"], rust_linux["worlds"]):
        rows = tile_rows(world_win, world_lin, False)
        win_tiles[world_win["name"]] = rows
        for row, tile_win, tile_lin in zip(rows, world_win["tiles"], world_lin["tiles"]):
            same_polys = all(v["a"] == v["b"] for v in row["polysByArea"].values())
            same_vertices = row["vertices"][0] == row["vertices"][1]
            if not (same_polys and same_vertices):
                win_diff += 1
            if tile_win.get("sha256") != tile_lin.get("sha256"):
                byte_diff += 1
    print(f"tiles whose polygons per area or vertices differ: {win_diff} of {sum(len(w['tiles']) for w in rust_linux['worlds'])}")
    print(f"tiles whose bytes differ (sha256): {byte_diff}")
    win_queries = query_rows(rust_windows, rust_linux, None)
    query_diff = [
        r["name"]
        for r in win_queries
        if not (r["statusOk"] and r["usesLinkOk"] and r["corners"][0] == r["corners"][1])
    ]
    length_diff = [r["name"] for r in win_queries if r["lengthOk"] is False]
    print(f"queries whose status, link or corner count differ: {len(query_diff)} {query_diff}")
    print(f"queries whose length differs beyond 0.5%: {len(length_diff)} {length_diff}")
    win_checks = check_rows(rust_windows, rust_linux)
    check_diff = [r["name"] for r in win_checks if not r["equal"]]
    print(f"checks whose pass flag differs: {check_diff}")
    win_timings = [
        {
            "quantity": label,
            "windows": rust_windows["timings"].get(key),
            "linux": rust_linux["timings"].get(key),
            "ratio": ratio(rust_windows["timings"].get(key), rust_linux["timings"].get(key)),
        }
        for label, key in [
            ("Bake time per tile, median (ms)", "bakeMsMedian"),
            ("Pair query, p95 (us)", "pairQueryUsP95"),
            ("Long route, p95 (us)", "longRouteUsP95"),
        ]
    ]
    for row in win_timings:
        print(f"{row['quantity']:<36} Windows {row['windows']} / Linux {row['linux']} = {row['ratio']}")
    out["rustWindowsVsLinux"] = {
        "tilesDifferInPolysOrVertices": win_diff,
        "tilesDifferInBytes": byte_diff,
        "queriesDiffer": query_diff,
        "queriesLengthDiffer": length_diff,
        "checksDiffer": check_diff,
        "timings": win_timings,
    }

    # Diagnostic: tile bounds in float32.
    print_section("Diagnostic: world 2 tile minimum x in float32 (Rust crate vs scene bounds)")
    diag = bounds_diagnostic(scene, rust_linux)
    for row in diag:
        print(f"tile {row['tx']:>2}: C++ {row['cppBminX']:.4f}  Rust {row['rustBminX']:.4f}  difference {row['differenceCells']:+.5f} cells")
    out["boundsDiagnosticWorld2"] = diag

    followup = followup_section(rust_linux, cpp_linux)
    trench_gap = abs(followup["trenchExitLength"]["areaCrossings"]["differencePct"])
    trench_agrees = trench_gap <= 100.0 * LENGTH_REL

    # Summary of differences beyond tolerance.
    beyond = []
    for name, rows in tiles_cross.items():
        for row in rows["normalized"]:
            if not (row["polysOk"] and row["verticesOk"]):
                beyond.append(f"{name} tile {row['tile']}: polys {row['polysTotal']}, vertices {row['vertices']}")
    for row in queries:
        if row["world"] == 3:
            continue
        if not row["statusOk"]:
            beyond.append(f"query {row['name']}: status {row['status']}")
        if not row["usesLinkOk"]:
            beyond.append(f"query {row['name']}: usesLink {row['usesLink']}")
        if row["cornersVsCrossingsOk"] is False or (row["cornersVsCrossingsOk"] is None and not row["cornersOk"]):
            beyond.append(f"query {row['name']}: corners {row['corners']}")
        if row["lengthOk"] is False and row["name"] == "w1_trench_exit" and trench_agrees:
            beyond.append(
                "query w1_trench_exit: the first-run length gap came from comparing the area-crossings path "
                "with the plain path; with the same variant in both legs the lengths agree (see followup)"
            )
        elif row["lengthOk"] is False:
            beyond.append(f"query {row['name']}: length {row['lengthYd']} ({row['lengthPct']:+.2f}%)")
    for row in checks:
        if row["equal"] is False:
            beyond.append(f"check {row['name']}: pass {row['pass']}")
    if not stress_ok:
        beyond.append("stress tile: C++ does not bake; Rust bakes only without the slivers group")
    print_section("Differences beyond tolerance (Rust Linux vs C++ Linux)")
    for item in beyond:
        print("- " + item)
    out["beyondTolerance"] = beyond

    print_followup(followup)
    out["followup"] = followup

    target = results / "comparison.json"
    with open(target, "w", encoding="utf-8") as handle:
        json.dump(out, handle, indent=2)
        handle.write("\n")
    print()
    print(f"wrote results/{target.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
