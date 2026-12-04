"""Read-only probe of the dark rim along Isla Zephras' coast.

Decomposes the baked colour of one ADT column, from the void edge inward, into the pieces `bake_hd_adt` multiplies:
the blended base texture, the `MCNR` directional shading, the `MCCV` vertex tint and the root height (`MCVT`). It also
reports which texture layers the dark pixels come from, to tell a dark texture from a dark shading term.

Usage:
    uv run --project importer python .me/research/coast-edges/scripts/probe_coast_rim.py \
        "G:/BattleNet/World of Warcraft" 28 23 240 --start 440
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

from wowmap_import.hd_bake import (
    CHUNK_PX,
    CHUNKS_PER_SIDE,
    bake_hd_adt,
    parse_root_heights,
    parse_root_shading,
    parse_tex0_adt,
)
from wowmap_import.terrain import AdtPlan, _read_tex0_and_textures
from wowread.blp import decode_blp
from wowread.storage import CascStorage
from wowread.wdt import parse_maid

ZEPHRAS_WDT_FDID = 7198644


def main() -> None:
    """Print a pixel-by-pixel breakdown of one ADT column near the void edge.

    Raises:
        SystemExit: If the requested ADT is not in the Zephras WDT."""
    parser = argparse.ArgumentParser()
    parser.add_argument("wow_root", type=Path)
    parser.add_argument("adt_x", type=int)
    parser.add_argument("adt_y", type=int)
    parser.add_argument("column", type=int, help="Pixel column (0..1023) of the 1024 px ADT bake")
    parser.add_argument("--start", type=int, default=None, help="First row to print (default: first non-void row)")
    parser.add_argument("--product", default="wowf")
    args = parser.parse_args()

    with CascStorage(args.wow_root, args.product) as storage:
        records = parse_maid(storage.read_fdid(ZEPHRAS_WDT_FDID))
        record = records[args.adt_y * 64 + args.adt_x]
        if record is None:
            raise SystemExit("ADT not in WDT")
        plan = AdtPlan(args.adt_x, args.adt_y, record.minimap_texture, record.root_adt, record.tex0_adt)
        root = storage.read_fdid(plan.root_fdid)
        tex0, textures = _read_tex0_and_textures(storage, plan, {}, set())
        assert tex0 is not None

    baked = np.asarray(bake_hd_adt(tex0, root, textures).image, dtype=np.int32)
    heights = parse_root_heights(root)
    shadings = parse_root_shading(root)
    parsed = parse_tex0_adt(tex0)

    column = args.column
    lum = baked[:, column].max(axis=1)
    first = int(np.argmax(lum > 4)) if args.start is None else args.start
    print(f"ADT {args.adt_x}_{args.adt_y} column {column}: first pixel with max(RGB) > 4 at row {first}")
    print("row  rgb            height   directional  mccv_rgb           layers(fdid:alpha)")
    for row in range(max(0, first - 4), min(1024, first + 64), 2):
        chunk_y, py = divmod(row, CHUNK_PX)
        chunk_x, px = divmod(column, CHUNK_PX)
        chunk = chunk_y * CHUNKS_PER_SIDE + chunk_x
        shading = shadings[chunk]
        layers = []
        for index, layer in enumerate(parsed.chunks[chunk]):
            fdid = parsed.mdid[layer.texture_index] if 0 <= layer.texture_index < len(parsed.mdid) else 0
            alpha = 1.0 if index == 0 else float(layer.alpha[py, px])
            layers.append(f"{fdid}:{alpha:.2f}")
        print(
            f"{row:4d} {tuple(baked[row, column])!s:14} {heights[row, column]:8.1f}"
            f"  {shading.directional[py, px]:10.2f}  {np.round(shading.vertex_color[py, px], 2)!s:18} {' '.join(layers)}"
        )

    print("\nmean RGB of every texture used in this ADT (to spot near-black textures):")
    for fdid, blp in sorted(textures.items()):
        rgb = np.asarray(decode_blp(blp).convert("RGB"), dtype=np.float32)
        print(f"  {fdid}: mean {rgb.mean(axis=(0, 1)).round(1)}")


if __name__ == "__main__":
    main()
