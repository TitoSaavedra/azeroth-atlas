"""Compare the image sizes the client ships per ADT: minimap vs map texture (read-only).

Usage: uv run --project importer python texture_sizes.py "<wow root>" <wdt fdid> <x> <y> [<x> <y> ...]
"""
import sys
from dataclasses import fields
from pathlib import Path

from wowread.blp import decode_blp
from wowread.storage import CascStorage
from wowread.wdt import maid_index, parse_maid

root, wdt_fdid = Path(sys.argv[1]), int(sys.argv[2])
coords = list(zip(map(int, sys.argv[3::2]), map(int, sys.argv[4::2])))
with CascStorage(root, "wowf") as s:
    maid = parse_maid(s.read_fdid(wdt_fdid))
    for x, y in coords:
        entry = maid[maid_index(x, y)]
        print(f"ADT {x}_{y}")
        for f in fields(entry):
            fdid = getattr(entry, f.name)
            if not fdid or "tex" not in f.name.lower() and "minimap" not in f.name.lower():
                continue
            try:
                raw = s.read_fdid(fdid)
                if raw[:4] == b"BLP2":
                    img = decode_blp(raw)
                    print(f"  {f.name:22} fdid {fdid:>8}  BLP {img.size[0]}x{img.size[1]}  {len(raw)} bytes")
                else:
                    print(f"  {f.name:22} fdid {fdid:>8}  {raw[:4]!r} {len(raw)} bytes")
            except Exception as exc:  # probe: report and continue
                print(f"  {f.name:22} fdid {fdid:>8}  error {type(exc).__name__}: {exc}")
