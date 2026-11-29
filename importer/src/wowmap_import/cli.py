"""`wowmap-import` command line. Subcommands: `terrain --map-id N [--no-db]`."""

from __future__ import annotations

import argparse
import os
from collections.abc import Sequence
from pathlib import Path

from . import telemetry
from .maps import UnknownMapError
from .maps_db import MigrationMissingError
from .settings import Settings, SettingsError
from .terrain import ImportFailedError, run_terrain

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="wowmap-import",
        description="Read the local WoW client (read-only) and build the map tiles and the maps row.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    terrain = commands.add_parser("terrain", help="Build the terrain tile pyramid for one map")
    terrain.add_argument("--map-id", type=int, required=True, help="Map id, for example 0 (Eastern Kingdoms)")
    terrain.add_argument("--no-db", action="store_true", help="Write tiles only; do not upsert the maps row")
    return parser


def _register_redactions(settings: Settings) -> None:
    """Keep absolute paths and the database URL out of the logs (stacks and I/O errors can contain them)."""
    telemetry.add_redaction(str(settings.wow_root), "<WOW_ROOT>")
    telemetry.add_redaction(str(settings.tiles_dir), "<TILES_DIR>")
    telemetry.add_redaction(str(settings.cache_dir), "<CACHE_DIR>")
    if settings.database_url:
        telemetry.add_redaction(settings.database_url, "<DATABASE_URL>")
    telemetry.add_redaction(str(Path.home()), "~")
    telemetry.add_redaction(str(Path(__file__).resolve().parents[1]), "<importer>")


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    telemetry.configure()
    write_db = not args.no_db
    try:
        # One root span per run; every step is a child of it. A failing step logs its error (type, message, stack)
        # inside the span, so main only maps the exception to an exit code.
        with telemetry.step("import.run", command=args.command, map_id=args.map_id, write_db=write_db):
            settings = Settings.from_env(os.environ, require_database=write_db)
            _register_redactions(settings)
            run_terrain(settings, args.map_id, write_db=write_db)
    except SettingsError:
        return EXIT_USAGE
    except UnknownMapError:
        return EXIT_USAGE
    except (ImportFailedError, MigrationMissingError, Exception):
        return EXIT_FAILED
    return EXIT_OK


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
