"""Hito 0 spike: bake one real M2 foliage species into two UASTC KTX2 array atlases.

The script is research code under `.me/research/foliage-impostor-lod/scripts/`; it reads the local WoW client
read-only, writes only local spike artifacts, and does not touch the production importer or the tile volume.

Run from the repo root with the extra dependencies:

    uv run --project importer --with moderngl --with pyktx --with trimesh \
      python .me/research/foliage-impostor-lod/scripts/bake_spike.py

`LIBKTX_LIB_DIR` must point to the KTX-Software `bin` directory on Windows so pyktx can load `ktx.dll`.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
import time
from pathlib import Path
from typing import Iterable

import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[4]
IMPORTER_SRC = REPO_ROOT / "importer" / "src"
if str(IMPORTER_SRC) not in sys.path:
    sys.path.insert(0, str(IMPORTER_SRC))

from wowmap_import.buildings import (  # noqa: E402
    BuildingsStats,
    _ensure_m2_textures_resolved,
    _load_buildings_listfile,
    _load_m2_asset,
    _scan_map_objects,
)
from wowmap_import.settings import Settings  # noqa: E402
from wowmap_import.terrain import ensure_listfile  # noqa: E402
from wowmap_import.world import LAYOUT, placement_of, validate_layout  # noqa: E402
from wowread.blp import decode_blp  # noqa: E402
from wowread.m2 import MddfEntry  # noqa: E402
from wowread.storage import CascStorage  # noqa: E402

ALPHA_CLAMP = 0.5


def _unit(v: np.ndarray) -> np.ndarray:
    """Return a unit-length copy of a 3D vector.

    Args:
        v: Vector to normalize.

    Returns:
        Unit vector, or the original vector when its length is zero.
    """
    n = float(np.linalg.norm(v))
    return v if n < 1e-9 else v / n


def _look_at(eye: np.ndarray, target: np.ndarray, up: np.ndarray) -> np.ndarray:
    """Build a right-handed look-at matrix (column vectors, OpenGL style).

    Args:
        eye: Camera position.
        target: Point the camera looks at.
        up: Up vector.

    Returns:
        A 4x4 view matrix.
    """
    forward = _unit(target - eye)
    right = _unit(np.cross(forward, up))
    if float(np.linalg.norm(right)) < 1e-9:
        right = np.array([1.0, 0.0, 0.0])
    true_up = np.cross(right, forward)
    m = np.eye(4, dtype=np.float64)
    m[0, :3] = right
    m[1, :3] = true_up
    m[2, :3] = -forward
    m[0, 3] = -float(np.dot(right, eye))
    m[1, 3] = -float(np.dot(true_up, eye))
    m[2, 3] = float(np.dot(forward, eye))
    return m


def _ortho(half: float, near: float, far: float) -> np.ndarray:
    """Build an OpenGL orthographic projection matrix.

    Args:
        half: Half width/height of the orthographic box.
        near: Near plane.
        far: Far plane.

    Returns:
        A 4x4 projection matrix.
    """
    m = np.zeros((4, 4), dtype=np.float64)
    m[0, 0] = 1.0 / half
    m[1, 1] = 1.0 / half
    m[2, 2] = -2.0 / (far - near)
    m[2, 3] = -(far + near) / (far - near)
    m[3, 3] = 1.0
    return m


def _hemi_decode(uv: np.ndarray) -> np.ndarray:
    """Decode an upper-hemisphere octahedral UV in [0, 1]^2 to a direction.

    Matches the Godot/tangram `OctaHemiSphereEnc` convention: `x = u - v`,
    `z = -1 + u + v`, `y = 1 - |x| - |z|`.

    Args:
        uv: Octahedral coordinates in [0, 1]^2.

    Returns:
        Unit direction from the tree toward the camera.
    """
    u, v = float(uv[0]), float(uv[1])
    x = u - v
    z = -1.0 + u + v
    y = 1.0 - abs(x) - abs(z)
    return _unit(np.array([x, max(y, 0.0), z], dtype=np.float64))


def _card_basis(forward: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Build the view card basis for a tree-to-camera direction.

    Args:
        forward: Unit direction from the tree to the camera.

    Returns:
        `(right, up)` world vectors of the card plane.
    """
    world_up = np.array([0.0, 0.0, 1.0])
    right = np.cross(world_up, forward)
    if float(np.linalg.norm(right)) < 1e-6:
        right = np.array([1.0, 0.0, 0.0])
    right = _unit(right)
    up = _unit(np.cross(forward, right))
    return right, up


