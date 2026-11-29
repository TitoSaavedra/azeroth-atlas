"""Known maps: the internal name of each map id the importer can import, and where it sits on the world (world.py)."""

from __future__ import annotations

KNOWN_MAPS: dict[int, str] = {
    0: "azeroth",  # Eastern Kingdoms
    1: "kalimdor",  # Kalimdor
}


class UnknownMapError(Exception):
    """The requested map id has no internal name in KNOWN_MAPS."""


def internal_name(map_id: int) -> str:
    try:
        return KNOWN_MAPS[map_id]
    except KeyError as exc:
        raise UnknownMapError(f"map id {map_id} is not known (known: {sorted(KNOWN_MAPS)})") from exc
