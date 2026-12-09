// Impostor atlas pass: WGSL port of the GLSL 330 vertex and fragment shaders in importer/src/wowmap_import/impostor.py
// (`bake_species_atlas`). Two colour targets (albedo and card-space surface) and a depth buffer.
//
// Differences from the GLSL source, all behaviour-preserving:
// - `mod(x, y)` is written as `x - y * floor(x / y)` (GLSL semantics, WGSL `%` truncates).
// - Derivatives are taken once at the top of the fragment shader, outside any branch, so they stay in uniform
//   control flow. The GLSL `textureGrad` branch (grid > 1) and the implicit-LOD `texture` branch (grid == 1) are
//   merged: with a single mip level, an implicit LOD and an explicit gradient select the same texels.
// - The projection matrix carries the depth remap from OpenGL clip space ([-1, 1]) to WebGPU ([0, 1]); see
//   `gl_to_wgpu_depth` in math.rs. Depth ordering is unchanged.

struct Params {
    mvp: mat4x4<f32>,
    right: vec4<f32>,
    up: vec4<f32>,
    forward: vec4<f32>,
    center: vec4<f32>,
    half_extent: f32,
    atlas_grid: f32,
    alpha: f32,
    padding: f32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(1) @binding(0) var atlas: texture_2d<f32>;
@group(1) @binding(1) var atlas_sampler: sampler;

struct VertexIn {
    @location(0) pos: vec3<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) normal: vec3<f32>,
    @location(3) color: vec3<f32>,
    @location(4) ao: f32,
    @location(5) cell: f32,
};

struct VertexOut {
    @builtin(position) clip: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) color: vec3<f32>,
    @location(2) card_normal: vec3<f32>,
    @location(3) depth: f32,
    @location(4) ao: f32,
    @location(5) @interpolate(flat) cell: vec2<f32>,
};

struct FragmentOut {
    @location(0) albedo: vec4<f32>,
    @location(1) surface: vec4<f32>,
};

@vertex
fn vs_main(input: VertexIn) -> VertexOut {
    var out: VertexOut;
    out.uv = input.uv;
    out.color = input.color;
    if (params.atlas_grid > 1.5) {
        let grid = params.atlas_grid;
        let index = floor(input.cell / grid);
        out.cell = vec2<f32>(input.cell - grid * index, index);
    } else {
        out.cell = vec2<f32>(0.0, 0.0);
    }
    let n = normalize(input.normal);
    var card = vec3<f32>(dot(n, params.right.xyz), dot(n, params.up.xyz), dot(n, params.forward.xyz));
    if (card.z < 0.0) {
        card = -card;
    }
    out.card_normal = card;
    out.depth = clamp(0.5 + 0.5 * dot(input.pos - params.center.xyz, params.forward.xyz) / params.half_extent, 0.0, 1.0);
    out.ao = input.ao;
    out.clip = params.mvp * vec4<f32>(input.pos, 1.0);
    return out;
}

@fragment
fn fs_main(input: VertexOut) -> FragmentOut {
    let is_cell = params.atlas_grid > 1.5;
    let dims = vec2<f32>(textureDimensions(atlas));
    let half_texel = 0.5 / dims;
    let inset = half_texel * params.atlas_grid;
    let local_uv = mix(inset, vec2<f32>(1.0, 1.0) - inset, fract(input.uv));
    let atlas_uv = (input.cell + local_uv) / params.atlas_grid;

    let uv = select(input.uv, atlas_uv, is_cell);
    let scale = select(1.0, 1.0 / params.atlas_grid, is_cell);
    let ddx = dpdx(input.uv) * scale;
    let ddy = dpdy(input.uv) * scale;
    let texel = textureSampleGrad(atlas, atlas_sampler, uv, ddx, ddy);

    if (texel.a < params.alpha) {
        discard;
    }

    var out: FragmentOut;
    out.albedo = vec4<f32>(texel.rgb * input.color, texel.a);
    out.surface = vec4<f32>(input.card_normal.xy * 0.5 + vec2<f32>(0.5, 0.5), input.depth, input.ao);
    return out;
}
