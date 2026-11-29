# Read-only: for WMO roots with numLod >= 2, compares the triangle count of each base group with its
# LOD-1 group (GFID entries nGroups..2*nGroups-1). Groups are decoded in memory; nothing is written.
# usage: python -I wmo_lod_ratio.py <WoW folder> <product> <root fid> [<root fid> ...]
import os, struct, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import casc_probe as cp

folder, product = sys.argv[1], sys.argv[2]
roots = [int(x) for x in sys.argv[3:]]
inst = cp.Install(folder, product)

def tris_of(fid):
    found = inst.parse_root_for({fid}).get(fid)
    if not found:
        return None
    ck = next((c for m, c in found if m & cp.LOCALES["enUS"]), found[0][1])
    ek = inst.ekey_of(ck)
    if ek[:9] not in inst.index:
        return None
    g = cp.blte_full(inst.read_ekey(ek))
    pos = 0
    while pos + 8 <= len(g):
        magic = g[pos:pos + 4][::-1]
        size = struct.unpack_from("<I", g, pos + 4)[0]
        if magic == b"MOGP":
            spos, end, tris = pos + 8 + 68, pos + 8 + size, 0
            while spos + 8 <= end:
                if g[spos:spos + 4][::-1] == b"MOVI":
                    tris = struct.unpack_from("<I", g, spos + 4)[0] // 6
                spos += 8 + struct.unpack_from("<I", g, spos + 4)[0]
            return tris
        pos += 8 + size
    return None

for root in roots:
    d = cp.blte_full(inst.read_ekey(inst.ekey_of(next(c for m, c in inst.parse_root_for({root})[root] if m & cp.LOCALES["enUS"]))))
    n = struct.unpack_from("<I", d, d.find(b"DHOM") + 12)[0]
    num_lod = struct.unpack_from("<H", d, d.find(b"DHOM") + 8 + 62)[0]
    gpos = d.find(b"DIFG")
    fids = list(struct.unpack_from("<%dI" % (struct.unpack_from("<I", d, gpos + 4)[0] // 4), d, gpos + 8))
    base_all = sum((tris_of(fids[i]) or 0) for i in range(n))
    parts = []
    for k in range(1, num_lod):
        base_p = lod_t = paired = 0
        for i in range(n):
            lf = fids[k * n + i]
            if not lf:
                continue
            lt = tris_of(lf)
            if lt is None:
                continue
            base_p += tris_of(fids[i]) or 0
            lod_t += lt
            paired += 1
        parts.append("lod%d: paired_groups=%d tris=%d base_paired=%d ratio=%s" % (k, paired, lod_t, base_p, ("%.2f" % (lod_t / base_p)) if base_p else "n/a"))
    print("root %d numLod=%d groups=%d base_tris=%d | %s" % (root, num_lod, n, base_all, " | ".join(parts)))
