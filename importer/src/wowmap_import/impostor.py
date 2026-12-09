"""Headless upper-hemisphere octahedral impostor baker.

The baker consumes the species list produced by `foliage_import`, loads the highest-detail M2 skin and its textures,
renders 8x8 MRT views with moderngl, generates alpha-weighted mips, packs species into shared KTX2 array pages and
writes the two UASTC atlases referenced by `foliage/index.json`.

`moderngl` and `pyktx` are optional baker dependencies; the normal importer never imports this module unless
`foliage --atlas` is requested.
"""

from __future__ import annotations

import logging
import math
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

import numpy as np
from PIL import Image

from wowread.blp import decode_blp
from wowread.m2 import parse_m2, parse_skin
from wowread.storage import CascStorage

from . import telemetry
from .buildings import FALLBACK_MATERIAL_RGB, BuildingsStats, _resolve_texture_fdids
from .foliage_import import FoliageSpecies
from .foliage_repack import DEFAULT_ZSTD_LEVEL, supercompress_ktx2_file

ALPHA_CLAMP = 0.5
"""Alpha cutoff used by the bake and the viewer."""

KTX2_ZSTD_LEVEL = DEFAULT_ZSTD_LEVEL
"""Zstandard level applied to every baked KTX2 page (lossless; see `foliage_repack`)."""


@dataclass(frozen=True, slots=True)
class SpeciesMesh:
    """One species converted to a centered, textured comparison/bake mesh.

    Attributes:
        positions: `(N, 3)` centered positions in yards, feet at z=0.
        uvs: `(N, 2)` unclipped M2 texture coordinates.
        normals: `(N, 3)` face normals (repeated per corner).
        colors: `(N, 3)` neutral vertex tint.
        ao: `(N,)` per-corner ambient visibility in `[0, 1]`.
        atlas: Combined RGBA texture atlas.
        bounds: `height`, `radius`, `centerZ` and `halfExtent` in yards.
        triangles: Number of kept triangles.
        atlas_grid: Number of sub-textures per atlas side (`1..4`).
        uv_cells: Optional `(N,)` `uint8` sub-texture cell index (`row * atlas_grid + col`) per corner.
    """

    positions: np.ndarray
    uvs: np.ndarray
    normals: np.ndarray
    colors: np.ndarray
    ao: np.ndarray
    atlas: Image.Image
    bounds: dict[str, float]
    triangles: int
    atlas_grid: int = 1
    uv_cells: np.ndarray | None = None


@dataclass(frozen=True, slots=True)
class PageInfo:
    """Metadata of one written KTX2 page.

    Attributes:
        index: Page index.
        layers: Actual number of layers written.
        albedo: Albedo file name relative to `foliage/pages`.
        surface: Surface file name relative to `foliage/pages`.
        albedo_bytes: Written albedo file size.
        surface_bytes: Written surface file size.
    """

    index: int
    layers: int
    albedo: str
    surface: str
    albedo_bytes: int
    surface_bytes: int
    albedo_bin: str
    surface_bin: str

    def to_json(self) -> dict[str, int | str]:
        """Render this page for `foliage/index.json`.

        Returns:
            JSON-serializable page metadata.
        """
        return {
            "index": self.index,
            "layers": self.layers,
            "albedo": f"pages/{self.albedo}",
            "surface": f"pages/{self.surface}",
            "albedoBytes": self.albedo_bytes,
            "surfaceBytes": self.surface_bytes,
            **({"albedoBin": f"pages/{self.albedo_bin}"} if self.albedo_bin else {}),
            **({"surfaceBin": f"pages/{self.surface_bin}"} if self.surface_bin else {}),
        }


def _unit(vector: np.ndarray) -> np.ndarray:
    """Normalize a 3D vector.

    Args:
        vector: Vector to normalize.

    Returns:
        Unit vector, or the input when its length is zero.
    """
    length = float(np.linalg.norm(vector))
    return vector if length < 1e-9 else vector / length


def _look_at(eye: np.ndarray, target: np.ndarray, up: np.ndarray) -> np.ndarray:
    """Build a row-major look-at matrix.

    Args:
        eye: Camera position.
        target: Look-at point.
        up: Up vector.

    Returns:
        A 4x4 view matrix.
    """
    forward = _unit(target - eye)
    right = _unit(np.cross(forward, up))
    if float(np.linalg.norm(right)) < 1e-9:
        right = np.array([1.0, 0.0, 0.0])
    true_up = np.cross(right, forward)
    matrix = np.eye(4, dtype=np.float64)
    matrix[0, :3] = right
    matrix[1, :3] = true_up
    matrix[2, :3] = -forward
    matrix[0, 3] = -float(np.dot(right, eye))
    matrix[1, 3] = -float(np.dot(true_up, eye))
    matrix[2, 3] = float(np.dot(forward, eye))
    return matrix


def _ortho(half: float, near: float, far: float) -> np.ndarray:
    """Build an OpenGL orthographic projection matrix.

    Args:
        half: Half width/height of the box.
        near: Near plane.
        far: Far plane.

    Returns:
        A 4x4 projection matrix.
    """
    matrix = np.zeros((4, 4), dtype=np.float64)
    matrix[0, 0] = 1.0 / half
    matrix[1, 1] = 1.0 / half
    matrix[2, 2] = -2.0 / (far - near)
    matrix[2, 3] = -(far + near) / (far - near)
    matrix[3, 3] = 1.0
    return matrix


def hemi_decode(uv: np.ndarray) -> np.ndarray:
    """Decode an upper-hemisphere octahedral UV in `[0,1]^2` to a unit direction.

    The hemisphere axis is world **+Z** (up), so the centre of the atlas is the top view and the border is the
    horizon. Horizontal axes are `x` (east) and `y` (south), matching the M2 and map frames.

    Args:
        uv: Octahedral coordinates.

    Returns:
        Unit direction from the tree toward the camera.
    """
    u, v = float(uv[0]), float(uv[1])
    x = u - v
    y = -1.0 + u + v
    z = 1.0 - abs(x) - abs(y)
    return _unit(np.array([x, y, max(z, 0.0)], dtype=np.float64))


