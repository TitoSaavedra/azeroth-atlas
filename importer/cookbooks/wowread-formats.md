# wowread Binary Formats and CASC Boundary

Read-only binary readers for the local WoW Forever CASC client (`importer/src/wowread/`).

## Read-only client boundary

- Never write to `WOW_ROOT` or export data back; `importer/src/wowread/archive.py` opens every archive with `"rb"` and lazily closes handles via context manager (`CascStorage` / `ArchiveReader`).
- `importer/src/wowread/` has zero logging, zero environment access, and zero database code. Callers in `importer/src/wowmap_import/` decide how to log or skip errors.
- Research probes under `.me/research/` are throwaway scripts. Never copy probe code into `importer/src/wowread/` and never commit Blizzard data or the community listfile.
- All package exceptions live in `importer/src/wowread/errors.py` and subclass `WowReadError`:
  - `FormatError`: truncated bytes, wrong magic, unsupported version, or inconsistent sizes.
  - `MissingFileError`: key, FileDataID, or path missing from local storage.
  - `EncryptedBlockError`: BLTE mode `E` block; callers warn and skip.
  - `UnsupportedBlockError`: BLTE mode `4` (LZ4) or `F` (recursive); not implemented.

## Module layout

| Module | Responsibility |
|---|---|
| `importer/src/wowread/storage.py` | `CascStorage` facade (`FileDataID -> root -> encoding -> index + archive -> BLTE -> bytes`); memoizes CKeys/EKeys; `locate_local_fdids` checks all locale variants for locally indexed EKeys |
| `importer/src/wowread/buildinfo.py` | Parses pipe-separated `.build.info` and selects product row (default `wowf`) |
| `importer/src/wowread/config.py` | Parses `key = value` build configs; `encoding = <ckey> <ekey>` uses the second token as the encoding file's own EKey |
| `importer/src/wowread/index.py` | `LocalIndex` loads the newest `.idx` per bucket and binary-searches 9-byte EKey prefixes |
| `importer/src/wowread/archive.py` | `ArchiveReader` seeks exact entry spans from `data.NNN` archives without loading whole files |
| `importer/src/wowread/blte.py` | `iter_blte_blocks` and `decode_blte` for `headerSize == 0` single-block and `0x0F` chunked streams (modes `N` and `Z`) |
| `importer/src/wowread/encoding.py` | `EncodingFile` (`EN` magic) page-grouped CKey-to-EKey lookup (`lookup`, `lookup_many`) |
| `importer/src/wowread/root.py` | `RootFile` (`TSFM`/`MFST`) v1 (12-byte) and v2 (17-byte) block walker with locale ranking (`resolve`, `resolve_candidates`) |
| `importer/src/wowread/listfile.py` | Atomic download (`ensure_downloaded`) and case-insensitive `FDID;path` index (`Listfile`) |
| `importer/src/wowread/wdt.py` | `iter_chunks` (un-reverses 4-byte chunk IDs) and `parse_maid` (`maid_index(x, y) = y * 64 + x`) |
| `importer/src/wowread/adt.py` | `MH2O` 128x128 liquid cell map (`parse_liquid_cells`, `read_liquid_cells`) and per-chunk liquid gradients |
| `importer/src/wowread/blp.py` | `decode_blp` returns caller-owned `RGBA` Pillow image (native BLP2 raw BGRA fast path, Pillow fallback for DXT/palettized) |
| `importer/src/wowread/wmo.py` | `_obj0.adt` `MODF`/`MWMO`/`MWID`, WMO root (`MOHD`/`MOMT`/`MOGI`/`GFID`), and group (`MOGP`, `MOPY`/`MPY2`/`MOBA`/`MOTV`/`MLIQ`) |
| `importer/src/wowread/m2.py` | `_obj0.adt` `MDDF`/`MMDX`/`MMID`, chunked M2 (`MD21`/`MD20`/`SFID`/`TXID`/`LDV1`), and `.skin` meshes |

## Binary parsing and `FormatError` invariants

- Validate magic bytes, header size, version, entry specs, and slice bounds before unpacking. Raise `FormatError` with the file or chunk context instead of letting `struct.error` or `IndexError` leak.
- Wrap raw buffers in `memoryview` to avoid copying large CASC, encoding, root, or archive payloads.
- Reversed vs forward chunk IDs:
  - WDT, ADT, and WMO store 4-byte chunk IDs reversed on disk (`MAID` is written `DIAM`). Use `iter_chunks` from `importer/src/wowread/wdt.py`.
  - Modern M2 containers (`MD21`, `SFID`, `TXID`, `LDV1`) use forward 4-byte ASCII chunk IDs (`Struct("<4sI")`) in `importer/src/wowread/m2.py`.
- `MOGP` WMO groups have a 68-byte header before subchunks. Classic groups use `MOPY` (2 bytes/tri, collision `0xFF`), updated groups use `MPY2` (4 bytes/tri, collision `0xFFFF`), and LOD1-LOD3 groups omit both and use `MOBA` batches (`flags & 0x02` selects uint16 `material_id_large` at batch offset 10).
- `MDDF` (`0x0040`) and `MODF` (`0x0008`) flags switch `name_id` from string-table lookup (`MMID`/`MMDX` or `MWID`/`MWMO`) to a direct FileDataID. `scale` is `raw_scale / 1024.0`, defaulting to `1.0` when `0`.

## Client quirks and pitfalls

Verified on WoW Forever build `1.60.1.71139` (`.me/research/wowread-format-probes/findings.md` and `.me/research/blte-magic-failures/findings.md`):

- **`.idx` bucket is two hex characters**: filenames are `<2-hex-bucket><8-hex-version>.idx` (e.g. `0f` = bucket 15), matching header byte `0x0A`, not a single hex digit. Load only the highest version per bucket. Entries start at `0x28` (18 bytes each: 9-byte key prefix, 5-byte big-endian archive+offset with 30 offset bits, 4-byte little-endian size).
- **Headerless archive entries**: `data.NNN` entries use two layouts detected from the bytes in `importer/src/wowread/archive.py`:
  1. 30-byte local entry header followed by `BLTE` at offset +30 (index `size` includes the 30-byte header).
  2. Bare `BLTE` directly at the offset (index `size` equals the BLTE size).
  Never assume the 30-byte header is always present; check `raw[:4] == b"BLTE"` first, then `raw[30:34] == b"BLTE"`, else raise `FormatError`.
- **Root `TSFM` v2 header and locale mask**: header size is 24 bytes (4 bytes padding after counts), v2 block headers are 17 bytes (`content_flags = unk1 | unk2 | (unk3 << 17)` with `NoNameHash` `0x1000_0000` in `unk2`), and all-locales blocks use `0x173F6` rather than `0xFFFFFFFF`.
- **Locale fallback for local indices**: `locate_fdids` picks only the single best-locale root entry; use `locate_local_fdids` when an alternate locale variant is the one present in local `.idx` files.
