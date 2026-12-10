// Screen-space MSDF labels: one instanced draw per batch in the transparent phase.
// Fragment shader reconstructs sharp edges via median(r, g, b) and screen-space fwidth anti-aliasing with a dark halo.

struct LabelsUniform {
  // x: viewportWidth, y: viewportHeight, z: distanceRange, w: haloWidth.
  viewport_params: vec4<f32>,
  extra: vec4<f32>,
};

struct GlyphInstance {
  // x: xPx, y: yPx, z: wPx, w: hPx (screen pixel coordinates, top-left origin).
  @location(0) rect_px: vec4<f32>,
  // x: u0, y: v0, z: u1, w: v1.
  @location(1) uv_rect: vec4<f32>,
  @location(2) fill_color: vec4<f32>,
  @location(3) halo_color: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) fill_color: vec4<f32>,
  @location(2) halo_color: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: LabelsUniform;
@group(0) @binding(1) var glyph_atlas: texture_2d<f32>;
@group(0) @binding(2) var glyph_sampler: sampler;

fn median(r: f32, g: f32, b: f32) -> f32 {
  return max(min(r, g), min(max(r, g), b));
}

@vertex
fn vs_main(@builtin(vertex_index) vertex_index: u32, inst: GlyphInstance) -> VertexOutput {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let corner = corners[vertex_index];
  let px = inst.rect_px.xy + corner * inst.rect_px.zw;

  let ndc_x = (px.x / u.viewport_params.x) * 2.0 - 1.0;
  let ndc_y = 1.0 - (px.y / u.viewport_params.y) * 2.0;

  var out: VertexOutput;
  out.position = vec4<f32>(ndc_x, ndc_y, 0.0, 1.0);
  out.uv = mix(inst.uv_rect.xy, inst.uv_rect.zw, corner);
  out.fill_color = inst.fill_color;
  out.halo_color = inst.halo_color;
  return out;
}

@fragment
fn fs_main(input: VertexOutput) -> @location(0) vec4<f32> {
  let sample_rgb = textureSample(glyph_atlas, glyph_sampler, input.uv).rgb;
  let sd = median(sample_rgb.r, sample_rgb.g, sample_rgb.b);
  let atlas_size = vec2<f32>(textureDimensions(glyph_atlas));
  let unit_range = vec2<f32>(u.viewport_params.z) / atlas_size;
  let screen_tex_size = vec2<f32>(1.0) / max(fwidth(input.uv), vec2<f32>(1e-6));
  let screen_px_range = max(0.5 * dot(unit_range, screen_tex_size), 1.0);

  let fill_cov = clamp(screen_px_range * (sd - 0.5) + 0.5, 0.0, 1.0);
  let halo_edge = 0.5 - u.viewport_params.w;
  let halo_cov = clamp(screen_px_range * (sd - halo_edge) + 0.5, 0.0, 1.0);

  let fill_a = fill_cov * input.fill_color.a;
  let halo_a = halo_cov * input.halo_color.a;
  let out_a = fill_a + halo_a * (1.0 - fill_a);
  if (out_a <= 0.001) {
    discard;
  }

  let out_rgb = (input.fill_color.rgb * fill_a + input.halo_color.rgb * halo_a * (1.0 - fill_a)) / out_a;
  return vec4<f32>(out_rgb, out_a);
}
