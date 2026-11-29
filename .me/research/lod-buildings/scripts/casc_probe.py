# Read-only presence probe for file IDs in a local CASC install. Pure Python (no numpy).
# Logic follows OpenMap tools/casc/casc.py (MIT, upstream): build key -> config -> encoding -> root -> index.
# Reads only the index, encoding and root tables; file contents are read only for --type probes
# (first BLTE chunk, decoded in memory and discarded; only the 4-byte magic is kept).
# usage: python -I casc_probe.py <WoW folder> <product> <fids.tsv> <out.tsv> [--type]
#   fids.tsv: one "fid<TAB>path" per line (path optional)
import os, struct, sys, zlib, bisect, json

LOCALES = {"enUS": 0x2, "koKR": 0x4, "frFR": 0x10, "deDE": 0x20, "zhCN": 0x40, "esES": 0x80,
           "zhTW": 0x100, "enGB": 0x200, "esMX": 0x1000, "ruRU": 0x2000, "ptBR": 0x4000, "itIT": 0x8000}
NO_NAMES = 0x10000000
RENAMED = {"wowf": ("wow_classic_beta",), "wow_classic_beta": ("wowf",)}


def log(event, **kw):
    kw["event"] = event
    print(json.dumps(kw, ensure_ascii=False), file=sys.stderr, flush=True)


def build_key(folder, product):
    lines = open(os.path.join(folder, ".build.info"), encoding="utf-8").read().splitlines()
    names = [h.split("!")[0] for h in lines[0].split("|")]
    rows = [dict(zip(names, line.split("|"))) for line in lines[1:]]
    for name in (product,) + RENAMED.get(product, ()):
        for row in rows:
            if row.get("Product") == name and row.get("Active", "1") == "1":
                return row["Build Key"]
    raise KeyError("no product %s" % product)


def read_config(data, key):
    p = os.path.join(data, "config", key[0:2], key[2:4], key)
    out = {}
    for line in open(p, encoding="utf-8"):
        if " = " in line:
            k, v = line.split(" = ", 1)
            out[k.strip()] = v.strip()
    return out


def load_indices(data):
    newest = {}
    d = os.path.join(data, "data")
    for f in os.listdir(d):
        if f.endswith(".idx") and len(f) == 14:
            bucket, version = f[:2], int(f[2:10], 16)
            if version >= newest.get(bucket, (-1, ""))[0]:
                newest[bucket] = (version, f)
    index = {}
    for _, f in newest.values():
        b = open(os.path.join(d, f), "rb").read()
        hsize = struct.unpack_from("<I", b, 0)[0]
        _, _, _, size_len, off_len, key_len, off_bits = struct.unpack_from("<HBBBBBB", b, 8)
        pos = (8 + hsize + 15) & ~15
        length = struct.unpack_from("<I", b, pos)[0]
        pos += 8
        n = key_len + off_len + size_len
        mask = (1 << off_bits) - 1
        for i in range(pos, pos + length - n + 1, n):
            key = b[i:i + key_len]
            if key in index:
                continue
            off = int.from_bytes(b[i + key_len:i + key_len + off_len], "big")
            size = int.from_bytes(b[i + key_len + off_len:i + n], "little")
            index[key] = (off >> off_bits, off & mask, size)
    log("index", buckets=len(newest), entries=len(index))
    return index


def blte_full(data):
    if data[:4] != b"BLTE":
        raise ValueError("not BLTE")
    header = struct.unpack_from(">I", data, 4)[0]
    if header == 0:
        chunks, pos = [len(data) - 8], 8
    else:
        count = int.from_bytes(data[9:12], "big")
        chunks = [struct.unpack_from(">I", data, 12 + i * 24)[0] for i in range(count)]
        pos = header
    out = bytearray()
    for size in chunks:
        c = data[pos:pos + size]
        pos += size
        if c[:1] == b"N":
            out += c[1:]
        elif c[:1] == b"Z":
            out += zlib.decompress(c[1:])
        else:
            raise ValueError("unsupported BLTE mode %r" % c[:1])
    return bytes(out)


