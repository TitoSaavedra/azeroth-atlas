"""Known maps. Only map 0 is wired for now; the table grows when a later change needs another continent."""

from __future__ import annotations

KNOWN_MAPS: dict[int, str] = {
    0: "azeroth",  # Eastern Kingdoms
}


class UnknownMapError(Exception):
    """The requested map id has no internal name in KNOWN_MAPS."""


def internal_name(map_id: int) -> str:
    try:
        return KNOWN_MAPS[map_id]
    except KeyError as exc:
        raise UnknownMapError(f"map id {map_id} is not known (known: {sorted(KNOWN_MAPS)})") from exc
