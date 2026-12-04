"""Read-only probe of root `.adt` and `_tex0.adt` chunks and BLP textures for Full HD terrain baking.

Usage:
    uv run --project importer python .me/research/map-resolution/scripts/probe_tex0_hd.py \
        "G:/BattleNet/World of Warcraft"
"""

from __future__ import annotations

import argparse
import math
import struct
import time
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

from wowread.blp import decode_blp
from wowread.storage import CascStorage
from wowread.wdt import iter_chunks, maid_index, parse_maid

AZEROTH_WDT_FDID = 775971
KALIMDOR_WDT_FDID = 782779

TARGET_ADTS: list[tuple[str, int, int, int]] = [
    ("azeroth_32_48 (Elwynn Forest)", AZEROTH_WDT_FDID, 32, 48),
    ("azeroth_31_53 (Stranglethorn Vale)", AZEROTH_WDT_FDID, 31, 53),
    ("kalimdor_36_32 (Durotar)", KALIMDOR_WDT_FDID, 36, 32),
]

_MCLY_ENTRY = struct.Struct("<4I")
_MCNK_SUBCHUNK_HDR_OFFSET = 128


@dataclass(frozen=True, slots=True)
class McalDecodeResult:
    """Result of decoding one MCAL alpha layer."""

    decoded_len: int
    raw_consumed: int


def decode_compressed_mcal(buf: memoryview, offset: int, target_bytes: int = 4096) -> McalDecodeResult:
    """Decode a WoW RLE-compressed MCAL alpha map (mode 0x200).

    Args:
        buf: Full MCAL chunk payload.
        offset: Starting byte offset of the layer inside `buf`.
        target_bytes: Expected uncompressed byte length (typically 4096 for 64x64 8-bit alpha).

    Returns:
        `McalDecodeResult` with actual decoded byte count and raw bytes consumed.
    """
    pos = offset
    out_len = 0
    while out_len < target_bytes and pos < len(buf):
        ctrl = buf[pos]
        pos += 1
        fill = bool(ctrl & 0x80)
        count = ctrl & 0x7F
        if count == 0:
            break
        if fill:
            if pos >= len(buf):
                break
            pos += 1
            out_len += count
        else:
            take = min(count, len(buf) - pos)
            pos += take
            out_len += take
    return McalDecodeResult(decoded_len=out_len, raw_consumed=pos - offset)


def inspect_wdt_summary(storage: CascStorage, name: str, wdt_fdid: int) -> None:
    """Print WDT MPHD flags and MAID slot counts for one continent.

    Args:
        storage: Open `CascStorage` instance.
        name: Human-readable continent name.
        wdt_fdid: FileDataID of the WDT file.
    """
    wdt_bytes = storage.read_fdid(wdt_fdid)
    mphd_flags = 0
    for cid, payload in iter_chunks(wdt_bytes):
        if cid == "MPHD" and len(payload) >= 4:
            (mphd_flags,) = struct.unpack_from("<I", payload, 0)
            break
    maid = parse_maid(wdt_bytes)
    non_empty = sum(1 for e in maid if e is not None)
    with_root = sum(1 for e in maid if e is not None and e.root_adt != 0)
    with_tex0 = sum(1 for e in maid if e is not None and e.tex0_adt != 0)
    with_minimap = sum(1 for e in maid if e is not None and e.minimap_texture != 0)
    print(
        f"WDT {name} (fdid={wdt_fdid}): MPHD_flags={mphd_flags:#x} | "
        f"MAID non_empty={non_empty}, root={with_root}, tex0={with_tex0}, minimap={with_minimap}"
    )