class Install:
    def __init__(self, folder, product):
        self.data = os.path.join(folder, "Data")
        key = build_key(folder, product)
        cfg = read_config(self.data, key)
        log("build", key=key, build_name=cfg.get("build-name"))
        self.index = load_indices(self.data)
        enc = blte_full(self.read_ekey(bytes.fromhex(cfg["encoding"].split()[1])))
        self.parse_encoding(enc)
        log("encoding", pages=len(self.firsts), ckey_len=self.ck, ekey_len=self.ek)
        root_ckey = bytes.fromhex(cfg["root"].split()[0])
        self.root = blte_full(self.read_ekey(self.ekey_of(root_ckey)))
        log("root", bytes=len(self.root))

    def read_ekey(self, ekey):
        archive, offset, size = self.index[ekey[:9]]
        with open(os.path.join(self.data, "data", "data.%03d" % archive), "rb") as f:
            f.seek(offset)
            return f.read(size)[30:]

    def parse_encoding(self, d):
        if d[:2] != b"EN":
            raise ValueError("not an encoding table")
        self.ck, self.ek = d[3], d[4]
        page_kb = struct.unpack_from(">H", d, 5)[0]
        pages = struct.unpack_from(">I", d, 9)[0]
        espec = struct.unpack_from(">I", d, 18)[0]
        pos = 22 + espec
        step = self.ck + 16
        self.firsts = [d[pos + i * step:pos + i * step + self.ck] for i in range(pages)]
        self.pages0 = pos + pages * step
        self.page = page_kb * 1024
        self.enc = d

    def ekey_of(self, ckey):
        i = bisect.bisect_right(self.firsts, ckey) - 1
        if i < 0:
            raise KeyError(ckey.hex())
        d, p = self.enc, self.pages0 + i * self.page
        end = p + self.page
        while p < end:
            n = d[p]
            if n == 0:
                break
            if d[p + 6:p + 6 + self.ck] == ckey:
                return d[p + 6 + self.ck:p + 6 + self.ck + self.ek]
            p += 6 + self.ck + self.ek * n
        raise KeyError(ckey.hex())

    def parse_root_for(self, targets):
        """fid -> list of (locale_mask, ckey) for fids in targets"""
        d = self.root
        found = {}
        if d[:4] == b"TSFM":
            hsize, version = struct.unpack_from("<II", d, 4)
            if hsize > 1000:
                hsize, version = 12, 0
            pos = hsize
        else:
            pos, version = 0, -1
        while pos + 12 <= len(d):
            num = struct.unpack_from("<I", d, pos)[0]
            if version == 2:
                locale, f1, f2 = struct.unpack_from("<III", d, pos + 4)
                flags = f1 | f2 | (d[pos + 16] << 17)
                pos += 17
            else:
                flags, locale = struct.unpack_from("<II", d, pos + 4)
                pos += 12
            deltas = struct.unpack_from("<%di" % num, d, pos)
            pos += 4 * num
            ids, cur = [], -1
            for dl in deltas:
                cur += dl + 1
                ids.append(cur)
            if version >= 0:
                ck_base = pos
                pos += 16 * num
                if not flags & NO_NAMES:
                    pos += 8 * num
                stride = 16
            else:
                ck_base, stride = pos, 24
                pos += 24 * num
            for i, fid in enumerate(ids):
                if fid in targets:
                    o = ck_base + i * stride
                    found.setdefault(fid, []).append((locale, d[o:o + 16]))
        return found

    def probe_type(self, ekey):
        """first BLTE chunk only: decoded size (if the BLTE header lists it) and the 4-byte magic"""
        archive, offset, size = self.index[ekey[:9]]
        with open(os.path.join(self.data, "data", "data.%03d" % archive), "rb") as f:
            base = offset + 30
            f.seek(base)
            hdr = f.read(8)
            if hdr[:4] != b"BLTE":
                return {"blte": "no BLTE magic"}
            hsize = struct.unpack_from(">I", hdr, 4)[0]
            if hsize == 0:
                chunk_start, csize0, total = base + 8, size - 38, None
            else:
                f.seek(base)
                table = f.read(hsize)
                count = int.from_bytes(table[9:12], "big")
                csize0 = struct.unpack_from(">I", table, 12)[0]
                total = sum(struct.unpack_from(">I", table, 12 + i * 24 + 4)[0] for i in range(count))
                chunk_start = base + hsize
            f.seek(chunk_start)
            c = f.read(csize0)
        mode = c[:1]
        if mode == b"E":
            return {"blte": "encrypted chunk", "decoded": total}
        if mode == b"N":
            payload = c[1:]
        elif mode == b"Z":
            payload = zlib.decompress(c[1:])
        else:
            return {"blte": "mode %r" % mode}
        return {"blte": "ok", "decoded": total if total is not None else len(payload),
                "magic": payload[:4].decode("latin-1")}


def main():
    folder, product, fids_path, out_path = sys.argv[1:5]
    do_type = "--type" in sys.argv[5:]
    targets = {}
    with open(fids_path, encoding="utf-8") as f:
        for line in f:
            parts = line.rstrip("\n").split("\t")
            if parts[0].strip().isdigit():
                targets[int(parts[0])] = parts[1] if len(parts) > 1 else ""
    log("targets", n=len(targets))
    inst = Install(folder, product)
    found = inst.parse_root_for(set(targets))
    log("root_scan", found=len(found))
    cols = ["fid", "path", "inRoot", "locales", "inEncoding", "inLocalIndex", "encBytes", "decoded", "magic", "note"]
    with open(out_path, "w", encoding="utf-8") as f:
        f.write("\t".join(cols) + "\n")
        for fid in sorted(targets):
            row = dict.fromkeys(cols, "")
            row.update(fid=fid, path=targets[fid], inRoot=False, inEncoding=False, inLocalIndex=False)
            if fid not in found:
                row["note"] = "not in root"
            else:
                row["inRoot"] = True
                mask = 0
                for m, _ in found[fid]:
                    mask |= m
                row["locales"] = ",".join(n for n, b in LOCALES.items() if mask & b)
                ck = next((c for m, c in found[fid] if m & LOCALES["enUS"]), found[fid][0][1])
                try:
                    ek = inst.ekey_of(ck)
                    row["inEncoding"] = True
                    if ek[:9] in inst.index:
                        row["inLocalIndex"] = True
                        row["encBytes"] = inst.index[ek[:9]][2] - 30
                        if do_type:
                            p = inst.probe_type(ek)
                            row["decoded"] = p.get("decoded", "")
                            row["magic"] = p.get("magic", "")
                            row["note"] = p.get("blte", "")
                    else:
                        row["note"] = "not in local archive index"
                except KeyError:
                    row["note"] = "ckey not in encoding"
            f.write("\t".join(str(row[c]) for c in cols) + "\n")
    log("done", out=out_path)


if __name__ == "__main__":
    main()
