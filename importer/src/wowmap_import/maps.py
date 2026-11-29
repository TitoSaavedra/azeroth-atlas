"""Known maps: the internal name of each map id the importer can import, and where it sits on the world (world.py)."""

from __future__ import annotations

KNOWN_MAPS: dict[int, str] = {
    0: "azeroth",  # Eastern Kingdoms
    1: "kalimdor",  # Kalimdor
}


class UnknownMapError(Exception):
    """Raised when a map id has no internal name in `KNOWN_MAPS`."""


def internal_name(map_id: int) -> str:
    """Return the internal name of a known map.

    Args:
        map_id: Map id, for example 0 or 1.

    Returns:
        The internal name, for example `azeroth`.

    Raises:
        UnknownMapError: If `map_id` is not in `KNOWN_MAPS`."""
    try:
        return KNOWN_MAPS[map_id]
    except KeyError as exc:
        raise UnknownMapError(f"map id {map_id} is not known (known: {sorted(KNOWN_MAPS)})") from exc