def build_local_blp_resolver(storage: CascStorage, target_fdids: set[int]) -> dict[int, tuple[bytes, int, int]]:
    """Resolve FDIDs to locally indexed encoding keys across all RootFile variants.

    Some tileset BLPs carry multiple RootFile entries with the same locale (e.g. a high-res
    ``content_flags & 1`` variant that is not cached locally and a standard variant that is).
    ``wowread.root.RootFile.resolve`` keeps the first matching locale block; this helper inspects
    all records for ``target_fdids`` and selects an entry present in the local CASC index.

    Args:
        storage: Open `CascStorage` instance.
        target_fdids: Set of BLP FileDataIDs to resolve.

    Returns:
        Mapping from FDID to `(ekey, content_flags, variant_count)`.
    """
    candidates: dict[int, list[tuple[int, bytes]]] = {}
    for rec in storage._root_file().iter_records():  # research probe: inspect all variants
        if rec.file_data_id in target_fdids:
            candidates.setdefault(rec.file_data_id, []).append((rec.content_flags, rec.content_key))

    all_ckeys = {ck for items in candidates.values() for _, ck in items}
    ekeys_by_ckey = storage._encoding_file().lookup_many(all_ckeys)

    resolved: dict[int, tuple[bytes, int, int]] = {}
    for fdid, items in candidates.items():
        # Prefer entries present in local index, preferring non-highres fallback if highres missing.
        for cflags, ckey in items:
            ek = ekeys_by_ckey.get(ckey)
            if ek is not None and storage._index.find(ek) is not None:
                resolved[fdid] = (ek, cflags, len(items))
                break
    return resolved


