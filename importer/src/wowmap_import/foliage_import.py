"""Build foliage species metadata, instance tiles and the `foliage/index.json` contract.

This module does **not** bake impostor atlases. It scans the client, deduplicates foliage species by M2 FileDataID,
assigns global species indices and 2.048-layer atlas pages, and writes one `WTI1` instance tile per world ADT. The
atlas files referenced by the index are produced by the separate impostor baker.
"""

from __future__ import annotations

import json
import logging
import math
import os
import time
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Sequence

import numpy as np

from wowread.m2 import MddfEntry, mddf_to_world_coords
from wowread.storage import CascStorage
from wowread.wmo import ADT_SIZE_YARDS

from . import telemetry
from .buildings import (
    BuildingsStats,
    _load_buildings_listfile,
    _load_m2_asset,
    _scan_map_objects,
)
from .foliage import (
    FoliageTile,
    TileDrawGroup,
    TileSpecies,
    TreeInstance,
    build_wti_tile,
    radians_to_yaw,
    species_hash,
)
from .foliage_mesh import encode_species_atlas_webp, pack_wmesh
from .maps import internal_name
from .maps_db import touch_map_imported_at
from .settings import Settings
from .terrain import ensure_listfile
from .world import LAYOUT, Placement, placement_of, validate_layout

DEFAULT_VIEWS_PER_SIDE = 8
"""Octahedral views per side for the base impostor atlas."""

DEFAULT_TILE_SIZE = 128
"""Tile size in pixels for the base impostor atlas."""

SPECIES_CACHE_VERSION = 1
"""Bump when the classifier or the sanity thresholds change; invalidates the species cache."""

DEFAULT_MAX_LAYERS = 2048
"""Maximum layers in one `TEXTURE_2D_ARRAY` page."""

MIN_EXTENT_YARDS = 4.0
"""Minimum M2 extent for a bakeable foliage species."""

MIN_TRIANGLES = 40
"""Minimum triangle count for a bakeable foliage species."""

MAX_TRIANGLES = 12_000
"""Maximum triangle count for a bakeable foliage species."""

FOLIAGE_PATH_KEYWORDS = (
    "tree",
    "bush",
    "shrub",
    "fern",
    "leaves",
    "leaf",
    "canopy",
    "pine",
    "oak",
    "palm",
    "willow",
    "vine",
    "hedge",
    "topiary",
    "cactus",
    "bamboo",
)
"""Path fragments that identify vegetation."""

NON_FOLIAGE_PATH_KEYWORDS = (
    "lamp",
    "light",
    "banner",
    "flag",
    "sign",
    "crate",
    "barrel",
    "fence",
    "post",
    "chain",
    "rope",
    "wheel",
    "cart",
    "tent",
    "rug",
    "curtain",
    "torch",
    "brazier",
    "candle",
    "window",
    "door",
    "gate",
    "bridge",
    "stump",
    "fallenlog",
    "reed",
    "cattail",
    "grass",
    "flower",
    "mushroom",
)
"""Path fragments that identify props even when their textures use alpha (lamp glass, banners, etc.)."""



@dataclass(frozen=True, slots=True)
class FoliageSpecies:
    """One deduplicated foliage species and its atlas/page assignment.

    Attributes:
        fdid: M2 FileDataID.
        path: Normalized client path, or an empty string when the listfile has no path.
        index: Global species index stored in instances.
        hash: Stable 32-bit species hash.
        page: Atlas page index.
        layer_base: First layer of this species inside the page.
        views_per_side: Octahedral views per side.
        tile_size_log2: `log2(tile size)` in pixels.
        triangles: Triangle count of the selected M2 LOD.
        extent: Maximum M2 extent in yards.
        texture_fdids: Alpha texture FileDataIDs that are locally readable.
        bounds: `(height, radius, center_z, half_extent)` in yards used to bake and frame the impostor, or None
            when the species was not baked.
    """

    fdid: int
    path: str
    index: int
    hash: int
    page: int
    layer_base: int
    views_per_side: int
    tile_size_log2: int
    triangles: int
    extent: float
    texture_fdids: tuple[int, ...]
    bounds: tuple[float, float, float, float] | None = None

    def to_json(self) -> dict[str, int | float | str | bool]:
        """Render this species for `foliage/index.json`.

        Returns:
            JSON-serializable species metadata.
        """
        payload: dict[str, int | float | str | bool] = {
            "index": self.index,
            "hash": self.hash,
            "fdid": self.fdid,
            "path": self.path,
            "page": self.page,
            "layerBase": self.layer_base,
            "viewsPerSide": self.views_per_side,
            "tileSize": 1 << self.tile_size_log2,
            "triangles": self.triangles,
            "extentYards": round(self.extent, 3),
            "textureFdids": list(self.texture_fdids),
        }
        if self.bounds is not None:
            height, radius, center_z, half_extent = self.bounds
            payload["heightYards"] = round(height, 3)
            payload["radiusYards"] = round(radius, 3)
            payload["centerZYards"] = round(center_z, 3)
            payload["halfExtentYards"] = round(half_extent, 3)
        return payload


