import sys, re, time
from pathlib import Path
sys.path.insert(0, "X:/Github/Personal/worktrees/wow-map/importer/importer/src")
from wowread.listfile import ensure_downloaded, Listfile
from wowread.storage import CascStorage
from wowread.wdt import parse_maid, maid_index
from wowread.blp import decode_blp
cache = Path("C:/Users/TitoS/AppData/Local/Temp/claude/23c6c50aadd36052/6173cba5-4b59-498c-ad61-089d01290be9/scratchpad/importer-run/cache/listfile/community-listfile.csv")
t = time.time()
ensure_downloaded(cache)
print("download/cache secs", round(time.time()-t,1), "size MB", round(cache.stat().st_size/1e6,1))
lf = Listfile.load(cache, path_filter=lambda p: p.startswith("world/maps/azeroth/"))
print("azeroth entries", len(lf), "wdt", lf.fdid_of("world/maps/azeroth/azeroth.wdt"))
st = CascStorage(Path("G:/BattleNet/World of Warcraft"), "wowf")
wdt_fdid = lf.fdid_of("world/maps/azeroth/azeroth.wdt")
ek = st.locate_fdids([wdt_fdid])
wdt = st.read_ekey(ek[wdt_fdid])
recs = parse_maid(wdt)
pat = re.compile(r"azeroth_(\d+)_(\d+)\.adt$")
adt_fdids = [r.root_adt for r in recs if r and r.root_adt]
names = lf.paths_of(adt_fdids)
print("non-empty records", sum(1 for r in recs if r), "root adt with name", len(names), "of", len(adt_fdids))
yx = xy = other = 0; samples = []
for i, r in enumerate(recs):
    if not r or r.root_adt not in names: continue
    m = pat.search(names[r.root_adt])
    if not m: other += 1; continue
    X, Y = int(m.group(1)), int(m.group(2))
    if i == Y*64 + X: yx += 1
    if i == X*64 + Y: xy += 1
    if len(samples) < 6: samples.append((i, X, Y, i//64, i%64))
print("index==Y*64+X:", yx, " index==X*64+Y:", xy, " other names:", other)
print("samples (i, X, Y, i//64, i%64):", samples)
mm = [(r.minimap_texture) for r in recs if r and r.minimap_texture]
print("minimap fdids nonzero", len(mm))
