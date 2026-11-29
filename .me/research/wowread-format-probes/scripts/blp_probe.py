import sys, re, time
from pathlib import Path
sys.path.insert(0, "X:/Github/Personal/worktrees/wow-map/importer/importer/src")
from wowread.listfile import Listfile
from wowread.storage import CascStorage
from wowread.wdt import parse_maid, maid_index
from wowread.blp import decode_blp
from wowread.errors import WowReadError
cache = Path("C:/Users/TitoS/AppData/Local/Temp/claude/23c6c50aadd36052/6173cba5-4b59-498c-ad61-089d01290be9/scratchpad/importer-run/cache/listfile/community-listfile.csv")
lf = Listfile.load(cache, path_filter=lambda p: p.startswith("world/maps/azeroth/"))
st = CascStorage(Path("G:/BattleNet/World of Warcraft"), "wowf")
wdt_fdid = lf.fdid_of("world/maps/azeroth/azeroth.wdt")
recs = parse_maid(st.read_fdid(wdt_fdid))
pat = re.compile(r"azeroth_(\d+)_(\d+)\.adt$")
sample = [(r, pat.search(lf.paths_of([r.root_adt])[r.root_adt])) for r in recs if r][:1]
picks = [r for r in recs if r][::150][:4]
t = time.time(); ok = 0; errs = {}
ekeys = st.locate_fdids([r.minimap_texture for r in recs if r])
print("minimap fdids located", len(ekeys), "of", sum(1 for r in recs if r), "secs", round(time.time()-t,2))
for r in picks:
    try:
        img = decode_blp(st.read_ekey(ekeys[r.minimap_texture]))
        ok += 1
        print("decoded", r.minimap_texture, img.size, img.mode)
    except WowReadError as e:
        errs[type(e).__name__] = errs.get(type(e).__name__, 0) + 1
        print("error", r.minimap_texture, type(e).__name__, e)
print("ok", ok, "errors", errs)
