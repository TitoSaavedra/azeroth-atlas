# Read-only: decodes the top-level chunk list and the MOHD header of WMO root files in memory.
# Prints chunk names, sizes and MOHD LOD-related fields only. Nothing is written to disk.
# usage: python -I wmo_header.py <WoW folder> <product> <fid> [<fid> ...]
import os, struct, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import casc_probe as cp

folder, product, fids = sys.argv[1], sys.argv[2], [int(x) for x in sys.argv[3:]]
inst = cp.Install(folder, product)
root_found = inst.parse_root_for(set(fids))
for fid in fids:
    if fid not in root_found:
        print("fid %d: not in root" % fid)
        continue
    ck = next((c for m, c in root_found[fid] if m & cp.LOCALES["enUS"]), root_found[fid][0][1])
    d = cp.blte_full(inst.read_ekey(inst.ekey_of(ck)))
    chunks, pos = [], 0
    while pos + 8 <= len(d):
        magic = d[pos:pos + 4][::-1].decode("latin-1")
        size = struct.unpack_from("<I", d, pos + 4)[0]
        chunks.append("%s:%d" % (magic, size))
        if magic == "MOHD":
            v = d[pos + 8:pos + 8 + 64]
            n_groups = struct.unpack_from("<I", v, 4)[0]
            flags = struct.unpack_from("<H", v, 60)[0]
            num_lod = struct.unpack_from("<H", v, 62)[0]
            mohd = "nGroups=%d flags=0x%04x numLod=%d" % (n_groups, flags, num_lod)
        pos += 8 + size
    print("fid %d decoded=%d chunks=[%s]" % (fid, len(d), " ".join(chunks)))
    print("   MOHD: %s" % mohd)
