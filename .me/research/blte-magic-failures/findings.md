# Findings: archive entries without the 30-byte local header

Date: 2026-11-29. Client build 1.60.1.71139 (`wowf`).

- **Symptom:** the first real import wrote 694 of 736 terrain tiles. The other 42 failed with "stream does not start
  with the BLTE magic".
- **Evidence:** FDID 204593 (x35 y26) sits in `data.031` at offset 441586723, size 87696. `BLTE` starts exactly at
  that offset, and the 32 bytes before it are zero. Its header is 0x24 bytes with one chunk of 87660 bytes, and
  36 + 87660 = 87696, which is the index size. So for these entries the index offset points straight at BLTE and the
  size is the BLTE size, with no local header.
- **Fix:** `wowread` checks the magic at the offset. If `BLTE` is there, it reads `size` bytes from the offset.
  Otherwise it reads the 30-byte header first, with BLTE at +30 and a size that includes the header. Anything else is
  a `FormatError` naming the archive and offset.
- **Result:** the second run wrote 736 of 736 tiles in 14 s, with no warnings.
- **Probes:** `scripts/inspect_fdid.py` and `scripts/dump_around.py`.
