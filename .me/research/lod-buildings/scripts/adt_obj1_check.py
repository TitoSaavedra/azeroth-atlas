# Read-only: decodes an _obj1.adt in memory, lists its top-level chunks and sizes, and resolves the
# FileDataIDs in MLMX (LOD WMO names) and MLDX (LOD M2 names) against the local root and the listfile.
# usage: python -I adt_obj1_check.py <WoW folder> <product> <obj1 fid> <listfile.csv>
import os, struct, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import casc_probe as cp

folder, product, fid, listfile = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
names = {}
with open(listfile, encoding="utf-8") as f:
    for line in f:
        a, _, b = line.rstrip("\n").partition(";")
        if a.isdigit():
            names[int(a)] = b
inst = cp.Install(folder, product)
found = inst.parse_root_for({fid})
ck = next((c for m, c in found[fid] if m & cp.LOCALES["enUS"]), found[fid][0][1])
d = cp.blte_full(inst.read_ekey(inst.ekey_of(ck)))
chunks, pos, data = [], 0, {}
while pos + 8 <= len(d):
    magic = d[pos:pos + 4][::-1].decode("latin-1")
    size = struct.unpack_from("<I", d, pos + 4)[0]
    chunks.append("%s:%d" % (magic, size))
    data.setdefault(magic, (pos + 8, size))
    pos += 8 + size
print("chunks:", " ".join(chunks))
for magic in ("MLMX", "MLDX"):
    if magic in data:
        off, size = data[magic]
        ids = struct.unpack_from("<%dI" % (size // 4), d, off)
        found_ids = inst.parse_root_for(set(ids))
        local = 0
        for x in ids:
            if x in found_ids:
                ck2 = next((c for m, c in found_ids[x] if m & cp.LOCALES["enUS"]), found_ids[x][0][1])
                if inst.ekey_of(ck2)[:9] in inst.index:
                    local += 1
        print("%s: %d ids, in root+local=%d" % (magic, len(ids), local))
        for x in ids[:6]:
            print("   %d %s root=%s" % (x, names.get(x, "?"), x in found_ids))
