#!/usr/bin/env python3
"""Independent check of the synthetic scene files against the library test brief.

Reads ``scene.json`` and the geometry files, recomputes every quantity from the
geometry, prints it and exits non-zero when a value differs from the brief.

Usage:
    python -I check_scene.py [--scene-dir DIR]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
DEFAULT_DIR = HERE.parent / "scene"
CH = 0.2
FAILS: list = []


def check(name: str, ok: bool, detail: str) -> None:
    """Records and prints one check result.

    Args:
        name: Check name.
        ok: Whether the check passed.
        detail: Measured values.
    """
    print(f"[{'PASS' if ok else 'FAIL'}] {name}: {detail}")
    if not ok:
        FAILS.append(name)


def near(a: float, b: float, tol: float) -> bool:
    """Compares two numbers with an absolute tolerance.

    Args:
        a: First value.
        b: Second value.
        tol: Tolerance.

    Returns:
        True when ``|a - b| <= tol``.
    """
    return abs(a - b) <= tol


class WorldData:
    """Geometry of one world with a spatial index over the triangle footprints."""

    def __init__(self, scene_dir: Path, spec: dict) -> None:
        """Loads the files of a world and builds the index.

        Args:
            scene_dir: Folder with the files.
            spec: The world entry of ``scene.json``.
        """
        self.spec = spec
        files = spec["files"]
        self.verts = np.fromfile(scene_dir / files["vertices"]["file"], dtype="<f4").reshape(-1, 3)
        self.tris = np.fromfile(scene_dir / files["triangles"]["file"], dtype="<u4").reshape(-1, 3).astype(np.int64)
        self.areas = np.fromfile(scene_dir / files["areas"]["file"], dtype="u1")
        v = self.verts.astype(np.float64)
        self.tv = v[self.tris]
        self.groups = {g["name"]: (g["firstTriangle"], g["firstTriangle"] + g["triangleCount"]) for g in spec["groups"]}
        self._build_index()

    def _build_index(self) -> None:
        """Bins triangle footprints into 16 yd cells; very large triangles go to a side list."""
        size = 16.0
        mn = self.tv.min(axis=1)
        mx = self.tv.max(axis=1)
        i0 = np.floor(mn[:, 0] / size).astype(np.int64)
        i1 = np.floor(mx[:, 0] / size).astype(np.int64)
        j0 = np.floor(mn[:, 1] / size).astype(np.int64)
        j1 = np.floor(mx[:, 1] / size).astype(np.int64)
        span = np.maximum(i1 - i0, j1 - j0)
        small = span <= 5
        self.big = np.nonzero(~small)[0]
        keys = []
        ids = []
        for di in range(6):
            for dj in range(6):
                sel = small & (i0 + di <= i1) & (j0 + dj <= j1)
                idx = np.nonzero(sel)[0]
                keys.append((i0[idx] + di) * 1000003 + (j0[idx] + dj))
                ids.append(idx)
        keys = np.concatenate(keys)
        ids = np.concatenate(ids)
        order = np.argsort(keys, kind="stable")
        keys = keys[order]
        ids = ids[order]
        uniq, start = np.unique(keys, return_index=True)
        ends = np.append(start[1:], len(keys))
        self.bins = {int(k): ids[s:e] for k, s, e in zip(uniq, start, ends)}
        self.size = size

    def at(self, x: float, y: float) -> tuple:
        """Finds every triangle whose footprint contains a point.

        Args:
            x: F.x.
            y: F.y.

        Returns:
            Arrays of triangle indices and of the plane height at the point.
        """
        key = int(math.floor(x / self.size)) * 1000003 + int(math.floor(y / self.size))
        cand = np.concatenate([self.bins.get(key, np.zeros(0, dtype=np.int64)), self.big])
        if len(cand) == 0:
            return cand, np.zeros(0)
        t = self.tv[cand]
        x0, y0 = t[:, 0, 0], t[:, 0, 1]
        e1x, e1y = t[:, 1, 0] - x0, t[:, 1, 1] - y0
        e2x, e2y = t[:, 2, 0] - x0, t[:, 2, 1] - y0
        det = e1x * e2y - e2x * e1y
        ok = np.abs(det) > 1e-12
        safe = np.where(ok, det, 1.0)
        px, py = x - x0, y - y0
        a = (px * e2y - e2x * py) / safe
        b = (e1x * py - px * e1y) / safe
        eps = 1e-7
        inside = ok & (a >= -eps) & (b >= -eps) & (a + b <= 1 + eps)
        cand = cand[inside]
        t = t[inside]
        a = a[inside]
        b = b[inside]
        z = t[:, 0, 2] + a * (t[:, 1, 2] - t[:, 0, 2]) + b * (t[:, 2, 2] - t[:, 0, 2])
        return cand, z

    def group_tris(self, name: str) -> np.ndarray:
        """Returns the triangle index range of a group.

        Args:
            name: Group name.

        Returns:
            Triangle indices.
        """
        a, b = self.groups[name]
        return np.arange(a, b)

    def group_tv(self, name: str) -> np.ndarray:
        """Returns the corner coordinates of a group's triangles.

        Args:
            name: Group name.

        Returns:
            Array of shape (n, 3, 3).
        """
        a, b = self.groups[name]
        return self.tv[a:b]

    def normals(self, tv: np.ndarray) -> np.ndarray:
        """Computes unit normals of triangles.

        Args:
            tv: Corner coordinates, shape (n, 3, 3).

        Returns:
            Unit normals, shape (n, 3).
        """
        n = np.cross(tv[:, 1] - tv[:, 0], tv[:, 2] - tv[:, 0])
        return n / np.linalg.norm(n, axis=1)[:, None]

    def top_tris(self, name: str) -> np.ndarray:
        """Returns the upward-facing triangles of a group.

        Args:
            name: Group name.

        Returns:
            Corner coordinates of the triangles with nz > 0.1.
        """
        tv = self.group_tv(name)
        return tv[self.normals(tv)[:, 2] > 0.1]

    def covered(self, group_names: list, x: float, y: float) -> bool:
        """Tests whether any triangle of the given groups covers a point.

        Args:
            group_names: Group names.
            x: F.x.
            y: F.y.

        Returns:
            True when covered.
        """
        idx, _ = self.at(x, y)
        for name in group_names:
            a, b = self.groups[name]
            if ((idx >= a) & (idx < b)).any():
                return True
        return False

    def terrain_z(self, group_name: str, x: float, y: float) -> float:
        """Reads the terrain height at a point from a terrain group.

        Args:
            group_name: Terrain group.
            x: F.x.
            y: F.y.

        Returns:
            The plane height.

        Raises:
            ValueError: When no triangle of the group covers the point.
        """
        idx, z = self.at(x, y)
        a, b = self.groups[group_name]
        sel = (idx >= a) & (idx < b)
        if not sel.any():
            raise ValueError("no terrain at point")
        return float(z[sel][0])

    def walkable_levels(self, x: float, y: float) -> list:
        """Lists the heights of area-not-0 triangles above a point.

        Args:
            x: F.x.
            y: F.y.

        Returns:
            Sorted list of (z, area) pairs, de-duplicated at 0.01 yd.
        """
        idx, z = self.at(x, y)
        out = {}
        for i, zz in zip(idx, z):
            if self.areas[i] != 0:
                out[round(float(zz), 2)] = int(self.areas[i])
        return sorted(out.items())

    def has_walkable(self, x: float, y: float, z: float, tol: float) -> bool:
        """Tests for an area-not-0 triangle under a point within a height tolerance.

        Args:
            x: F.x.
            y: F.y.
            z: Height.
            tol: Allowed height difference.

        Returns:
            True when such a triangle exists.
        """
        idx, zz = self.at(x, y)
        for i, h in zip(idx, zz):
            if self.areas[i] != 0 and abs(h - z) <= tol:
                return True
        return False

    def headroom_ok(self, x: float, y: float, z: float, need: float) -> bool:
        """Tests that no triangle of any area lies within ``need`` yards above a point.

        Args:
            x: F.x.
            y: F.y.
            z: Height of the surface.
            need: Required clearance.

        Returns:
            True when the clearance holds.
        """
        _, zz = self.at(x, y)
        return not bool(((zz > z + 0.05) & (zz < z + need)).any())


def classify(verts32: np.ndarray, tris: np.ndarray) -> np.ndarray:
    """Recomputes the area ids by the rule of the brief.

    Args:
        verts32: Vertices, float32.
        tris: Triangle indices.

    Returns:
        Area ids as uint8.
    """
    v = verts32.astype(np.float64)
    n = np.cross(v[tris[:, 1]] - v[tris[:, 0]], v[tris[:, 2]] - v[tris[:, 0]])
    length = np.linalg.norm(n, axis=1)
    valid = np.isfinite(length) & (length > 1e-12)
    safe = np.where(valid, length, 1.0)
    deg = np.degrees(np.arccos(np.clip(np.where(valid, n[:, 2] / safe, -1.0), -1.0, 1.0)))
    out = np.zeros(len(tris), dtype=np.uint8)
    out[valid & (deg <= 46.0)] = 1
    out[valid & (deg > 46.0) & (deg <= 50.0)] = 2
    return out


def slopes_of(tv: np.ndarray) -> np.ndarray:
    """Computes slopes in degrees of triangles.

    Args:
        tv: Corner coordinates, shape (n, 3, 3).

    Returns:
        Slopes in degrees.
    """
    n = np.cross(tv[:, 1] - tv[:, 0], tv[:, 2] - tv[:, 0])
    return np.degrees(np.arccos(np.clip(n[:, 2] / np.linalg.norm(n, axis=1), -1.0, 1.0)))


def check_files(scene_dir: Path, scene: dict) -> dict:
    """Checks hashes, sizes, counts and the area array of every world.

    Args:
        scene_dir: Scene folder.
        scene: Parsed ``scene.json``.

    Returns:
        Loaded worlds by id.
    """
    worlds = {}
    for spec in scene["worlds"]:
        wid = spec["id"]
        for key, info in spec["files"].items():
            data = (scene_dir / info["file"]).read_bytes()
            digest = hashlib.sha256(data).hexdigest()
            check(f"w{wid} {key} file", len(data) == info["bytes"] and digest == info["sha256"], f"{len(data)} bytes sha256 {digest[:12]}")
        w = WorldData(scene_dir, spec)
        worlds[wid] = w
        counts_ok = len(w.verts) == spec["vertexCount"] and len(w.tris) == spec["triangleCount"] and len(w.areas) == len(w.tris)
        check(f"w{wid} counts", counts_ok, f"{len(w.verts)} vertices, {len(w.tris)} triangles")
        check(f"w{wid} index range", int(w.tris.max()) < len(w.verts), f"max index {int(w.tris.max())}")
        recomputed = classify(w.verts, w.tris)
        diff = int((recomputed != w.areas).sum())
        check(f"w{wid} areas equal the slope rule", diff == 0, f"{diff} triangles differ")
        per_area = {int(a): int((w.areas == a).sum()) for a in sorted(set(w.areas.tolist()))}
        check(f"w{wid} triangles per area", per_area == {int(k): v for k, v in spec["trianglesByArea"].items()}, str(per_area))
        if wid in (1, 2):
            sl = slopes_of(w.tv)
            check(f"w{wid} no degenerate triangle", bool(np.isfinite(sl).all()), f"{int((~np.isfinite(sl)).sum())} degenerate")
            near_limit = int(((np.abs(sl - 46) < 1) | (np.abs(sl - 50) < 1)).sum())
            check(f"w{wid} no slope within 1 degree of 46 or 50", near_limit == 0, f"{near_limit} triangles")
            terrain = [n for n in w.groups if n.startswith("terrain")]
            tmax = max(float(slopes_of(w.group_tv(n)).max()) for n in terrain)
            if wid == 2:
                check("w2 terrain slope below 30 degrees", tmax < 30.0, f"max {tmax:.2f}")
            else:
                check("w1 terrain slope below 30 degrees", tmax < 30.0, f"max terrain {tmax:.2f}")
        for tile in spec["tiles"]:
            b = tile["boundsF"]
            halo = scene["settings"]["haloYd"]
            mn = w.tv.min(axis=1)
            mx = w.tv.max(axis=1)
            ins = (mx[:, 0] >= b["xMin"] - halo) & (mn[:, 0] <= b["xMax"] + halo) & (mx[:, 1] >= b["yMin"] - halo) & (mn[:, 1] <= b["yMax"] + halo)
            ok = int(ins.sum()) == tile["trianglesOverlappingExpandedBounds"]
            snapped = near(tile["zMin"] / CH, round(tile["zMin"] / CH), 1e-9) and near(tile["zMax"] / CH, round(tile["zMax"] / CH), 1e-9)
            check(f"w{wid} tile ({tile['tx']},{tile['ty']})", ok and snapped, f"{int(ins.sum())} triangles in expanded bounds, z [{tile['zMin']}, {tile['zMax']}]")
    return worlds


def check_world1(w: WorldData, spec: dict, scene: dict) -> None:
    """Measures every world-1 feature from the geometry.

    Args:
        w: World data.
        spec: World entry.
        scene: Whole scene.
    """
    f = spec["features"]
    pad = f["padZ"]
    tiles = {(t["tx"], t["ty"]): t for t in spec["tiles"]}
    ta, tb = tiles[(0, 0)], tiles[(1, 0)]
    check(
        "w1 tile B range is tile A range plus 300",
        near(tb["zMin"] - ta["zMin"], 300.0, 1e-9) and near(tb["zMax"] - ta["zMax"], 300.0, 1e-9),
        f"A [{ta['zMin']}, {ta['zMax']}] B [{tb['zMin']}, {tb['zMax']}]",
    )
    ox, oy = spec["origin"]["x"], spec["origin"]["y"]
    for seg in f["ramp"]["segments"]:
        top = w.top_tris(seg["group"])
        sl = slopes_of(top)
        ys = top[:, :, 1]
        length = (ys.max() - ys.min()) / math.cos(math.radians(seg["slopeDeg"]))
        width = top[:, :, 0].max() - top[:, :, 0].min()
        areas = {int(w.areas[w.groups[seg["group"]][0] + i]) for i in np.nonzero(w.normals(w.group_tv(seg["group"]))[:, 2] > 0.1)[0]}
        ok = near(float(sl.min()), seg["slopeDeg"], 0.01) and near(float(sl.max()), seg["slopeDeg"], 0.01)
        ok = ok and near(length, 30.0, 0.01) and near(width, 40.0, 0.01) and areas == {seg["expectArea"]}
        check(f"w1 ramp {seg['name']}", ok, f"slope {sl.min():.4f}..{sl.max():.4f} deg, length {length:.3f}, width {width:.3f}, area {sorted(areas)}")
    seg2 = f["ramp"]["segments"][1]
    border_y = oy + 533.3333
    check("w1 ramp seg2 straddles the tile border", seg2["footprintF"]["yMin"] < border_y < seg2["footprintF"]["yMax"], f"y range {seg2['footprintF']['yMin']:.3f}..{seg2['footprintF']['yMax']:.3f}, border {border_y:.3f}")

    climb = scene["settings"]["walkableClimb"]
    for pl in f["plinths"]:
        top = w.top_tris(pl["group"])
        top_z = float(top[:, :, 2].max())
        gx, gy = pl["groundF"][0], pl["groundF"][1]
        ground = w.terrain_z("terrain_A", gx, gy)
        lip = top_z - ground
        size_u = float(top[:, :, 0].max() - top[:, :, 0].min())
        size_v = float(top[:, :, 1].max() - top[:, :, 1].min())
        gc = math.ceil((ground - ta["zMin"]) / CH)
        tc = math.ceil((top_z - ta["zMin"]) / CH)
        step_cells = tc - gc
        frac = ((ground - ta["zMin"]) / CH) % 1.0
        connected = step_cells <= climb
        ok = near(lip, pl["lipYd"], 1e-4) and near(size_u, 10.0, 1e-4) and near(size_v, 10.0, 1e-4) and connected == pl["expectConnected"]
        ok = ok and 0.2 < frac < 0.8
        check(f"w1 {pl['name']}", ok, f"lip {lip:.5f}, size {size_u:.3f} x {size_v:.3f}, voxel step {step_cells} cells (climb {climb}), ground voxel fraction {frac:.2f}")

    tr = f["trench"]
    fl = w.top_tris(tr["floorGroup"])
    zmin = float(fl[:, :, 2].min())
    flat = fl[(fl[:, :, 2] < zmin + 1e-6).all(axis=1)]
    flat_len = float(flat[:, :, 0].max() - flat[:, :, 0].min())
    width = float(fl[:, :, 1].max() - fl[:, :, 1].min())
    sloped = fl[(fl[:, :, 2] > zmin + 1e-6).any(axis=1)]
    ramp_slope = float(slopes_of(sloped).mean())
    depth = pad - zmin
    ok = near(depth, 15.0, 1e-4) and near(width, 20.0, 1e-4) and near(ramp_slope, tr["endRampSlopeDeg"], 0.01)
    check("w1 trench", ok, f"depth {depth:.4f}, width {width:.4f}, floor flat length {flat_len:.3f}, end ramp {ramp_slope:.3f} deg")
    wl = w.group_tv(tr["wallsGroup"])
    wall_h = float(wl[:, :, 2].max() - wl[:, :, 2].min())
    check("w1 trench walls", near(wall_h, 15.0, 1e-4), f"height {wall_h:.4f}")
    br = f["bridge"]
    dk = w.group_tv(br["deckGroup"])
    dk_w = float(dk[:, :, 0].max() - dk[:, :, 0].min())
    dk_t = float(dk[:, :, 2].max() - dk[:, :, 2].min())
    dk_top = float(dk[:, :, 2].max())
    bank = w.terrain_z("terrain_A", ox + 325.0, oy + 205.0)
    bank2 = w.terrain_z("terrain_A", ox + 325.0, oy + 255.0)
    wedge = float(slopes_of(w.top_tris("deck_wedge_a")).max())
    ok = near(dk_w, 6.0, 1e-4) and near(dk_t, 1.0, 1e-4) and near(dk_top - bank, 2.0, 1e-4) and near(dk_top - bank2, 2.0, 1e-4) and near(wedge, 20.0, 0.01)
    check("w1 bridge", ok, f"deck width {dk_w:.4f}, thickness {dk_t:.4f}, top above banks {dk_top - bank:.4f} and {dk_top - bank2:.4f}, wedge slope {wedge:.3f} deg")
    vols = {v["name"]: v for v in spec["convexVolumes"]}
    dv = vols["trench_deepwater"]
    check("w1 deep water volume below the deck", dv["zMax"] < dk_top - 1.0 and dv["zMin"] < zmin < dv["zMax"], f"volume z [{dv['zMin']:.2f}, {dv['zMax']:.2f}], floor {zmin:.2f}, deck bottom {dk_top - dk_t:.2f}")
    bl = f["blocked"]
    bx = bl["boundsF"]
    check("w1 blocked square", near(bx[1] - bx[0], 20.0, 1e-9) and near(bx[3] - bx[2], 20.0, 1e-9), f"{bx[1] - bx[0]} x {bx[3] - bx[2]}")

    check_holes(w, spec)
    tn = f["tunnel"]
    tf = w.top_tris(tn["floorGroup"])
    t_zmin = float(tf[:, :, 2].min())
    t_width = float(tf[:, :, 0].max() - tf[:, :, 0].min())
    t_flat = tf[(tf[:, :, 2] < t_zmin + 1e-6).all(axis=1)]
    t_flat_len = float(t_flat[:, :, 1].max() - t_flat[:, :, 1].min())
    t_slope = float(slopes_of(tf[(tf[:, :, 2] > t_zmin + 1e-6).any(axis=1)]).mean())
    tw = w.group_tv(tn["wallsGroup"])
    flat_lo, flat_hi = tn["flatFloorVRangeLocal"]
    flat_walls = tw[((tw[:, :, 1] >= oy + flat_lo - 1e-6) & (tw[:, :, 1] <= oy + flat_hi + 1e-6)).all(axis=(1,))]
    t_height = float(flat_walls[:, :, 2].max() - flat_walls[:, :, 2].min())
    ok = near(pad - t_zmin, 10.0, 1e-4) and near(t_width, 6.0, 1e-4) and near(t_slope, 25.0, 0.01) and near(t_height, 4.0, 1e-4)
    check("w1 tunnel", ok, f"floor depth {pad - t_zmin:.4f}, width {t_width:.4f}, height {t_height:.4f}, ramp {t_slope:.3f} deg, flat floor length {t_flat_len:.3f}")
    holes = {h["name"]: h for h in f["holes"]}
    gap = holes["tunnel2"]["v0"] - holes["tunnel1"]["v1"]
    sizes = [(h["u1"] - h["u0"], h["v1"] - h["v0"]) for h in (holes["tunnel1"], holes["tunnel2"])]
    check("w1 tunnel holes 12 x 12, gap 30", near(gap, 30.0, 1e-9) and all(near(a, 12.0, 1e-9) and near(b, 12.0, 1e-9) for a, b in sizes), f"sizes {sizes}, clear gap {gap}")


def check_holes(w: WorldData, spec: dict) -> None:
    """Verifies the exact edges of the terrain holes by probing the geometry.

    Args:
        w: World data.
        spec: World entry.
    """
    ox, oy = spec["origin"]["x"], spec["origin"]["y"]
    groups = ["terrain_A", "ring_trench", "ring_tunnel1", "ring_tunnel2"]
    d = 0.02
    for h in spec["features"]["holes"]:
        u0, u1, v0, v1 = h["u0"], h["u1"], h["v0"], h["v1"]
        um, vm = 0.5 * (u0 + u1), 0.5 * (v0 + v1)
        inside = [(um, vm), (u0 + d, v0 + d), (u1 - d, v0 + d), (u0 + d, v1 - d), (u1 - d, v1 - d), (u0 + d, vm), (u1 - d, vm), (um, v0 + d), (um, v1 - d)]
        outside = [(u0 - d, vm), (u1 + d, vm), (um, v0 - d), (um, v1 + d), (u0 - d, v0 - d), (u1 + d, v1 + d)]
        bad_in = sum(1 for u, v in inside if w.covered(groups, ox + u, oy + v))
        bad_out = sum(1 for u, v in outside if not w.covered(groups, ox + u, oy + v))
        check(f"w1 hole {h['name']} edges", bad_in == 0 and bad_out == 0, f"{bad_in} of {len(inside)} inside points covered, {bad_out} of {len(outside)} outside points open (probe offset {d} yd)")


def check_endpoints(w: WorldData, spec: dict) -> None:
    """Checks every query endpoint: walkable surface, headroom and a walkable ring.

    Args:
        w: World data.
        spec: World entry.
    """
    points = []
    for q in spec["queries"]:
        points.append((q["name"] + " start", q["start"]))
        points.append((q["name"] + " end", q["end"]))
    for i, p in enumerate(spec["pairs"]["list"]):
        points.append((f"pair{i} start", p[:3]))
        points.append((f"pair{i} end", p[3:]))
    bad = []
    for name, (x, y, z) in points:
        problems = []
        if not w.has_walkable(x, y, z, 0.01):
            problems.append("no walkable triangle")
        if not w.headroom_ok(x, y, z, 2.0):
            problems.append("headroom below 2 yd")
        for k in range(8):
            a = k * math.pi / 4.0
            if not w.has_walkable(x + 0.8 * math.cos(a), y + 0.8 * math.sin(a), z, 1.5):
                problems.append("ring point off the surface")
                break
        if problems:
            bad.append(f"{name}: {', '.join(problems)}")
    check(f"w{spec['id']} query endpoints", not bad, f"{len(points)} endpoints, {len(bad)} bad" + ("; first: " + bad[0] if bad else ""))
    pairs = spec["pairs"]["list"]
    if spec["id"] == 1:
        border = spec["origin"]["y"] + 533.3333
        straddle = sum(1 for p in pairs if p[1] < border <= p[4])
        check("w1 pairs straddle the A/B border", len(pairs) == 1000 and straddle == 1000, f"{straddle} of {len(pairs)}")
    if spec["id"] == 2:
        dist = [math.hypot(p[3] - p[0], p[4] - p[1]) for p in pairs]
        check("w2 long pairs at least 5000 yd apart", len(pairs) == 200 and min(dist) >= 5000.0, f"{len(pairs)} pairs, min distance {min(dist):.1f}, max {max(dist):.1f}")


def check_probes(w: WorldData, spec: dict) -> None:
    """Checks that each polygon probe and XY probe agrees with the geometry.

    Args:
        w: World data.
        spec: World entry.
    """
    bad = []
    for p in spec["polygonProbes"]:
        found = w.has_walkable(p["x"], p["y"], p["z"], p["zTolerance"])
        if p["expectArea"] is None:
            if found:
                bad.append(p["name"] + " (expected no surface)")
        elif p["expectArea"] != 5 and not found:
            bad.append(p["name"] + " (expected a surface)")
    check(f"w{spec['id']} polygon probes", not bad, f"{len(spec['polygonProbes'])} probes; {bad if bad else 'all agree'}")
    for xp in spec["xyProbes"]:
        levels = w.walkable_levels(xp["x"], xp["y"])
        levels = [(z, a) for z, a in levels if abs(z - xp["expectLevels"][0]["z"]) <= xp["verticalRangeYd"] + 30.0]
        wanted = [round(l["z"], 2) for l in xp["expectLevels"]]
        got = [z for z, _ in levels]
        missing = [z for z in wanted if not any(abs(z - g) <= 0.02 for g in got)]
        clear = all(w.headroom_ok(xp["x"], xp["y"], l["z"], 2.0) for l in xp["expectLevels"] if l["z"] < max(wanted))
        check(f"w{spec['id']} xy probe {xp['name']}", not missing and clear, f"expected levels {wanted}, found {got}")


def check_world3(w: WorldData, spec: dict) -> None:
    """Measures the stress tile: building, doorways, stairs and the difficult count.

    Args:
        w: World data.
        spec: World entry.
    """
    f = spec["features"]
    d = f["difficult"]
    check("w3 difficult triangle count is 150000", d["triangleCount"] == 150000, f"{d['triangleCount']}")
    terrain = w.groups["terrain"]
    check("w3 terrain group has 65536 triangles", terrain[1] - terrain[0] == 65536 and terrain[1] == d["firstTriangle"], f"{terrain[1] - terrain[0]}")
    kinds = {n: w.groups[n][1] - w.groups[n][0] for n in ("zero_area", "slivers", "duplicate", "coincident", "reversed", "islands", "walls", "huge_triangle", "spiral")}
    print(f"    stress groups: {kinds}")
    bld = f["building"]
    for door in bld["doorways"]:
        tv = w.group_tv(door["group"])
        xs = np.unique(np.round(tv[:, :, 0].ravel(), 4))
        width = float(xs[2] - xs[1])
        thick = float(tv[:, :, 1].max() - tv[:, :, 1].min())
        check(f"w3 doorway {door['widthYd']}", near(width, door["widthYd"], 2e-3) and near(thick, 0.3, 1e-4), f"measured width {width:.4f}, wall thickness {thick:.4f}")
    slabs = w.top_tris("bld_slabs")
    tops = np.unique(np.round(slabs[(slabs[:, :, 2].max(axis=1) - slabs[:, :, 2].min(axis=1) < 1e-6)][:, 0, 2], 3))
    spacing = np.diff(tops)
    check("w3 floor spacing 4 yd", len(tops) == 5 and bool(np.all(np.abs(spacing - 4.0) < 1e-3)), f"slab tops {tops.tolist()}")
    treads = w.top_tris("bld_stair_treads")
    flat = treads[(treads[:, :, 2].max(axis=1) - treads[:, :, 2].min(axis=1) < 1e-6)]
    lane0_max_x = spec["origin"]["x"] + bld["originLocal"][0] + 2.0 + 2.4 + 1e-6
    lane0 = flat[(flat[:, :, 0] < lane0_max_x).all(axis=1)]
    tz = np.unique(np.round(lane0[:, 0, 2], 4))
    rises = np.diff(np.concatenate([[bld["floorTopZ"][0]], tz]))
    check("w3 stair treads rise 0.3 yd", len(tz) == 13 and bool(np.all(np.abs(rises - 0.3) < 1e-3)), f"{len(tz)} treads, rises {np.unique(np.round(rises, 4)).tolist()}")
    last_gap = bld["floorTopZ"][1] - tz[-1]
    check("w3 last tread 0.1 yd below the floor", near(float(last_gap), 0.1, 1e-3), f"{last_gap:.4f}")
    sp = f["spiral"]
    sp_top = w.top_tris(sp["group"])
    sl = slopes_of(sp_top)
    check("w3 spiral slope", float(sl.max()) < 30.0 and float(sl.min()) > 10.0, f"slopes {sl.min():.2f}..{sl.max():.2f} deg, top z {sp['topZ']:.2f}")
    huge = w.group_tv("huge_triangle")
    extent = float(huge[:, :, :2].max() - huge[:, :, :2].min())
    check("w3 one triangle larger than the tile", extent > 533.3333, f"extent {extent:.0f} yd")
    sl_all = slopes_of(w.tv[d["firstTriangle"] :])
    check("w3 zero-normal triangles present", int(np.isnan(sl_all).sum()) > 0, f"{int(np.isnan(sl_all).sum())} zero-normal triangles")
    down = int((sl_all > 90.0).sum())
    check("w3 down-facing triangles present", down > 0, f"{down} triangles above 90 degrees (area 0 by rule)")
    vertical = int(((sl_all > 80.0) & (sl_all < 100.0)).sum())
    check("w3 near-vertical triangles present", vertical > 0, f"{vertical} triangles between 80 and 100 degrees")


def main(argv: list | None = None) -> int:
    """Runs all checks.

    Args:
        argv: Optional argument list.

    Returns:
        0 when every check passes, 1 otherwise.
    """
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--scene-dir", type=Path, default=DEFAULT_DIR)
    args = parser.parse_args(argv)
    scene = json.loads((args.scene_dir / "scene.json").read_text(encoding="utf-8"))
    worlds = check_files(args.scene_dir, scene)
    specs = {s["id"]: s for s in scene["worlds"]}
    check_world1(worlds[1], specs[1], scene)
    check_world3(worlds[3], specs[3])
    for wid in (1, 2, 3):
        check_probes(worlds[wid], specs[wid])
        check_endpoints(worlds[wid], specs[wid])
    print(f"\n{len(FAILS)} failed check(s)")
    for name in FAILS:
        print(f"  FAILED: {name}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