@dataclass(frozen=True, slots=True)
class FoliageStats:
    """Summary of one foliage instance build.

    Attributes:
        maps: Number of maps scanned.
        placements: Raw MDDF placements seen across the scanned maps.
        species: Bakeable species found.
        tiles: `WTI1` tiles written.
        instances: Instances written.
        bytes: Total `.wti` bytes written.
        seconds: Wall-clock duration.
    """

    maps: int = 0
    placements: int = 0
    species: int = 0
    tiles: int = 0
    instances: int = 0
    bytes: int = 0
    seconds: float = 0.0


def _resolve_fdid(entry: MddfEntry, listfile: object) -> int | None:
    """Resolve an `MDDF` placement to an M2 FileDataID.

    Args:
        entry: Placement record.
        listfile: Loaded listfile with `.m2` path fallback.

    Returns:
        The resolved FileDataID, or None when it cannot be resolved.
    """
    fdid = entry.file_data_id
    if fdid is None and entry.name_path is not None:
        fdid = listfile.fdid_of(entry.name_path)  # type: ignore[attr-defined]
    return int(fdid) if fdid is not None and int(fdid) > 0 else None


def is_foliage_path(path: str) -> bool:
    """Tell whether a model path looks like vegetation rather than a prop.

    Alpha textures are common on lamps, banners and fences, so a path keyword filter is applied before the M2 is
    parsed. The negative list wins over the positive list.

    Args:
        path: Normalized client path.

    Returns:
        True for trees, bushes, ferns, flowers, grass and similar vegetation.
    """
    lowered = path.lower().replace("\\", "/")
    if not lowered:
        return False
    if any(keyword in lowered for keyword in NON_FOLIAGE_PATH_KEYWORDS):
        return False
    return any(keyword in lowered for keyword in FOLIAGE_PATH_KEYWORDS)


def _alpha_textures_available(storage: CascStorage, entry: MddfEntry, asset: object) -> tuple[int, ...]:
    """Return the species alpha textures that the local CASC can actually read.

    Resolution goes through `locate_local_fdids`, the same variant-aware path the building exporter uses: one root
    pass for the whole batch instead of one per texture, and the installed locale/resolution variant wins.

    Args:
        storage: Open CASC storage.
        entry: Placement (unused, kept for symmetry and future diagnostics).
        asset: Cached M2 asset with `alpha_texture_fdids`.

    Returns:
        Sorted readable alpha texture FileDataIDs.
    """
    _ = entry
    candidates = sorted({int(value) for value in asset.alpha_texture_fdids})  # type: ignore[attr-defined]
    if not candidates:
        return ()
    local = storage.locate_local_fdids(candidates)
    return tuple(fdid for fdid in candidates if fdid in local)


_CACHE_MISS = object()
"""Sentinel for `dict.get` so a cached `None` (rejected) is distinguishable from a missing key."""


def _load_species_cache(path: Path, build: str) -> dict[int, dict[str, object] | None]:
    """Load the per-FileDataID census cache for one client build.

    Args:
        path: JSON cache file.
        build: Current client build string.

    Returns:
        Mapping FileDataID -> metadata, or `None` for a model rejected by the classifier or thresholds.
    """
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if payload.get("version") != SPECIES_CACHE_VERSION or payload.get("build") != build:
        return {}
    raw = payload.get("species")
    if not isinstance(raw, dict):
        return {}
    cache: dict[int, dict[str, object] | None] = {}
    for key, value in raw.items():
        try:
            cache[int(key)] = value if value is None else dict(value)
        except (TypeError, ValueError):
            continue
    return cache


