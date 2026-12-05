"""Count unique foliage species (M2 FileDataIDs) per map from the deduplicated MDDF placements.

This is a read-only measurement for the foliage-impostor LOD budget; it does not bake or write tiles.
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
    _scan_map_objects,
)
from wowmap_import.settings import Settings  # noqa: E402
from wowmap_import.terrain import ensure_listfile  # noqa: E402
from wowmap_import.world import LAYOUT, placement_of, validate_layout  # noqa: E402
from wowread.storage import CascStorage  # noqa: E402

MAPS = ((0, "azeroth"), (1, "kalimdor"), (2991, "2991"))


def main() -> int:
    """Scan each map and print the unique M2 FileDataID count.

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
    all_fdids: set[int] = set()
    with CascStorage(settings.wow_root, settings.wow_product) as storage:
        listfile_path = ensure_listfile(settings)
        for map_id, map_name in MAPS:
            started = time.time()
            listfile = _load_buildings_listfile(listfile_path, map_name)
            stats = BuildingsStats()
            _, m2_by_uid = _scan_map_objects(
                storage, listfile, map_id, map_name, placement_of(map_id), stats
            )
            fdids = set()
            for entry in m2_by_uid.values():
                fdid = entry.file_data_id
                if fdid is None and entry.name_path is not None:
                    fdid = listfile.fdid_of(entry.name_path)
                if fdid is not None and fdid > 0:
                    fdids.add(int(fdid))
            all_fdids |= fdids
            print(
                f"map {map_id} ({map_name}): placements={len(m2_by_uid)} uniqueM2={len(fdids)} "
                f"scan={time.time() - started:.1f}s",
                flush=True,
            )
    print(f"world: unique M2 FileDataIDs={len(all_fdids)}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
