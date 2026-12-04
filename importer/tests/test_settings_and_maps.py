"""Environment contract (`Settings.from_env`) and the known-map table."""

from pathlib import Path

import pytest

from wowmap_import.maps import UnknownMapError, internal_name, wdt_fdid
from wowmap_import.settings import Settings, SettingsError

REQUIRED = {"WOW_ROOT": "/wow", "TILES_DIR": "/tiles", "CACHE_DIR": "/cache"}


def test_the_required_paths_are_read_and_the_product_defaults_to_wowf() -> None:
    settings = Settings.from_env(REQUIRED, require_database=False)

    assert settings == Settings(
        wow_root=Path("/wow"),
        wow_product="wowf",
        tiles_dir=Path("/tiles"),
        cache_dir=Path("/cache"),
        database_url=None,
    )


def test_the_product_can_be_overridden() -> None:
    settings = Settings.from_env({**REQUIRED, "WOW_PRODUCT": "wow_classic"}, require_database=False)

    assert settings.wow_product == "wow_classic"


@pytest.mark.parametrize("name", ["WOW_ROOT", "TILES_DIR", "CACHE_DIR"])
def test_a_missing_or_blank_path_is_a_settings_error(name: str) -> None:
    environ = {**REQUIRED, name: "   "}

    with pytest.raises(SettingsError, match=name):
        Settings.from_env(environ, require_database=False)


def test_the_database_url_is_required_only_when_writing_to_postgres() -> None:
    with pytest.raises(SettingsError, match="DATABASE_URL is required"):
        Settings.from_env(REQUIRED, require_database=True)

    settings = Settings.from_env({**REQUIRED, "DATABASE_URL": "postgresql://db"}, require_database=True)

    assert settings.database_url == "postgresql://db"


def test_map_zero_is_eastern_kingdoms_and_map_one_is_kalimdor() -> None:
    assert internal_name(0) == "azeroth"
    assert internal_name(1) == "kalimdor"
    assert internal_name(2991) == "2991"
    assert wdt_fdid(2991) == 7198644
    assert wdt_fdid(0) is None


def test_an_unknown_map_id_is_rejected_with_the_known_ids() -> None:
    with pytest.raises(UnknownMapError, match=r"known: \[0, 1, 2991\]"):
        internal_name(999)
