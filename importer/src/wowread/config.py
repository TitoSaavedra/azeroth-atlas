"""Build config: plain text `key = value` lines stored under `Data/config/<k[0:2]>/<k[2:4]>/<k>`."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from .errors import FormatError


@dataclass(frozen=True, slots=True)
class BuildConfig:
    """Raw values of a build config. Each value is a tuple of whitespace-separated tokens."""

    values: dict[str, tuple[str, ...]]

    def get_hex(self, key: str) -> tuple[bytes, ...]:
        """Return all tokens of `key` as bytes (hex-decoded), e.g. `root` or `encoding`."""
        tokens = self.values.get(key)
        if not tokens:
            raise FormatError(f"build config has no {key!r} entry")
        try:
            return tuple(bytes.fromhex(token) for token in tokens)
        except ValueError as exc:
            raise FormatError(f"build config {key!r} is not hex: {exc}") from exc

    def first_hex(self, key: str) -> bytes:
        return self.get_hex(key)[0]


def parse_build_config(text: str) -> BuildConfig:
    values: dict[str, tuple[str, ...]] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        if not sep:
            raise FormatError(f"build config line without '=': {line[:60]!r}")
        values[key.strip()] = tuple(value.split())
    if not values:
        raise FormatError("build config has no entries")
    return BuildConfig(values)


def config_file_path(data_dir: Path, key: str) -> Path:
    """Location of a config blob inside `Data/` (the path is derived from the first 4 hex characters)."""
    if len(key) < 4:
        raise FormatError(f"config key too short: {key!r}")
    return data_dir / "config" / key[0:2] / key[2:4] / key
