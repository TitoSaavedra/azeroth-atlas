import sys, time
from pathlib import Path
sys.path.insert(0, "X:/Github/Personal/worktrees/wow-map/importer/importer/src")
from wowread.storage import CascStorage
from wowread.root import RootFile
from wowread.blte import decode_blte
st = CascStorage(Path("G:/BattleNet/World of Warcraft"), "wowf")
t = time.time()
ekey = st._encoding_file().lookup(st._config.first_hex("root"))
root = RootFile(decode_blte(st._archives.read(st._index.find(ekey))))
recs = 0; prev = -1; monotonic_breaks = 0; flags = {}; locs = {}
for r in root.iter_records():
    recs += 1
    if r.file_data_id < prev: monotonic_breaks += 1
    prev = r.file_data_id
    flags[r.content_flags] = flags.get(r.content_flags, 0) + 1
    locs[r.locale_flags] = locs.get(r.locale_flags, 0) + 1
print("records", recs, "expected total 2433307", "last fdid", prev, "non-monotonic", monotonic_breaks, "secs", round(time.time()-t,2))
print("content flag values", {hex(k): v for k, v in sorted(flags.items(), key=lambda kv:-kv[1])[:8]})
print("locale flag values", {hex(k): v for k, v in sorted(locs.items(), key=lambda kv:-kv[1])[:10]})