def inspect_adt(
    storage: CascStorage,
    label: str,
    wdt_fdid: int,
    x: int,
    y: int,
    seen_blps: dict[int, tuple[int, int, int, int, int] | str],
) -> None:
    """Inspect both the root `.adt` and `_tex0.adt` for one coordinate.

    Args:
        storage: Open `CascStorage` instance.
        label: Descriptive label for output.
        wdt_fdid: WDT FileDataID containing the MAID chunk.
        x: ADT X coordinate.
        y: ADT Y coordinate.
        seen_blps: Shared cache mapping BLP FileDataIDs to
            `(width, height, raw_bytes, content_flags, variant_count)` or error text.
    """
    t0 = time.perf_counter()
    maid = parse_maid(storage.read_fdid(wdt_fdid))
    entry = maid[maid_index(x, y)]
    if entry is None or entry.root_adt == 0 or entry.tex0_adt == 0:
        print(f"\n=== {label} === MISSING root or tex0 in MAID")
        return

    root_bytes = storage.read_fdid(entry.root_adt)
    tex0_bytes = storage.read_fdid(entry.tex0_adt)
    t_read = time.perf_counter() - t0

    print(f"\n=== {label} ===")
    print(
        f"FDIDs: root={entry.root_adt} ({len(root_bytes)} B), "
        f"tex0={entry.tex0_adt} ({len(tex0_bytes)} B), read_time={t_read * 1000:.1f} ms"
    )

    # 1. Inspect root ADT MCNK geometry/shading subchunks
    mcvt_ok = 0
    mcnr_ok = 0
    mccv_ok = 0
    root_mcnk_count = 0
    min_h = float("inf")
    max_h = float("-inf")
    nan_heights = 0

    for cid, payload in iter_chunks(root_bytes):
        if cid != "MCNK":
            continue
        root_mcnk_count += 1
        for sub_id, sub_payload in iter_chunks(payload[_MCNK_SUBCHUNK_HDR_OFFSET:]):
            if sub_id == "MCVT" and len(sub_payload) == 145 * 4:
                mcvt_ok += 1
                heights = struct.unpack("<145f", sub_payload)
                for h in heights:
                    if math.isnan(h):
                        nan_heights += 1
                    else:
                        min_h = min(min_h, h)
                        max_h = max(max_h, h)
            elif sub_id == "MCNR" and len(sub_payload) >= 145 * 3:
                mcnr_ok += 1
            elif sub_id == "MCCV" and len(sub_payload) == 145 * 4:
                mccv_ok += 1

    print(
        f"Root ADT: MCNK={root_mcnk_count}, MCVT(145f)={mcvt_ok}, MCNR={mcnr_ok}, "
        f"MCCV={mccv_ok}, NaNs={nan_heights}, height_range=[{min_h:.2f}, {max_h:.2f}]"
    )

    # 2. Inspect tex0 ADT top-level chunks and MCNK texture layers
    top_chunks: list[tuple[str, int]] = []
    mdid_fdids: list[int] = []
    mhid_fdids: list[int] = []
    has_mtex = False
    mamp_val: int | None = None

    tex_mcnk_count = 0
    layer_counts: list[int] = []
    mcly_flags_counter: Counter[int] = Counter()
    mcal_sizes: list[int] = []
    mcal_decoded_sizes: Counter[int] = Counter()
    mcal_uncompressed_sizes: Counter[int] = Counter()
    mcsh_count = 0

    for cid, payload in iter_chunks(tex0_bytes):
        if cid != "MCNK":
            top_chunks.append((cid, len(payload)))
        if cid == "MTEX":
            has_mtex = True
        elif cid == "MAMP" and len(payload) >= 4:
            (mamp_val,) = struct.unpack_from("<I", payload, 0)
        elif cid == "MDID":
            count = len(payload) // 4
            mdid_fdids = list(struct.unpack(f"<{count}I", payload))
        elif cid == "MHID":
            count = len(payload) // 4
            mhid_fdids = list(struct.unpack(f"<{count}I", payload))
        elif cid == "MCNK":
            tex_mcnk_count += 1
            layers: list[tuple[int, int, int, int]] = []
            mcal_buf: memoryview | None = None
            for sub_id, sub_payload in iter_chunks(payload):
                if sub_id == "MCLY":
                    n_layers = len(sub_payload) // _MCLY_ENTRY.size
                    for i in range(n_layers):
                        layers.append(_MCLY_ENTRY.unpack_from(sub_payload, i * _MCLY_ENTRY.size))
                elif sub_id == "MCAL":
                    mcal_buf = memoryview(sub_payload)
                    mcal_sizes.append(len(sub_payload))
                elif sub_id == "MCSH":
                    mcsh_count += 1

            layer_counts.append(len(layers))
            for idx, (_tex_id, flags, mcal_off, _eff) in enumerate(layers):
                mcly_flags_counter[flags] += 1
                if idx == 0 or not (flags & 0x100) or mcal_buf is None:
                    continue
                if flags & 0x200:
                    res = decode_compressed_mcal(mcal_buf, mcal_off)
                    mcal_decoded_sizes[res.decoded_len] += 1
                else:
                    next_off = len(mcal_buf)
                    for next_idx in range(idx + 1, len(layers)):
                        if layers[next_idx][1] & 0x100:
                            next_off = layers[next_idx][2]
                            break
                    mcal_uncompressed_sizes[next_off - mcal_off] += 1

    avg_layers = sum(layer_counts) / len(layer_counts) if layer_counts else 0.0
    print(f"tex0 top chunks: {top_chunks} | has_MTEX={has_mtex} | MAMP={mamp_val}")
    print(
        f"tex0 MDID: {len(mdid_fdids)} slots ({sum(1 for f in mdid_fdids if f)} non-zero) | "
        f"MHID: {len(mhid_fdids)} slots ({sum(1 for f in mhid_fdids if f)} non-zero)"
    )
    print(
        f"tex0 MCNK={tex_mcnk_count}, MCSH={mcsh_count} | "
        f"layers/chunk min={min(layer_counts)} avg={avg_layers:.2f} max={max(layer_counts)}"
    )
    print(
        "MCLY flags:",
        {f"{k:#x}": v for k, v in sorted(mcly_flags_counter.items())},
    )
    print(
        f"MCAL raw chunk sizes: min={min(mcal_sizes) if mcal_sizes else 0}, "
        f"max={max(mcal_sizes) if mcal_sizes else 0}, chunks_with_MCAL={len(mcal_sizes)}"
    )
    print(f"MCAL compressed decoded sizes: {dict(mcal_decoded_sizes)}")
    print(f"MCAL uncompressed layer sizes: {dict(mcal_uncompressed_sizes)}")

    # 3. Check BLP textures referenced by MDID & MHID (resolving across all RootFile variants)
    t_blp0 = time.perf_counter()
    needed = {f for f in (*mdid_fdids, *mhid_fdids) if f != 0 and f not in seen_blps}
    local_map = build_local_blp_resolver(storage, needed) if needed else {}

    blp_dims: Counter[str] = Counter()
    blp_errors: list[tuple[int, str]] = []
    for fdid in mdid_fdids:
        if fdid == 0:
            continue
        if fdid not in seen_blps:
            if fdid not in local_map:
                seen_blps[fdid] = "MissingFileError: no variant present in local CASC indices"
            else:
                ekey, cflags, variants = local_map[fdid]
                try:
                    raw_blp = storage.read_ekey(ekey)
                    img = decode_blp(raw_blp)
                    seen_blps[fdid] = (img.size[0], img.size[1], len(raw_blp), cflags, variants)
                except Exception as exc:
                    seen_blps[fdid] = f"{type(exc).__name__}: {exc}"
        res = seen_blps[fdid]
        if isinstance(res, tuple):
            blp_dims[f"{res[0]}x{res[1]}"] += 1
        else:
            blp_errors.append((fdid, res))
    t_blp = time.perf_counter() - t_blp0
    print(f"MDID diffuse BLPs: dims={dict(blp_dims)}, errors={blp_errors}, decode_time={t_blp * 1000:.1f} ms")

    h_dims: Counter[str] = Counter()
    h_errors: list[tuple[int, str]] = []
    for fdid in mhid_fdids:
        if fdid == 0:
            continue
        if fdid not in seen_blps:
            if fdid not in local_map:
                seen_blps[fdid] = "MissingFileError: no variant present in local CASC indices"
            else:
                ekey, cflags, variants = local_map[fdid]
                try:
                    raw_blp = storage.read_ekey(ekey)
                    img = decode_blp(raw_blp)
                    seen_blps[fdid] = (img.size[0], img.size[1], len(raw_blp), cflags, variants)
                except Exception as exc:
                    seen_blps[fdid] = f"{type(exc).__name__}: {exc}"
        res = seen_blps[fdid]
        if isinstance(res, tuple):
            h_dims[f"{res[0]}x{res[1]}"] += 1
        else:
            h_errors.append((fdid, res))
    print(f"MHID height BLPs:  dims={dict(h_dims)}, errors={h_errors}")


