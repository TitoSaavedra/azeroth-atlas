"""Parser for the client-level `.build.info` file (pipe-separated table with a typed header).

Header example: ``Branch!STRING:0|Active!DEC:1|...|Product!STRING:0``. Each following line is one row.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass

from .errors import FormatError


@dataclass(frozen=True, slots=True)
class BuildInfoRow:
    """One row of `.build.info`, keyed by the column names from the header."""

    fields: Mapping[str, str]

    @property
    def product(self) -> str:
        return self.fields.get("Product", "")

    @property
    def build_key(self) -> str:
        return self.fields.get("Build Key", "")

    @property
    def version(self) -> str:
        return self.fields.get("Version", "")


def parse_build_info(text: str) -> list[BuildInfoRow]:
    """Parse the whole `.build.info` text into rows. Blank lines are ignored."""
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if not lines:
        raise FormatError(".build.info is empty")

    names = [column.split("!", 1)[0] for column in lines[0].split("|")]
    if len(set(names)) != len(names):
        raise FormatError(".build.info header has duplicate column names")

    rows: list[BuildInfoRow] = []
    for line_no, line in enumerate(lines[1:], start=2):
        values = line.split("|")
        if len(values) != len(names):
            raise FormatError(f".build.info line {line_no} has {len(values)} columns, expected {len(names)}")
        rows.append(BuildInfoRow(dict(zip(names, values, strict=True))))
    return rows


def select_product(rows: list[BuildInfoRow], product: str) -> BuildInfoRow:
    """Return the row whose `Product` column equals `product` (for example `wowf`)."""
    for row in rows:
        if row.product == product:
            return row
    available = sorted({row.product for row in rows})
    raise FormatError(f"product {product!r} not found in .build.info (available: {available})")