def _save_species_cache(path: Path, build: str, entries: dict[int, dict[str, object] | None]) -> None:
    """Write the census cache atomically.

    Args:
        path: JSON cache file.
        build: Current client build string.
        entries: Mapping FileDataID -> metadata or `None`.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "version": SPECIES_CACHE_VERSION,
        "build": build,
        "species": {str(key): value for key, value in sorted(entries.items())},
    }
    temp = path.with_suffix(".json.tmp")
    temp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    os.replace(temp, path)


def collect_species(
    storage: CascStorage,
    species_listfile: object,
    entries_by_map: Sequence[tuple[int, Placement, object, dict[int, MddfEntry]]],
    *,
    limit: int | None = None,
    cache: dict[int, dict[str, object] | None] | None = None,
    cache_out: dict[int, dict[str, object] | None] | None = None,
) -> list[FoliageSpecies]:
    """Find and deduplicate bakeable foliage species across the scanned maps.

    A species is bakeable when it has alpha textures, sane geometry, and at least one locally readable alpha
    texture. Species are assigned global indices in FileDataID order; page/layer assignment happens in
    {@link assign_species_pages}.

    Args:
        storage: Open CASC storage.
        species_listfile: Listfile containing every `.m2` path (used for `MMDX` fallback).
        entries_by_map: `(map_id, placement, listfile, m2_by_uid)` tuples from the scan.
        limit: Optional maximum number of bakeable species, for spikes and tests.
        cache: Optional per-FileDataID metadata from a previous census (`None` marks a rejected model).
        cache_out: Optional dict that receives the metadata (or `None`) for every visited FileDataID.

    Returns:
        Deduplicated species sorted by FileDataID, without page assignment yet.
    """
    stats = BuildingsStats()
    m2_cache: dict[int, object | None] = {}
    seen: set[int] = set()
    rejected: set[int] = set()
    found: list[FoliageSpecies] = []
    total = sum(len(m2_by_uid) for _map_id, _placement, _listfile, m2_by_uid in entries_by_map)
    processed = 0
    for _map_id, _placement, _listfile, m2_by_uid in entries_by_map:
        for entry in m2_by_uid.values():
            processed += 1
            if processed % 5000 == 0:
                telemetry.log(
                    logging.INFO,
                    "foliage.census_progress",
                    scanned=processed,
                    total=total,
                    found=len(found),
                )
            fdid = _resolve_fdid(entry, species_listfile)
            if fdid is None or fdid in seen or fdid in rejected:
                continue
            seen.add(fdid)
            paths = species_listfile.paths_of([fdid])  # type: ignore[attr-defined]
            path = paths.get(fdid) or entry.name_path or ""
            if not is_foliage_path(path):
                rejected.add(fdid)
                if cache_out is not None:
                    cache_out[fdid] = None
                continue
            cached = cache.get(fdid, _CACHE_MISS) if cache is not None else _CACHE_MISS
            if cached is not _CACHE_MISS:
                if cached is None:
                    rejected.add(fdid)
                    continue
                found.append(
                    FoliageSpecies(
                        fdid=fdid,
                        path=str(cached["path"]),
                        index=-1,
                        hash=species_hash(fdid, str(cached["path"]), 0, 1),
                        page=-1,
                        layer_base=-1,
                        views_per_side=DEFAULT_VIEWS_PER_SIDE,
                        tile_size_log2=int(math.log2(DEFAULT_TILE_SIZE)),
                        triangles=int(cached["triangles"]),
                        extent=float(cached["extent"]),
                        texture_fdids=tuple(int(value) for value in cached["textures"]),  # type: ignore[union-attr]
                    )
                )
                if limit is not None and len(found) >= limit:
                    break
                continue
            asset = _load_m2_asset(storage, species_listfile, entry, m2_cache, stats)  # type: ignore[arg-type]
            if asset is None or not asset.alpha_texture_fdids:
                rejected.add(fdid)
                if cache_out is not None:
                    cache_out[fdid] = None
                continue
            if asset.raw_extent < MIN_EXTENT_YARDS or not MIN_TRIANGLES <= asset.raw_triangles <= MAX_TRIANGLES:
                rejected.add(fdid)
                if cache_out is not None:
                    cache_out[fdid] = None
                continue
            textures = _alpha_textures_available(storage, entry, asset)
            if not textures:
                rejected.add(fdid)
                if cache_out is not None:
                    cache_out[fdid] = None
                continue
            if cache_out is not None:
                cache_out[fdid] = {
                    "path": path,
                    "triangles": int(asset.raw_triangles),
                    "extent": float(asset.raw_extent),
                    "textures": list(textures),
                }
            found.append(
                FoliageSpecies(
                    fdid=fdid,
                    path=path,
                    index=-1,
                    hash=species_hash(fdid, path, 0, 1),
                    page=-1,
                    layer_base=-1,
                    views_per_side=DEFAULT_VIEWS_PER_SIDE,
                    tile_size_log2=int(math.log2(DEFAULT_TILE_SIZE)),
                    triangles=asset.raw_triangles,
                    extent=asset.raw_extent,
                    texture_fdids=textures,
                )
            )
            if limit is not None and len(found) >= limit:
                break
        if limit is not None and len(found) >= limit:
            break
    found.sort(key=lambda species: species.fdid)
    return found


def assign_species_pages(
    species: Sequence[FoliageSpecies], *, max_layers: int = DEFAULT_MAX_LAYERS
) -> list[FoliageSpecies]:
    """Assign global indices, atlas pages and layer bases to species.

    Args:
        species: Deduplicated species in FileDataID order.
        max_layers: Maximum layers per atlas page.

    Returns:
        Species with `index`, `page` and `layer_base` filled.

    Raises:
        ValueError: If a species view count does not fit the page.
    """
    assigned: list[FoliageSpecies] = []
    page_layers = 0
    page = 0
    for index, item in enumerate(species):
        layers = item.views_per_side * item.views_per_side
        if layers > max_layers:
            raise ValueError(f"species {item.fdid} needs {layers} layers, page max is {max_layers}")
        if page_layers + layers > max_layers:
            page += 1
            page_layers = 0
        assigned.append(replace(item, index=index, page=page, layer_base=page_layers))
        page_layers += layers
    return assigned


def _world_cell(placement: Placement, entry: MddfEntry) -> tuple[int, int, tuple[float, float, float], TreeInstance]:
    """Compute the world cell, float64 centre and RTC instance for one placement.

    Args:
        placement: Map placement on the shared world grid.
        entry: `MDDF` placement.

    Returns:
        `(wx, wy, centre_yards, instance)` with the instance species/flags left to the caller.
    """
    adt_x, adt_y, z = mddf_to_world_coords(entry, np.zeros((1, 3), dtype=np.float32))
    world_x = float(adt_x[0]) + float(placement.world_x)
    world_y = float(adt_y[0]) + float(placement.world_y)
    wx = math.floor(world_x)
    wy = math.floor(world_y)
    centre = (
        (wx + 0.5) * ADT_SIZE_YARDS,
        (wy + 0.5) * ADT_SIZE_YARDS,
        0.0,
    )
    z_offset = float(placement.min_terrain_z or 0.0)
    pos_z = float(z[0]) - z_offset
    if pos_z < 0.0:
        pos_z = 0.0
    instance = TreeInstance(
        rtc_x=world_x * ADT_SIZE_YARDS - centre[0],
        rtc_y=world_y * ADT_SIZE_YARDS - centre[1],
        rtc_z=pos_z,
        yaw=radians_to_yaw(math.radians(float(entry.rotation_deg[1]) % 360.0)),
        species=0,
        scale=float(entry.scale),
        seed=int(entry.unique_id) & 0xFFFF,
        flags=1,
    )
    return wx, wy, centre, instance


def build_instance_tiles(
    entries_by_map: Sequence[tuple[int, Placement, object, dict[int, MddfEntry]]],
    species_by_fdid: dict[int, FoliageSpecies],
    *,
    max_layers: int = DEFAULT_MAX_LAYERS,
) -> dict[tuple[int, int], FoliageTile]:
    """Build one `FoliageTile` per world ADT from the scanned placements.

    Args:
        entries_by_map: Scanned placements per map.
        species_by_fdid: Assigned species keyed by FileDataID.
        max_layers: Maximum layers per page (used for validation).

    Returns:
        Mapping from world ADT `(wx, wy)` to its foliage tile.
    """
    _ = max_layers
    raw: dict[tuple[int, int], list[TreeInstance]] = {}
    centres: dict[tuple[int, int], tuple[float, float, float]] = {}
    for _map_id, placement, map_listfile, m2_by_uid in entries_by_map:
        for entry in m2_by_uid.values():
            fdid = _resolve_fdid(entry, map_listfile)
            if fdid is None:
                continue
            species = species_by_fdid.get(fdid)
            if species is None:
                continue
            wx, wy, centre, instance = _world_cell(placement, entry)
            instance = replace(instance, species=species.index)
            raw.setdefault((wx, wy), []).append(instance)
            centres[(wx, wy)] = centre

    tiles: dict[tuple[int, int], FoliageTile] = {}
    species_by_index = {species.index: species for species in species_by_fdid.values()}
    for key, instances in raw.items():
        species_indices = {instance.species for instance in instances}
        table_species = sorted(species_indices)
        table = tuple(
            TileSpecies(
                species_hash=species_by_index[index].hash,
                global_species=index,
                page=species_by_index[index].page,
                layer_base=species_by_index[index].layer_base,
                views_per_side=species_by_index[index].views_per_side,
                tile_size_log2=species_by_index[index].tile_size_log2,
            )
            for index in table_species
        )
        ordered = sorted(
            instances,
            key=lambda instance: (
                species_by_index[instance.species].page,
                instance.species,
                instance.seed,
            ),
        )
        groups: list[TileDrawGroup] = []
        current_page: int | None = None
        first = 0
        for position, instance in enumerate(ordered):
            page = species_by_index[instance.species].page
            if current_page is None:
                current_page = page
                first = position
            elif page != current_page:
                groups.append(
                    TileDrawGroup(page=current_page, first_instance=first, instance_count=position - first)
                )
                current_page = page
                first = position
        if current_page is not None:
            groups.append(
                TileDrawGroup(page=current_page, first_instance=first, instance_count=len(ordered) - first)
            )
        tiles[key] = FoliageTile(
            tile_wx=key[0],
            tile_wy=key[1],
            center=centres[key],
            species=table,
            instances=tuple(ordered),
            groups=tuple(groups),
        )
    return tiles


def write_foliage_tiles(
    tiles_dir: Path,
    tiles: dict[tuple[int, int], FoliageTile],
    species: Sequence[FoliageSpecies],
    *,
    views_per_side: int,
    tile_size: int,
    max_layers: int,
    partial: bool = False,
    atlas_baked: bool = False,
    has_meshes: bool = False,
    pages: Sequence[object] | None = None,
) -> tuple[dict[str, object], int]:
    """Write every `WTI1` tile and the `foliage/index.json` atomically.

    Args:
        tiles_dir: Root tile directory (`TILES_DIR`).
        tiles: Tiles keyed by world ADT.
        species: Assigned species metadata.
        views_per_side: Octahedral views per side.
        tile_size: Tile size in pixels.
        max_layers: Maximum layers per atlas page.
        partial: True for a limited spike/index.
        atlas_baked: True when the KTX2 page files already exist.
        has_meshes: True when per-species `.wmesh` / `.webp` files were exported.
        pages: Optional page metadata objects exposing `to_json()`.

    Returns:
        `(index_payload, total_bytes)`.
    """
    out_dir = tiles_dir / "foliage"
    out_dir.mkdir(parents=True, exist_ok=True)
    tile_entries: list[dict[str, int | str]] = []
    total_bytes = 0
    for (wx, wy), tile in sorted(tiles.items()):
        payload = build_wti_tile(tile)
        path = out_dir / f"{wx}_{wy}.wti"
        temp = path.with_suffix(".wti.tmp")
        temp.write_bytes(payload)
        os.replace(temp, path)
        tile_entries.append(
            {
                "wx": wx,
                "wy": wy,
                "file": path.name,
                "instances": len(tile.instances),
                "bytes": len(payload),
            }
        )
        total_bytes += len(payload)

    pages_payload = (
        [item.to_json() for item in pages]  # type: ignore[attr-defined]
        if pages is not None
        else [
            {
                "index": page,
                "layers": max_layers,
                "albedo": f"pages/{page:04d}_albedo.ktx2",
                "surface": f"pages/{page:04d}_surface.ktx2",
            }
            for page in range(max((item.page for item in species), default=-1) + 1)
        ]
    )
    index: dict[str, object] = {
        "version": 1,
        "partial": partial,
        "atlasBaked": atlas_baked,
        "hasMeshes": has_meshes,
        "viewsPerSide": views_per_side,
        "tileSize": tile_size,
        "layersPerSpecies": views_per_side * views_per_side,
        "maxLayers": max_layers,
        "importedAtMs": int(time.time() * 1000),
        "pages": pages_payload,
        "species": [item.to_json() for item in species],
        "tiles": tile_entries,
    }
    index_path = out_dir / "index.json"
    temp_index = out_dir / "index.json.tmp"
    temp_index.write_text(json.dumps(index, separators=(",", ":")), encoding="utf-8")
    os.replace(temp_index, index_path)
    return index, total_bytes


_MESH_WORKER_STORAGE: CascStorage | None = None


def _init_mesh_worker(wow_root: str, product: str) -> None:
    """Open the per-process CASC storage used by a near-mesh export worker.

    Args:
        wow_root: Client root directory.
        product: Client product identifier.
    """
    global _MESH_WORKER_STORAGE
    _MESH_WORKER_STORAGE = CascStorage(Path(wow_root), product)


def _write_atomic_bytes(path: Path, data: bytes) -> None:
    """Write `data` to `path` atomically via a temporary sibling file.

    Args:
        path: Target file path.
        data: Bytes to write.
    """
    temp = path.with_suffix(f"{path.suffix}.tmp")
    temp.write_bytes(data)
    os.replace(temp, path)


def _export_one_species_mesh(
    storage: CascStorage,
    species_dir: Path,
    item: FoliageSpecies,
) -> tuple[tuple[float, float, float, float], int]:
    """Load, pack, and write `.wmesh` + `.webp` files for one species.

    Args:
        storage: Open CASC storage.
        species_dir: Output `foliage/species` directory.
        item: Species metadata.

    Returns:
        `(bounds_tuple, bytes_written)`.
    """
    from .impostor import load_species_mesh

    mesh = load_species_mesh(storage, item)
    height = float(mesh.bounds["height"])
    radius = float(mesh.bounds["radius"])
    center_z = float(mesh.bounds["centerZ"])
    half_extent = float(mesh.bounds["halfExtent"])

    wmesh_bytes = pack_wmesh(
        mesh,
        half_extent_yards=half_extent,
        center_z_yards=center_z,
        height_yards=height,
    )
    webp_bytes = encode_species_atlas_webp(mesh.atlas)

    _write_atomic_bytes(species_dir / f"{item.index}.wmesh", wmesh_bytes)
    _write_atomic_bytes(species_dir / f"{item.index}.webp", webp_bytes)
    return (height, radius, center_z, half_extent), len(wmesh_bytes) + len(webp_bytes)


def _export_mesh_worker_task(
    task: tuple[FoliageSpecies, str],
) -> tuple[int, tuple[float, float, float, float] | None, int, str | None]:
    """Export one species near mesh inside a worker process.

    Args:
        task: `(species, species_dir_path)`.

    Returns:
        `(fdid, bounds_or_none, bytes_written, error_or_none)`.

    Raises:
        RuntimeError: If the worker storage was not initialized.
    """
    if _MESH_WORKER_STORAGE is None:
        raise RuntimeError("mesh worker was not initialized")
    item, species_dir_str = task
    try:
        bounds, total_bytes = _export_one_species_mesh(_MESH_WORKER_STORAGE, Path(species_dir_str), item)
    except Exception as exc:  # noqa: BLE001 - one bad species must not abort the export
        return (item.fdid, None, 0, f"{type(exc).__name__}: {exc}")
    return (item.fdid, bounds, total_bytes, None)


def export_species_meshes(
    storage: CascStorage | None,
    species: Sequence[FoliageSpecies],
    tiles_dir: Path,
    *,
    workers: int = 1,
    wow_root: Path | None = None,
    product: str = "wowf",
) -> tuple[list[FoliageSpecies], int]:
    """Export `{index}.wmesh` and `{index}.webp` near-camera assets for every bakeable species.

    Args:
        storage: Open CASC storage for the sequential path (`workers <= 1`).
        species: Assigned species list with valid `index` values.
        tiles_dir: Root tile directory (`TILES_DIR`).
        workers: Worker process count (`> 1` uses `ProcessPoolExecutor`).
        wow_root: Client root directory (required when `workers > 1`).
        product: Client product identifier.

    Returns:
        `(survived_species_with_bounds, total_bytes_written)`.

    Raises:
        ValueError: If `workers > 1` without `wow_root`, or `workers <= 1` without `storage`.
    """
    from concurrent.futures import ProcessPoolExecutor

    species_dir = tiles_dir / "foliage" / "species"
    species_dir.mkdir(parents=True, exist_ok=True)
    if not species:
        return [], 0

    survived: list[FoliageSpecies] = []
    total_bytes = 0

    if workers > 1:
        if wow_root is None:
            raise ValueError("wow_root is required when workers > 1")
        tasks = [(item, str(species_dir)) for item in species]
        results: dict[int, tuple[tuple[float, float, float, float] | None, int, str | None]] = {}
        with ProcessPoolExecutor(
            max_workers=max(1, workers),
            initializer=_init_mesh_worker,
            initargs=(str(wow_root), product),
        ) as pool:
            for done, (fdid, bounds, written, error) in enumerate(
                pool.map(_export_mesh_worker_task, tasks, chunksize=4),
                start=1,
            ):
                results[fdid] = (bounds, written, error)
                if done % 20 == 0 or done == len(species):
                    telemetry.log(
                        logging.INFO,
                        "foliage.mesh_progress",
                        done=done,
                        total=len(species),
                    )
        for item in species:
            bounds, written, error = results.get(item.fdid, (None, 0, "worker returned no result"))
            if bounds is None:
                telemetry.log(
                    logging.WARNING,
                    "foliage.species_unbakeable",
                    file_data_id=item.fdid,
                    index=item.index,
                    reason="mesh_worker",
                    message=error or "",
                )
                continue
            total_bytes += written
            survived.append(replace(item, bounds=bounds if item.bounds is None else item.bounds))
        return survived, total_bytes

    if storage is None:
        raise ValueError("storage is required when workers <= 1")
    for done, item in enumerate(species, start=1):
        try:
            bounds, written = _export_one_species_mesh(storage, species_dir, item)
        except Exception as exc:  # noqa: BLE001 - one bad species must not abort the export
            telemetry.log(
                logging.WARNING,
                "foliage.species_unbakeable",
                file_data_id=item.fdid,
                index=item.index,
                reason=type(exc).__name__,
                message=str(exc),
            )
            continue
        total_bytes += written
        survived.append(replace(item, bounds=bounds if item.bounds is None else item.bounds))
        if done % 20 == 0 or done == len(species):
            telemetry.log(
                logging.INFO,
                "foliage.mesh_progress",
                done=done,
                total=len(species),
            )
    return survived, total_bytes


def _species_from_index_json(raw_species: Sequence[object]) -> list[FoliageSpecies]:
    """Reconstruct `FoliageSpecies` records from an existing `foliage/index.json` payload.

    Args:
        raw_species: JSON list under `index["species"]`.

    Returns:
        Parsed species list preserving exact `index`, `page`, and `layer_base`.

    Raises:
        ValueError: If any species entry is malformed.
    """
    parsed: list[FoliageSpecies] = []
    for raw in raw_species:
        if not isinstance(raw, dict):
            raise ValueError("foliage index species entry must be an object")
        tile_size = int(raw["tileSize"])
        bounds: tuple[float, float, float, float] | None = None
        if all(key in raw for key in ("heightYards", "radiusYards", "centerZYards", "halfExtentYards")):
            bounds = (
                float(raw["heightYards"]),
                float(raw["radiusYards"]),
                float(raw["centerZYards"]),
                float(raw["halfExtentYards"]),
            )
        raw_textures = raw.get("textureFdids", [])
        texture_fdids = tuple(int(value) for value in raw_textures) if isinstance(raw_textures, list) else ()
        parsed.append(
            FoliageSpecies(
                fdid=int(raw["fdid"]),
                path=str(raw["path"]),
                index=int(raw["index"]),
                hash=int(raw["hash"]),
                page=int(raw["page"]),
                layer_base=int(raw["layerBase"]),
                views_per_side=int(raw["viewsPerSide"]),
                tile_size_log2=int(math.log2(max(1, tile_size))),
                triangles=int(raw["triangles"]),
                extent=float(raw["extentYards"]),
                texture_fdids=texture_fdids,
                bounds=bounds,
            )
        )
    return parsed


def run_foliage_maps(
    settings: Settings,
    map_ids: Sequence[int],
    *,
    write_db: bool = True,
    limit: int | None = None,
    views_per_side: int = DEFAULT_VIEWS_PER_SIDE,
    tile_size: int = DEFAULT_TILE_SIZE,
    max_layers: int | None = None,
    atlas: bool = False,
    atlas_backend: str | None = None,
    atlas_bin: bool = True,
    meshes: bool = False,
    workers: int = 1,
) -> FoliageStats:
    """Scan maps, collect bakeable foliage species and write instance tiles, meshes and the index.

    When `meshes=True` and `atlas=False` against a directory that already contains a baked `foliage/index.json`
    (`atlasBaked=True`), only the near 3D meshes are exported and `index.json` is updated in place with
    `hasMeshes=True` so existing `.wti` tiles and KTX2 pages are preserved untouched.

    Args:
        settings: Environment settings (client, tiles, cache, DB).
        map_ids: Map ids to scan.
        write_db: Touch `maps.imported_at` for each scanned map.
        limit: Optional species limit for a spike.
        views_per_side: Octahedral views per side.
        tile_size: Atlas tile size in pixels.
        max_layers: Maximum layers per atlas page; None means one species per page (`views_per_side` squared).
        atlas: Bake and write the KTX2 atlas pages.
        atlas_backend: Optional moderngl backend for the baker (`"egl"` in Docker).
        atlas_bin: Also write the raw RGBA8 `*.bin` fallback pages (large).
        meshes: Export near 3D meshes (`foliage/species/{index}.wmesh` and `.webp`).
        workers: Process count for mesh validation, mesh export and page baking (1 = sequential).

    Returns:
        Summary of the instance/mesh build.

    Raises:
        ImportFailedError: If the database is required but `DATABASE_URL` is missing.
    """
    from .terrain import ImportFailedError

    started = time.time()
    if write_db and settings.database_url is None:
        raise ImportFailedError("DATABASE_URL is not set")
    validate_layout(LAYOUT)
    if max_layers is None:
        max_layers = views_per_side * views_per_side

    existing_index_path = settings.tiles_dir / "foliage" / "index.json"
    if meshes and not atlas and existing_index_path.is_file():
        try:
            existing_index = json.loads(existing_index_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            existing_index = None
        if (
            isinstance(existing_index, dict)
            and existing_index.get("atlasBaked") is True
            and isinstance(existing_index.get("species"), list)
            and len(existing_index["species"]) > 0
        ):
            existing_species = _species_from_index_json(existing_index["species"])
            if limit is not None:
                existing_species = existing_species[:limit]
            with telemetry.step("import.foliage.meshes", species=len(existing_species), workers=workers) as span:
                if workers > 1:
                    survived, mesh_bytes = export_species_meshes(
                        None,
                        existing_species,
                        settings.tiles_dir,
                        workers=workers,
                        wow_root=settings.wow_root,
                        product=settings.wow_product,
                    )
                else:
                    with CascStorage(settings.wow_root, settings.wow_product) as storage:
                        survived, mesh_bytes = export_species_meshes(
                            storage,
                            existing_species,
                            settings.tiles_dir,
                            workers=1,
                        )
                existing_index["hasMeshes"] = True
                existing_index["importedAtMs"] = int(time.time() * 1000)
                _write_atomic_bytes(
                    existing_index_path,
                    json.dumps(existing_index, separators=(",", ":")).encode("utf-8"),
                )
                span.set_attribute("species", len(survived))
                span.set_attribute("mesh_bytes", mesh_bytes)
                telemetry.log(
                    logging.INFO,
                    "foliage.meshes_summary",
                    species=len(survived),
                    bytes=mesh_bytes,
                )
            tiles_list = existing_index.get("tiles", [])
            instance_count = (
                sum(int(tile.get("instances", 0)) for tile in tiles_list if isinstance(tile, dict))
                if isinstance(tiles_list, list)
                else 0
            )
            return FoliageStats(
                maps=len(map_ids),
                placements=instance_count,
                species=len(survived),
                tiles=len(tiles_list) if isinstance(tiles_list, list) else 0,
                instances=instance_count,
                bytes=mesh_bytes,
                seconds=round(time.time() - started, 1),
            )

    entries_by_map: list[tuple[int, Placement, object, dict[int, MddfEntry]]] = []
    placements = 0
    page_infos: list[object] = []
    mesh_bytes = 0
    with telemetry.step("import.foliage", map_ids=list(map_ids)) as span:
        with telemetry.step("casc.open", product=settings.wow_product):
            storage = CascStorage(settings.wow_root, settings.wow_product)
        with storage:
            listfile_path = ensure_listfile(settings)
            species_listfile = _load_buildings_listfile(listfile_path, "azeroth")
            for map_id in map_ids:
                name = internal_name(map_id)
                placement = placement_of(map_id)
                listfile = _load_buildings_listfile(listfile_path, name)
                stats = BuildingsStats()
                _, m2_by_uid = _scan_map_objects(
                    storage, listfile, map_id, name, placement, stats
                )
                placements += len(m2_by_uid)
                entries_by_map.append((map_id, placement, listfile, m2_by_uid))
            cache_path = settings.cache_dir / "foliage" / f"species-{storage.build}.json"
            species_cache = _load_species_cache(cache_path, storage.build)
            species_cache_out: dict[int, dict[str, object] | None] = {}
            species = collect_species(
                storage,
                species_listfile,
                entries_by_map,
                limit=limit,
                cache=species_cache,
                cache_out=species_cache_out,
            )
            if species_cache_out:
                # Merge so scanning one map never drops another map's cached species.
                _save_species_cache(cache_path, storage.build, {**species_cache, **species_cache_out})
            species = [
                replace(
                    item,
                    views_per_side=views_per_side,
                    tile_size_log2=int(math.log2(tile_size)),
                )
                for item in species
            ]
            species = assign_species_pages(species, max_layers=max_layers)
            tiles = build_instance_tiles(
                entries_by_map,
                {item.fdid: item for item in species},
                max_layers=max_layers,
            )
            if atlas:
                from .impostor import (
                    bake_foliage_pages,
                    load_species_mesh,
                    validate_species_parallel,
                )

                survived: list[FoliageSpecies] = []
                if workers > 1:
                    results = validate_species_parallel(
                        settings.wow_root,
                        settings.wow_product,
                        species,
                        workers=workers,
                    )
                    for item in species:
                        bounds, error = results.get(item.fdid, (None, "worker returned no result"))
                        if bounds is None:
                            telemetry.log(
                                logging.WARNING,
                                "foliage.species_unbakeable",
                                file_data_id=item.fdid,
                                index=item.index,
                                reason="worker",
                                message=error or "",
                            )
                            continue
                        survived.append(replace(item, bounds=bounds))
                    telemetry.log(
                        logging.INFO,
                        "foliage.validate_progress",
                        done=len(species),
                        total=len(species),
                        kept=len(survived),
                    )
                else:
                    validated = 0
                    for item in species:
                        validated += 1
                        try:
                            mesh = load_species_mesh(storage, item)
                        except Exception as exc:  # noqa: BLE001 - one bad model must not abort the bake
                            telemetry.log(
                                logging.WARNING,
                                "foliage.species_unbakeable",
                                file_data_id=item.fdid,
                                index=item.index,
                                reason=type(exc).__name__,
                                message=str(exc),
                            )
                            if validated % 10 == 0:
                                telemetry.log(
                                    logging.INFO,
                                    "foliage.validate_progress",
                                    done=validated,
                                    total=len(species),
                                    kept=len(survived),
                                )
                            continue
                        survived.append(
                            replace(
                                item,
                                bounds=(
                                    float(mesh.bounds["height"]),
                                    float(mesh.bounds["radius"]),
                                    float(mesh.bounds["centerZ"]),
                                    float(mesh.bounds["halfExtent"]),
                                ),
                            )
                        )
                        if validated % 10 == 0 or validated == len(species):
                            telemetry.log(
                                logging.INFO,
                                "foliage.validate_progress",
                                done=validated,
                                total=len(species),
                                kept=len(survived),
                            )
                dropped = len(species) - len(survived)
                if dropped:
                    telemetry.log(logging.WARNING, "foliage.species_skipped", dropped=dropped)
                species = assign_species_pages(
                    [replace(item, page=-1, layer_base=-1) for item in survived],
                    max_layers=max_layers,
                )
                tiles = build_instance_tiles(
                    entries_by_map,
                    {item.fdid: item for item in species},
                    max_layers=max_layers,
                )
                page_infos = list(
                    bake_foliage_pages(
                        storage,
                        species,
                        settings.tiles_dir,
                        size=tile_size,
                        views=views_per_side,
                        max_layers=max_layers,
                        backend=atlas_backend,
                        write_bin=atlas_bin,
                        workers=workers,
                        wow_root=settings.wow_root,
                        product=settings.wow_product,
                    )
                )
                if meshes:
                    species, mesh_bytes = export_species_meshes(
                        storage,
                        species,
                        settings.tiles_dir,
                        workers=workers,
                        wow_root=settings.wow_root,
                        product=settings.wow_product,
                    )
            elif meshes:
                survived, mesh_bytes = export_species_meshes(
                    storage,
                    species,
                    settings.tiles_dir,
                    workers=workers,
                    wow_root=settings.wow_root,
                    product=settings.wow_product,
                )
                species = assign_species_pages(
                    [replace(item, page=-1, layer_base=-1) for item in survived],
                    max_layers=max_layers,
                )
                tiles = build_instance_tiles(
                    entries_by_map,
                    {item.fdid: item for item in species},
                    max_layers=max_layers,
                )

        index, total_bytes = write_foliage_tiles(
            settings.tiles_dir,
            tiles,
            species,
            views_per_side=views_per_side,
            tile_size=tile_size,
            max_layers=max_layers,
            partial=limit is not None,
            atlas_baked=bool(page_infos),
            has_meshes=meshes,
            pages=page_infos if page_infos else None,
        )
        total_bytes += mesh_bytes
        if write_db:
            assert settings.database_url is not None
            for map_id in map_ids:
                touch_map_imported_at(settings.database_url, map_id)
        instances = sum(len(tile.instances) for tile in tiles.values())
        span.set_attribute("species", len(species))
        span.set_attribute("tiles", len(tiles))
        span.set_attribute("instances", instances)
        telemetry.log(
            logging.INFO,
            "foliage.summary",
            map_ids=list(map_ids),
            placements=placements,
            species=len(species),
            pages=len(index["pages"]),  # type: ignore[arg-type]
            tiles=len(tiles),
            instances=instances,
            bytes=total_bytes,
            partial=limit is not None,
        )
    return FoliageStats(
        maps=len(map_ids),
        placements=placements,
        species=len(species),
        tiles=len(tiles),
        instances=sum(len(tile.instances) for tile in tiles.values()),
        bytes=total_bytes,
        seconds=round(time.time() - started, 1),
    )