def main() -> None:
    """CLI entry point for `_tex0.adt` Full HD feasibility probe."""
    parser = argparse.ArgumentParser(description="Probe root and _tex0.adt terrain data from CASC.")
    parser.add_argument("wow_root", type=Path, help="Path to WoW install root")
    parser.add_argument("--product", default="wowf", help="Product code (default: wowf)")
    args = parser.parse_args()

    with CascStorage(args.wow_root, args.product) as storage:
        print(f"Build: {storage.build} | Product: {args.product}")
        inspect_wdt_summary(storage, "azeroth", AZEROTH_WDT_FDID)
        inspect_wdt_summary(storage, "kalimdor", KALIMDOR_WDT_FDID)

        seen_blps: dict[int, tuple[int, int, int, int, int] | str] = {}
        for label, wdt_fdid, x, y in TARGET_ADTS:
            inspect_adt(storage, label, wdt_fdid, x, y, seen_blps)

        print(f"\nUnique BLPs inspected across all 3 ADTs: {len(seen_blps)}")
        for fdid, info in seen_blps.items():
            if isinstance(info, tuple):
                w, h, raw_len, cflags, variants = info
                print(
                    f"  BLP fdid={fdid:>8}: {w}x{h}, {raw_len:>6} B, "
                    f"cflags={cflags:#010x}, root_variants={variants}"
                )
            else:
                print(f"  BLP fdid={fdid:>8}: {info}")


if __name__ == "__main__":
    main()
