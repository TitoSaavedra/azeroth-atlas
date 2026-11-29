import os, struct
D = "G:/BattleNet/World of Warcraft/Data/data"
b = open(os.path.join(D, "0000000071.idx"), "rb").read()
n = struct.unpack_from("<I", b, 0x20)[0] // 18
ents = []
for i in range(n):
    o = 0x28 + i * 18
    key = b[o:o+9]; v = int.from_bytes(b[o+9:o+14], "big"); size = struct.unpack_from("<I", b, o+14)[0]
    ents.append((key.hex(), v >> 30, v & ((1<<30)-1), size))
# sample a few entries with nonzero size
sample = [e for e in ents if e[3] > 0][:3] + ents[-2:]
for key, arc, off, size in sample:
    with open(os.path.join(D, "data.%03d" % arc), "rb") as fh:
        fh.seek(off)
        hdr = fh.read(30)
        blte = fh.read(8)
    print("key", key, "arc", arc, "off", off, "size", size)
    print("  hdr", hdr.hex(" "))
    print("  u32@0x10 LE", struct.unpack_from("<I", hdr, 0x10)[0], "BE", struct.unpack_from(">I", hdr, 0x10)[0], " blte", blte[:8].hex(" "))
