"""`wowmap-import` command line. Subcommands: `terrain`, `liquids`, `dem`, `buildings`, `foliage`
(`(--map-id N | --all) [--no-db]`), `npcs`, `foliage-repack` (lossless Zstd repack of the foliage KTX2 pages),
and `route-data-db` (load verified route data into Postgres)."""

from __future__ import annotations

import argparse
import os
from collections.abc import Sequence
from pathlib import Path

from . import telemetry
from .buildings import run_buildings_maps
from .foliage_import import run_foliage_maps
from .foliage_repack import DEFAULT_ZSTD_LEVEL, parse_page_list, run_foliage_repack
from .npcs import run_npcs_import
from .maps import KNOWN_MAPS, UnknownMapError, internal_name
from .maps_db import MigrationMissingError
from .route_data_db import RouteDataInvalidError, RouteDataMissingError, run as run_route_data_db
from .settings import Settings, SettingsError
from .terrain import ImportFailedError, run_dem_maps, run_import, run_liquids

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_USAGE = 2


def _page_list(value: str) -> tuple[int, ...]:
    """Parse the `--pages` argument (a comma-separated list of page indices).

    Args:
        value: Raw command-line value.

    Returns:
        The page indices.

    Raises:
        argparse.ArgumentTypeError: If the value is not a list of page indices.
    """
    try:
        return parse_page_list(value)
    except ValueError as exc:
        raise argparse.ArgumentTypeError(str(exc)) from exc


def _add_map_scope_args(subparser: argparse.ArgumentParser) -> None:
    """Attach the shared flags: `--map-id` / `--map`, `--all`, `--no-db` and `--log-file`.

    Args:
        subparser: Subcommand parser to configure."""
    scope = subparser.add_mutually_exclusive_group(required=True)
    scope.add_argument(
        "--map-id",
        "--map",
        dest="map_id",
        type=int,
        help="Map id, for example 0 (Eastern Kingdoms), 1 (Kalimdor), or 2991 (Isla Zephras)",
    )
    scope.add_argument("--all", action="store_true", help=f"Import every known map: {sorted(KNOWN_MAPS)}")
    subparser.add_argument("--no-db", action="store_true", help="Write files only; do not update the maps rows")
    subparser.add_argument(
        "--log-file",
        default=os.environ.get("IMPORT_LOG_FILE", "").strip() or None,
        help="Also append the JSON log lines to this file (default: $IMPORT_LOG_FILE). "
        "Point it at .me/logs/<name>.log to follow the run in the log viewer.",
    )


def build_parser() -> argparse.ArgumentParser:
    """Build the command-line parser with `terrain`, `liquids`, `dem`, and `buildings` subcommands.

    Returns:
        The configured parser."""
    parser = argparse.ArgumentParser(
        prog="wowmap-import",
        description="Read the local WoW client (read-only) and build the map tiles and the maps row.",
    )
    commands = parser.add_subparsers(dest="command", required=True)

    terrain = commands.add_parser("terrain", help="Import one map, or every known map, into the world pyramid")
    _add_map_scope_args(terrain)

    liquids = commands.add_parser(
        "liquids",
        help="Rebuild world/liquids.png (RGB categories and river flow) from root ADT MH2O chunks only",
    )
    _add_map_scope_args(liquids)

    dem = commands.add_parser(
        "dem",
        help="Bake Terrain-RGB elevation tiles (z7..z0) from root ADT heights only",
    )
    _add_map_scope_args(dem)

    buildings = commands.add_parser(
        "buildings",
        help="Bake low-poly 3D building meshes (.wmb + index.json) from WMO placements",
    )
    _add_map_scope_args(buildings)

    foliage = commands.add_parser(
        "foliage",
        help="Write foliage species metadata, .wti instance tiles and foliage/index.json",
    )
    _add_map_scope_args(foliage)
    foliage.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Maximum number of bakeable species, for spikes and tests (default: all)",
    )
    foliage.add_argument("--views", type=int, default=8, help="Octahedral views per side (default: 8)")
    foliage.add_argument("--tile-size", type=int, default=128, help="Atlas tile size in pixels (default: 128)")
    foliage.add_argument(
        "--max-layers",
        type=int,
        default=None,
        help="Maximum layers per atlas page (default: one species per page, that is views squared, 64 for "
        "--views 8 and 256 for --views 16)",
    )
    foliage.add_argument(
        "--atlas",
        action=argparse.BooleanOptionalAction,
        default=False,
        help="Bake the KTX2 page atlases with moderngl/pyktx (slow; requires the baker extras)",
    )
    foliage.add_argument(
        "--meshes",
        action=argparse.BooleanOptionalAction,
        default=False,
        help="Export near 3D meshes (foliage/species/{index}.wmesh + .webp) for each bakeable species",
    )
    foliage.add_argument(
        "--meshes-only",
        action="store_true",
        default=False,
        help="Export only near 3D meshes onto an existing foliage bake (implies --meshes --no-atlas)",
    )
    foliage.add_argument(
        "--atlas-backend",
        default=None,
        help="Optional moderngl backend for the baker (for example egl in Docker)",
    )
    foliage.add_argument(
        "--no-atlas-bin",
        action="store_true",
        help="Skip the raw RGBA8 .bin fallback pages (the KTX2 pages are still written)",
    )
    foliage.add_argument(
        "--workers",
        type=int,
        default=1,
        help="Parallel worker processes for mesh validation and page baking (default: 1)",
    )
    repack = commands.add_parser(
        "foliage-repack",
        help="Losslessly Zstd-compress the foliage KTX2 pages into foliage/pages-z and remap index.json and the tiles",
    )
    repack.add_argument(
        "--layers-per-page",
        type=int,
        default=None,
        help="Layers per new page; a multiple of layersPerSpecies (default: one species per page)",
    )
    repack.add_argument(
        "--zstd-level",
        type=int,
        default=DEFAULT_ZSTD_LEVEL,
        help=f"Zstandard compression level, 1 to 22 (default: {DEFAULT_ZSTD_LEVEL})",
    )
    repack.add_argument(
        "--pages",
        type=_page_list,
        default=None,
        help="Repack only these old page indices, for example 0,1; writes only the new pages and leaves "
        "index.json and the tiles untouched (a safe test subset)",
    )
    repack.add_argument(
        "--output",
        type=Path,
        default=None,
        help="Foliage directory to write to instead of TILES_DIR/foliage (the source is never modified then)",
    )
    repack.add_argument(
        "--dry-run",
        action="store_true",
        help="Compress and report the sizes without writing anything",
    )
    repack.add_argument(
        "--log-file",
        default=os.environ.get("IMPORT_LOG_FILE", "").strip() or None,
        help="Also append the JSON log lines to this file (default: $IMPORT_LOG_FILE).",
    )
    repack.set_defaults(no_db=True)
    npcs = commands.add_parser(
        "npcs",
        help="Decode QuestieDB Forever NPCs and map points (flights, transport, services) into Postgres",
    )
    npcs.add_argument("--no-db", action="store_true", help="Skip writing NPC and map_points rows to Postgres")
    npcs.add_argument(
        "--include-enemies",
        action="store_true",
        help="Include normal/elite/rare/boss NPCs in addition to services and flight masters",
    )
    npcs.add_argument(
        "--log-file",
        default=None,
        help="Append JSONL log lines to this file (default: $IMPORT_LOG_FILE).",
    )
    route_data_db = commands.add_parser(
        "route-data-db",
        help="Verify TILES_DIR/route/v1/index.json and load route data into Postgres in one transaction",
    )
    route_data_db.add_argument(
        "--log-file",
        default=os.environ.get("IMPORT_LOG_FILE", "").strip() or None,
        help="Also append the JSON log lines to this file (default: $IMPORT_LOG_FILE).",
    )
    route_data_db.set_defaults(no_db=False)
    return parser


