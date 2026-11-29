# Sanity check of the root parser in casc_probe.py: walks every block and reports whether the
# parse ends exactly at the end of the root buffer (a misaligned parse would not).
import os, struct, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import casc_probe as cp

folder, product = sys.argv[1], sys.argv[2]
inst = cp.Install(folder, product)
d = inst.root
print("root head:", d[:24].hex(" "))
if d[:4] == b"TSFM":
    hsize, version = struct.unpack_from("<II", d, 4)
    if hsize > 1000:
        hsize, version = 12, 0
    pos = hsize
else:
    pos, version = 0, -1
print("header hsize=%d version=%d" % (hsize if d[:4] == b"TSFM" else 0, version))
blocks, entries, locales = 0, 0, {}
while pos + 12 <= len(d):
    num = struct.unpack_from("<I", d, pos)[0]
    if version == 2:
        locale, f1, f2 = struct.unpack_from("<III", d, pos + 4)
        flags = f1 | f2 | (d[pos + 16] << 17)
        pos += 17
    else:
        flags, locale = struct.unpack_from("<II", d, pos + 4)
        pos += 12
    pos += 4 * num
    if version >= 0:
        pos += 16 * num
        if not flags & cp.NO_NAMES:
            pos += 8 * num
    else:
        pos += 24 * num
    blocks += 1
    entries += num
    locales[hex(locale)] = locales.get(hex(locale), 0) + num
print("blocks=%d entries=%d end_pos=%d root_len=%d exact=%s" % (blocks, entries, pos, len(d), pos == len(d)))
print("entries per locale mask:", locales)
