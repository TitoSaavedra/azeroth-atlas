"""Census of unique M2 species: total, foliage (alpha), and bakeable foliage.

Read-only measurement for the foliage-impostor LOD budget. It deduplicates placements by unique_id, then parses
each unique M2 once and counts models with alpha textures, sane geometry, and at least one locally available
texture. Nothing is written to the tile volume.
"""

from __future__ import annotations

import sys
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(REPO_ROOT / "importer" / "src"))

from wowmap_import.buildings import (  # noqa: E402
    BuildingsStats,
    _load_buildings_listfile,
    _load_m2_asset,
    _scan_map_objects,
)
from wowmap_import.foliage_import import is_foliage_path  # noqa: E402
from wowmap_import.settings import Settings  # noqa: E402
from wowmap_import.terrain import ensure_listfile  # noqa: E402
from wowmap_import.world import LAYOUT, placement_of, validate_layout  # noqa: E402
from wowread.m2 import MddfEntry  # noqa: E402
from wowread.storage import CascStorage  # noqa: E402

MAPS = ((0, "azeroth"), (1, "kalimdor"), (2991, "2991"))


def main() -> int:
    """Print the per-map and world species census.

    Returns:
        Process exit code.
    """
    settings = Settings(
        wow_root=Path(r"G:\BattleNet\World of Warcraft"),
        wow_product="wowf",
        tiles_dir=Path(r"C:\Users\TitoS\AppData\Local\Temp\opencode\wowmap-cache"),
        cache_dir=Path(r"C:\Users\TitoS\AppData\Local\Temp\opencode\wowmap-cache"),
        database_url=None,
    )
    validate_layout(LAYOUT)
    entries_by_fdid: dict[int, MddfEntry] = {}
    with CascStorage(settings.wow_root, settings.wow_product) as storage:
        listfile_path = ensure_listfile(settings)
        for map_id, map_name in MAPS:
            started = time.time()
            listfile = _load_buildings_listfile(listfile_path, map_name)
            stats = BuildingsStats()
            _, m2_by_uid = _scan_map_objects(
                storage, listfile, map_id, map_name, placement_of(map_id), stats
            )
            for entry in m2_by_uid.values():
                fdid = entry.file_data_id
                if fdid is None and entry.name_path is not None:
                    fdid = listfile.fdid_of(entry.name_path)
                if fdid is not None and fdid > 0:
                    entries_by_fdid.setdefault(int(fdid), entry)
            print(
                f"map {map_id}: placements={len(m2_by_uid)} uniqueM2={len(entries_by_fdid)} "
                f"scan={time.time() - started:.1f}s",
                flush=True,
            )

        m2_cache: dict[int, object | None] = {}
        stats = BuildingsStats()
        total = len(entries_by_fdid)
        foliage_paths = 0
        alpha = 0
        sane = 0
        available = 0
        foliage = 0
        started = time.time()
        for index, (fdid, entry) in enumerate(sorted(entries_by_fdid.items()), start=1):
            paths = listfile.paths_of([fdid])
            path = paths.get(fdid) or entry.name_path or ""
            if not is_foliage_path(path):
                if index % 500 == 0:
                    print(f"parsed {index}/{total} ({time.time() - started:.0f}s)", flush=True)
                continue
            foliage_paths += 1
            asset = _load_m2_asset(storage, listfile, entry, m2_cache, stats)  # type: ignore[arg-type]
            if asset is not None and asset.alpha_texture_fdids:
                alpha += 1
                if asset.raw_extent >= 4.0 and 40 <= asset.raw_triangles <= 12000:
                    sane += 1
                    usable = 0
                    for texture_fdid in asset.alpha_texture_fdids:
                        try:
                            storage.read_fdid(texture_fdid)
                            usable += 1
                        except Exception:  # noqa: BLE001 - missing remote-only textures are expected
                            continue
                    if usable:
                        available += 1
                        foliage += 1
            if index % 500 == 0:
                print(
                    f"parsed {index}/{total} ({time.time() - started:.0f}s) "
                    f"alpha={alpha} sane={sane} available={available}",
                    flush=True,
                )
        print(
            json_line(
                {
                    "uniqueM2": total,
                    "foliagePaths": foliage_paths,
                    "withAlpha": alpha,
                    "saneFoliage": sane,
                    "withLocalTexture": available,
                    "bakeableFoliage": foliage,
                    "seconds": round(time.time() - started, 1),
                }
            ),
            flush=True,
        )
    return 0


def json_line(values: dict[str, int | float]) -> str:
    """Render a compact one-line JSON object.

    Args:
        values: Values to serialize.

    Returns:
        A single-line JSON string.
    """
    import json

    return json.dumps(values, separators=(",", ":"))


if __name__ == "__main__":
    raise SystemExit(main())
