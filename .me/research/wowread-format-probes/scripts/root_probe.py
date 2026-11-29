import sys, struct
from pathlib import Path
sys.path.insert(0, "X:/Github/Personal/worktrees/wow-map/importer/importer/src")
from wowread.storage import CascStorage
from wowread.root import _HEADER
from wowread.blte import decode_blte
from wowread.config import config_file_path
from wowread.buildinfo import parse_build_info
wow = Path("G:/BattleNet/World of Warcraft")
st = CascStorage(wow, "wowf")
print("build", st.build)
enc = st._encoding_file()
print("encoding ok")
root_ckey = st._config.first_hex("root")
root_ekey = enc.lookup(root_ckey)
print("root ekey", root_ekey and root_ekey.hex())
raw = decode_blte(st._archives.read(st._index.find(root_ekey)))
print("root decoded", len(raw), raw[:48].hex(" "))
magic, hs, ver, total, named = struct.unpack_from("<4sIIII", raw, 0)
print("magic", magic, "hs", hs, "ver", ver, "total", total, "named", named)
pos = hs
for b in range(4):
    print("block", b, "at", pos, raw[pos:pos+24].hex(" "))
    cnt = struct.unpack_from("<I", raw, pos)[0]
    if ver >= 2:
        f = struct.unpack_from("<IIIIB", raw, pos)
        print("  v2 fields", f)
        pos += 17
    else:
        f = struct.unpack_from("<II", raw, pos)
        print("  v1 fields", f, "next", raw[pos+8:pos+12].hex())
        pos += 12
    print("  count", cnt)
    pos += 4*cnt + 16*cnt + 8*cnt  # assume name hashes
