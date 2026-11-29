"""Show where a FileDataID lives in local CASC and what bytes sit there (read-only).

Usage: uv run --project importer python inspect_fdid.py "<wow root>" <fdid> [<fdid> ...]
"""
import sys
from pathlib import Path
from wowread.storage import CascStorage

root, fdids = Path(sys.argv[1]), [int(a) for a in sys.argv[2:]]
with CascStorage(root, "wowf") as s:
    ekeys = s.locate_fdids(fdids)
    for fdid in fdids:
        ekey = ekeys.get(fdid)
        loc = s._index.find(ekey) if ekey else None
        print("fdid", fdid, "ekey", ekey.hex() if ekey else None, "loc", loc)
        if loc:
            raw = bytes(s._archives.read(loc))
            print("  len", len(raw), "head", raw[:40].hex(), "zero?", raw.count(0) == len(raw))
