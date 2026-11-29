"""Environment contract of the importer (see specs/changes/walking-skeleton/tasks.md)."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path


class SettingsError(Exception):
    """A required environment variable is missing or empty."""


@dataclass(frozen=True, slots=True)
class Settings:
    wow_root: Path
    wow_product: str
    tiles_dir: Path
    cache_dir: Path
    database_url: str | None

    @classmethod
    def from_env(cls, environ: Mapping[str, str], *, require_database: bool) -> Settings:
        """Read the settings from `environ`. The database URL is only required when writing to Postgres."""
        wow_root = _required(environ, "WOW_ROOT")
        tiles_dir = _required(environ, "TILES_DIR")
        cache_dir = _required(environ, "CACHE_DIR")
        database_url = environ.get("DATABASE_URL", "").strip() or None
        if require_database and database_url is None:
            raise SettingsError("DATABASE_URL is required unless --no-db is passed")
        return cls(
            wow_root=Path(wow_root),
            wow_product=environ.get("WOW_PRODUCT", "").strip() or "wowf",
            tiles_dir=Path(tiles_dir),
            cache_dir=Path(cache_dir),
            database_url=database_url,
        )


def _required(environ: Mapping[str, str], name: str) -> str:
    value = environ.get(name, "").strip()
    if not value:
        raise SettingsError(f"environment variable {name} is required")
    return value