def _dilate(channels: np.ndarray, mask: np.ndarray, iterations: int = 4) -> None:
    """Fill transparent pixels from opaque neighbours in place.

    Args:
        channels: `(H, W, C)` float or uint8 array to fill.
        mask: `(H, W)` boolean opaque mask.
        iterations: Number of rings to grow.
    """
    h, w = mask.shape
    work = channels.astype(np.float64)
    current = mask.copy()
    offsets = ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1))
    for _ in range(iterations):
        acc = np.zeros_like(work)
        count = np.zeros((h, w), dtype=np.float64)
        for dy, dx in offsets:
            pad = np.pad(current, ((1, 1), (1, 1)), mode="constant")
            shifted = pad[1 + dy : 1 + dy + h, 1 + dx : 1 + dx + w]
            count += shifted.astype(np.float64)
            for c in range(work.shape[2]):
                p = np.pad(work[..., c], ((1, 1), (1, 1)), mode="constant")
                acc[..., c] += p[1 + dy : 1 + dy + h, 1 + dx : 1 + dx + w] * shifted
        grow = (~current) & (count > 0)
        for c in range(work.shape[2]):
            work[..., c][grow] = acc[..., c][grow] / count[grow]
        current |= grow
    channels[...] = np.clip(work, 0, 255).astype(channels.dtype)