def card_basis(forward: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Build the card basis for a tree-to-camera direction.

    Args:
        forward: Unit direction from the tree toward the camera.

    Returns:
        `(right, up)` world vectors.
    """
    right = np.cross(np.array([0.0, 0.0, 1.0]), forward)
    if float(np.linalg.norm(right)) < 1e-6:
        right = np.array([1.0, 0.0, 0.0])
    right = _unit(right)
    up = _unit(np.cross(forward, right))
    return right, up


def _dilate(channels: np.ndarray, mask: np.ndarray, iterations: int = 4) -> None:
    """Fill transparent pixels from opaque neighbours in place.

    Args:
        channels: `(H, W, C)` array to fill.
        mask: `(H, W)` opaque mask.
        iterations: Number of rings.
    """
    height, width = mask.shape
    work = channels.astype(np.float64)
    current = mask.copy()
    offsets = ((-1, -1), (-1, 0), (-1, 1), (0, -1), (0, 1), (1, -1), (1, 0), (1, 1))
    for _ in range(iterations):
        accumulated = np.zeros_like(work)
        counts = np.zeros((height, width), dtype=np.float64)
        for dy, dx in offsets:
            padded = np.pad(current, ((1, 1), (1, 1)), mode="constant")
            shifted = padded[1 + dy : 1 + dy + height, 1 + dx : 1 + dx + width]
            counts += shifted
            for channel in range(work.shape[2]):
                values = np.pad(work[..., channel], ((1, 1), (1, 1)), mode="constant")
                accumulated[..., channel] += (
                    values[1 + dy : 1 + dy + height, 1 + dx : 1 + dx + width] * shifted
                )
        grow = (~current) & (counts > 0)
        for channel in range(work.shape[2]):
            work[..., channel][grow] = accumulated[..., channel][grow] / counts[grow]
        current |= grow
    channels[...] = np.clip(work, 0, 255).astype(channels.dtype)


def alpha_weighted_mips(
    albedo: np.ndarray, surface: np.ndarray
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Generate alpha-weighted albedo mips and alpha-weighted surface mips.

    Args:
        albedo: Base `(H, W, 4)` RGBA image.
        surface: Base `(H, W, 4)` card-space normal/depth/AO image.

    Returns:
        `(albedo_levels, surface_levels)`, base first.
    """
    albedo_levels = [albedo.astype(np.uint8)]
    surface_levels = [surface.astype(np.uint8)]
    current_albedo = albedo.astype(np.float64)
    current_surface = surface.astype(np.float64)
    while current_albedo.shape[0] > 1 and current_albedo.shape[1] > 1:
        height = current_albedo.shape[0] // 2 * 2
        width = current_albedo.shape[1] // 2 * 2
        current_albedo = current_albedo[:height, :width]
        current_surface = current_surface[:height, :width]
        alpha = current_albedo[..., 3] / 255.0
        premultiplied = current_albedo[..., :3] * alpha[..., None]
        pooled = (
            premultiplied[0::2, 0::2]
            + premultiplied[1::2, 0::2]
            + premultiplied[0::2, 1::2]
            + premultiplied[1::2, 1::2]
        ) * 0.25
        pooled_alpha = (
            alpha[0::2, 0::2] + alpha[1::2, 0::2] + alpha[0::2, 1::2] + alpha[1::2, 1::2]
        ) * 0.25
        safe_alpha = np.where(pooled_alpha > 1e-5, pooled_alpha, 1.0)
        next_albedo = np.concatenate(
            [
                np.clip(pooled / safe_alpha[..., None], 0.0, 255.0),
                pooled_alpha[..., None] * 255.0,
            ],
            axis=2,
        )

        nx = current_surface[..., 0] / 127.5 - 1.0
        ny = current_surface[..., 1] / 127.5 - 1.0
        nz = np.sqrt(np.maximum(0.0, 1.0 - nx * nx - ny * ny))
        weight = alpha
        normal_weight = (
            weight[0::2, 0::2] + weight[1::2, 0::2] + weight[0::2, 1::2] + weight[1::2, 1::2]
        ) * 0.25
        safe_weight = np.where(normal_weight > 1e-5, normal_weight, 1.0)

        def average(values: np.ndarray) -> np.ndarray:
            """Alpha-weighted 2x2 average of one surface channel."""
            total = (
                (values * weight)[0::2, 0::2]
                + (values * weight)[1::2, 0::2]
                + (values * weight)[0::2, 1::2]
                + (values * weight)[1::2, 1::2]
            )
            return total * 0.25 / safe_weight

        average_x = average(nx)
        average_y = average(ny)
        average_z = average(nz)
        length = np.sqrt(average_x**2 + average_y**2 + average_z**2)
        length = np.where(length > 1e-6, length, 1.0)
        next_surface = np.stack(
            [
                np.clip(average_x / length * 0.5 + 0.5, 0.0, 1.0) * 255.0,
                np.clip(average_y / length * 0.5 + 0.5, 0.0, 1.0) * 255.0,
                average(current_surface[..., 2]),
                average(current_surface[..., 3]),
            ],
            axis=2,
        )
        current_albedo = next_albedo
        current_surface = next_surface
        albedo_levels.append(np.clip(current_albedo, 0, 255).astype(np.uint8))
        surface_levels.append(np.clip(current_surface, 0, 255).astype(np.uint8))
    return albedo_levels, surface_levels


def _combine_textures(
    tri_uvs: np.ndarray,
    tri_fdids: np.ndarray,
    textures: dict[int, Image.Image],
) -> tuple[Image.Image, np.ndarray, int, np.ndarray]:
    """Pack the species textures into a square atlas and assign per-triangle cell indices.

    The atlas is a `grid x grid` sheet where `grid = ceil(sqrt(n))` (1..4), so a species with up to 16 textures fits.
    Raw M2 UVs are preserved without clamping so `GL_REPEAT` (when `grid == 1`) and shader-side `fract()` wrapping
    inside each sub-texture cell (when `grid >= 2`) tile cleanly across integer UV seams.

    Args:
        tri_uvs: `(K, 3, 2)` triangle UVs.
        tri_fdids: `(K,)` effective texture FileDataIDs.
        textures: Decoded textures.

    Returns:
        `(atlas, raw_uvs, grid, tri_cells)` where `tri_cells` is `(K,)` `uint8` cell index (`row * grid + col`).

    Raises:
        RuntimeError: If no texture is available or more than 16 are needed.
    """
    fdids = [int(value) for value in np.unique(tri_fdids) if int(value) in textures]
    if not fdids:
        raise RuntimeError("species has no available textures")
    grid = math.ceil(math.sqrt(len(fdids)))
    if grid > 4:
        raise RuntimeError(f"species has {len(fdids)} available textures; the baker supports up to 16")
    size = max(max(image.width, image.height) for image in textures.values())
    atlas = Image.new("RGBA", (size * grid, size * grid), (0, 0, 0, 0))
    cells: dict[int, int] = {}
    for index, fdid in enumerate(fdids):
        column, row = index % grid, index // grid
        cells[fdid] = row * grid + column
        image = textures[fdid]
        if image.size != (size, size):
            image = image.resize((size, size), Image.Resampling.LANCZOS)
        atlas.paste(image, (column * size, row * size))
    uvs = np.asarray(tri_uvs, dtype=np.float32).copy()
    tri_cells = np.zeros(len(tri_fdids), dtype=np.uint8)
    if grid >= 2:
        for index, fdid in enumerate(tri_fdids):
            cell = cells.get(int(fdid))
            if cell is not None:
                tri_cells[index] = cell
    return atlas, uvs, grid, tri_cells


AO_RAYS = 12
"""Hemisphere rays per vertex for the baked ambient occlusion."""


def _vertex_ao(
    positions: np.ndarray,
    face_normals: np.ndarray,
    *,
    rays: int = AO_RAYS,
) -> np.ndarray:
    """Compute per-corner ambient occlusion with hemisphere rays.

    Every unique vertex casts cosine-weighted rays around its averaged outward normal with trimesh's embreex
    intersector; the fraction of rays that escape is the visibility stored in the surface alpha channel.

    Args:
        positions: `(N, 3)` per-corner positions in yards.
        face_normals: `(K, 3)` outward face normals.
        rays: Rays per vertex.

    Returns:
        `(N,)` visibility in `[0, 1]` repeated per corner.

    Raises:
        RuntimeError: If trimesh or embreex are not installed.
    """
    try:
        import trimesh
        from trimesh.ray.ray_pyembree import RayMeshIntersector
    except ImportError as exc:
        raise RuntimeError("ambient occlusion needs trimesh and embreex") from exc

    unique, inverse = np.unique(positions.astype(np.float64), axis=0, return_inverse=True)
    faces = np.asarray(inverse, dtype=np.int64).reshape(-1, 3)
    mesh = trimesh.Trimesh(vertices=unique, faces=faces, process=False, validate=False)
    intersector = RayMeshIntersector(mesh)

    vertex_normals = np.zeros_like(unique)
    for corner in range(3):
        np.add.at(vertex_normals, faces[:, corner], face_normals)
    lengths = np.linalg.norm(vertex_normals, axis=1)
    vertex_normals /= np.where(lengths > 1e-9, lengths, 1.0)[:, None]
    degenerate = lengths <= 1e-9
    vertex_normals[degenerate] = (0.0, 0.0, 1.0)

    count = unique.shape[0]
    rng = np.random.default_rng(20261206)
    u = rng.random((count, rays))
    v = rng.random((count, rays))
    radius = np.sqrt(u)
    phi = 2.0 * np.pi * v
    local = np.stack(
        [radius * np.cos(phi), radius * np.sin(phi), np.sqrt(np.maximum(0.0, 1.0 - u))],
        axis=-1,
    )

    helper = np.where(np.abs(vertex_normals[:, 2]) < 0.9, 0.0, 1.0)
    helper_vec = np.stack([helper, np.zeros_like(helper), 1.0 - helper], axis=1)
    tangent = np.cross(helper_vec, vertex_normals)
    tangent /= np.maximum(np.linalg.norm(tangent, axis=1, keepdims=True), 1e-9)
    bitangent = np.cross(vertex_normals, tangent)
    directions = (
        tangent[:, None, :] * local[..., 0:1]
        + bitangent[:, None, :] * local[..., 1:2]
        + vertex_normals[:, None, :] * local[..., 2:3]
    ).reshape(-1, 3)

    extent = float(np.max(unique.max(axis=0) - unique.min(axis=0))) if count else 1.0
    epsilon = max(1e-3, extent * 0.002)
    origins = np.repeat(unique + vertex_normals * epsilon, rays, axis=0)
    hits = np.asarray(intersector.intersects_first(origins, directions))
    occluded = hits >= 0
    visibility = 1.0 - occluded.reshape(count, rays).mean(axis=1)
    return visibility[inverse].astype(np.float32)


def load_species_mesh(storage: CascStorage, species: FoliageSpecies) -> SpeciesMesh:
    """Load the highest-detail M2 skin, textures and centered mesh for one species.

    Args:
        storage: Open CASC storage.
        species: Species metadata.

    Returns:
        The centered, textured mesh.

    Raises:
        RuntimeError: If no skin or texture can be read.
    """
    m2 = parse_m2(storage.read_fdid(species.fdid))
    skins = []
    for skin_fdid in m2.skin_fdids:
        if not skin_fdid:
            continue
        try:
            skin = parse_skin(storage.read_fdid(skin_fdid), m2, is_lod_skin=False)
        except Exception:  # noqa: BLE001 - fall through to the next LOD
            continue
        if len(skin.triangles):
            skins.append(skin)
    if not skins:
        raise RuntimeError(f"M2 {species.fdid} has no readable skin")
    skin = max(skins, key=lambda item: len(item.triangles))
    raw_fdids = np.asarray(skin.triangle_texture_fdids, dtype=np.uint32)
    raw_unique = [int(value) for value in np.unique(raw_fdids) if int(value) > 0]
    material_cache: dict[int, tuple[tuple[int, int, int], int]] = {}
    stats = BuildingsStats()
    _resolve_texture_fdids(
        storage,
        raw_unique,
        material_cache,
        None,
        set(),
        stats,
        alpha_fdids=skin.alpha_texture_fdids,
        exported_alpha_textures=set(),
    )
    effective = np.array(
        [material_cache.get(int(fdid), (FALLBACK_MATERIAL_RGB, 0))[1] for fdid in raw_fdids],
        dtype=np.uint32,
    )
    textures: dict[int, Image.Image] = {}
    for fdid in sorted({int(value) for value in np.unique(effective) if int(value) > 0}):
        try:
            textures[fdid] = decode_blp(storage.read_fdid(fdid)).convert("RGBA")
        except Exception:  # noqa: BLE001 - missing remote-only textures are expected
            continue
    keep = np.array([int(value) in textures for value in effective], dtype=bool)
    if not keep.any():
        raise RuntimeError(f"M2 {species.fdid} has no locally readable textures")
    tri_positions = np.asarray(m2.vertices[skin.triangles], dtype=np.float32)[keep]
    tri_uvs = np.asarray(m2.uvs[skin.triangles], dtype=np.float32)[keep]
    tri_fdids = effective[keep]
    atlas, tri_uvs, atlas_grid, tri_cells = _combine_textures(tri_uvs, tri_fdids, textures)
    corner_cells = np.repeat(tri_cells, 3).astype(np.uint8)

    flat = tri_positions.reshape(-1, 3)
    minimum = flat.min(axis=0)
    maximum = flat.max(axis=0)
    center_xy = (minimum[:2] + maximum[:2]) * 0.5
    positions = flat.copy()
    positions[:, 0] -= center_xy[0]
    positions[:, 1] -= center_xy[1]
    positions[:, 2] -= minimum[2]
    faces = tri_positions.reshape(-1, 3, 3)
    normals = np.cross(faces[:, 1] - faces[:, 0], faces[:, 2] - faces[:, 0])
    normals = normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-9)
    centroids = faces.mean(axis=1)
    center3 = np.array([center_xy[0], center_xy[1], (minimum[2] + maximum[2]) * 0.5])
    flip = np.sum(normals * (centroids - center3), axis=1) < 0.0
    normals[flip] *= -1.0
    vertex_normals = np.repeat(normals, 3, axis=0).astype(np.float32)
    ao = _vertex_ao(positions, normals)
    colors = np.ones((positions.shape[0], 3), dtype=np.float32)
    height = float(maximum[2] - minimum[2])
    radius = float(np.max(np.linalg.norm(positions[:, :2], axis=1)))
    bounds = {
        "height": height,
        "radius": radius,
        "centerZ": height * 0.5,
        "halfExtent": float(max(height, radius * 2.0) * 0.55 * 1.06),
        "textureWidth": float(atlas.width),
        "textureHeight": float(atlas.height),
    }
    return SpeciesMesh(
        positions=positions.astype(np.float32),
        uvs=tri_uvs.reshape(-1, 2).astype(np.float32),
        normals=vertex_normals,
        colors=colors,
        ao=ao,
        atlas=atlas,
        bounds=bounds,
        triangles=int(positions.shape[0] // 3),
        atlas_grid=atlas_grid,
        uv_cells=corner_cells,
    )


def bake_species_atlas(
    mesh: SpeciesMesh,
    *,
    size: int,
    views: int,
    backend: str | None = None,
    context: Any | None = None,
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Render the 8x8 MRT atlas and generate its alpha-weighted mips.

    Args:
        mesh: Species mesh from {@link load_species_mesh}.
        size: Tile size in pixels.
        views: Views per side.
        backend: Optional moderngl backend (`"egl"` in the Docker baker).
        context: Optional existing moderngl context to reuse across species. A context created here is released
            before returning; a caller-provided one is left open.

    Returns:
        `(albedo_levels, surface_levels)` where each level is `(layers, H, W, 4)`.
    """
    import moderngl

    ctx = context
    owns_context = ctx is None
    if ctx is None:
        ctx = (
            moderngl.create_context(standalone=True, backend=backend)
            if backend is not None
            else moderngl.create_context(standalone=True)
        )
    texture = ctx.texture((mesh.atlas.width, mesh.atlas.height), 4, mesh.atlas.tobytes())
    texture.filter = (moderngl.LINEAR, moderngl.LINEAR)
    atlas_grid = max(1, int(mesh.atlas_grid))
    texture.repeat_x = atlas_grid <= 1
    texture.repeat_y = atlas_grid <= 1
    texture.use(0)
    vertex = """
    #version 330
    in vec3 in_pos;
    in vec2 in_uv;
    in vec3 in_normal;
    in vec3 in_color;
    in float in_ao;
    in float in_cell;
    uniform mat4 u_mvp;
    uniform vec3 u_right;
    uniform vec3 u_up;
    uniform vec3 u_forward;
    uniform vec3 u_center;
    uniform float u_half;
    uniform float u_atlas_grid;
    out vec2 v_uv;
    out vec3 v_color;
    out vec3 v_card_normal;
    out float v_depth;
    out float v_ao;
    flat out vec2 v_cell;
    void main() {
        v_uv = in_uv;
        v_color = in_color;
        if (u_atlas_grid > 1.5) {
            v_cell = vec2(mod(in_cell, u_atlas_grid), floor(in_cell / u_atlas_grid));
        } else {
            v_cell = vec2(0.0);
        }
        vec3 n = normalize(in_normal);
        vec3 card = vec3(dot(n, u_right), dot(n, u_up), dot(n, u_forward));
        if (card.z < 0.0) card = -card;
        v_card_normal = card;
        v_depth = clamp(0.5 + 0.5 * dot(in_pos - u_center, u_forward) / u_half, 0.0, 1.0);
        v_ao = in_ao;
        gl_Position = u_mvp * vec4(in_pos, 1.0);
    }
    """
    fragment = """
    #version 330
    in vec2 v_uv;
    in vec3 v_color;
    in vec3 v_card_normal;
    in float v_depth;
    in float v_ao;
    flat in vec2 v_cell;
    uniform sampler2D u_tex;
    uniform float u_alpha;
    uniform float u_atlas_grid;
    layout(location = 0) out vec4 g_albedo;
    layout(location = 1) out vec4 g_surface;
    void main() {
        vec4 texel;
        if (u_atlas_grid > 1.5) {
            vec2 half_texel = 0.5 / vec2(textureSize(u_tex, 0));
            vec2 inset = half_texel * u_atlas_grid;
            vec2 local_uv = mix(inset, vec2(1.0) - inset, fract(v_uv));
            vec2 atlas_uv = (v_cell + local_uv) / u_atlas_grid;
            texel = textureGrad(u_tex, atlas_uv, dFdx(v_uv) / u_atlas_grid, dFdy(v_uv) / u_atlas_grid);
        } else {
            texel = texture(u_tex, v_uv);
        }
        if (texel.a < u_alpha) discard;
        g_albedo = vec4(texel.rgb * v_color, texel.a);
        g_surface = vec4(v_card_normal.xy * 0.5 + 0.5, v_depth, v_ao);
    }
    """
    program = ctx.program(vertex_shader=vertex, fragment_shader=fragment)
    interleaved = np.empty(
        mesh.positions.shape[0],
        dtype=[
            ("pos", "<f4", 3),
            ("uv", "<f4", 2),
            ("nrm", "<f4", 3),
            ("col", "<f4", 3),
            ("ao", "<f4", 1),
            ("cell", "<f4", 1),
        ],
    )
    interleaved["pos"] = mesh.positions
    interleaved["uv"] = mesh.uvs
    interleaved["nrm"] = mesh.normals
    interleaved["col"] = mesh.colors
    interleaved["ao"] = mesh.ao.reshape(-1, 1)
    if mesh.uv_cells is not None:
        interleaved["cell"] = np.asarray(mesh.uv_cells, dtype=np.float32).reshape(-1, 1)
    else:
        interleaved["cell"] = 0.0
    vbo = ctx.buffer(interleaved.tobytes())
    ibo = ctx.buffer(np.arange(mesh.positions.shape[0], dtype=np.uint32).tobytes())
    vao = ctx.vertex_array(
        program,
        [(vbo, "3f 2f 3f 3f 1f 1f", "in_pos", "in_uv", "in_normal", "in_color", "in_ao", "in_cell")],
        ibo,
    )
    color0 = ctx.texture((size, size), 4)
    color1 = ctx.texture((size, size), 4)
    framebuffer = ctx.framebuffer(
        color_attachments=[color0, color1],
        depth_attachment=ctx.depth_renderbuffer((size, size)),
    )
    framebuffer.use()
    ctx.viewport = (0, 0, size, size)
    ctx.enable(moderngl.DEPTH_TEST)
    ctx.disable(moderngl.CULL_FACE)
    layers = views * views
    albedo_layers: list[np.ndarray] = []
    surface_layers: list[np.ndarray] = []
    center = np.array([0.0, 0.0, mesh.bounds["centerZ"]], dtype=np.float64)
    half = float(mesh.bounds["halfExtent"])
    projection = _ortho(half, 0.1, max(10.0, half * 12.0))
    for iy in range(views):
        for ix in range(views):
            uv = np.array([ix / (views - 1), iy / (views - 1)], dtype=np.float64)
            forward = hemi_decode(uv)
            right, up = card_basis(forward)
            eye = center + forward * (half * 4.0)
            mvp = projection @ _look_at(eye, center, up)
            program["u_mvp"].write(np.asarray(mvp.T, dtype="f4").tobytes())
            program["u_right"].value = tuple(float(value) for value in right)
            program["u_up"].value = tuple(float(value) for value in up)
            program["u_forward"].value = tuple(float(value) for value in forward)
            program["u_center"].value = tuple(float(value) for value in center)
            program["u_half"].value = half
            program["u_alpha"].value = ALPHA_CLAMP
            program["u_atlas_grid"].value = float(atlas_grid)
            program["u_tex"].value = 0
            ctx.clear(0.0, 0.0, 0.0, 0.0, depth=1.0)
            vao.render(moderngl.TRIANGLES)
            albedo_layers.append(
                np.flipud(
                    np.frombuffer(framebuffer.read(components=4, attachment=0), dtype=np.uint8).reshape(
                        size, size, 4
                    )
                ).copy()
            )
            surface_layers.append(
                np.flipud(
                    np.frombuffer(framebuffer.read(components=4, attachment=1), dtype=np.uint8).reshape(
                        size, size, 4
                    )
                ).copy()
            )
    albedo = np.stack(albedo_layers, axis=0)
    surface = np.stack(surface_layers, axis=0)
    for layer in range(layers):
        mask = albedo[layer, ..., 3] > 0
        if mask.any():
            _dilate(albedo[layer, ..., :3], mask, 4)
            _dilate(surface[layer], mask, 4)
    albedo_levels: list[np.ndarray] = []
    surface_levels: list[np.ndarray] = []
    for layer in range(layers):
        layer_albedo, layer_surface = alpha_weighted_mips(albedo[layer], surface[layer])
        if layer == 0:
            albedo_levels = [[] for _ in range(len(layer_albedo))]
            surface_levels = [[] for _ in range(len(layer_surface))]
        for level, (albedo_level, surface_level) in enumerate(
            zip(layer_albedo, layer_surface, strict=True)
        ):
            albedo_levels[level].append(albedo_level)
            surface_levels[level].append(surface_level)
    texture.release()
    color0.release()
    color1.release()
    framebuffer.release()
    vao.release()
    vbo.release()
    ibo.release()
    program.release()
    if owns_context:
        ctx.release()
    return (
        [np.stack(level, axis=0) for level in albedo_levels],
        [np.stack(level, axis=0) for level in surface_levels],
    )


def write_ktx2_array(levels: list[np.ndarray], path: Path, vk_format: object, *, thread_count: int = 8) -> int:
    """Write one UASTC KTX2 array page, Zstd-supercompressed per mip level.

    libktx writes the UASTC blocks; the file is then rewritten with `foliage_repack.supercompress_ktx2_file` at
    `KTX2_ZSTD_LEVEL`, so every bake produces the same compressed layout that `foliage-repack` produces.

    Args:
        levels: Mip levels, base first, each `(layers, H, W, 4)`.
        path: Destination `.ktx2` file.
        vk_format: `pyktx.VkFormat` value.
        thread_count: Compression threads for libktx.

    Returns:
        Written file size (after Zstd).

    Raises:
        ValueError: If the level array is not 4D, or libktx wrote a file the repack cannot read.
    """
    import pyktx
    from pyktx import KtxBasisParams, KtxTexture2, KtxTextureCreateInfo, KtxTextureCreateStorage

    base = levels[0]
    if base.ndim != 4:
        raise ValueError("expected each KTX2 level as (layers, height, width, 4)")
    layers, height, width = int(base.shape[0]), int(base.shape[1]), int(base.shape[2])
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
            texture.set_image_from_memory(level_index, layer, 0, level[layer].tobytes())
    texture.compress_basis(KtxBasisParams(uastc=True, thread_count=max(1, thread_count), quality_level=2))
    path.parent.mkdir(parents=True, exist_ok=True)
    texture.write_to_named_file(str(path))
    return supercompress_ktx2_file(path, KTX2_ZSTD_LEVEL)


def pack_page(
    species: Sequence[FoliageSpecies],
    atlases: Sequence[tuple[list[np.ndarray], list[np.ndarray]]],
    out_dir: Path,
    *,
    page_index: int,
    views: int,
    max_layers: int,
    write_bin: bool = True,
    thread_count: int = 8,
) -> PageInfo:
    """Pack several species atlases into one pair of KTX2 page arrays.

    Args:
        species: Species assigned to the page.
        atlases: `(albedo_levels, surface_levels)` for each species, same order as `species`.
        out_dir: `foliage/pages` destination directory.
        page_index: Page index.
        views: Views per side.
        max_layers: Maximum layers per page.
        write_bin: Also write the raw RGBA8 base level (viewer fallback; large).
        thread_count: Compression threads for libktx.

    Returns:
        Written page metadata.

    Raises:
        ValueError: If a species exceeds the page or the tile sizes differ.
    """
    import pyktx

    layers_per_species = views * views
    layers_total = 0
    for item in species:
        if item.layer_base + layers_per_species > max_layers:
            raise ValueError(f"species {item.fdid} overflows page {page_index}")
        layers_total = max(layers_total, item.layer_base + layers_per_species)
    levels = max(len(albedo) for albedo, _ in atlases)
    albedo_page = []
    surface_page = []
    for level in range(levels):
        sample = next((albedo[level] for albedo, _ in atlases if level < len(albedo)), None)
        if sample is None:
            continue
        height, width = int(sample.shape[1]), int(sample.shape[2])
        albedo = np.zeros((layers_total, height, width, 4), dtype=np.uint8)
        surface = np.zeros((layers_total, height, width, 4), dtype=np.uint8)
        for item, (albedo_levels, surface_levels) in zip(species, atlases, strict=True):
            if level >= len(albedo_levels):
                continue
            target = slice(item.layer_base, item.layer_base + layers_per_species)
            albedo[target] = albedo_levels[level]
            surface[target] = surface_levels[level]
        albedo_page.append(albedo)
        surface_page.append(surface)
    albedo_name = f"{page_index:04d}_albedo.ktx2"
    surface_name = f"{page_index:04d}_surface.ktx2"
    albedo_bytes = write_ktx2_array(
        albedo_page, out_dir / albedo_name, pyktx.VkFormat.VK_FORMAT_R8G8B8A8_SRGB, thread_count=thread_count
    )
    surface_bytes = write_ktx2_array(
        surface_page,
        out_dir / surface_name,
        pyktx.VkFormat.VK_FORMAT_R8G8B8A8_UNORM,
        thread_count=thread_count,
    )
    albedo_bin_name = f"{page_index:04d}_albedo.bin"
    surface_bin_name = f"{page_index:04d}_surface.bin"
    albedo_bin = albedo_bin_name if write_bin else ""
    surface_bin = surface_bin_name if write_bin else ""
    if write_bin:
        albedo_page[0].tofile(out_dir / albedo_bin_name)
        surface_page[0].tofile(out_dir / surface_bin_name)
    return PageInfo(
        index=page_index,
        layers=layers_total,
        albedo=albedo_name,
        surface=surface_name,
        albedo_bytes=albedo_bytes,
        surface_bytes=surface_bytes,
        albedo_bin=albedo_bin,
        surface_bin=surface_bin,
    )


def bake_page(
    storage: CascStorage,
    page_species: Sequence[FoliageSpecies],
    out_dir: Path,
    *,
    page_index: int,
    size: int,
    views: int,
    max_layers: int,
    write_bin: bool,
    backend: str | None,
    context: Any | None = None,
    thread_count: int = 8,
) -> PageInfo:
    """Bake the species of one page and write its two KTX2 arrays.

    Args:
        storage: Open CASC storage.
        page_species: Species assigned to this page.
        out_dir: `foliage/pages` directory.
        page_index: Page index.
        size: Tile size in pixels.
        views: Views per side.
        max_layers: Maximum layers per page.
        write_bin: Also write the raw RGBA8 base levels.
        backend: Optional moderngl backend.
        context: Optional existing moderngl context (released by the caller).
        thread_count: Compression threads for libktx.

    Returns:
        The written page metadata.
    """
    import moderngl

    ctx = context
    owns_context = ctx is None
    if ctx is None:
        ctx = (
            moderngl.create_context(standalone=True, backend=backend)
            if backend is not None
            else moderngl.create_context(standalone=True)
        )
    try:
        atlases: list[tuple[list[np.ndarray], list[np.ndarray]]] = []
        for item in page_species:
            mesh = load_species_mesh(storage, item)
            albedo_levels, surface_levels = bake_species_atlas(
                mesh,
                size=size,
                views=views,
                backend=backend,
                context=ctx,
            )
            atlases.append((albedo_levels, surface_levels))
        return pack_page(
            page_species,
            atlases,
            out_dir,
            page_index=page_index,
            views=views,
            max_layers=max_layers,
            write_bin=write_bin,
            thread_count=thread_count,
        )
    finally:
        if owns_context:
            ctx.release()


_BAKE_WORKER_STORAGE: CascStorage | None = None
_BAKE_WORKER_CONTEXT: Any = None
_BAKE_WORKER_BACKEND: str | None = None


def _init_bake_worker(wow_root: str, product: str, backend: str | None) -> None:
    """Open the per-process CASC storage used by a bake worker.

    Args:
        wow_root: Client root.
        product: Product name.
        backend: Optional moderngl backend.
    """
    global _BAKE_WORKER_STORAGE, _BAKE_WORKER_BACKEND
    _BAKE_WORKER_STORAGE = CascStorage(Path(wow_root), product)
    _BAKE_WORKER_BACKEND = backend


def _bake_page_task(
    task: tuple[int, tuple[FoliageSpecies, ...], str, int, int, int, bool, int],
) -> tuple[int, PageInfo]:
    """Bake one page inside a worker process.

    Args:
        task: `(page_index, species, out_dir, size, views, max_layers, write_bin, thread_count)`.

    Returns:
        `(page_index, page_info)`.
    """
    import moderngl

    page_index, page_species, out_dir, size, views, max_layers, write_bin, thread_count = task
    global _BAKE_WORKER_CONTEXT
    if _BAKE_WORKER_STORAGE is None:
        raise RuntimeError("bake worker was not initialized")
    if _BAKE_WORKER_CONTEXT is None:
        _BAKE_WORKER_CONTEXT = (
            moderngl.create_context(standalone=True, backend=_BAKE_WORKER_BACKEND)
            if _BAKE_WORKER_BACKEND is not None
            else moderngl.create_context(standalone=True)
        )
    info = bake_page(
        _BAKE_WORKER_STORAGE,
        page_species,
        Path(out_dir),
        page_index=page_index,
        size=size,
        views=views,
        max_layers=max_layers,
        write_bin=write_bin,
        backend=_BAKE_WORKER_BACKEND,
        context=_BAKE_WORKER_CONTEXT,
        thread_count=thread_count,
    )
    return page_index, info


_VALIDATE_WORKER_STORAGE: CascStorage | None = None


def _init_validate_worker(wow_root: str, product: str) -> None:
    """Open the per-process CASC storage used by a validation worker.

    Args:
        wow_root: Client root.
        product: Product name.
    """
    global _VALIDATE_WORKER_STORAGE
    _VALIDATE_WORKER_STORAGE = CascStorage(Path(wow_root), product)


def _validate_species_task(
    item: FoliageSpecies,
) -> tuple[int, tuple[float, float, float, float] | None, str | None]:
    """Load one species mesh inside a worker process.

    Args:
        item: Species to validate.

    Returns:
        `(fdid, bounds or None, error message or None)`.
    """
    if _VALIDATE_WORKER_STORAGE is None:
        raise RuntimeError("validate worker was not initialized")
    try:
        mesh = load_species_mesh(_VALIDATE_WORKER_STORAGE, item)
    except Exception as exc:  # noqa: BLE001 - the message is reported to the parent
        return (item.fdid, None, f"{type(exc).__name__}: {exc}")
    bounds = mesh.bounds
    return (
        item.fdid,
        (
            float(bounds["height"]),
            float(bounds["radius"]),
            float(bounds["centerZ"]),
            float(bounds["halfExtent"]),
        ),
        None,
    )


def validate_species_parallel(
    wow_root: Path,
    product: str,
    species: Sequence[FoliageSpecies],
    *,
    workers: int,
) -> dict[int, tuple[tuple[float, float, float, float] | None, str | None]]:
    """Validate species meshes in parallel worker processes.

    Args:
        wow_root: Client root.
        product: Product name.
        species: Species to validate.
        workers: Process count.

    Returns:
        Mapping FileDataID -> `(bounds, error)`, with exactly one of them set.
    """
    from concurrent.futures import ProcessPoolExecutor

    results: dict[int, tuple[tuple[float, float, float, float] | None, str | None]] = {}
    if not species:
        return results
    with ProcessPoolExecutor(
        max_workers=max(1, workers),
        initializer=_init_validate_worker,
        initargs=(str(wow_root), product),
    ) as pool:
        for fdid, bounds, error in pool.map(_validate_species_task, species, chunksize=4):
            results[fdid] = (bounds, error)
    return results


def _bake_pages_parallel(
    by_page: dict[int, list[FoliageSpecies]],
    out_dir: Path,
    *,
    size: int,
    views: int,
    max_layers: int,
    write_bin: bool,
    workers: int,
    wow_root: Path,
    product: str,
    backend: str | None,
    total: int,
    progress: Callable[[int, int, PageInfo | None], None] | None,
) -> list[PageInfo]:
    """Bake every page in a process pool (one context and CASC handle per worker).

    Args:
        by_page: Species grouped by page.
        out_dir: `foliage/pages` directory.
        size: Tile size in pixels.
        views: Views per side.
        max_layers: Maximum layers per page.
        write_bin: Also write the raw RGBA8 base levels.
        workers: Process count.
        wow_root: Client root.
        product: Product name.
        backend: Optional moderngl backend.
        total: Total species, for progress.
        progress: Optional callback `(done, total, page_info)`.

    Returns:
        Page metadata sorted by page index.
    """
    import os
    from concurrent.futures import ProcessPoolExecutor, as_completed

    thread_count = max(1, (os.cpu_count() or 8) // max(1, workers))
    tasks = [
        (
            page_index,
            tuple(page_species),
            str(out_dir),
            size,
            views,
            max_layers,
            write_bin,
            thread_count,
        )
        for page_index, page_species in sorted(by_page.items())
    ]
    pages: list[PageInfo] = []
    done = 0
    started = time.time()
    with ProcessPoolExecutor(
        max_workers=max(1, workers),
        initializer=_init_bake_worker,
        initargs=(str(wow_root), product, backend),
    ) as pool:
        futures = {pool.submit(_bake_page_task, task): task[0] for task in tasks}
        for future in as_completed(futures):
            page_index, info = future.result()
            done += len(by_page[page_index])
            elapsed = round(time.time() - started, 1)
            print(
                f"page {page_index}: {info.layers} layers, "
                f"albedo={info.albedo_bytes / 1_048_576:.1f} MB, "
                f"surface={info.surface_bytes / 1_048_576:.1f} MB ({done}/{total})",
                flush=True,
            )
            telemetry.log(
                logging.INFO,
                "foliage.bake_progress",
                done=done,
                total=total,
                page=page_index,
                pages=len(by_page),
                seconds=elapsed,
            )
            telemetry.log(
                logging.INFO,
                "foliage.page_written",
                page=page_index,
                pages=len(by_page),
                layers=info.layers,
                albedo_bytes=info.albedo_bytes,
                surface_bytes=info.surface_bytes,
            )
            if progress is not None:
                progress(done, total, info)
            pages.append(info)
    pages.sort(key=lambda item: item.index)
    return pages


def bake_foliage_pages(
    storage: CascStorage,
    species: Sequence[FoliageSpecies],
    tiles_dir: Path,
    *,
    size: int,
    views: int,
    max_layers: int,
    backend: str | None = None,
    write_bin: bool = True,
    meshes: Mapping[int, SpeciesMesh] | None = None,
    workers: int = 1,
    wow_root: Path | None = None,
    product: str = "wowf",
    progress: Callable[[int, int, PageInfo | None], None] | None = None,
) -> list[PageInfo]:
    """Bake and write every page referenced by the assigned species.

    With `workers > 1` every page is baked in its own process (its own CASC handle and moderngl context); pages are
    independent, so this scales with the machine. `meshes` and the per-species log lines are only used by the
    sequential path; the parallel path reports progress per completed page.

    Args:
        storage: Open CASC storage (sequential path; workers open their own).
        species: Assigned species sorted by global index.
        tiles_dir: Root tile directory.
        size: Tile size in pixels.
        views: Views per side.
        max_layers: Maximum layers per page.
        backend: Optional moderngl backend.
        write_bin: Also write the raw RGBA8 base levels.
        meshes: Optional meshes keyed by FileDataID (sequential path only).
        workers: Process count for the parallel path.
        wow_root: Client root (required when `workers > 1`).
        product: Product name for the worker storage.
        progress: Optional callback `(done, total, page_info)`.

    Returns:
        One `PageInfo` per written page.
    """
    import moderngl

    by_page: dict[int, list[FoliageSpecies]] = {}
    for item in species:
        by_page.setdefault(item.page, []).append(item)
    out_dir = tiles_dir / "foliage" / "pages"
    out_dir.mkdir(parents=True, exist_ok=True)
    total = len(species)
    if workers > 1:
        if wow_root is None:
            raise ValueError("wow_root is required when workers > 1")
        return _bake_pages_parallel(
            by_page,
            out_dir,
            size=size,
            views=views,
            max_layers=max_layers,
            write_bin=write_bin,
            workers=workers,
            wow_root=wow_root,
            product=product,
            backend=backend,
            total=total,
            progress=progress,
        )
    pages: list[PageInfo] = []
    done = 0
    context = (
        moderngl.create_context(standalone=True, backend=backend)
        if backend is not None
        else moderngl.create_context(standalone=True)
    )
    try:
        for page_index in sorted(by_page):
            page_species = by_page[page_index]
            atlases = []
            for item in page_species:
                started = time.time()
                mesh = meshes.get(item.fdid) if meshes is not None else None
                if mesh is None:
                    mesh = load_species_mesh(storage, item)
                albedo_levels, surface_levels = bake_species_atlas(
                    mesh,
                    size=size,
                    views=views,
                    backend=backend,
                    context=context,
                )
                atlases.append((albedo_levels, surface_levels))
                done += 1
                elapsed = round(time.time() - started, 2)
                print(
                    f"baked species {item.index} fdid={item.fdid} triangles={mesh.triangles} "
                    f"page={page_index} in {elapsed:.1f}s ({done}/{total})",
                    flush=True,
                )
                telemetry.log(
                    logging.INFO,
                    "foliage.bake_progress",
                    done=done,
                    total=total,
                    page=page_index,
                    pages=len(by_page),
                    fdid=item.fdid,
                    triangles=mesh.triangles,
                    seconds=elapsed,
                )
                if progress is not None:
                    progress(done, total, None)
            page_info = pack_page(
                page_species,
                atlases,
                out_dir,
                page_index=page_index,
                views=views,
                max_layers=max_layers,
                write_bin=write_bin,
            )
            pages.append(page_info)
            print(
                f"page {page_index}: {page_info.layers} layers, "
                f"albedo={page_info.albedo_bytes / 1_048_576:.1f} MB, "
                f"surface={page_info.surface_bytes / 1_048_576:.1f} MB",
                flush=True,
            )
            telemetry.log(
                logging.INFO,
                "foliage.page_written",
                page=page_index,
                pages=len(by_page),
                layers=page_info.layers,
                albedo_bytes=page_info.albedo_bytes,
                surface_bytes=page_info.surface_bytes,
            )
            if progress is not None:
                progress(done, total, page_info)
    finally:
        context.release()
    return pages
