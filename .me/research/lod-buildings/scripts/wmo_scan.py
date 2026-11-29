# Read-only: for each WMO root FID in a TSV (fid<TAB>path), reports nGroups, numLod (MOHD) and the
# number of GFID entries for roots present in this install. Decoded in memory, nothing written.
# usage: python -I wmo_scan.py <WoW folder> <product> <fids.tsv> <out.tsv>
import os, struct, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import casc_probe as cp

folder, product, tsv, out_path = sys.argv[1:5]
rows = []
with open(tsv, encoding="utf-8") as f:
    for line in f:
        p = line.rstrip("\n").split("\t")
        if p[0].isdigit():
            rows.append((int(p[0]), p[1] if len(p) > 1 else ""))
inst = cp.Install(folder, product)
found = inst.parse_root_for({fid for fid, _ in rows})
with open(out_path, "w", encoding="utf-8") as out:
    out.write("fid\tpath\tstatus\tnGroups\tnumLod\tgfidEntries\terror\n")
    for fid, path in rows:
        if fid not in found:
            continue
        ck = next((c for m, c in found[fid] if m & cp.LOCALES["enUS"]), found[fid][0][1])
        try:
            ek = inst.ekey_of(ck)
        except KeyError:
            out.write("%d\t%s\tno-encoding\t\t\t\t\n" % (fid, path))
            continue
        if ek[:9] not in inst.index:
            out.write("%d\t%s\tnot-local\t\t\t\t\n" % (fid, path))
            continue
        try:
            d = cp.blte_full(inst.read_ekey(ek))
        except Exception as e:
            out.write("%d\t%s\tlocal\t\t\t\t%s\n" % (fid, path, type(e).__name__ + ": " + str(e)[:60]))
            continue
        mpos = d.find(b"DHOM")
        if mpos < 0:
            out.write("%d\t%s\tlocal\t\t\t\tno-MOHD\n" % (fid, path))
            continue
        n_groups = struct.unpack_from("<I", d, mpos + 12)[0]
        num_lod = struct.unpack_from("<H", d, mpos + 8 + 62)[0]
        gpos = d.find(b"DIFG")
        gfid = struct.unpack_from("<I", d, gpos + 4)[0] // 4 if gpos >= 0 else 0
        out.write("%d\t%s\tlocal\t%d\t%d\t%d\t\n" % (fid, path, n_groups, num_lod, gfid))
cp.log("wmo_scan", done=out_path)
