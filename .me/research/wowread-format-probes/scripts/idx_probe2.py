import os, struct
D = "G:/BattleNet/World of Warcraft/Data/data"
def bucket(k):
    x = 0
    for c in k[:9]: x ^= c
    return (x & 0xF) ^ (x >> 4)
for f in ["0000000071.idx", "0100000076.idx", "0f0000007e.idx"]:
    b = open(os.path.join(D, f), "rb").read()
    n = struct.unpack_from("<I", b, 0x20)[0] // 18
    bk = b[10]
    for start in (0x28, 0x30):
        ok_sort = True; ok_bucket = 0; prev = None
        ents = []
        for i in range(n):
            o = start + i * 18
            key = b[o:o+9]; off = int.from_bytes(b[o+9:o+14], "big"); size = struct.unpack_from("<I", b, o+14)[0]
            ents.append((key, off, size))
            if prev is not None and key < prev: ok_sort = False
            prev = key
            if bucket(key) == bk: ok_bucket += 1
        print(f, "start", hex(start), "sorted", ok_sort, "bucket_ok", ok_bucket, "/", n, "first", ents[0][0].hex(), ents[0][1] >> 30, ents[0][1] & ((1<<30)-1), ents[0][2])
    tail_nonzero = sum(1 for c in b[start + n*18:] if c)
    print("  nonzero bytes after entries:", tail_nonzero)
