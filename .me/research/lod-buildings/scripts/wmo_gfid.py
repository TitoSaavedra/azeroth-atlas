# Read-only: lists the GFID (group file ID) table of a WMO root, checks each group FID against the
# root/encoding/local index, and prints the group FIDs split by LOD level. Nothing is written to disk.
# usage: python -I wmo_gfid.py <WoW folder> <product> <root fid>
import os, struct, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import casc_probe as cp

folder, product, root_fid = sys.argv[1], sys.argv[2], int(sys.argv[3])
inst = cp.Install(folder, product)
found = inst.parse_root_for({root_fid})
ck = next((c for m, c in found[root_fid] if m & cp.LOCALES["enUS"]), found[root_fid][0][1])
d = cp.blte_full(inst.read_ekey(inst.ekey_of(ck)))
mohd_pos = d.find(b"DHOM")
n_groups = struct.unpack_from("<I", d, mohd_pos + 8 + 4)[0]
gpos = d.find(b"DIFG")
gsize = struct.unpack_from("<I", d, gpos + 4)[0]
fids = list(struct.unpack_from("<%dI" % (gsize // 4), d, gpos + 8))
print("nGroups=%d GFID entries=%d (per LOD level: %s)" % (n_groups, len(fids), len(fids) / max(n_groups, 1)))
groups = fids[:n_groups]
lod_groups = fids[n_groups:]
tf = set(fids)
f2 = inst.parse_root_for(tf)
def status(fid):
    if fid == 0:
        return "zero"
    if fid not in f2:
        return "not-in-root"
    ck2 = next((c for m, c in f2[fid] if m & cp.LOCALES["enUS"]), f2[fid][0][1])
    ek = inst.ekey_of(ck2)
    return "in-root,local" if ek[:9] in inst.index else "in-root,not-local"
for label, lst in (("base", groups), ("lod-extra", lod_groups)):
    st = {}
    for fid in lst:
        s = status(fid)
        st[s] = st.get(s, 0) + 1
    print(label, len(lst), st, "first:", lst[:3], "last:", lst[-3:])
