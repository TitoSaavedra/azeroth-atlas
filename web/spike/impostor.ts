import * as THREE from "three";

interface Bounds {
  height: number;
  radius: number;
  centerZ: number;
  halfExtent: number;
}

interface Meta {
  speciesHash: string;
  m2Fdid: number;
  triangles: number;
  views: number;
  size: number;
  layers: number;
  alphaClamp: number;
  bounds: Bounds;
  albedoInfo?: { bytes: number; levels: number; layers: number };
  surfaceInfo?: { bytes: number; levels: number; layers: number };
}

interface MeshData {
  positions: number[];
  uvs: number[];
  normals: number[];
  colors: number[];
  triangleCount: number;
}

const canvas = document.querySelector<HTMLCanvasElement>("#view");
const statsEl = document.querySelector<HTMLElement>("#stats");
const errorEl = document.querySelector<HTMLElement>("#error");
const parallaxEl = document.querySelector<HTMLInputElement>("#parallax");
if (!canvas || !statsEl || !errorEl || !parallaxEl) {
  throw new Error("spike page markup is incomplete");
}

function fail(error: unknown): void {
  const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  errorEl.style.display = "block";
  errorEl.textContent = message;
  statsEl.textContent = "Error";
  console.error(error);
}

async function main(): Promise<void> {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.autoClear = false;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;

  console.log("spike: start");
  const [meta, mesh, texture, albedoBuffer, surfaceBuffer] = await Promise.all([
    fetch("/spike/meta.json").then((r) => r.json() as Promise<Meta>),
    fetch("/spike/mesh.json").then((r) => r.json() as Promise<MeshData>),
    new THREE.TextureLoader().loadAsync("/spike/texture.png"),
    fetch("/spike/albedo.bin").then((r) => r.arrayBuffer()),
    fetch("/spike/surface.bin").then((r) => r.arrayBuffer()),
  ]);
  console.log("spike: meta/mesh/texture/bin ready", meta.speciesHash, mesh.triangleCount);
  statsEl.textContent = "Preparando arrays…";

  const albedo = new THREE.DataArrayTexture(
    new Uint8Array(albedoBuffer),
    meta.size,
    meta.size,
    meta.layers,
  );
  albedo.format = THREE.RGBAFormat;
  albedo.type = THREE.UnsignedByteType;
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.minFilter = THREE.LinearFilter;
  albedo.magFilter = THREE.LinearFilter;
  albedo.needsUpdate = true;
  const surface = new THREE.DataArrayTexture(
    new Uint8Array(surfaceBuffer),
    meta.size,
    meta.size,
    meta.layers,
  );
  surface.format = THREE.RGBAFormat;
  surface.type = THREE.UnsignedByteType;
  surface.colorSpace = THREE.NoColorSpace;
  surface.minFilter = THREE.LinearFilter;
  surface.magFilter = THREE.LinearFilter;
  surface.needsUpdate = true;
  console.log("spike: arrays ready", albedo.image.width, albedo.image.depth);

  texture.flipY = false;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;

  const center = new THREE.Vector3(0, 0, meta.bounds.centerZ);
  const half = meta.bounds.halfExtent;
  const distance = half * 4.5;

  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, Math.max(1000, distance * 20));
  camera.up.set(0, 0, 1);

  let yaw = 0.65;
  let pitch = 0.45;
  let radius = distance;

  const meshScene = new THREE.Scene();
  meshScene.background = new THREE.Color(0x0b1118);
  const impostorScene = new THREE.Scene();
  impostorScene.background = new THREE.Color(0x0b1118);

  const grid = new THREE.GridHelper(Math.max(40, half * 3), 24, 0x26384a, 0x172430);
  grid.rotation.x = Math.PI / 2;
  grid.position.z = 0.02;
  meshScene.add(grid.clone());
  impostorScene.add(grid.clone());

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(mesh.positions, 3));
  geometry.setAttribute("aUv", new THREE.Float32BufferAttribute(mesh.uvs, 2));
  geometry.setAttribute("aNormal", new THREE.Float32BufferAttribute(mesh.normals, 3));
  geometry.setAttribute("aColor", new THREE.Float32BufferAttribute(mesh.colors, 3));

  const lightingUniforms = {
    uSunDir: { value: new THREE.Vector3(-0.70710678, -0.70710678, 0.85).normalize() },
    uSunColor: { value: new THREE.Vector3(0.58, 0.55, 0.48) },
    uSky: { value: new THREE.Vector3(0.55, 0.53, 0.5) },
    uGround: { value: new THREE.Vector3(0.32, 0.34, 0.4) },
  };

  const meshMaterial = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    uniforms: {
      uTex: { value: texture },
      ...lightingUniforms,
    },
    vertexShader: /* glsl */ `
      in vec2 aUv;
      in vec3 aNormal;
      in vec3 aColor;
      out vec2 vUv;
      out vec3 vNormal;
      out vec3 vColor;
      void main() {
        vUv = aUv;
        vNormal = aNormal;
        vColor = aColor;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uTex;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uSky;
      uniform vec3 uGround;
      in vec2 vUv;
      in vec3 vNormal;
      in vec3 vColor;
      out vec4 fragColor;
      void main() {
        vec4 texel = texture(uTex, vUv);
        if (texel.a < 0.5) discard;
        vec3 n = normalize(vNormal);
        float ndotl = max(dot(n, uSunDir), 0.0);
        vec3 ambient = mix(uGround, uSky, n.z * 0.5 + 0.5);
        vec3 lit = texel.rgb * vColor * (ambient + uSunColor * ndotl);
        fragColor = vec4(pow(clamp(lit, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
      }
    `,
  });
  meshScene.add(new THREE.Mesh(geometry, meshMaterial));

  const quad = new THREE.BufferGeometry();
  quad.setAttribute(
    "position",
    new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0], 3),
  );
  quad.setAttribute("aUv", new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  quad.setIndex([0, 1, 2, 2, 1, 3]);

  const impostorUniforms = {
    uAlbedo: { value: albedo },
    uSurface: { value: surface },
    uViews: { value: meta.views },
    uAlpha: { value: meta.alphaClamp },
    uParallax: { value: Number(parallaxEl.value) },
    uCenter: { value: center.clone() },
    uRight: { value: new THREE.Vector3(1, 0, 0) },
    uUp: { value: new THREE.Vector3(0, 1, 0) },
    uForward: { value: new THREE.Vector3(0, 1, 0) },
    uCameraPos: { value: new THREE.Vector3() },
    uHalf: { value: half },
    ...lightingUniforms,
  };

  const impostorMaterial = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    side: THREE.DoubleSide,
    uniforms: impostorUniforms,
    vertexShader: /* glsl */ `
      in vec2 aUv;
      uniform vec3 uCenter;
      uniform vec3 uRight;
      uniform vec3 uUp;
      uniform float uHalf;
      out vec2 vUv;
      void main() {
        vec3 world = uCenter + uRight * position.x * uHalf + uUp * position.y * uHalf;
        vUv = vec2(aUv.x, 1.0 - aUv.y);
        gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform sampler2DArray uAlbedo;
      uniform sampler2DArray uSurface;
      uniform int uViews;
      uniform float uAlpha;
      uniform float uParallax;
      uniform vec3 uCenter;
      uniform vec3 uRight;
      uniform vec3 uUp;
      uniform vec3 uForward;
      uniform vec3 uCameraPos;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform vec3 uSky;
      uniform vec3 uGround;
      in vec2 vUv;
      out vec4 fragColor;

      vec2 octUV(vec3 d) {
        d.y = max(d.y, 0.001);
        d = normalize(d);
        vec3 o = d / (abs(d.x) + d.y + abs(d.z));
        return vec2(0.5 * (o.x + o.z + 1.0), 0.5 * (o.z - o.x + 1.0));
      }

      vec3 frameDir(ivec2 frame) {
        vec2 uv = vec2(frame) / float(uViews - 1);
        float x = uv.x - uv.y;
        float z = -1.0 + uv.x + uv.y;
        float y = 1.0 - abs(x) - abs(z);
        return normalize(vec3(x, max(y, 0.0), z));
      }

      void basis(vec3 f, out vec3 r, out vec3 u) {
        r = cross(vec3(0.0, 0.0, 1.0), f);
        if (length(r) < 1e-5) r = vec3(1.0, 0.0, 0.0);
        r = normalize(r);
        u = normalize(cross(f, r));
      }

      vec3 sampleFrame(ivec2 frame, vec2 uv, out vec3 worldNormal, out float alpha) {
        int layer = frame.y * uViews + frame.x;
        float depth = texture(uSurface, vec3(uv, float(layer))).b;
        vec2 shifted = clamp(uv + (uv - 0.5) * (0.5 - depth) * uParallax, 0.0, 1.0);
        vec2 dx = dFdx(uv);
        vec2 dy = dFdy(uv);
        vec4 albedo = textureGrad(uAlbedo, vec3(shifted, float(layer)), dx, dy);
        vec4 surface = textureGrad(uSurface, vec3(shifted, float(layer)), dx, dy);
        vec2 enc = surface.rg * 2.0 - 1.0;
        float nz = sqrt(max(0.0, 1.0 - dot(enc, enc)));
        vec3 f = frameDir(frame);
        vec3 r, u;
        basis(f, r, u);
        worldNormal = normalize(r * enc.x + u * enc.y + f * nz);
        alpha = albedo.a;
        return albedo.rgb;
      }

      void main() {
        vec3 dir = normalize(uCameraPos - uCenter);
        vec2 g = clamp(octUV(dir), 0.0, 1.0) * float(uViews - 1);
        ivec2 cell = min(ivec2(floor(g)), ivec2(uViews - 2));
        vec2 f = clamp(g - vec2(cell), 0.0, 1.0);

        ivec2 a = cell;
        ivec2 b;
        ivec2 c;
        vec3 weights;
        if (f.x < f.y) {
          b = cell + ivec2(1, 1);
          c = cell + ivec2(0, 1);
          weights = vec3(1.0 - f.y, f.x, f.y - f.x);
        } else {
          b = cell + ivec2(1, 0);
          c = cell + ivec2(1, 1);
          weights = vec3(1.0 - f.x, f.x - f.y, f.y);
        }

        vec3 color = vec3(0.0);
        vec3 normal = vec3(0.0);
        float alpha = 0.0;
        vec3 na, nb, nc;
        float aa, ab, ac;
        color += sampleFrame(a, vUv, na, aa) * weights.x;
        color += sampleFrame(b, vUv, nb, ab) * weights.y;
        color += sampleFrame(c, vUv, nc, ac) * weights.z;
        normal = normalize(na * weights.x + nb * weights.y + nc * weights.z);
        alpha = aa * weights.x + ab * weights.y + ac * weights.z;
        if (alpha < uAlpha) discard;

        float ndotl = max(dot(normal, uSunDir), 0.0);
        vec3 ambient = mix(uGround, uSky, normal.z * 0.5 + 0.5);
        vec3 lit = color * (ambient + uSunColor * ndotl);
        vec3 sss = vec3(0.12, 0.20, 0.08) * pow(clamp(dot(-normal, uSunDir), 0.0, 1.0), 2.0) * 0.18;
        lit += sss;
        fragColor = vec4(pow(clamp(lit, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
      }
    `,
  });
  impostorScene.add(new THREE.Mesh(quad, impostorMaterial));

  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  canvas.addEventListener("pointerdown", (event) => {
    dragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointerup", (event) => {
    dragging = false;
    canvas.releasePointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    yaw -= (event.clientX - lastX) * 0.008;
    pitch = THREE.MathUtils.clamp(pitch + (event.clientY - lastY) * 0.006, -1.35, 1.35);
    lastX = event.clientX;
    lastY = event.clientY;
  });
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      radius = THREE.MathUtils.clamp(radius * Math.exp(event.deltaY * 0.001), half * 1.4, half * 14);
    },
    { passive: false },
  );
  parallaxEl.addEventListener("input", () => {
    impostorUniforms.uParallax.value = Number(parallaxEl.value);
  });

  function updateCamera(): void {
    const cp = Math.cos(pitch);
    camera.position.set(
      center.x + radius * cp * Math.cos(yaw),
      center.y + radius * cp * Math.sin(yaw),
      center.z + radius * Math.sin(pitch),
    );
    camera.up.set(0, 0, 1);
    camera.lookAt(center);
    camera.aspect = window.innerWidth / 2 / window.innerHeight;
    camera.updateProjectionMatrix();

    const forward = new THREE.Vector3().subVectors(camera.position, center).normalize();
    const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 0, 1), forward);
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
    right.normalize();
    const up = new THREE.Vector3().crossVectors(forward, right).normalize();
    impostorUniforms.uForward.value.copy(forward);
    impostorUniforms.uRight.value.copy(right);
    impostorUniforms.uUp.value.copy(up);
    impostorUniforms.uCameraPos.value.copy(camera.position);
  }

  function resize(): void {
    const width = window.innerWidth;
    const height = window.innerHeight;
    renderer.setSize(width, height, false);
    camera.aspect = width / 2 / height;
    camera.updateProjectionMatrix();
  }
  window.addEventListener("resize", resize);

  const compressed = renderer.extensions.has("EXT_texture_compression_bptc")
    ? "BC7"
    : renderer.extensions.has("WEBGL_compressed_texture_astc")
      ? "ASTC"
      : "RGBA8";
  statsEl.textContent = [
    `especie ${meta.speciesHash} · M2 ${meta.m2Fdid}`,
    `${meta.triangles} triángulos · ${meta.views}×${meta.views} vistas · ${meta.size}px`,
    `KTX2 ${compressed} · ${meta.albedoInfo?.levels ?? "?"} mips · ${meta.layers} capas`,
    `albedo ${(meta.albedoInfo?.bytes ?? 0) / 1024 / 1024} MB · surface ${(meta.surfaceInfo?.bytes ?? 0) / 1024 / 1024} MB`,
  ].join("\n");

  function frame(): void {
    updateCamera();
    const width = window.innerWidth;
    const height = window.innerHeight;
    const halfWidth = Math.floor(width / 2);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, width, height);
    renderer.clear(true, true, true);
    renderer.setScissorTest(true);
    renderer.setViewport(0, 0, halfWidth, height);
    renderer.setScissor(0, 0, halfWidth, height);
    renderer.render(meshScene, camera);
    renderer.setViewport(halfWidth, 0, width - halfWidth, height);
    renderer.setScissor(halfWidth, 0, width - halfWidth, height);
    renderer.render(impostorScene, camera);
    requestAnimationFrame(frame);
  }

  resize();
  frame();
}

main().catch(fail);
