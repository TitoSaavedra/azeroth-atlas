# Findings: CASC format details checked while writing wowread

Date: 2026-11-29. Client build 1.60.1.71139 (`wowf`). These are throwaway read-only probes, in `scripts/`. `wowread`
is the real code, and it doesn't copy from them.

## Where the client differs from wowdev.wiki, or the wiki is silent
- **`.idx` bucket:** the bucket is the byte that forms the first two hex characters of the file name, so `0f...` is
  bucket 15. The wiki says it is only the first character. It matches the header byte at 0x0A.
- **Index entries:** they start at 0x28. The offset points at the archive's 30-byte header, and the BLTE data starts
  at +30. The index `size` includes that header.
- **Root:** it is `TSFM` with a 24-byte header and 17-byte v2 blocks. `unk2` carries the NoNameHash bit.
- **Locale masks:** this build uses 0x173F6 for "all locales", not 0xFFFFFFFF. The esMX bit (0x1000) comes from the
  wiki and is unverified.

## Verified
- The root walk covers 2,433,307 records, which matches the header total.
- **Map 0 (azeroth) WDT `MAID`:** 736 populated entries. Index `Y*64 + X` matches `azeroth_X_Y.adt` for all 736 of
  them. All 736 minimap textures resolve through encoding and root. The sampled BLPs decode to 512×512 RGBA.