def _alpha_weighted_mips(
    albedo: np.ndarray, surface: np.ndarray
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Generate albedo and card-space surface mip chains weighted by albedo alpha.

    Albedo is filtered with premultiplied alpha. Surface mips use the source albedo alpha as a weight,
    renormalize the averaged card-space normal and average depth/AO linearly.

    Args:
        albedo: Base `(H, W, 4)` uint8 RGBA image.
        surface: Base `(H, W, 4)` uint8 RGBA image (normal XY, depth, AO).

    Returns:
        Two lists of mip levels, base level first.
    """
    albedo_levels = [albedo.astype(np.uint8)]
    surface_levels = [surface.astype(np.uint8)]
    a = albedo.astype(np.float64)
    s = surface.astype(np.float64)
    while a.shape[0] > 1 and a.shape[1] > 1:
        h, w = a.shape[0] // 2 * 2, a.shape[1] // 2 * 2
        a = a[:h, :w]
        s = s[:h, :w]
        alpha = a[..., 3] / 255.0
        premul = a[..., :3] * alpha[..., None]
        pooled = (
            premul[0::2, 0::2] + premul[1::2, 0::2] + premul[0::2, 1::2] + premul[1::2, 1::2]
        ) * 0.25
        pooled_a = (
            alpha[0::2, 0::2] + alpha[1::2, 0::2] + alpha[0::2, 1::2] + alpha[1::2, 1::2]
        ) * 0.25
        safe = np.where(pooled_a > 1e-5, pooled_a, 1.0)
        a_next = np.concatenate(
            [np.clip(pooled / safe[..., None], 0.0, 1.0) * 255.0, pooled_a[..., None] * 255.0],
            axis=2,
        )

        nx = s[..., 0] / 127.5 - 1.0
        ny = s[..., 1] / 127.5 - 1.0
        nz = np.sqrt(np.maximum(0.0, 1.0 - nx * nx - ny * ny))
        wgt = alpha
        norm_w = (
            wgt[0::2, 0::2] + wgt[1::2, 0::2] + wgt[0::2, 1::2] + wgt[1::2, 1::2]
        ) * 0.25
        safe_w = np.where(norm_w > 1e-5, norm_w, 1.0)

        def avg(x: np.ndarray) -> np.ndarray:
            """Alpha-weighted 2x2 average of one surface channel."""
            v = (
                (x * wgt)[0::2, 0::2]
                + (x * wgt)[1::2, 0::2]
                + (x * wgt)[0::2, 1::2]
                + (x * wgt)[1::2, 1::2]
            )
            return v * 0.25 / safe_w

        ax, ay, az = avg(nx), avg(ny), avg(nz)
        alen = np.sqrt(ax * ax + ay * ay + az * az)
        alen = np.where(alen > 1e-6, alen, 1.0)
        ax, ay, az = ax / alen, ay / alen, az / alen
        s_next = np.stack(
            [np.clip(ax * 0.5 + 0.5, 0.0, 1.0) * 255.0, np.clip(ay * 0.5 + 0.5, 0.0, 1.0) * 255.0, avg(s[..., 2]), avg(s[..., 3])],
            axis=2,
        )
        a = a_next
        s = s_next
        albedo_levels.append(np.clip(a, 0, 255).astype(np.uint8))
        surface_levels.append(np.clip(s, 0, 255).astype(np.uint8))
    return albedo_levels, surface_levels


def _decode_surface_normal(encoded: np.ndarray) -> np.ndarray:
    """Decode the RG card-space normal into a unit 3D vector.

    Args:
        encoded: `(..., 2)` uint8 RG channels.

    Returns:
        `(..., 3)` float unit normals with `z >= 0`.
    """
    x = encoded[..., 0].astype(np.float64) / 127.5 - 1.0
    y = encoded[..., 1].astype(np.float64) / 127.5 - 1.0
    z = np.sqrt(np.maximum(0.0, 1.0 - x * x - y * y))
    return np.stack([x, y, z], axis=-1)


def _write_ktx2(
    levels: list[np.ndarray],
    path: Path,
    vk_format: object,
    *,
    uastc: bool = True,
) -> dict[str, int]:
    """Create and compress one KTX2 UASTC texture array.

    Args:
        levels: Mip levels, base first; each `(H, W, 4)` uint8.
        path: Destination `.ktx2` path.
        vk_format: `pyktx.VkFormat` value.
        uastc: True to compress with UASTC.

    Returns:
        Summary with level, layer and byte counts.

    Raises:
        RuntimeError: If pyktx reports a failure.
    """
    import pyktx
    from pyktx import KtxBasisParams, KtxTexture2, KtxTextureCreateInfo, KtxTextureCreateStorage

    base = levels[0]
    if base.ndim != 4:
        raise ValueError("expected a per-level (layers, height, width, 4) array")
    layers = int(base.shape[0])
    height, width = int(base.shape[1]), int(base.shape[2])
    info = KtxTextureCreateInfo(
        gl_internal_format=None,
        base_width=width,
        base_height=height,
        base_depth=1,
        vk_format=vk_format,
        num_dimensions=2,
        num_levels=len(levels),
        num_layers=layers,
        num_faces=1,
        is_array=True,
        generate_mipmaps=False,
    )
    texture = KtxTexture2.create(info, KtxTextureCreateStorage.ALLOC)
    for level_index, level in enumerate(levels):
        for layer in range(layers):
            try:
                texture.set_image_from_memory(level_index, layer, 0, level[layer].tobytes())
            except Exception as exc:  # noqa: BLE001 - spike diagnostics
                print(
                    f"KTX2 set_image failed: level={level_index} layer={layer} "
                    f"shape={level[layer].shape} dtype={level[layer].dtype} "
                    f"levels={len(levels)} layers={layers} vk={vk_format}",
                    flush=True,
                )
                raise exc
    texture.compress_basis(KtxBasisParams(uastc=uastc, thread_count=8, quality_level=2))
    path.parent.mkdir(parents=True, exist_ok=True)
    texture.write_to_named_file(str(path))
    return {
        "width": width,
        "height": height,
        "layers": layers,
        "levels": len(levels),
        "bytes": path.stat().st_size,
    }


def _pick_species(
    storage: CascStorage,
    listfile: object,
    m2_by_uid: dict[int, MddfEntry],
    stats: BuildingsStats,
) -> tuple[MddfEntry, object, Image.Image]:
    """Find one single-texture alpha foliage M2 with sane geometry.

    Args:
        storage: Open CASC storage.
        listfile: Loaded map listfile.
        m2_by_uid: Deduplicated `MDDF` placements.
        stats: Buildings counters.

    Returns:
        The chosen placement, its cached M2 asset and its decoded BLP image.

    Raises:
        RuntimeError: If no candidate survives the filters.
    """
    from wowmap_import.buildings import _CachedM2Asset  # local import for typing

    m2_cache: dict[int, _CachedM2Asset | None] = {}
    material_cache: dict[int, tuple[tuple[int, int, int], int]] = {}
    checked = 0
    for entry in m2_by_uid.values():
        if entry.file_data_id is None:
            continue
        checked += 1
        if checked > 4000:
            break
        asset = _load_m2_asset(storage, listfile, entry, m2_cache, stats)
        if asset is None or asset.raw_extent < 4.0 or not asset.alpha_texture_fdids:
            continue
        if asset.raw_triangles < 40 or asset.raw_triangles > 12000:
            continue
        _ensure_m2_textures_resolved(
            storage,
            asset,
            material_cache,
            None,
            set(),
            stats,
            exported_alpha_textures=set(),
        )
        if asset.tri_texture_fdids is None:
            continue
        unique = [int(x) for x in np.unique(asset.tri_texture_fdids) if int(x) > 0]
        if len(unique) != 1:
            continue
        fdid = unique[0]
        if fdid not in asset.alpha_texture_fdids:
            continue
        try:
            image = decode_blp(storage.read_fdid(fdid)).convert("RGBA")
        except Exception:  # noqa: BLE001 - spike: skip unreadable textures
            continue
        if image.width < 64 or image.height < 64:
            continue
        print(
            f"species: fdid={fdid} placement={entry.unique_id} triangles={asset.raw_triangles} "
            f"extent={asset.raw_extent:.1f}yd texture={image.width}x{image.height}",
            flush=True,
        )
        return entry, asset, image
    raise RuntimeError("no single-texture alpha foliage species found")


def _build_mesh(
    asset: object, image_size: tuple[int, int]
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, dict[str, float]]:
    """Flatten one M2 asset into a Y-up? No: Z-up mesh array for the comparison page.

    Args:
        asset: `_CachedM2Asset` with local triangles, UVs, colors and texture ids.
        image_size: Texture size as `(width, height)`.

    Returns:
        `(positions, uvs, normals, colors, indices, bounds)`.
    """
    tri_pos = np.asarray(asset.tri_positions, dtype=np.float32)  # (K, 3, 3)
    tri_uv = np.asarray(asset.tri_uvs, dtype=np.float32)  # (K, 3, 2)
    tri_col = np.asarray(asset.tri_colors, dtype=np.float32)  # (K, 3)
    tri_fdid = np.asarray(asset.tri_texture_fdids, dtype=np.uint32)
    keep = tri_fdid > 0
    tri_pos, tri_uv, tri_col = tri_pos[keep], tri_uv[keep], tri_col[keep]
    k = tri_pos.shape[0]
    if k == 0:
        raise RuntimeError("species has no textured triangles")

    flat_pos = tri_pos.reshape(-1, 3)
    min_xyz = flat_pos.min(axis=0)
    max_xyz = flat_pos.max(axis=0)
    center_xy = (min_xyz[:2] + max_xyz[:2]) * 0.5
    pos = flat_pos.copy()
    pos[:, 0] -= center_xy[0]
    pos[:, 1] -= center_xy[1]
    pos[:, 2] -= min_xyz[2]

    face = tri_pos.reshape(-1, 3, 3)
    n = np.cross(face[:, 1] - face[:, 0], face[:, 2] - face[:, 0])
    n = n / np.linalg.norm(n, axis=1, keepdims=True)
    centroid = (face[:, 0] + face[:, 1] + face[:, 2]) / 3.0
    center3 = np.array([center_xy[0], center_xy[1], (min_xyz[2] + max_xyz[2]) * 0.5])
    outward = centroid - center3
    flip = np.sum(n * outward, axis=1) < 0.0
    n[flip] *= -1.0
    normals = np.repeat(n, 3, axis=0).astype(np.float32)
    # Textures already carry the material colour; keep the vertex tint neutral so the atlas is not darkened.
    colors = np.ones((k * 3, 3), dtype=np.float32)
    uvs = np.clip(tri_uv.reshape(-1, 2), 0.0, 1.0).astype(np.float32)
    indices = np.arange(k * 3, dtype=np.uint32)

    height = float(max_xyz[2] - min_xyz[2])
    radius = float(np.max(np.linalg.norm(pos[:, :2], axis=1)))
    bounds = {
        "height": height,
        "radius": radius,
        "centerZ": height * 0.5,
        "halfExtent": float(max(height, radius * 2.0) * 0.55 * 1.06),
        "textureWidth": float(image_size[0]),
        "textureHeight": float(image_size[1]),
    }
    return pos.astype(np.float32), uvs, normals, colors, indices, bounds


def _bake_views(
    positions: np.ndarray,
    uvs: np.ndarray,
    normals: np.ndarray,
    colors: np.ndarray,
    texture: Image.Image,
    bounds: dict[str, float],
    *,
    size: int,
    views: int,
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Bake the upper-hemisphere octahedral views with two RGBA8 MRT attachments.

    Args:
        positions: Mesh positions `(N, 3)`, Z-up, feet at z=0.
        uvs: Mesh UVs `(N, 2)`, top-left origin.
        normals: Mesh normals `(N, 3)`.
        colors: Vertex colors `(N, 3)` in 0..1.
        texture: Decoded BLP texture.
        bounds: Bounds dictionary from `_build_mesh`.
        size: Tile size in pixels.
        views: Views per side (8 or 12).

    Returns:
        Two lists over mip levels; each item is `(layers, size, size, 4)`.
    """
    import moderngl

    ctx = moderngl.create_context(standalone=True)
    print(f"GL: {ctx.info['GL_RENDERER']} · {ctx.info['GL_VERSION']}", flush=True)

    image = texture
    tex = ctx.texture((image.width, image.height), 4, image.tobytes())
    tex.filter = (moderngl.LINEAR, moderngl.LINEAR)
    tex.repeat_x = False
    tex.repeat_y = False
    tex.use(0)

    vertex = """
    #version 330
    in vec3 in_pos;
    in vec2 in_uv;
    in vec3 in_normal;
    in vec3 in_color;
    uniform mat4 u_mvp;
    uniform vec3 u_right;
    uniform vec3 u_up;
    uniform vec3 u_forward;
    uniform vec3 u_center;
    uniform float u_half;
    out vec2 v_uv;
    out vec3 v_color;
    out vec3 v_card_normal;
    out float v_depth;
    void main() {
        v_uv = in_uv;
        v_color = in_color;
        vec3 n = normalize(in_normal);
        vec3 cn = vec3(dot(n, u_right), dot(n, u_up), dot(n, u_forward));
        if (cn.z < 0.0) cn = -cn;
        v_card_normal = cn;
        v_depth = clamp(0.5 + 0.5 * dot(in_pos - u_center, u_forward) / u_half, 0.0, 1.0);
        gl_Position = u_mvp * vec4(in_pos, 1.0);
    }
    """
    fragment = """
    #version 330
    in vec2 v_uv;
    in vec3 v_color;
    in vec3 v_card_normal;
    in float v_depth;
    uniform sampler2D u_tex;
    uniform float u_alpha;
    layout(location = 0) out vec4 g_albedo;
    layout(location = 1) out vec4 g_surface;
    void main() {
        vec4 texel = texture(u_tex, v_uv);
        if (texel.a < u_alpha) discard;
        g_albedo = vec4(texel.rgb * v_color, texel.a);
        g_surface = vec4(v_card_normal.xy * 0.5 + 0.5, v_depth, 1.0);
    }
    """
    prog = ctx.program(vertex_shader=vertex, fragment_shader=fragment)

    interleaved = np.empty(
        positions.shape[0],
        dtype=[
            ("pos", "<f4", 3),
            ("uv", "<f4", 2),
            ("nrm", "<f4", 3),
            ("col", "<f4", 3),
        ],
    )
    interleaved["pos"] = positions
    interleaved["uv"] = uvs
    interleaved["nrm"] = normals
    interleaved["col"] = colors
    vbo = ctx.buffer(interleaved.tobytes())
    ibo = ctx.buffer(np.arange(positions.shape[0], dtype=np.uint32).tobytes())
    vao = ctx.vertex_array(
        prog,
        [(vbo, "3f 2f 3f 3f", "in_pos", "in_uv", "in_normal", "in_color")],
        ibo,
    )

    color0 = ctx.texture((size, size), 4)
    color1 = ctx.texture((size, size), 4)
    fbo = ctx.framebuffer(
        color_attachments=[color0, color1],
        depth_attachment=ctx.depth_renderbuffer((size, size)),
    )
    fbo.use()
    ctx.viewport = (0, 0, size, size)
    ctx.enable(moderngl.DEPTH_TEST)
    ctx.disable(moderngl.CULL_FACE)

    layers = views * views
    albedo_layers = []
    surface_layers = []
    center = np.array([0.0, 0.0, bounds["centerZ"]], dtype=np.float64)
    half = float(bounds["halfExtent"])
    proj = _ortho(half, 0.1, max(10.0, half * 12.0))

    for iy in range(views):
        for ix in range(views):
            uv = np.array([ix / (views - 1), iy / (views - 1)], dtype=np.float64)
            forward = _hemi_decode(uv)
            right, up = _card_basis(forward)
            eye = center + forward * (half * 4.0)
            view_m = _look_at(eye, center, up)
            mvp = proj @ view_m
            prog["u_mvp"].write(np.asarray(mvp.T, dtype="f4").tobytes())
            prog["u_right"].value = tuple(float(x) for x in right)
            prog["u_up"].value = tuple(float(x) for x in up)
            prog["u_forward"].value = tuple(float(x) for x in forward)
            prog["u_center"].value = tuple(float(x) for x in center)
            prog["u_half"].value = half
            prog["u_alpha"].value = ALPHA_CLAMP
            prog["u_tex"].value = 0
            ctx.clear(0.0, 0.0, 0.0, 0.0, depth=1.0)
            vao.render(moderngl.TRIANGLES)
            a = np.frombuffer(fbo.read(components=4, attachment=0), dtype=np.uint8).reshape(size, size, 4)
            s = np.frombuffer(fbo.read(components=4, attachment=1), dtype=np.uint8).reshape(size, size, 4)
            # GL readback is bottom-up; store top-left image rows for both the mesh and the atlas.
            albedo_layers.append(np.flipud(a).copy())
            surface_layers.append(np.flipud(s).copy())

    albedo = np.stack(albedo_layers, axis=0)
    surface = np.stack(surface_layers, axis=0)
    for layer in range(layers):
        mask = albedo[layer, ..., 3] > 0
        if mask.any():
            _dilate(albedo[layer, ..., :3], mask, 4)
            _dilate(surface[layer], mask, 4)
    albedo_levels = [albedo]
    surface_levels = [surface]
    for layer in range(layers):
        a_levels, s_levels = _alpha_weighted_mips(albedo[layer], surface[layer])
        if layer == 0:
            albedo_levels = [[] for _ in range(len(a_levels))]
            surface_levels = [[] for _ in range(len(s_levels))]
        for lvl, (a_lvl, s_lvl) in enumerate(zip(a_levels, s_levels, strict=True)):
            albedo_levels[lvl].append(a_lvl)
            surface_levels[lvl].append(s_lvl)
    albedo_levels = [np.stack(level, axis=0) for level in albedo_levels]
    surface_levels = [np.stack(level, axis=0) for level in surface_levels]

    tex.release()
    color0.release()
    color1.release()
    fbo.release()
    vao.release()
    vbo.release()
    ibo.release()
    prog.release()
    ctx.release()
    return albedo_levels, surface_levels


def _combine_textures(
    asset: object, textures: dict[int, Image.Image]
) -> Image.Image:
    """Pack up to four M2 textures into one 2x2 atlas and remap the triangle UVs.

    Args:
        asset: `_CachedM2Asset` whose `tri_uvs` and `tri_texture_fdids` are updated in place.
        textures: Effective texture FileDataID to decoded RGBA image.

    Returns:
        Combined RGBA atlas image with top-left origin.
    """
    fdids = [int(x) for x in np.unique(asset.tri_texture_fdids) if int(x) in textures]
    if not fdids:
        raise RuntimeError("species has no available textures")
    if len(fdids) > 4:
        raise RuntimeError(f"species has {len(fdids)} available textures; the spike supports up to 4")
    size = max(max(img.width, img.height) for img in textures.values())
    atlas = Image.new("RGBA", (size * 2, size * 2), (0, 0, 0, 0))
    cells: dict[int, tuple[int, int]] = {}
    for index, fdid in enumerate(fdids):
        col, row = index % 2, index // 2
        cells[fdid] = (col, row)
        img = textures[fdid]
        if img.size != (size, size):
            img = img.resize((size, size), Image.Resampling.LANCZOS)
        atlas.paste(img, (col * size, row * size))
    uvs = np.asarray(asset.tri_uvs, dtype=np.float32).copy()
    tri_fdids = np.asarray(asset.tri_texture_fdids, dtype=np.uint32)
    new_fdids = np.zeros_like(tri_fdids)
    for index, fdid in enumerate(tri_fdids):
        fdid_int = int(fdid)
        if fdid_int not in cells:
            continue
        col, row = cells[fdid_int]
        uvs[index, :, 0] = (col + np.clip(uvs[index, :, 0], 0.0, 1.0)) * 0.5
        uvs[index, :, 1] = (row + np.clip(uvs[index, :, 1], 0.0, 1.0)) * 0.5
        new_fdids[index] = 1
    asset.tri_uvs = uvs
    asset.tri_texture_fdids = new_fdids
    return atlas


def _load_specific_species(
    storage: CascStorage,
    listfile: object,
    fdid: int,
    stats: BuildingsStats,
) -> tuple[MddfEntry, object, Image.Image]:
    """Load one explicit M2 FileDataID as a species candidate.

    Args:
        storage: Open CASC storage.
        listfile: Loaded map listfile.
        fdid: M2 FileDataID to load.
        stats: Buildings counters.

    Returns:
        The synthetic placement, its cached asset and decoded texture.

    Raises:
        RuntimeError: If the model is unreadable or has no single alpha texture.
    """
    from wowmap_import.buildings import _CachedM2Asset  # local import for typing

    m2_fdid = int(fdid)
    paths = listfile.paths_of([m2_fdid])
    path = paths.get(m2_fdid, "")
    entry = MddfEntry(
        file_data_id=m2_fdid,
        name_path=path or None,
        unique_id=0,
        position=(0.0, 0.0, 0.0),
        rotation_deg=(0.0, 0.0, 0.0),
        scale=1.0,
        flags=0,
    )
    cache: dict[int, _CachedM2Asset | None] = {}
    asset = _load_m2_asset(storage, listfile, entry, cache, stats)
    if asset is None or asset.raw_extent <= 0.0:
        raise RuntimeError(f"M2 {fdid} ({path}) is unreadable or empty")
    material_cache: dict[int, tuple[tuple[int, int, int], int]] = {}
    _ensure_m2_textures_resolved(
        storage, asset, material_cache, None, set(), stats, exported_alpha_textures=set()
    )
    assert asset.tri_texture_fdids is not None
    unique = [int(x) for x in np.unique(asset.tri_texture_fdids) if int(x) > 0]
    textures: dict[int, Image.Image] = {}
    missing: list[int] = []
    for fdid in unique:
        try:
            textures[fdid] = decode_blp(storage.read_fdid(fdid)).convert("RGBA")
        except Exception:  # noqa: BLE001 - spike: report and skip missing textures
            missing.append(fdid)
    if not textures:
        raise RuntimeError(f"M2 {fdid} ({path}) has no locally available textures")
    if missing:
        print(f"warning: missing textures {missing} on {path}; their triangles are skipped", flush=True)
    atlas = _combine_textures(asset, textures)
    print(
        f"species: fdid={m2_fdid} path={path} triangles={asset.raw_triangles} "
        f"extent={asset.raw_extent:.1f}yd textures={list(textures)} atlas={atlas.width}x{atlas.height}",
        flush=True,
    )
    return entry, asset, atlas


def main() -> int:
    """Run the one-species spike and write mesh, texture, metadata and KTX2 files.

    Returns:
        Process exit code.
    """
    parser = argparse.ArgumentParser()
    parser.add_argument("--map-id", type=int, default=0)
    parser.add_argument("--size", type=int, default=128)
    parser.add_argument("--views", type=int, default=8)
    parser.add_argument("--out", type=Path, default=REPO_ROOT / "web" / "public" / "spike")
    parser.add_argument("--wow-root", type=Path, default=Path(r"G:\BattleNet\World of Warcraft"))
    parser.add_argument("--cache", type=Path, default=Path(r"C:\Users\TitoS\AppData\Local\Temp\opencode\wowmap-cache"))
    parser.add_argument("--compress-cache", action="store_true")
    parser.add_argument("--reuse-mesh", action="store_true")
    parser.add_argument("--fdid", type=int, default=0)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    args.cache.mkdir(parents=True, exist_ok=True)

    if args.reuse_mesh:
        mesh_path = args.out / "mesh.json"
        texture_path = args.out / "texture.png"
        meta_path = args.out / "meta.json"
        if not (mesh_path.is_file() and texture_path.is_file() and meta_path.is_file()):
            raise SystemExit("--reuse-mesh needs mesh.json, texture.png and meta.json")
        data = json.loads(mesh_path.read_text(encoding="utf-8"))
        positions = np.array(data["positions"], dtype=np.float32).reshape(-1, 3)
        uvs = np.array(data["uvs"], dtype=np.float32).reshape(-1, 2)
        normals = np.array(data["normals"], dtype=np.float32).reshape(-1, 3)
        colors = np.array(data["colors"], dtype=np.float32).reshape(-1, 3)
        texture = Image.open(texture_path).convert("RGBA")
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        bounds = meta["bounds"]
        albedo_levels, surface_levels = _bake_views(
            positions,
            uvs,
            normals,
            colors,
            texture,
            bounds,
            size=args.size,
            views=args.views,
        )
        np.savez_compressed(
            args.out / "atlas_cache.npz",
            **{f"a{i}": level for i, level in enumerate(albedo_levels)},
            **{f"s{i}": level for i, level in enumerate(surface_levels)},
        )
        import pyktx

        meta["albedoInfo"] = _write_ktx2(
            albedo_levels, args.out / "albedo.ktx2", pyktx.VkFormat.VK_FORMAT_R8G8B8A8_SRGB
        )
        meta["surfaceInfo"] = _write_ktx2(
            surface_levels, args.out / "surface.ktx2", pyktx.VkFormat.VK_FORMAT_R8G8B8A8_UNORM
        )
        meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        print(json.dumps({"albedo": meta["albedoInfo"], "surface": meta["surfaceInfo"]}, indent=2), flush=True)
        return 0

    cache_path = args.out / "atlas_cache.npz"
    if args.compress_cache:
        if not cache_path.is_file():
            raise SystemExit(f"missing cache {cache_path}")
        data = np.load(cache_path)
        albedo_levels = [data[f"a{i}"] for i in range(len([k for k in data.files if k.startswith("a")]))]
        surface_levels = [data[f"s{i}"] for i in range(len([k for k in data.files if k.startswith("s")]))]
        print("cache levels", [x.shape for x in albedo_levels], [x.shape for x in surface_levels], flush=True)
        import pyktx

        albedo_info = _write_ktx2(
            albedo_levels, args.out / "albedo.ktx2", pyktx.VkFormat.VK_FORMAT_R8G8B8A8_SRGB
        )
        surface_info = _write_ktx2(
            surface_levels, args.out / "surface.ktx2", pyktx.VkFormat.VK_FORMAT_R8G8B8A8_UNORM
        )
        print(json.dumps({"albedo": albedo_info, "surface": surface_info}, indent=2), flush=True)
        return 0

    settings = Settings(
        wow_root=args.wow_root,
        wow_product="wowf",
        tiles_dir=args.out,
        cache_dir=args.cache,
        database_url=None,
    )
    validate_layout(LAYOUT)
    placement = placement_of(args.map_id)
    map_name = "azeroth" if args.map_id == 0 else "kalimdor" if args.map_id == 1 else "2991"
    stats = BuildingsStats()

    started = time.time()
    with CascStorage(settings.wow_root, settings.wow_product) as storage:
        listfile = _load_buildings_listfile(ensure_listfile(settings), map_name)
        print(f"CASC ready: {storage.build}", flush=True)
        if args.fdid:
            entry, asset, texture = _load_specific_species(storage, listfile, args.fdid, stats)
        else:
            _, m2_by_uid = _scan_map_objects(storage, listfile, args.map_id, map_name, placement, stats)
            print(f"scanned placements: {len(m2_by_uid)} in {time.time() - started:.1f}s", flush=True)
            entry, asset, texture = _pick_species(storage, listfile, m2_by_uid, stats)
        positions, uvs, normals, colors, _, bounds = _build_mesh(asset, texture.size)
        albedo_levels, surface_levels = _bake_views(
            positions,
            uvs,
            normals,
            colors,
            texture,
            bounds,
            size=args.size,
            views=args.views,
        )
    cache_path = args.out / "atlas_cache.npz"
    np.savez_compressed(
        cache_path,
        **{f"a{i}": level for i, level in enumerate(albedo_levels)},
        **{f"s{i}": level for i, level in enumerate(surface_levels)},
    )
    albedo_levels[0].tofile(args.out / "albedo.bin")
    surface_levels[0].tofile(args.out / "surface.bin")
    print(
        "atlas levels:",
        [x.shape for x in albedo_levels],
        [x.shape for x in surface_levels],
        flush=True,
    )

    texture_out = args.out / "texture.png"
    texture.save(texture_out, format="PNG")
    # Keep the mesh payload small enough for a dev page while preserving the exact positions/UVs.
    mesh = {
        "positions": positions.reshape(-1).tolist(),
        "uvs": uvs.reshape(-1).tolist(),
        "normals": normals.reshape(-1).tolist(),
        "colors": colors.reshape(-1).tolist(),
        "indices": list(range(positions.shape[0])),
        "triangleCount": positions.shape[0] // 3,
    }
    (args.out / "mesh.json").write_text(json.dumps(mesh), encoding="utf-8")
    species_hash = hashlib.blake2b(
        f"{entry.file_data_id}:{args.size}:{args.views}:card-v1".encode(), digest_size=8
    ).hexdigest()
    meta = {
        "schema": 1,
        "speciesHash": species_hash,
        "m2Fdid": entry.file_data_id,
        "uniqueId": entry.unique_id,
        "triangles": int(positions.shape[0] // 3),
        "views": args.views,
        "size": args.size,
        "layers": args.views * args.views,
        "alphaClamp": ALPHA_CLAMP,
        "normalSpace": "card",
        "depthRange": "0=back,1=front",
        "bounds": bounds,
        "texture": "texture.png",
        "albedo": "albedo.ktx2",
        "surface": "surface.ktx2",
        "albedoBin": "albedo.bin",
        "surfaceBin": "surface.bin",
        "page": 0,
        "layerBase": 0,
    }
    (args.out / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")

    import pyktx

    albedo_info = _write_ktx2(
        albedo_levels,
        args.out / "albedo.ktx2",
        pyktx.VkFormat.VK_FORMAT_R8G8B8A8_SRGB,
    )
    surface_info = _write_ktx2(
        surface_levels,
        args.out / "surface.ktx2",
        pyktx.VkFormat.VK_FORMAT_R8G8B8A8_UNORM,
    )
    meta["albedoInfo"] = albedo_info
    meta["surfaceInfo"] = surface_info
    meta["elapsedSeconds"] = round(time.time() - started, 1)
    (args.out / "meta.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(json.dumps({"albedo": albedo_info, "surface": surface_info}, indent=2), flush=True)
    print(f"done: {args.out}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
