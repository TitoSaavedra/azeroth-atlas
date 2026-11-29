import os, struct, sys
D = "G:/BattleNet/World of Warcraft/Data/data"
f = sys.argv[1] if len(sys.argv) > 1 else "0000000071.idx"
p = os.path.join(D, f)
b = open(p, "rb").read()
print("size", len(b), "len%4096", len(b) % 4096)
print("head", b[:0x40].hex(" "))
print("tail", b[-0x40:].hex(" "))
hhs = struct.unpack_from("<I", b, 0)[0]
ver = struct.unpack_from("<H", b, 8)[0]
print("hashsize", hhs, "version", ver, "bucket", b[10], "extra", b[11], "spec", b[12:16].hex(), "u64@0x10", struct.unpack_from("<Q", b, 0x10)[0] if True else 0)
ents_size = struct.unpack_from("<I", b, 0x20)[0]
print("entries_size@0x20", ents_size, "hash@0x24", hex(struct.unpack_from("<I", b, 0x24)[0]))