def _register_redactions(settings: Settings) -> None:
    """Register the absolute paths and the database URL so they are redacted from every log line.

    Args:
        settings: Environment settings whose paths and URL must stay out of the logs."""
    telemetry.add_redaction(str(settings.wow_root), "<WOW_ROOT>")
    telemetry.add_redaction(str(settings.tiles_dir), "<TILES_DIR>")
    telemetry.add_redaction(str(settings.cache_dir), "<CACHE_DIR>")
    if settings.database_url:
        telemetry.add_redaction(settings.database_url, "<DATABASE_URL>")
    telemetry.add_redaction(str(Path.home()), "~")
    telemetry.add_redaction(str(Path(__file__).resolve().parents[1]), "<importer>")


def main(argv: Sequence[str] | None = None) -> int:
    """Run the importer command and map its outcome to an exit code.

    Args:
        argv: Command-line arguments without the program name; None reads `sys.argv`.

    Returns:
        0 on success, 1 when the import failed, 2 on a usage or settings error."""
    args = build_parser().parse_args(argv)
    telemetry.configure(log_file=Path(args.log_file) if args.log_file else None)
    write_db = not args.no_db
    if getattr(args, "all", False):
        map_ids = sorted(KNOWN_MAPS)
    elif getattr(args, "map_id", None) is not None:
        map_ids = [args.map_id]
    else:
        map_ids = []
    try:
        for map_id in map_ids:
            internal_name(map_id)  # an unknown id is a usage error, before anything is read or written
        # One root span per run; every step is a child of it. A failing step logs its error (type, message, stack)
        # inside the span, so main only maps the exception to an exit code.
        with telemetry.step("import.run", command=args.command, map_ids=map_ids, write_db=write_db):
            settings = Settings.from_env(os.environ, require_database=write_db)
            _register_redactions(settings)
            if args.command == "terrain":
                run_import(settings, map_ids, write_db=write_db)
            elif args.command == "liquids":
                for map_id in map_ids:
                    run_liquids(settings, map_id, write_db=write_db)
            elif args.command == "dem":
                run_dem_maps(settings, map_ids, write_db=write_db)
            elif args.command == "buildings":
                run_buildings_maps(settings, map_ids, write_db=write_db)
            elif args.command == "foliage":
                meshes = bool(args.meshes or args.meshes_only)
                atlas = False if args.meshes_only else bool(args.atlas)
                run_foliage_maps(
                    settings,
                    map_ids,
                    write_db=write_db,
                    limit=args.limit,
                    views_per_side=args.views,
                    tile_size=args.tile_size,
                    max_layers=args.max_layers,
                    atlas=atlas,
                    atlas_backend=args.atlas_backend,
                    atlas_bin=not args.no_atlas_bin,
                    meshes=meshes,
                    workers=args.workers,
                )
            elif args.command == "foliage-repack":
                run_foliage_repack(
                    settings.tiles_dir,
                    output_dir=args.output,
                    layers_per_page=args.layers_per_page,
                    zstd_level=args.zstd_level,
                    pages=args.pages,
                    dry_run=args.dry_run,
                )
            elif args.command == "npcs":
                run_npcs_import(
                    settings,
                    write_db=write_db,
                    include_enemies=args.include_enemies,
                )
            elif args.command == "route-data-db":
                assert settings.database_url is not None
                run_route_data_db(settings.tiles_dir, settings.database_url)
    except SettingsError:
        return EXIT_USAGE
    except UnknownMapError:
        return EXIT_USAGE
    except (ImportFailedError, MigrationMissingError, RouteDataMissingError, RouteDataInvalidError, Exception):
        return EXIT_FAILED
    return EXIT_OK


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
