"""Hex-dump bytes around an archive offset to see where the BLTE magic really is (read-only).

Usage: python -I dump_around.py "<wow root>" <archive> <offset>
"""
import sys
from pathlib import Path

root, archive, offset = Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
with open(root / "Data" / "data" / f"data.{archive:03d}", "rb") as f:
    f.seek(offset - 32)
    buf = f.read(112)
for i in range(0, len(buf), 16):
    print(f"{i - 32:+5d}", buf[i:i + 16].hex(" "))
print("BLTE at", buf.find(b"BLTE") - 32)
