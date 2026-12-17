#!/usr/bin/env python3
"""Deterministic synthetic scene generator for the Recast/Detour library test.

Writes three little-endian geometry files per world and one ``scene.json`` into
``scene/`` (next to this script's parent folder). Everything is synthetic: no game
data is read. The file layout is specified in ``scene/FORMAT.md``.

Local construction frame: ``U`` runs north, ``V`` runs west, ``Z`` is up, measured from
the south-east corner of the world. The stored frame ``F`` adds the world origin:
``F = (origin.x + U, origin.y + V, Z)``.

Usage:
    python -I gen_scene.py [--out-dir DIR]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from contextlib import contextmanager
from pathlib import Path

import numpy as np

SEED = 20261210
TILE = 533.3333
TERRAIN_CELLS = 128
TCELL = TILE / TERRAIN_CELLS
VOXEL_CELLS = 1280
SWEEP_VOXEL_CELLS = 2000
CS = TILE / VOXEL_CELLS
CH = 0.2
PAD = 0.15
AGENT_HEIGHT = 2.0
AGENT_RADIUS = 0.4
AGENT_CLIMB = 0.8
MAX_SLOPE_DEG = 50.0
STEEP_FROM_DEG = 46.0
BLEND = 25.0
ZERO_NORMAL_EPS = 1e-12
REFERENCE_SPEED = 7.0
HERE = Path(__file__).resolve().parent
DEFAULT_OUT = HERE.parent / "scene"

AREA_NAMES = {
    0: "NotWalkable",
    1: "Ground",
    2: "Steep",
    3: "ShallowWater",
    4: "DeepWater",
    5: "Blocked",
    6: "Elevator",
}


def tan_deg(deg: float) -> float:
    """Returns the tangent of an angle in degrees.

    Args:
        deg: Angle in degrees.

    Returns:
        The tangent as a float.
    """
    return math.tan(math.radians(deg))


def snap_to_ch(value: float, direction: str) -> float:
    """Snaps a height to a multiple of the cell height.

    Args:
        value: Height in yards.
        direction: ``"floor"`` or ``"ceil"``.

    Returns:
        The snapped height.

    Raises:
        ValueError: If ``direction`` is neither ``"floor"`` nor ``"ceil"``.
    """
    cells = value / CH
    if direction == "floor":
        return math.floor(cells + 1e-9) * CH
    if direction == "ceil":
        return math.ceil(cells - 1e-9) * CH
    raise ValueError(direction)


# ---------------------------------------------------------------------------
# Triangle primitives. Arrays have shape (n, 3, 3): triangles, corners, (U, V, Z).
# ---------------------------------------------------------------------------


def orient(tris: np.ndarray, hint: np.ndarray) -> np.ndarray:
    """Flips triangles whose normal points against a hint vector.

    Args:
        tris: Triangles, shape (n, 3, 3).
        hint: Desired outward direction, shape (3,).

    Returns:
        Triangles whose normals have a non-negative dot product with ``hint``.
    """
    normals = np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0])
    flip = (normals @ hint) < 0
    out = tris.copy()
    out[flip, 1] = tris[flip, 2]
    out[flip, 2] = tris[flip, 1]
    return out


def drop_degenerate(tris: np.ndarray) -> np.ndarray:
    """Removes triangles whose cross product length is below 1e-9.

    Args:
        tris: Triangles, shape (n, 3, 3).

    Returns:
        The non-degenerate triangles.
    """
    lengths = np.linalg.norm(np.cross(tris[:, 1] - tris[:, 0], tris[:, 2] - tris[:, 0]), axis=1)
    return tris[lengths > 1e-9]


def quad(a, b, c, d, hint) -> np.ndarray:
    """Builds the two triangles of a quad, wound towards a hint direction.

    Args:
        a: First corner (U, V, Z).
        b: Second corner.
        c: Third corner.
        d: Fourth corner.
        hint: Outward direction used to choose the winding.

    Returns:
        Triangles, shape (m, 3, 3), degenerate ones removed.
    """
    tris = np.array([[a, b, c], [a, c, d]], dtype=np.float64)
    tris = orient(tris, np.asarray(hint, dtype=np.float64))
    return drop_degenerate(tris)


def tri3(a, b, c, hint) -> np.ndarray:
    """Builds one triangle wound towards a hint direction.

    Args:
        a: First corner (U, V, Z).
        b: Second corner.
        c: Third corner.
        hint: Outward direction used to choose the winding.

    Returns:
        Triangles, shape (m, 3, 3), degenerate ones removed.
    """
    tris = np.array([[a, b, c]], dtype=np.float64)
    tris = orient(tris, np.asarray(hint, dtype=np.float64))
    return drop_degenerate(tris)


def cat(parts: list) -> np.ndarray:
    """Concatenates triangle arrays.

    Args:
        parts: Arrays of shape (n, 3, 3), possibly empty.

    Returns:
        One array of shape (sum n, 3, 3).
    """
    parts = [p for p in parts if len(p) > 0]
    if not parts:
        return np.zeros((0, 3, 3))
    return np.concatenate(parts, axis=0)


def box(u0, u1, v0, v1, z0, z1, faces=("top", "bottom", "u0", "u1", "v0", "v1")) -> np.ndarray:
    """Builds the faces of an axis-aligned box, every face wound outward.

    Args:
        u0: Minimum U.
        u1: Maximum U.
        v0: Minimum V.
        v1: Maximum V.
        z0: Minimum Z.
        z1: Maximum Z.
        faces: Which faces to emit.

    Returns:
        Triangles, shape (m, 3, 3).
    """
    parts = []
    if "top" in faces:
        parts.append(quad((u0, v0, z1), (u1, v0, z1), (u1, v1, z1), (u0, v1, z1), (0, 0, 1)))
    if "bottom" in faces:
        parts.append(quad((u0, v0, z0), (u1, v0, z0), (u1, v1, z0), (u0, v1, z0), (0, 0, -1)))
    if "u0" in faces:
        parts.append(quad((u0, v0, z0), (u0, v1, z0), (u0, v1, z1), (u0, v0, z1), (-1, 0, 0)))
    if "u1" in faces:
        parts.append(quad((u1, v0, z0), (u1, v1, z0), (u1, v1, z1), (u1, v0, z1), (1, 0, 0)))
    if "v0" in faces:
        parts.append(quad((u0, v0, z0), (u1, v0, z0), (u1, v0, z1), (u0, v0, z1), (0, -1, 0)))
    if "v1" in faces:
        parts.append(quad((u0, v1, z0), (u1, v1, z0), (u1, v1, z1), (u0, v1, z1), (0, 1, 0)))
    return cat(parts)


class Mesh:
    """Triangle soup under construction with named, contiguous triangle groups."""

    def __init__(self) -> None:
        """Creates an empty mesh."""
        self.verts: list[np.ndarray] = []
        self.tris: list[np.ndarray] = []
        self.vertex_count = 0
        self.triangle_count = 0
        self.groups: list[dict] = []

    def add_indexed(self, verts: np.ndarray, tris_local: np.ndarray) -> int:
        """Adds shared vertices and triangles that index them.

        Args:
            verts: Local (U, V, Z) vertices, shape (k, 3).
            tris_local: Triangle indices into ``verts``, shape (m, 3).

        Returns:
            The global index of the first added vertex.
        """
        base = self.vertex_count
        self.verts.append(np.asarray(verts, dtype=np.float64))
        self.tris.append(np.asarray(tris_local, dtype=np.int64) + base)
        self.vertex_count += len(verts)
        self.triangle_count += len(tris_local)
        return base

    def add_loose(self, tris_xyz: np.ndarray) -> None:
        """Adds triangles that each own three new vertices.

        Args:
            tris_xyz: Triangles, shape (m, 3, 3).
        """
        count = len(tris_xyz)
        if count == 0:
            return
        base = self.vertex_count
        self.verts.append(tris_xyz.reshape(-1, 3).astype(np.float64))
        self.tris.append(np.arange(3 * count, dtype=np.int64).reshape(count, 3) + base)
        self.vertex_count += 3 * count
        self.triangle_count += count

    def add_existing(self, tri_indices: np.ndarray) -> None:
        """Adds triangles that reuse already added vertices.

        Args:
            tri_indices: Global vertex indices, shape (m, 3).
        """
        self.tris.append(np.asarray(tri_indices, dtype=np.int64))
        self.triangle_count += len(tri_indices)

    @contextmanager
    def group(self, name: str):
        """Records the triangle range added inside the ``with`` block.

        Args:
            name: Unique group name.

        Yields:
            Nothing.
        """
        start = self.triangle_count
        yield
        self.groups.append({"name": name, "firstTriangle": start, "triangleCount": self.triangle_count - start})

    def finalize(self, origin_x: float, origin_y: float) -> tuple[np.ndarray, np.ndarray]:
        """Converts local coordinates to the stored frame and to the file dtypes.

        Args:
            origin_x: World origin F.x.
            origin_y: World origin F.y.

        Returns:
            The vertices as float32 (n, 3) in F and the triangles as uint32 (m, 3).
        """
        verts = np.concatenate(self.verts, axis=0)
        out = np.empty_like(verts)
        out[:, 0] = verts[:, 0] + origin_x
        out[:, 1] = verts[:, 1] + origin_y
        out[:, 2] = verts[:, 2]
        tris = np.concatenate(self.tris, axis=0)
        return out.astype(np.float32), tris.astype(np.uint32)


# ---------------------------------------------------------------------------
# Terrain.
# ---------------------------------------------------------------------------


def make_relief(rng: np.random.Generator, amps: list, waves: list):
    """Creates a smooth seeded relief function.

    Args:
        rng: Seeded generator.
        amps: Amplitude of each sine component in yards.
        waves: Wavelength of each component in yards.

    Returns:
        A pair: the function ``f(U, V)`` and the bound of its gradient magnitude.
    """
    count = len(amps)
    dirs = rng.uniform(0.0, 2.0 * math.pi, count)
    phases = rng.uniform(0.0, 2.0 * math.pi, count)
    ks = [2.0 * math.pi / w for w in waves]
    kus = [k * math.cos(d) for k, d in zip(ks, dirs)]
    kvs = [k * math.sin(d) for k, d in zip(ks, dirs)]

    def relief(u, v):
        total = 0.0
        for amp, ku, kv, ph in zip(amps, kus, kvs, phases):
            total = total + amp * np.sin(ku * u + kv * v + ph)
        return total

    bound = sum(a * k for a, k in zip(amps, ks))
    return relief, bound


def zone_mask(u, v, zones: list):
    """Computes the smooth flat-zone weight: 1 inside a zone, 0 beyond BLEND yards.

    Args:
        u: U coordinates (array or scalar).
        v: V coordinates (array or scalar).
        zones: Rectangles ``(u0, u1, v0, v1)``.

    Returns:
        The weight, same shape as the inputs.
    """
    u = np.asarray(u, dtype=np.float64)
    v = np.asarray(v, dtype=np.float64)
    best = np.zeros(np.broadcast(u, v).shape)
    for u0, u1, v0, v1 in zones:
        du = np.maximum(np.maximum(u0 - u, 0.0), u - u1)
        dv = np.maximum(np.maximum(v0 - v, 0.0), v - v1)
        dist = np.sqrt(du * du + dv * dv)
        w = np.clip(1.0 - dist / BLEND, 0.0, 1.0)
        best = np.maximum(best, w * w * (3.0 - 2.0 * w))
    return best


def make_height_fn(relief, zones: list):
    """Builds a terrain height function with flat zones at the pad height.

    Args:
        relief: Relief function ``f(U, V)``.
        zones: Flat rectangles ``(u0, u1, v0, v1)``.

    Returns:
        The function ``h(U, V)``.
    """

    def height(u, v):
        mask = zone_mask(u, v, zones)
        return relief(u, v) * (1.0 - mask) + PAD * mask

    return height


def add_terrain(mesh: Mesh, name: str, u_origin: float, v_origin: float, height_fn, holes: list) -> dict:
    """Adds one 128 x 128 cell terrain tile, 4 triangles per cell around a centre vertex.

    Cells that touch a hole are removed. The leftover ring between those cells and the
    exact hole edge is re-tiled with flat quads at the pad height.

    Args:
        mesh: Target mesh.
        name: Group name.
        u_origin: U of the tile's south edge.
        v_origin: V of the tile's east edge.
        height_fn: Height function ``h(U, V)``.
        holes: Dicts with keys ``name, u0, u1, v0, v1`` (local coordinates, exact edges).

    Returns:
        A dict with the vertices, the triangle indices and the vertex base of the tile.

    Raises:
        ValueError: If the terrain at a hole boundary is not flat at the pad height.
    """
    n = TERRAIN_CELLS
    iu = np.arange(n + 1)
    cu = u_origin + iu * TCELL
    cv = v_origin + iu * TCELL
    corner_u, corner_v = np.meshgrid(cu, cv, indexing="ij")
    corner_z = height_fn(corner_u, corner_v)
    mu = u_origin + (np.arange(n) + 0.5) * TCELL
    mv = v_origin + (np.arange(n) + 0.5) * TCELL
    mid_u, mid_v = np.meshgrid(mu, mv, indexing="ij")
    mid_z = height_fn(mid_u, mid_v)
    verts = np.concatenate(
        [
            np.stack([corner_u.ravel(), corner_v.ravel(), corner_z.ravel()], axis=1),
            np.stack([mid_u.ravel(), mid_v.ravel(), mid_z.ravel()], axis=1),
        ],
        axis=0,
    )
    skip = np.zeros((n, n), dtype=bool)
    rings = []
    for hole in holes:
        i0 = int(math.floor((hole["u0"] - u_origin) / TCELL + 1e-9))
        i1 = int(math.ceil((hole["u1"] - u_origin) / TCELL - 1e-9)) - 1
        j0 = int(math.floor((hole["v0"] - v_origin) / TCELL + 1e-9))
        j1 = int(math.ceil((hole["v1"] - v_origin) / TCELL - 1e-9)) - 1
        skip[i0 : i1 + 1, j0 : j1 + 1] = True
        ru0 = u_origin + i0 * TCELL
        ru1 = u_origin + (i1 + 1) * TCELL
        rv0 = v_origin + j0 * TCELL
        rv1 = v_origin + (j1 + 1) * TCELL
        border_u = np.array([ru0, ru1])
        border_v = np.array([rv0, rv1])
        edge_z = []
        for uu in border_u:
            edge_z.extend(height_fn(uu, np.linspace(rv0, rv1, j1 - j0 + 2)))
        for vv in border_v:
            edge_z.extend(height_fn(np.linspace(ru0, ru1, i1 - i0 + 2), vv))
        if np.max(np.abs(np.asarray(edge_z) - PAD)) > 1e-9:
            raise ValueError(f"terrain around hole {hole['name']} is not flat")
        pieces = [
            (ru0, hole["u0"], rv0, rv1),
            (hole["u1"], ru1, rv0, rv1),
            (hole["u0"], hole["u1"], rv0, hole["v0"]),
            (hole["u0"], hole["u1"], hole["v1"], rv1),
        ]
        rings.append((hole["name"], pieces))
    ci, cj = np.nonzero(~skip)
    p00 = ci * (n + 1) + cj
    p10 = (ci + 1) * (n + 1) + cj
    p01 = ci * (n + 1) + cj + 1
    p11 = (ci + 1) * (n + 1) + cj + 1
    mid = (n + 1) * (n + 1) + ci * n + cj
    tri_local = np.concatenate(
        [
            np.stack([p00, p10, mid], axis=1),
            np.stack([p10, p11, mid], axis=1),
            np.stack([p11, p01, mid], axis=1),
            np.stack([p01, p00, mid], axis=1),
        ],
        axis=0,
    )
    first = mesh.triangle_count
    with mesh.group(name):
        base = mesh.add_indexed(verts, tri_local)
    first_group_tri = first
    for hole_name, pieces in rings:
        with mesh.group(f"ring_{hole_name}"):
            parts = []
            for a0, a1, b0, b1 in pieces:
                if a1 - a0 > 1e-3 and b1 - b0 > 1e-3:
                    parts.append(
                        quad((a0, b0, PAD), (a1, b0, PAD), (a1, b1, PAD), (a0, b1, PAD), (0, 0, 1))
                    )
            mesh.add_loose(cat(parts))
    return {
        "verts": verts,
        "tris": tri_local + base,
        "vbase": base,
        "firstTriangle": first_group_tri,
        "triCount": len(tri_local),
    }


def mesh_height(height_fn, u_origin: float, v_origin: float, u: float, v: float) -> float:
    """Returns the height of the terrain triangle mesh (not the smooth function) at a point.

    Args:
        height_fn: Terrain height function.
        u_origin: U of the tile's south edge.
        v_origin: V of the tile's east edge.
        u: Query U.
        v: Query V.

    Returns:
        The interpolated height on the centre-vertex triangulation.
    """
    i = min(max(int(math.floor((u - u_origin) / TCELL)), 0), TERRAIN_CELLS - 1)
    j = min(max(int(math.floor((v - v_origin) / TCELL)), 0), TERRAIN_CELLS - 1)
    u0 = u_origin + i * TCELL
    v0 = v_origin + j * TCELL
    s = (u - u0) / TCELL
    t = (v - v0) / TCELL
    z = {
        (0, 0): float(height_fn(u0, v0)),
        (1, 0): float(height_fn(u0 + TCELL, v0)),
        (0, 1): float(height_fn(u0, v0 + TCELL)),
        (1, 1): float(height_fn(u0 + TCELL, v0 + TCELL)),
    }
    zm = float(height_fn(u0 + 0.5 * TCELL, v0 + 0.5 * TCELL))
    tris = [
        ((0, 0), (1, 0)),
        ((1, 0), (1, 1)),
        ((1, 1), (0, 1)),
        ((0, 1), (0, 0)),
    ]
    for pa, pb in tris:
        ax, ay, az = pa[0], pa[1], z[pa]
        bx, by, bz = pb[0], pb[1], z[pb]
        mx, my = 0.5, 0.5
        det = (bx - ax) * (my - ay) - (by - ay) * (mx - ax)
        w_b = ((s - ax) * (my - ay) - (t - ay) * (mx - ax)) / det
        w_m = ((bx - ax) * (t - ay) - (by - ay) * (s - ax)) / det
        w_a = 1.0 - w_b - w_m
        if min(w_a, w_b, w_m) >= -1e-9:
            return w_a * az + w_b * bz + w_m * zm
    raise ValueError("point not inside any fan triangle")


# ---------------------------------------------------------------------------
# Classification.
# ---------------------------------------------------------------------------


def classify(verts32: np.ndarray, tris: np.ndarray) -> np.ndarray:
    """Computes the area id of every triangle from the stored float32 vertices.

    Rule (all in float64): a non-finite or near-zero normal (length at most 1e-12)
    gives area 0. Otherwise the slope is acos(nz / |n|) in degrees, so a downward
    facing triangle has a slope above 90. Up to 46 degrees is Ground (1), above 46 and
    up to 50 is Steep (2), above 50 is area 0.

    Args:
        verts32: Vertices, float32, shape (n, 3).
        tris: Triangle indices, shape (m, 3).

    Returns:
        Area ids, uint8, shape (m,).
    """
    v = verts32.astype(np.float64)
    a = v[tris[:, 0]]
    b = v[tris[:, 1]]
    c = v[tris[:, 2]]
    normal = np.cross(b - a, c - a)
    length = np.linalg.norm(normal, axis=1)
    valid = np.isfinite(length) & (length > ZERO_NORMAL_EPS)
    safe = np.where(valid, length, 1.0)
    cosine = np.where(valid, normal[:, 2] / safe, -1.0)
    deg = np.degrees(np.arccos(np.clip(cosine, -1.0, 1.0)))
    area = np.zeros(len(tris), dtype=np.uint8)
    area[valid & (deg <= STEEP_FROM_DEG)] = 1
    area[valid & (deg > STEEP_FROM_DEG) & (deg <= MAX_SLOPE_DEG)] = 2
    return area


def slope_degrees(verts32: np.ndarray, tris: np.ndarray) -> np.ndarray:
    """Computes the slope of every triangle in degrees (NaN for zero normals).

    Args:
        verts32: Vertices, float32, shape (n, 3).
        tris: Triangle indices, shape (m, 3).

    Returns:
        Slopes in degrees, float64, shape (m,).
    """
    v = verts32.astype(np.float64)
    normal = np.cross(v[tris[:, 1]] - v[tris[:, 0]], v[tris[:, 2]] - v[tris[:, 0]])
    length = np.linalg.norm(normal, axis=1)
    safe = np.where(length > ZERO_NORMAL_EPS, length, np.nan)
    return np.degrees(np.arccos(np.clip(normal[:, 2] / safe, -1.0, 1.0)))


# ---------------------------------------------------------------------------
# World builders.
# ---------------------------------------------------------------------------


class World:
    """One world under construction."""

    def __init__(self, wid: int, name: str, origin: tuple, tiles_x: int, tiles_y: int) -> None:
        """Creates an empty world.

        Args:
            wid: World number (1, 2 or 3).
            name: World name.
            origin: South-east corner (F.x, F.y).
            tiles_x: Tiles along F.y (west).
            tiles_y: Tiles along F.x (north).
        """
        self.wid = wid
        self.name = name
        self.ox, self.oy = origin
        self.tiles_x = tiles_x
        self.tiles_y = tiles_y
        self.mesh = Mesh()
        self.tile_ranges: dict = {}
        self.convex_volumes: list = []
        self.links: list = []
        self.features: dict = {}
        self.probes: list = []
        self.xy_probes: list = []
        self.queries: list = []
        self.pairs: list = []
        self.pair_info: dict = {}
        self.terrain: dict = {}
        self.height_fn = None

    def F(self, u: float, v: float, z: float) -> list:
        """Converts a local point to the stored frame.

        Args:
            u: Local U.
            v: Local V.
            z: Height.

        Returns:
            ``[x, y, z]`` in F.
        """
        return [self.ox + u, self.oy + v, z]


def query(world: World, name: str, purpose: str, start: list, end: list, filt: str = "default", **extra) -> None:
    """Appends a named query to a world.

    Args:
        world: Target world.
        name: Unique query name.
        purpose: The check the query serves.
        start: Start point in F.
        end: End point in F.
        filt: Filter name.
        **extra: Extra keys: ``halfExtents``, ``expect``, ``tilesUnloaded``, ``linkWaitSeconds``.
    """
    entry = {
        "name": name,
        "world": world.wid,
        "purpose": purpose,
        "filter": filt,
        "start": [round(x, 6) for x in start],
        "end": [round(x, 6) for x in end],
        "halfExtents": extra.pop("halfExtents", {"horizontal": 3.0, "vertical": 1.0}),
        "straightYd": round(math.dist(start, end), 3),
    }
    entry.update(extra)
    world.queries.append(entry)


def build_world1(rng: np.random.Generator) -> World:
    """Builds world 1: tiles A and B with every test feature.

    Args:
        rng: Seeded generator.

    Returns:
        The finished world.
    """
    w = World(1, "world1", (1000.0, -2000.0), 2, 1)
    T = TILE
    relief, grad = make_relief(rng, [3.0, 1.5, 0.75], [300.0, 180.0, 90.0])
    zones = {
        "ramp": (20.0, 100.0, T - 80.0, T + 60.0),
        "plinths": (120.0, 180.0, 45.0, 185.0),
        "elev1": (185.0, 245.0, 45.0, 105.0),
        "blocked": (290.0, 350.0, 60.0, 120.0),
        "trench": (235.0, 415.0, 190.0, 270.0),
        "tunnel": (405.0, 455.0, 280.0, 375.0),
        "elev2": (270.0, 330.0, 470.0, T + 75.0),
    }
    height = make_height_fn(relief, list(zones.values()))
    w.height_fn = height
    w.features["reliefGradientBound"] = grad
    w.features["flatZonesLocal"] = {k: list(v) for k, v in zones.items()}
    w.features["padZ"] = PAD

    holes_a = [
        {"name": "trench", "u0": 255.0, "u1": 395.0, "v0": 220.0, "v1": 240.0},
        {"name": "tunnel1", "u0": 425.0, "u1": 437.0, "v0": 300.0, "v1": 312.0},
        {"name": "tunnel2", "u0": 425.0, "u1": 437.0, "v0": 342.0, "v1": 354.0},
    ]
    mesh = w.mesh
    w.terrain["A"] = add_terrain(mesh, "terrain_A", 0.0, 0.0, height, holes_a)
    w.terrain["B"] = add_terrain(mesh, "terrain_B", 0.0, T, height, [])
    w.features["holes"] = [
        {
            "name": h["name"],
            "u0": h["u0"],
            "u1": h["u1"],
            "v0": h["v0"],
            "v1": h["v1"],
            "boundsF": [
                w.ox + h["u0"],
                w.ox + h["u1"],
                w.oy + h["v0"],
                w.oy + h["v1"],
            ],
        }
        for h in holes_a
    ]
    w.features["holeNote"] = (
        "Holes are exact rectangles. The terrain cells that touch a hole are removed and the "
        "rest of those cells is re-tiled with flat quads at padZ (groups ring_<name>)."
    )

    # --- Ramp with three slope segments, straddling the border V = T.
    foot_v = T - 40.0
    seg_deg = [40.0, 48.0, 52.0]
    ramp_u0, ramp_u1 = 40.0, 80.0
    thickness = 0.3
    stations = [(foot_v, PAD)]
    for deg in seg_deg:
        pv, pz = stations[-1]
        stations.append((pv + 30.0 * math.cos(math.radians(deg)), pz + 30.0 * math.sin(math.radians(deg))))
    ramp_info = []
    for k, deg in enumerate(seg_deg):
        (v_a, z_a), (v_b, z_b) = stations[k], stations[k + 1]
        with mesh.group(f"ramp_seg{k + 1}"):
            hint_up = (0, 0, 1)
            parts = [
                quad((ramp_u0, v_a, z_a), (ramp_u1, v_a, z_a), (ramp_u1, v_b, z_b), (ramp_u0, v_b, z_b), hint_up),
                quad(
                    (ramp_u0, v_a, z_a - thickness),
                    (ramp_u1, v_a, z_a - thickness),
                    (ramp_u1, v_b, z_b - thickness),
                    (ramp_u0, v_b, z_b - thickness),
                    (0, 0, -1),
                ),
                quad((ramp_u0, v_a, z_a - thickness), (ramp_u0, v_b, z_b - thickness), (ramp_u0, v_b, z_b), (ramp_u0, v_a, z_a), (-1, 0, 0)),
                quad((ramp_u1, v_a, z_a - thickness), (ramp_u1, v_b, z_b - thickness), (ramp_u1, v_b, z_b), (ramp_u1, v_a, z_a), (1, 0, 0)),
            ]
            if k == 0:
                parts.append(quad((ramp_u0, v_a, z_a - thickness), (ramp_u1, v_a, z_a - thickness), (ramp_u1, v_a, z_a), (ramp_u0, v_a, z_a), (0, -1, 0)))
            if k == 2:
                parts.append(quad((ramp_u0, v_b, z_b - thickness), (ramp_u1, v_b, z_b - thickness), (ramp_u1, v_b, z_b), (ramp_u0, v_b, z_b), (0, 1, 0)))
            mesh.add_loose(cat(parts))
        mid_v = 0.5 * (v_a + v_b)
        mid_z = 0.5 * (z_a + z_b)
        ramp_info.append(
            {
                "name": f"seg{k + 1}",
                "group": f"ramp_seg{k + 1}",
                "slopeDeg": deg,
                "lengthAlongSlopeYd": 30.0,
                "widthYd": ramp_u1 - ramp_u0,
                "expectArea": [1, 2, 0][k],
                "startF": w.F(0.5 * (ramp_u0 + ramp_u1), v_a, z_a),
                "endF": w.F(0.5 * (ramp_u0 + ramp_u1), v_b, z_b),
                "midF": w.F(0.5 * (ramp_u0 + ramp_u1), mid_v, mid_z),
                "footprintF": {"xMin": w.ox + ramp_u0, "xMax": w.ox + ramp_u1, "yMin": w.oy + v_a, "yMax": w.oy + v_b},
                "surfacePlane": "z = startF.z + (y - startF.y) * tan(slopeDeg) for y in [yMin, yMax]; slab thickness 0.3 yd below",
            }
        )
    w.features["ramp"] = {
        "segments": ramp_info,
        "stationsLocal": [[sv, sz] for sv, sz in stations],
        "borderCrossesSegment": "seg2",
        "note": "The tile border V = tileSize lies inside seg2. The 52 degree segment has no polygon.",
    }

    # --- Plinths with lips of 0.7, 0.9, 1.5 yd.
    plinths = []
    for lip, cv, tag in [(0.7, 70.0, "07"), (0.9, 115.0, "09"), (1.5, 160.0, "15")]:
        with mesh.group(f"plinth_{tag}"):
            mesh.add_loose(box(145.0, 155.0, cv - 5.0, cv + 5.0, PAD - 0.5, PAD + lip))
        plinths.append(
            {
                "name": f"plinth_{tag}",
                "group": f"plinth_{tag}",
                "lipYd": lip,
                "sizeYd": 10.0,
                "centerF": w.F(150.0, cv, PAD + lip),
                "groundF": w.F(150.0, cv - 9.0, PAD),
                "expectConnected": lip < 0.8,
            }
        )
    w.features["plinths"] = plinths

    # --- Two-level platform with link 1 (upper floor 40 yd above a flat ground pad).
    with mesh.group("elev1_platform"):
        mesh.add_loose(box(200.0, 230.0, 60.0, 90.0, PAD + 39.0, PAD + 40.0))
    w.links.append(
        {
            "userId": 1001,
            "name": "elevator1",
            "aF": w.F(215.0, 75.0, PAD + 0.3),
            "bF": w.F(215.0, 75.0, PAD + 40.3),
            "radius": 2.0,
            "bidirectional": True,
            "area": 6,
            "flags": 1 | (1 << 6),
            "lowerTile": [0, 0],
            "upperTile": [0, 0],
        }
    )

    # --- Trench (exact hole), floor, walls, end ramps, bridge deck with wedges.
    t_u0, t_u1, t_v0, t_v1 = 255.0, 395.0, 220.0, 240.0
    floor_z = PAD - 15.0
    ramp_len = 30.0
    prof = [(t_u0, PAD), (t_u0 + ramp_len, floor_z), (t_u1 - ramp_len, floor_z), (t_u1, PAD)]
    with mesh.group("trench_floor"):
        parts = []
        for (ua, za), (ub, zb) in zip(prof[:-1], prof[1:]):
            parts.append(quad((ua, t_v0, za), (ub, t_v0, zb), (ub, t_v1, zb), (ua, t_v1, za), (0, 0, 1)))
        mesh.add_loose(cat(parts))
    with mesh.group("trench_walls"):
        parts = []
        for vv, hint in ((t_v0, (0, 1, 0)), (t_v1, (0, -1, 0))):
            for (ua, za), (ub, zb) in zip(prof[:-1], prof[1:]):
                parts.append(quad((ua, vv, za), (ub, vv, zb), (ub, vv, PAD), (ua, vv, PAD), hint))
        mesh.add_loose(cat(parts))
    deck_u0, deck_u1 = 322.0, 328.0
    deck_v0, deck_v1 = t_v0 - 4.0, t_v1 + 4.0
    with mesh.group("deck"):
        mesh.add_loose(box(deck_u0, deck_u1, deck_v0, deck_v1, PAD + 1.0, PAD + 2.0))
    wedge_len = 2.0 / tan_deg(20.0)
    for side, (v_end, v_foot) in (("a", (deck_v0, deck_v0 - wedge_len)), ("b", (deck_v1, deck_v1 + wedge_len))):
        with mesh.group(f"deck_wedge_{side}"):
            fl, fr = (deck_u0, v_foot, PAD), (deck_u1, v_foot, PAD)
            tl, tr = (deck_u0, v_end, PAD + 2.0), (deck_u1, v_end, PAD + 2.0)
            bl, br = (deck_u0, v_end, PAD), (deck_u1, v_end, PAD)
            toward = 1.0 if side == "a" else -1.0
            mesh.add_loose(
                cat(
                    [
                        quad(fl, fr, tr, tl, (0, 0, 1)),
                        quad(tl, tr, br, bl, (0, toward, 0)),
                        tri3(fl, tl, bl, (-1, 0, 0)),
                        tri3(fr, tr, br, (1, 0, 0)),
                    ]
                )
            )
    deep_poly = [
        [t_u0 + ramp_len, t_v0],
        [t_u1 - ramp_len, t_v0],
        [t_u1 - ramp_len, t_v1],
        [t_u0 + ramp_len, t_v1],
    ]
    w.convex_volumes.append(
        {
            "name": "trench_deepwater",
            "area": 4,
            "zMin": floor_z - 1.0,
            "zMax": floor_z + 4.0,
            "polygonF": [[w.ox + p[0], w.oy + p[1]] for p in deep_poly],
        }
    )
    blk = {"u0": 310.0, "u1": 330.0, "v0": 80.0, "v1": 100.0}
    w.convex_volumes.append(
        {
            "name": "blocked_square",
            "area": 5,
            "zMin": PAD - 2.0,
            "zMax": PAD + 3.0,
            "polygonF": [
                [w.ox + blk["u0"], w.oy + blk["v0"]],
                [w.ox + blk["u1"], w.oy + blk["v0"]],
                [w.ox + blk["u1"], w.oy + blk["v1"]],
                [w.ox + blk["u0"], w.oy + blk["v1"]],
            ],
        }
    )
    deck_mid_u = 0.5 * (deck_u0 + deck_u1)
    w.features["trench"] = {
        "holeGroup": "ring_trench",
        "floorGroup": "trench_floor",
        "wallsGroup": "trench_walls",
        "widthYd": t_v1 - t_v0,
        "depthYd": 15.0,
        "floorZ": floor_z,
        "endRampLengthYd": ramp_len,
        "endRampSlopeDeg": math.degrees(math.atan2(15.0, ramp_len)),
        "uRangeLocal": [t_u0, t_u1],
        "vRangeLocal": [t_v0, t_v1],
        "floorFlatURangeLocal": [t_u0 + ramp_len, t_u1 - ramp_len],
        "volume": "trench_deepwater",
    }
    w.features["bridge"] = {
        "deckGroup": "deck",
        "wedgeGroups": ["deck_wedge_a", "deck_wedge_b"],
        "deckWidthYd": deck_u1 - deck_u0,
        "deckThicknessYd": 1.0,
        "deckTopAboveTerrainYd": 2.0,
        "deckTopZ": PAD + 2.0,
        "deckURangeLocal": [deck_u0, deck_u1],
        "deckVRangeLocal": [deck_v0, deck_v1],
        "rampSlopeDeg": 20.0,
        "deckCenterF": w.F(deck_mid_u, 0.5 * (t_v0 + t_v1), PAD + 2.0),
    }
    w.features["blocked"] = {
        "volume": "blocked_square",
        "sizeYd": 20.0,
        "centerF": w.F(320.0, 90.0, PAD),
        "boundsF": [w.ox + blk["u0"], w.ox + blk["u1"], w.oy + blk["v0"], w.oy + blk["v1"]],
    }

    # --- Tunnel under intact terrain between two exact holes.
    tun_u0, tun_u1 = 428.0, 434.0
    tun_slope = 25.0
    run = 10.0 / tan_deg(tun_slope)

    def tun_floor(vv: float) -> float:
        """Returns the tunnel floor height at V.

        Args:
            vv: Local V.

        Returns:
            Floor height in yards.
        """
        if vv <= 300.0 + run:
            return PAD - (vv - 300.0) * tan_deg(tun_slope)
        if vv >= 354.0 - run:
            return PAD - (354.0 - vv) * tan_deg(tun_slope)
        return PAD - 10.0

    floor_pts = [300.0, 300.0 + run, 354.0 - run, 354.0]
    cover_pts = [312.0, 300.0 + run, 354.0 - run, 342.0]
    with mesh.group("tunnel_floor"):
        parts = []
        for va, vb in zip(floor_pts[:-1], floor_pts[1:]):
            parts.append(quad((tun_u0, va, tun_floor(va)), (tun_u1, va, tun_floor(va)), (tun_u1, vb, tun_floor(vb)), (tun_u0, vb, tun_floor(vb)), (0, 0, 1)))
        mesh.add_loose(cat(parts))
    with mesh.group("tunnel_walls"):
        parts = []
        for uu, hint in ((tun_u0, (1, 0, 0)), (tun_u1, (-1, 0, 0))):
            for va, vb in zip(cover_pts[:-1], cover_pts[1:]):
                parts.append(quad((uu, va, tun_floor(va)), (uu, vb, tun_floor(vb)), (uu, vb, tun_floor(vb) + 4.0), (uu, va, tun_floor(va) + 4.0), hint))
        mesh.add_loose(cat(parts))
    with mesh.group("tunnel_ceiling"):
        parts = []
        for va, vb in zip(cover_pts[:-1], cover_pts[1:]):
            parts.append(
                quad(
                    (tun_u0, va, tun_floor(va) + 4.0),
                    (tun_u1, va, tun_floor(va) + 4.0),
                    (tun_u1, vb, tun_floor(vb) + 4.0),
                    (tun_u0, vb, tun_floor(vb) + 4.0),
                    (0, 0, -1),
                )
            )
        mesh.add_loose(cat(parts))
    w.features["tunnel"] = {
        "holeGroups": ["ring_tunnel1", "ring_tunnel2"],
        "floorGroup": "tunnel_floor",
        "wallsGroup": "tunnel_walls",
        "ceilingGroup": "tunnel_ceiling",
        "holeSizeYd": 12.0,
        "holeGapYd": 30.0,
        "holeGapNote": "30 yd is the clear distance between the two hole edges (centres are 42 yd apart)",
        "floorWidthYd": tun_u1 - tun_u0,
        "floorDepthYd": 10.0,
        "heightYd": 4.0,
        "rampSlopeDeg": tun_slope,
        "floorZ": PAD - 10.0,
        "uRangeLocal": [tun_u0, tun_u1],
        "flatFloorVRangeLocal": [300.0 + run, 354.0 - run],
        "coveredVRangeLocal": [312.0, 342.0],
        "roofZ": PAD,
    }

    # --- Platform for link 2, upper end in tile B.
    with mesh.group("elev2_platform"):
        mesh.add_loose(box(285.0, 315.0, T + 25.0, T + 55.0, PAD + 39.0, PAD + 40.0))
    w.links.append(
        {
            "userId": 1002,
            "name": "elevator2",
            "aF": w.F(300.0, 495.0, PAD + 0.3),
            "bF": w.F(300.0, T + 40.0, PAD + 40.3),
            "radius": 2.0,
            "bidirectional": True,
            "area": 6,
            "flags": 1 | (1 << 6),
            "lowerTile": [0, 0],
            "upperTile": [1, 0],
        }
    )

    # --- Tile ranges: B is exactly 300 yd above A.
    w.tile_ranges = {(0, 0): (-320.0, 80.0), (1, 0): (-20.0, 380.0)}

    # --- Polygon probes (expectArea None means: no polygon within the box).
    def probe(name, point, area, r=2.0, zt=0.6, note=""):
        w.probes.append({"name": name, "x": round(point[0], 6), "y": round(point[1], 6), "z": round(point[2], 6), "horizontalRadius": r, "zTolerance": zt, "expectArea": area, "note": note})

    for seg in ramp_info:
        probe(f"ramp_{seg['name']}_mid", seg["midF"], seg["expectArea"] or None, note=f"{seg['slopeDeg']} degree segment")
    for pl in plinths:
        probe(f"{pl['name']}_top", pl["centerF"], 1, r=3.0, note="plinth top polygons exist whether or not they connect")
    probe("deck_mid", w.F(deck_mid_u, 230.0, PAD + 2.0), 1, note="bridge deck")
    probe("trench_floor_mid", w.F(deck_mid_u, 230.0, floor_z), 4, note="trench floor under the deck")
    probe("blocked_center", w.F(320.0, 90.0, PAD), 5, note="Blocked square")
    probe("tunnel_roof_mid", w.F(431.0, 327.0, PAD), 1, note="terrain over the tunnel")
    probe("tunnel_floor_mid", w.F(431.0, 327.0, PAD - 10.0), 1, note="tunnel floor, same column as the roof")
    probe("hole1_center_at_surface", w.F(431.0, 306.0, PAD), None, note="inside a terrain hole at surface height: no polygon")
    probe("hole2_center_at_surface", w.F(431.0, 348.0, PAD), None, note="inside a terrain hole at surface height: no polygon")

    # --- XY-only probes: every walkable level within 40 yd above and below an unknown Z.
    w.xy_probes.append(
        {
            "name": "tunnel_column",
            "x": w.ox + 431.0,
            "y": w.oy + 327.0,
            "verticalRangeYd": 40.0,
            "expectLevels": [{"z": PAD - 10.0, "area": 1}, {"z": PAD, "area": 1}],
        }
    )
    w.xy_probes.append(
        {
            "name": "bridge_column",
            "x": w.ox + deck_mid_u,
            "y": w.oy + 230.0,
            "verticalRangeYd": 40.0,
            "expectLevels": [{"z": floor_z, "area": 4}, {"z": PAD + 2.0, "area": 1}],
        }
    )
    w.xy_probes.append(
        {
            "name": "elevator1_column",
            "x": w.ox + 215.0,
            "y": w.oy + 83.0,
            "verticalRangeYd": 45.0,
            "expectLevels": [{"z": PAD, "area": 1}, {"z": PAD + 40.0, "area": 1}],
        }
    )

    # --- Named queries.
    mh = lambda u, v: mesh_height(height, 0.0, 0.0 if v < T else T, u, v)  # noqa: E731
    v1_end = stations[1][0]
    z1_end = stations[1][1]
    ramp_end_v = T + 0.6
    ramp_end_z = z1_end + (ramp_end_v - v1_end) * tan_deg(48.0)
    query(
        w, "w1_ramp_up_default", "Steep toggle", w.F(60.0, foot_v - 6.0, PAD), w.F(60.0, ramp_end_v, ramp_end_z),
        expect={"status": "Complete", "areasVisitedInclude": [1, 2], "crossesBorderTile": True},
    )
    query(
        w, "w1_ramp_up_avoidSteep", "Steep toggle", w.F(60.0, foot_v - 6.0, PAD), w.F(60.0, ramp_end_v, ramp_end_z), "avoidSteep",
        expect={"statusIn": ["Incomplete", "Complete"], "ifComplete": {"lengthRatioMinAgainst": "w1_ramp_up_default", "ratio": 1.2}, "areasVisitedExclude": [2]},
    )
    for pl in plinths:
        tag = pl["name"].split("_")[1]
        query(
            w, f"w1_step_{tag}", "Step height", pl["groundF"], pl["centerF"],
            expect={"status": "Complete" if pl["expectConnected"] else "Incomplete"},
        )
    query(
        w, "w1_bridge_cross", "Bridge", w.F(deck_mid_u, 205.0, PAD), w.F(deck_mid_u, 255.0, PAD),
        expect={"status": "Complete", "passThrough": [{"x": w.ox + deck_mid_u, "y": w.oy + 230.0, "z": PAD + 2.0, "radius": 3.0, "zTolerance": 0.6}]},
    )
    query(
        w, "w1_trench_floor", "Bridge", w.F(300.0, 230.0, floor_z), w.F(350.0, 230.0, floor_z),
        expect={"status": "Complete", "areasVisitedInclude": [4], "passThrough": [{"x": w.ox + deck_mid_u, "y": w.oy + 230.0, "z": floor_z, "radius": 3.0, "zTolerance": 0.6}]},
    )
    query(
        w, "w1_trench_exit", "Area crossings", w.F(350.0, 230.0, floor_z), w.F(410.0, 230.0, PAD),
        expect={"status": "Complete", "areasVisitedInclude": [4, 1], "note": "a corner is expected where DeepWater changes to Ground on the end ramp"},
    )
    query(
        w, "w1_blocked_default", "Blocked", w.F(320.0, 70.0, PAD), w.F(320.0, 110.0, PAD),
        expect={"status": "Complete", "areasVisitedExclude": [5], "avoidRectF": w.features["blocked"]["boundsF"]},
    )
    query(
        w, "w1_tunnel_enter", "Tunnel", w.F(431.0, 288.0, PAD), w.F(431.0, 327.0, PAD - 10.0),
        expect={"status": "Complete", "minCornerZAtMost": PAD - 9.5, "passThrough": [{"x": w.ox + 431.0, "y": w.oy + 306.0, "z": PAD - 6.0 * tan_deg(tun_slope), "radius": 3.0, "zTolerance": 0.8}]},
    )
    query(
        w, "w1_tunnel_through", "Tunnel", w.F(431.0, 317.0, tun_floor(317.0)), w.F(431.0, 337.0, tun_floor(337.0)),
        expect={"status": "Complete", "minCornerZAtMost": PAD - 9.5},
    )
    query(
        w, "w1_tunnel_exit", "Tunnel", w.F(431.0, 327.0, PAD - 10.0), w.F(431.0, 366.0, PAD),
        expect={"status": "Complete", "minCornerZAtMost": PAD - 9.5},
    )
    query(
        w, "w1_tunnel_roof", "Tunnel", w.F(431.0, 316.0, PAD), w.F(431.0, 338.0, PAD),
        expect={"status": "Complete", "minCornerZAtLeast": PAD - 0.5, "passThrough": [{"x": w.ox + 431.0, "y": w.oy + 327.0, "z": PAD, "radius": 3.0, "zTolerance": 0.6}]},
    )
    query(
        w, "w1_link1_up", "Off-mesh, one tile", w.F(215.0, 83.0, PAD), w.F(215.0, 83.0, PAD + 40.0),
        expect={"status": "Complete", "usesLink": 1001},
    )
    query(
        w, "w1_link1_down", "Off-mesh, one tile", w.F(215.0, 83.0, PAD + 40.0), w.F(215.0, 83.0, PAD),
        expect={"status": "Complete", "usesLink": 1001},
    )
    query(
        w, "w1_link1_wait", "Off-mesh, one tile", w.F(215.0, 83.0, PAD), w.F(215.0, 83.0, PAD + 40.0),
        linkWaitSeconds=30.0,
        expect={"status": "Complete", "usesLink": 1001, "costExceedsQueryOf": "w1_link1_up", "extraCostAtLeastYd": 30.0 * REFERENCE_SPEED, "note": "wait seconds times referenceSpeedYdPerSecond, in the leg's own cost unit"},
    )
    query(
        w, "w1_link2_up", "Off-mesh, two tiles", w.F(300.0, 487.0, PAD), w.F(300.0, T + 48.0, PAD + 40.0),
        expect={"status": "Complete", "usesLink": 1002},
    )
    query(
        w, "w1_link2_down", "Off-mesh, two tiles", w.F(300.0, T + 48.0, PAD + 40.0), w.F(300.0, 487.0, PAD),
        expect={"status": "Complete", "usesLink": 1002},
    )
    query(
        w, "w1_link2_unloadedB", "Off-mesh, two tiles", w.F(300.0, 487.0, PAD), w.F(300.0, T + 48.0, PAD + 40.0),
        tilesUnloaded=[[1, 0]],
        expect={"status": "NeedTiles", "tilesNeeded": [[1, 0]]},
    )
    stitch_a = w.F(400.0, T - 60.0, mh(400.0, T - 60.0))
    stitch_b = w.F(400.0, T + 80.0, mh(400.0, T + 80.0))
    query(w, "w1_stitch", "Cross-tile stitch", stitch_a, stitch_b, expect={"status": "Complete", "crossesBorderTile": True, "usesLink": None})
    query(
        w, "w1_lazy_unloadedB", "Lazy load", stitch_a, stitch_b, tilesUnloaded=[[1, 0]],
        expect={"status": "NeedTiles", "tilesNeeded": [[1, 0]], "afterLoadingSameAs": "w1_stitch"},
    )

    # --- 1,000 pairs that straddle the A/B border.
    keep = [(z[0] - 6.0, z[1] + 6.0, z[2] - 6.0, z[3] + 6.0) for z in zones.values()]
    pairs = []
    pair_rng = np.random.default_rng(SEED + 101)

    def free(u, v):
        """Tests a point against the keep-out rectangles.

        Args:
            u: Local U.
            v: Local V.

        Returns:
            True when the point is outside every inflated feature zone.
        """
        for a0, a1, b0, b1 in keep:
            if a0 <= u <= a1 and b0 <= v <= b1:
                return False
        return True

    def pick(v_lo, v_hi):
        """Draws one free ground point inside a V window.

        Args:
            v_lo: Minimum V.
            v_hi: Maximum V.

        Returns:
            The point in F, rounded to 4 decimals.
        """
        while True:
            u = float(pair_rng.uniform(10.0, T - 10.0))
            v = float(pair_rng.uniform(v_lo, v_hi))
            if free(u, v):
                z = mesh_height(height, 0.0, 0.0 if v < T else T, u, v)
                return [round(w.ox + u, 4), round(w.oy + v, 4), round(z, 4)]

    for _ in range(1000):
        pairs.append(pick(T - 400.0, T - 6.0) + pick(T + 6.0, T + 400.0))
    w.pairs = pairs
    w.pair_info = {
        "kind": "cross-tile",
        "count": 1000,
        "layout": "[startX, startY, startZ, endX, endY, endZ] in F",
        "window": "start in tile A with V in [T-400, T-6], end in tile B with V in [T+6, T+400], U in [10, T-10], outside every flat-zone rectangle inflated by 6 yd",
        "zRule": "z is the height of the terrain triangle mesh at the point",
    }
    return w


def build_world2(rng: np.random.Generator) -> World:
    """Builds world 2: twelve gentle terrain tiles in a row.

    Args:
        rng: Seeded generator.

    Returns:
        The finished world.
    """
    w = World(2, "world2", (-500.0, -3000.0), 12, 1)
    relief, grad = make_relief(rng, [10.0, 4.0, 1.5], [450.0, 220.0, 110.0])
    height = make_height_fn(relief, [])
    w.height_fn = height
    w.features["reliefGradientBound"] = grad
    for tx in range(12):
        add_terrain(w.mesh, f"terrain_t{tx}", 0.0, tx * TILE, height, [])
        w.tile_ranges[(tx, 0)] = (-60.0, 60.0)
    pair_rng = np.random.default_rng(SEED + 202)
    pairs = []
    for _ in range(200):
        u0 = float(pair_rng.uniform(10.0, TILE - 10.0))
        v0 = float(pair_rng.uniform(10.0, 1000.0))
        u1 = float(pair_rng.uniform(10.0, TILE - 10.0))
        v1 = float(pair_rng.uniform(v0 + 5000.0, 12 * TILE - 10.0))
        z0 = mesh_height(height, 0.0, math.floor(v0 / TILE) * TILE, u0, v0)
        z1 = mesh_height(height, 0.0, math.floor(v1 / TILE) * TILE, u1, v1)
        pairs.append([round(w.ox + u0, 4), round(w.oy + v0, 4), round(z0, 4), round(w.ox + u1, 4), round(w.oy + v1, 4), round(z1, 4)])
    w.pairs = pairs
    w.pair_info = {
        "kind": "long",
        "count": 200,
        "layout": "[startX, startY, startZ, endX, endY, endZ] in F",
        "window": "start V in [10, 1000], end V at least 5000 yd further west, U in [10, T-10]; horizontal distance is at least 5000 yd",
        "zRule": "z is the height of the terrain triangle mesh at the point",
    }
    u_a, v_a = 250.0, 5 * TILE - 40.0
    u_b, v_b = 300.0, 5 * TILE + 60.0
    mh2 = lambda u, v: mesh_height(height, 0.0, math.floor(v / TILE) * TILE, u, v)  # noqa: E731
    query(
        w, "w2_border_cross", "Cross-tile stitch", w.F(u_a, v_a, mh2(u_a, v_a)), w.F(u_b, v_b, mh2(u_b, v_b)),
        expect={"status": "Complete", "crossesBorderTile": True},
    )
    w.features["coldLoadOrder"] = [[tx, 0] for tx in range(12)]
    return w


def build_building(w: World, u0: float, v0: float) -> dict:
    """Builds the six-storey building of world 3.

    Args:
        w: World 3.
        u0: U of the building's south-east corner.
        v0: V of the building's south-east corner.

    Returns:
        A feature dictionary with groups, rooms, doorways and probe points.
    """
    mesh = w.mesh
    bu = lambda x: u0 + x  # noqa: E731
    bv = lambda x: v0 + x  # noqa: E731
    z_floor = [PAD + 4.0 * k for k in range(7)]
    th = 0.3
    storey = 24.0

    def bx(a0, a1, b0, b1, c0, c1, faces=("top", "bottom", "u0", "u1", "v0", "v1")):
        """Builds a box from building-local coordinates.

        Args:
            a0: Minimum bu.
            a1: Maximum bu.
            b0: Minimum bv.
            b1: Maximum bv.
            c0: Minimum Z.
            c1: Maximum Z.
            faces: Faces to emit.

        Returns:
            Triangles.
        """
        return box(bu(a0), bu(a1), bv(b0), bv(b1), c0, c1, faces)

    with mesh.group("bld_outer_walls"):
        parts = [
            bx(0.0, th, 0.0, 80.0, PAD, PAD + storey),
            bx(60.0 - th, 60.0, 0.0, 80.0, PAD, PAD + storey),
            bx(th, 60.0 - th, 80.0 - th, 80.0, PAD, PAD + storey),
            bx(th, 30.0 - 1.2, 0.0, th, PAD, PAD + storey),
            bx(30.0 + 1.2, 60.0 - th, 0.0, th, PAD, PAD + storey),
            bx(30.0 - 1.2, 30.0 + 1.2, 0.0, th, PAD + 3.0, PAD + storey),
        ]
        mesh.add_loose(cat(parts))
    lane_lo = [2.0 + 2.7 * k for k in range(5)]
    with mesh.group("bld_slabs"):
        parts = []
        for k in range(1, 6):
            top = z_floor[k]
            lo = lane_lo[k - 1]
            hi = lo + 2.4
            parts.append(bx(th, lo, th, 80.0 - th, top - th, top))
            parts.append(bx(hi, 60.0 - th, th, 80.0 - th, top - th, top))
            parts.append(bx(lo, hi, th, 2.0, top - th, top))
            parts.append(bx(lo, hi, 8.5, 80.0 - th, top - th, top))
        mesh.add_loose(cat(parts))
    with mesh.group("bld_roof"):
        mesh.add_loose(bx(th, 60.0 - th, th, 80.0 - th, z_floor[6] - th, z_floor[6]))
    door_widths = [2.4, 1.6, 1.2, 0.8]
    wall_v = [20.0, 35.0, 50.0, 65.0]
    doorways = []
    for width, cv in zip(door_widths, wall_v):
        gname = f"door_{width}"
        with mesh.group(gname):
            parts = [
                bx(th, 30.0 - width / 2.0, cv - th / 2.0, cv + th / 2.0, PAD, PAD + 4.0),
                bx(30.0 + width / 2.0, 60.0 - th, cv - th / 2.0, cv + th / 2.0, PAD, PAD + 4.0),
            ]
            mesh.add_loose(cat(parts))
        doorways.append({"widthYd": width, "group": gname, "wallThicknessYd": th, "wallVLocal": cv})
    with mesh.group("bld_stair_treads"):
        parts = []
        for k in range(5):
            lo = lane_lo[k]
            for i in range(13):
                parts.append(bx(lo, lo + 2.4, 2.0 + 0.5 * i, 2.5 + 0.5 * i, z_floor[k], z_floor[k] + 0.3 * (i + 1)))
        mesh.add_loose(cat(parts))
    with mesh.group("bld_stair_walls"):
        parts = []
        for k in range(5):
            lo = lane_lo[k]
            parts.append(bx(lo - th, lo, 2.0, 8.5, z_floor[k], z_floor[k] + 4.0))
            parts.append(bx(lo + 2.4, lo + 2.4 + th, 2.0, 8.5, z_floor[k], z_floor[k] + 4.0))
        mesh.add_loose(cat(parts))
    rooms = []
    centers = [12.0, 27.5, 42.5, 57.5, 72.5]
    for idx, cv in enumerate(centers):
        rooms.append({"name": f"R{idx + 1}", "centerF": w.F(bu(30.0), bv(cv), PAD)})
    return {
        "originLocal": [u0, v0],
        "footprintYd": [60.0, 80.0],
        "storeys": 6,
        "floorSpacingYd": 4.0,
        "floorTopZ": z_floor,
        "slabThicknessYd": th,
        "treadRiseYd": 0.3,
        "treadsPerFlight": 13,
        "lastTreadBelowFloorYd": 0.1,
        "flights": 5,
        "doorways": doorways,
        "rooms": rooms,
        "entryDoor": {"widthYd": 2.4, "outsideF": w.F(bu(30.0), bv(-6.0), PAD), "insideF": w.F(bu(30.0), bv(12.0), PAD)},
        "groups": ["bld_outer_walls", "bld_slabs", "bld_roof", "bld_stair_treads", "bld_stair_walls"] + [d["group"] for d in doorways],
        "bu": bu,
        "bv": bv,
        "zFloor": z_floor,
    }


def build_world3(rng: np.random.Generator) -> World:
    """Builds world 3: one stress tile with 150,000 difficult triangles.

    Args:
        rng: Seeded generator.

    Returns:
        The finished world.
    """
    w = World(3, "world3", (250.0, 750.0), 1, 1)
    T = TILE
    relief, grad = make_relief(rng, [1.5, 0.8, 0.4], [300.0, 180.0, 90.0])
    zones = {"building": (85.0, 175.0, 85.0, 195.0), "spiral": (275.0, 325.0, 275.0, 325.0)}
    height = make_height_fn(relief, list(zones.values()))
    w.height_fn = height
    w.features["reliefGradientBound"] = grad
    w.features["flatZonesLocal"] = {k: list(v) for k, v in zones.items()}
    w.features["padZ"] = PAD
    mesh = w.mesh
    info = add_terrain(mesh, "terrain", 0.0, 0.0, height, [])
    terrain_verts = info["verts"]
    terrain_tris = info["tris"]
    vbase = info["vbase"]
    w.tile_ranges = {(0, 0): (-120.0, 120.0)}
    difficult_start = mesh.triangle_count

    bld = build_building(w, 100.0, 100.0)

    # --- Spiral ramp, 1.5 turns, centreline slope 20 degrees.
    cu, cv = 300.0, 300.0
    r_in, r_mid, r_out = 6.5, 8.0, 9.5
    turns = 1.5
    steps = 36
    rise_per_rad = r_mid * tan_deg(20.0)
    thetas = np.linspace(0.0, 2.0 * math.pi * turns, steps + 1)

    def helix(theta, radius, drop=0.0):
        """Returns a point of the helicoid.

        Args:
            theta: Angle in radians.
            radius: Radius in yards.
            drop: Downward offset in yards.

        Returns:
            The point (U, V, Z).
        """
        return (cu + radius * math.cos(theta), cv + radius * math.sin(theta), PAD + rise_per_rad * theta - drop)

    with mesh.group("spiral"):
        parts = []
        for ta, tb in zip(thetas[:-1], thetas[1:]):
            parts.append(quad(helix(ta, r_in), helix(ta, r_out), helix(tb, r_out), helix(tb, r_in), (0, 0, 1)))
            parts.append(quad(helix(ta, r_in, 0.3), helix(ta, r_out, 0.3), helix(tb, r_out, 0.3), helix(tb, r_in, 0.3), (0, 0, -1)))
            for radius, sign in ((r_in, -1.0), (r_out, 1.0)):
                mid = 0.5 * (ta + tb)
                hint = (sign * math.cos(mid), sign * math.sin(mid), 0.0)
                parts.append(quad(helix(ta, radius, 0.3), helix(tb, radius, 0.3), helix(tb, radius), helix(ta, radius), hint))
        parts.append(quad(helix(thetas[0], r_in, 0.3), helix(thetas[0], r_out, 0.3), helix(thetas[0], r_out), helix(thetas[0], r_in), (0, -1, 0)))
        parts.append(quad(helix(thetas[-1], r_in, 0.3), helix(thetas[-1], r_out, 0.3), helix(thetas[-1], r_out), helix(thetas[-1], r_in), (0, 1, 0)))
        mesh.add_loose(cat(parts))
    theta_end = float(thetas[-1])
    spiral_top = helix(float(thetas[-3]), r_mid)
    w.features["spiral"] = {
        "group": "spiral",
        "centerLocal": [cu, cv],
        "radiusInYd": r_in,
        "radiusOutYd": r_out,
        "turns": turns,
        "centerlineSlopeDeg": 20.0,
        "topZ": PAD + rise_per_rad * theta_end,
    }

    # --- Islands: 500 small disconnected boxes standing 5 to 9 yd above the terrain.
    centers = []
    avoid = [(85.0 - 15.0, 175.0 + 15.0, 85.0 - 15.0, 195.0 + 15.0), (275.0 - 15.0, 325.0 + 15.0, 275.0 - 15.0, 325.0 + 15.0)]
    with mesh.group("islands"):
        parts = []
        while len(centers) < 500:
            u = float(rng.uniform(15.0, T - 15.0))
            v = float(rng.uniform(15.0, T - 15.0))
            blocked = any(a0 <= u <= a1 and b0 <= v <= b1 for a0, a1, b0, b1 in avoid)
            if blocked or any((u - c[0]) ** 2 + (v - c[1]) ** 2 < 14.0**2 for c in centers):
                continue
            half = float(rng.uniform(3.0, 4.5))
            hgt = float(rng.uniform(5.0, 9.0))
            zc = mesh_height(height, 0.0, 0.0, u, v)
            parts.append(box(u - half, u + half, v - half, v + half, zc - 2.0, zc + hgt))
            centers.append((u, v))
        mesh.add_loose(cat(parts))
    w.features["islands"] = {"count": 500, "group": "islands"}

    # --- Near-vertical walls.
    with mesh.group("walls"):
        parts = []
        for _ in range(60):
            u = float(rng.uniform(15.0, T - 15.0))
            v = float(rng.uniform(15.0, T - 15.0))
            ang = float(rng.uniform(0.0, 2.0 * math.pi))
            tilt = math.radians(float(rng.uniform(80.0, 90.0)))
            zc = mesh_height(height, 0.0, 0.0, u, v)
            d = np.array([math.cos(ang), math.sin(ang), 0.0])
            n_h = np.array([-math.sin(ang), math.cos(ang), 0.0])
            p0 = np.array([u, v, zc])
            p1 = p0 + 8.0 * d
            up = 6.0 * (math.cos(tilt) * n_h + math.sin(tilt) * np.array([0.0, 0.0, 1.0]))
            parts.append(quad(p0, p1, p1 + up, p0 + up, n_h))
        mesh.add_loose(cat(parts))

    # --- One triangle larger than the tile (a gentle plane far below the terrain).
    with mesh.group("huge_triangle"):
        corners = [(-900.0, -900.0), (2200.0, -700.0), (400.0, 2300.0)]
        pts = [(a, b, -60.0 + 0.08 * a + 0.05 * b) for a, b in corners]
        mesh.add_loose(tri3(pts[0], pts[1], pts[2], (0, 0, 1)))

    # --- Zero-area triangles.
    n_zero = 20000
    with mesh.group("zero_area"):
        base = np.stack(
            [rng.uniform(5.0, T - 5.0, n_zero), rng.uniform(5.0, T - 5.0, n_zero), rng.uniform(-3.0, 3.0, n_zero)], axis=1
        )
        other = base + rng.uniform(-6.0, 6.0, (n_zero, 3))
        kind = rng.integers(0, 3, n_zero)
        third = np.where(
            (kind == 0)[:, None],
            base,
            np.where((kind == 1)[:, None], other, base + rng.uniform(0.0, 1.0, (n_zero, 1)) * (other - base)),
        )
        zero = np.stack([base, other, third], axis=1)
        zero[kind == 0, 1] = base[kind == 0]
        mesh.add_loose(zero)

    # --- Duplicated, coincident and reversed copies of terrain triangles.
    first_terrain = info["firstTriangle"]
    n_terrain = info["triCount"]
    pick = rng.permutation(n_terrain)
    dup_idx = pick[:30000]
    coin_idx = pick[30000:50000]
    rev_idx = rng.permutation(n_terrain)[:30000]
    local_tris = terrain_tris
    with mesh.group("duplicate"):
        mesh.add_existing(local_tris[dup_idx])
    with mesh.group("coincident"):
        coords = terrain_verts[local_tris[coin_idx] - vbase]
        rotated = coords[:, [1, 2, 0], :]
        mesh.add_loose(rotated)
    with mesh.group("reversed"):
        mesh.add_existing(local_tris[rev_idx][:, [0, 2, 1]])

    # --- Slivers fill the budget up to exactly 150,000 difficult triangles.
    used = mesh.triangle_count - difficult_start
    n_sliver = 150000 - used
    if n_sliver < 0:
        raise ValueError("difficult triangle budget exceeded")
    with mesh.group("slivers"):
        p = np.stack(
            [rng.uniform(5.0, T - 5.0, n_sliver), rng.uniform(5.0, T - 5.0, n_sliver), rng.uniform(-3.0, 6.0, n_sliver)], axis=1
        )
        ang = rng.uniform(0.0, 2.0 * math.pi, n_sliver)
        length = rng.uniform(1.0, 20.0, n_sliver)
        width = 10.0 ** rng.uniform(-4.0, -2.0, n_sliver)
        d = np.stack([np.cos(ang), np.sin(ang), np.zeros(n_sliver)], axis=1)
        n_h = np.stack([-np.sin(ang), np.cos(ang), np.zeros(n_sliver)], axis=1)
        p1 = p + length[:, None] * d
        p2 = p + 0.5 * length[:, None] * d + width[:, None] * n_h
        mesh.add_loose(np.stack([p, p1, p2], axis=1))
    w.features["difficult"] = {
        "firstTriangle": difficult_start,
        "triangleCount": mesh.triangle_count - difficult_start,
        "groups": ["bld_outer_walls", "bld_slabs", "bld_roof", "bld_stair_treads", "bld_stair_walls"]
        + [d_["group"] for d_ in bld["doorways"]]
        + ["spiral", "islands", "walls", "huge_triangle", "zero_area", "duplicate", "coincident", "reversed", "slivers"],
        "rule": "triangleCount covers every triangle after the terrain; the terrain group has 65,536 triangles",
    }
    w.features["building"] = {k: v for k, v in bld.items() if k not in ("bu", "bv", "zFloor")}

    # --- Named queries.
    bu, bv, zf = bld["bu"], bld["bv"], bld["zFloor"]
    ground_in = w.F(bu(30.0), bv(12.0), PAD)
    for k in range(1, 6):
        query(
            w, f"w3_stairs_floor{k}", "Stress", ground_in, w.F(bu(30.0), bv(12.0), zf[k]),
            expect={"status": "Complete" if k <= 5 else "Incomplete", "note": "climbs the stairs from the ground floor to floor k (floor 5 is the top floor)"},
        )
    for idx, door in enumerate(bld["doorways"]):
        a = w.F(bu(30.0), bv([12.0, 27.5, 42.5, 57.5][idx]), PAD)
        b = w.F(bu(30.0), bv([27.5, 42.5, 57.5, 72.5][idx]), PAD)
        query(w, f"w3_door_{door['widthYd']}", "Stress", a, b, expect={"status": "Complete or Incomplete: report which", "doorWidthYd": door["widthYd"]})
    query(w, "w3_entry", "Stress", bld["entryDoor"]["outsideF"], bld["entryDoor"]["insideF"], expect={"status": "report", "note": "2.4 yd entry door"})
    foot_start = (cu + 8.0, cv - 5.0)
    query(
        w, "w3_spiral_up", "Stress", w.F(foot_start[0], foot_start[1], PAD), w.F(spiral_top[0], spiral_top[1], spiral_top[2]),
        expect={"status": "Complete", "note": "walks up the spiral ramp from the ground"},
    )
    w.xy_probes.append(
        {
            "name": "building_column",
            "x": w.ox + bu(30.0),
            "y": w.oy + bv(27.5),
            "verticalRangeYd": 40.0,
            "expectLevels": [{"z": z, "area": 1} for z in zf],
            "note": "ground, five floor tops and the roof top",
        }
    )
    return w


# ---------------------------------------------------------------------------
# Output.
# ---------------------------------------------------------------------------


def tile_entries(w: World, verts32: np.ndarray, tris: np.ndarray, halo: float) -> list:
    """Builds the tile list of a world, with expanded-bounds triangle counts.

    Args:
        w: The world.
        verts32: Stored vertices.
        tris: Stored triangles.
        halo: Halo width in yards (borderSize * cs).

    Returns:
        One dict per tile.
    """
    v = verts32.astype(np.float64)
    tv = v[tris]
    t_min = tv.min(axis=1)
    t_max = tv.max(axis=1)
    entries = []
    for (tx, ty), (z_min, z_max) in sorted(w.tile_ranges.items(), key=lambda kv: (kv[0][1], kv[0][0])):
        x0 = w.ox + ty * TILE
        x1 = x0 + TILE
        y0 = w.oy + tx * TILE
        y1 = y0 + TILE
        inside = (t_max[:, 0] >= x0 - halo) & (t_min[:, 0] <= x1 + halo) & (t_max[:, 1] >= y0 - halo) & (t_min[:, 1] <= y1 + halo)
        entries.append(
            {
                "tx": tx,
                "ty": ty,
                "boundsF": {"xMin": x0, "xMax": x1, "yMin": y0, "yMax": y1},
                "zMin": z_min,
                "zMax": z_max,
                "zMinCells": int(round(z_min / CH)),
                "zMaxCells": int(round(z_max / CH)),
                "trianglesOverlappingExpandedBounds": int(inside.sum()),
            }
        )
    return entries


def settings_block(cells: int) -> dict:
    """Builds one integer settings block for a given number of voxel cells per tile side.

    Args:
        cells: Cells per tile side (1280 or 2000).

    Returns:
        The settings dictionary, voxel values already converted to integers.
    """
    cs = TILE / cells
    scale = (VOXEL_CELLS / cells) ** -2 if cells != VOXEL_CELLS else 1.0
    scale = (cells / VOXEL_CELLS) ** 2
    min_region = int(math.floor(64 * scale + 0.5))
    merge_region = int(math.floor(400 * scale + 0.5))
    radius = int(math.ceil(AGENT_RADIUS / cs))
    return {
        "cellsPerTileSide": cells,
        "cellSizeYd": cs,
        "cellHeightYd": CH,
        "agentHeightYd": AGENT_HEIGHT,
        "agentRadiusYd": AGENT_RADIUS,
        "agentClimbYd": AGENT_CLIMB,
        "walkableSlopeDeg": MAX_SLOPE_DEG,
        "steepFromDeg": STEEP_FROM_DEG,
        "walkableHeight": int(math.ceil(AGENT_HEIGHT / CH - 1e-9)),
        "walkableClimb": int(math.floor(AGENT_CLIMB / CH + 1e-9)),
        "walkableRadius": radius,
        "borderSize": radius + 3,
        "maxEdgeLen": int(12.0 / cs),
        "maxSimplificationError": 1.3,
        "minRegionArea": min_region,
        "mergeRegionArea": merge_region,
        "maxVertsPerPoly": 6,
        "detailSampleDist": cs * 6.0,
        "detailSampleMaxError": CH * 1.0,
        "haloYd": (radius + 3) * cs,
    }


def build_scene(out_dir: Path) -> dict:
    """Builds every world, writes the files and returns the scene dictionary.

    Args:
        out_dir: Output folder.

    Returns:
        The ``scene.json`` content.

    Raises:
        ValueError: If a generator invariant fails.
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    worlds = [
        build_world1(np.random.default_rng(SEED + 1)),
        build_world2(np.random.default_rng(SEED + 2)),
        build_world3(np.random.default_rng(SEED + 3)),
    ]
    settings = settings_block(VOXEL_CELLS)
    sweep = settings_block(SWEEP_VOXEL_CELLS)
    halo = settings["haloYd"]
    scene_worlds = []
    for w in worlds:
        verts32, tris = w.mesh.finalize(w.ox, w.oy)
        if tris.max() >= len(verts32):
            raise ValueError("triangle index out of range")
        areas = classify(verts32, tris)
        files = {}
        for key, array, dtype in (
            ("vertices", verts32, "<f4"),
            ("triangles", tris, "<u4"),
            ("areas", areas, "u1"),
        ):
            fname = f"world{w.wid}.{key}.bin"
            data = np.ascontiguousarray(array.astype(dtype)).tobytes()
            (out_dir / fname).write_bytes(data)
            files[key] = {"file": fname, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        if w.wid in (1, 2):
            slopes = slope_degrees(verts32, tris)
            if np.isnan(slopes).any():
                raise ValueError(f"world {w.wid} has a degenerate triangle")
            near = (np.abs(slopes - 46.0) < 1.0) | (np.abs(slopes - 50.0) < 1.0)
            if near.any():
                raise ValueError(f"world {w.wid} has {int(near.sum())} triangles within 1 degree of a slope limit")
        counts = {str(a): int((areas == a).sum()) for a in sorted(set(areas.tolist()))}
        scene_worlds.append(
            {
                "id": w.wid,
                "name": w.name,
                "origin": {"x": w.ox, "y": w.oy},
                "tilesX": w.tiles_x,
                "tilesY": w.tiles_y,
                "files": files,
                "vertexCount": int(len(verts32)),
                "triangleCount": int(len(tris)),
                "trianglesByArea": counts,
                "groups": w.mesh.groups,
                "tiles": tile_entries(w, verts32, tris, halo),
                "convexVolumes": w.convex_volumes,
                "offMeshLinks": w.links,
                "features": w.features,
                "polygonProbes": w.probes,
                "xyProbes": w.xy_probes,
                "queries": w.queries,
                "pairs": {"info": w.pair_info, "list": w.pairs},
            }
        )
    scene = {
        "schema": 1,
        "seed": SEED,
        "units": {
            "length": "yard",
            "tileSizeYd": TILE,
            "terrainCellsPerTileSide": TERRAIN_CELLS,
            "terrainCellYd": TCELL,
            "padZ": PAD,
        },
        "frame": {
            "name": "F",
            "axes": "x north, y west, z up, right-handed",
            "toRecast": "recast = (F.y, F.z, F.x)",
            "fromRecast": "F = (r.z, r.x, r.y)",
            "tileIndex": "tx counts along Recast x (F.y, west), ty along Recast z (F.x, north), from the world origin (south-east corner)",
            "halfExtents": "{horizontal, vertical}: Recast half extents are (horizontal, vertical, horizontal)",
        },
        "areas": {str(k): v for k, v in AREA_NAMES.items()},
        "slopeRule": {
            "degenerate": "normal length <= 1e-12 or not finite: area 0",
            "slope": "acos(nz / |n|) in degrees from the stored float32 vertices widened to float64; a downward facing triangle is above 90",
            "ground": "slope <= 46",
            "steep": "46 < slope <= 50",
            "notWalkable": "slope > 50",
        },
        "flagsRule": "polygon flags = 1 | (1 << area) for areas 1..15; off-mesh links use the flags of their area",
        "filters": {
            "default": {
                "includeFlags": 0xFFFF,
                "excludeFlags": 1 << 5,
                "areaCost": {"1": 1.0, "2": 2.0, "3": 1.0, "4": 7.0 / 4.72, "5": 1.0, "6": 1.0},
                "unlistedAreaCost": 1.0,
            },
            "avoidSteep": {
                "includeFlags": 0xFFFF,
                "excludeFlags": (1 << 5) | (1 << 2),
                "areaCost": {"1": 1.0, "2": 2.0, "3": 1.0, "4": 7.0 / 4.72, "5": 1.0, "6": 1.0},
                "unlistedAreaCost": 1.0,
            },
            "referenceSpeedYdPerSecond": REFERENCE_SPEED,
        },
        "settings": settings,
        "sweepSettings": sweep,
        "settingsSource": {
            "upstream": "recastnavigation tag v1.6.0, commit 6dc1667f580357e8a2154c28b7867bea7e8ad3a7",
            "cellsPerTileSide": "brief: n = 1280",
            "cellSizeYd": "brief: cs = 533.3333 / 1280",
            "cellHeightYd": "RecastDemo/Source/Sample.cpp:182 (m_cellHeight = 0.2f); brief ch = 0.2",
            "agent": "brief: height 2.0, radius 0.4, climb 0.8, slope 50 (Sample.cpp:183-186 defaults are 2.0, 0.6, 0.9, 45)",
            "walkableHeight": "Sample_TileMesh.cpp:817 (ceilf(agentHeight / ch)) -> ceil(2.0 / 0.2) = 10",
            "walkableClimb": "Sample_TileMesh.cpp:818 (floorf(agentMaxClimb / ch)) -> floor(0.8 / 0.2) = 4",
            "walkableRadius": "Sample_TileMesh.cpp:819 (ceilf(agentRadius / cs)) -> ceil(0.4 / 0.41666664) = 1",
            "maxEdgeLen": "Sample.cpp:189 (m_edgeMaxLen = 12.0f) and Sample_TileMesh.cpp:820 ((int)(edgeMaxLen / cellSize)) -> 28",
            "maxSimplificationError": "Sample.cpp:190 (m_edgeMaxError = 1.3f), Sample_TileMesh.cpp:821",
            "minRegionArea": "Sample.cpp:187 (m_regionMinSize = 8), Sample_TileMesh.cpp:822 (rcSqr) -> 64",
            "mergeRegionArea": "Sample.cpp:188 (m_regionMergeSize = 20), Sample_TileMesh.cpp:823 (rcSqr) -> 400",
            "maxVertsPerPoly": "brief: 6 (Sample.cpp:191 default is 6.0f), Sample_TileMesh.cpp:824",
            "borderSize": "Sample_TileMesh.cpp:826 (walkableRadius + 3) -> 4",
            "detailSampleDist": "Sample.cpp:192 (m_detailSampleDist = 6.0f), Sample_TileMesh.cpp:829 (cellSize * 6.0) -> 2.4999998",
            "detailSampleMaxError": "Sample.cpp:193 (m_detailSampleMaxError = 1.0f), Sample_TileMesh.cpp:830 (cellHeight * 1.0) -> 0.2",
            "sweepScaling": "sweepSettings keep the agent in yards and the same ch. cs = 533.3333 / 2000; walkableRadius, borderSize, maxEdgeLen and detailSampleDist follow the same formulas; minRegionArea and mergeRegionArea keep the same world area: round(base * (2000 / 1280)^2) = 156 and 977",
            "voxelRounding": "RecastRasterization.cpp:445-446 (smin = floor, smax = ceil of the height above the tile floor in cells), Recast.cpp:473 (compact span y), Recast.cpp:517 (climb test on span.y), RecastFilter.cpp:48",
        },
        "worlds": scene_worlds,
    }
    text = json.dumps(scene, indent=1, sort_keys=False)
    (out_dir / "scene.json").write_text(text + "\n", encoding="utf-8", newline="\n")
    return scene


def main(argv: list | None = None) -> int:
    """Runs the generator.

    Args:
        argv: Optional argument list.

    Returns:
        Process exit code.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args(argv)
    scene = build_scene(args.out_dir)
    for world in scene["worlds"]:
        print(f"{world['name']}: {world['vertexCount']} vertices, {world['triangleCount']} triangles, areas {world['trianglesByArea']}")
    print(f"wrote {args.out_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
