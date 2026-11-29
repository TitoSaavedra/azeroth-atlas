# Read-only: for each group FID of a WMO root (base groups and LOD-extra groups from GFID), decodes
# the group in memory and reports vertex/triangle counts from the MOVT/MOVI chunk sizes. Nothing is written.
# usage: python -I wmo_group_stats.py <WoW folder> <product> <root fid>
import os, struct, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import casc_probe as cp

folder, product, root_fid = sys.argv[1], sys.argv[2], int(sys.argv[3])
inst = cp.Install(folder, product)
found = inst.parse_root_for({root_fid})
ck = next((c for m, c in found[root_fid] if m & cp.LOCALES["enUS"]), found[root_fid][0][1])
d = cp.blte_full(inst.read_ekey(inst.ekey_of(ck)))
n_groups = struct.unpack_from("<I", d, d.find(b"DHOM") + 12)[0]
gpos = d.find(b"DIFG")
fids = list(struct.unpack_from("<%dI" % (struct.unpack_from("<I", d, gpos + 4)[0] // 4), d, gpos + 8))
sets = {"base": fids[:n_groups], "lod": fids[n_groups:]}
out = {}
for label, lst in sets.items():
    rows = []
    for fid in lst:
        if fid == 0:
            continue
        found2 = inst.parse_root_for({fid}).get(fid)
        if not found2:
            continue
        ck2 = next((c for m, c in found2 if m & cp.LOCALES["enUS"]), found2[0][1])
        ek = inst.ekey_of(ck2)
        if ek[:9] not in inst.index:
            continue
        g = cp.blte_full(inst.read_ekey(ek))
        verts = tris = 0
        pos = 0
        # group file: MVER, then MOGP (which holds the sub-chunks after a 68-byte MOGP header)
        while pos + 8 <= len(g):
            magic = g[pos:pos + 4][::-1]
            size = struct.unpack_from("<I", g, pos + 4)[0]
            if magic == b"MOGP":
                sub, spos, end = None, pos + 8 + 68, pos + 8 + size
                while spos + 8 <= end:
                    sm = g[spos:spos + 4][::-1]
                    ss = struct.unpack_from("<I", g, spos + 4)[0]
                    if sm == b"MOVT":
                        verts = ss // 12
                    if sm == b"MOVI":
                        tris = ss // 6
                    spos += 8 + ss
                break
            pos += 8 + size
        rows.append((fid, verts, tris, len(ek)))
    out[label] = rows
    tot_v = sum(r[1] for r in rows)
    tot_t = sum(r[2] for r in rows)
    print("%s groups decoded=%d total_verts=%d total_tris=%d" % (label, len(rows), tot_v, tot_t))
    print("  first 5:", [(r[0], r[1], r[2]) for r in rows[:5]])
