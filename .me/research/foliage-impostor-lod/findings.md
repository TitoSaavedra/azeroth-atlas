# Investigación y diseño — follaje impostor LOD (`foliage-impostor-lod`)

Fecha: 2026-12-05. Estado: **Fase 1 cerrada, sin cambios de código**. Investigación hecha con Context7
(moderngl, KTX-Software, trimesh, MapLibre, Three.js) y, donde Context7 no cubría, con el código fuente de
GitHub. El bake masivo de modelos sigue siendo independiente de este diseño.

## 1. Auditoría del repo

### Importer
- `importer/src/wowread/m2.py`: `MDDF` de 36 bytes; `position` `(x_east, z_up, y_south)`, Euler y escala;
  `mddf_to_world_coords` ya resuelve a `wow:world`.
- `importer/src/wowmap_import/buildings.py`: deduplica por `unique_id`, cachea por `FileDataID`, elige el skin
  de menor LOD, simplifica y escribe `WMB2` (vértice de 28 bytes) + `index.json`.
- El follaje se marca **por modelo** cuando el M2 tiene texturas con alpha (`WMB_BATCH_FLAG_FOLIAGE`), no por
  placement.
- Texturas: BLP → WebP 512 px (RGB/RGBA) y color medio por material en el vértice.
- El último bake escaneó 730 ADTs y encontró **2.220 WMO y 207.882 placements M2**. No son 207.882 especies:
  el número real de FileDataIDs únicos está por medir. Esa medición es el Hito 1.
- Volumen actual: `3d` 2,5 GB (1.011 `.wmb`, 5.634 texturas), `world` 433 MB, `dem` 194 MB.

### Web
- `web/src/map/buildings-layer.ts`: capa `CustomLayerInterface` WebGL2, `defaultProjectionData.mainMatrix`,
  `drawArrays` por batch, `DEPTH_TEST`, `TEXTURE_2D`, luz solar/ambiente.
- `web/src/map/world-map.ts`: añade agua + edificios, terreno a `0.55`, handle imperativo.
- `web/Caddyfile`: `/tiles/*` inmutable, 204 para WebP/DEM ausentes. Falta MIME para `.ktx2`/`.wti`.
- `web/package.json`: MapLibre 6.18, Svelte 5, OTel; **sin Three.js** ni loader KTX2.

### Infra
- `importer/Dockerfile`: `python:3.12-slim`, sin EGL/Mesa ni `ktx`.
- `docker-compose.yml`: el importer monta `/wow` read-only y `/tiles`; el bake es un one-shot.
- Reglas de `AGENTS.md`: TSDoc/docstrings, `mise run check`, datos locales, cliente WoW read-only, sin FlowUp.

## 2. Piezas open source elegidas

| Rol | Pieza | Versión | Licencia | Por qué |
|---|---|---|---|---|
| Baker headless MRT | **moderngl** | 5.13.0 | MIT | `create_context(standalone=True, backend='egl')`, `framebuffer(color_attachments=[...], depth_attachment=...)`, `fbo.read(attachment=N)`. Sin rasterizador propio. |
| Contexto EGL | **glcontext** | 3.2.0 | MIT | Backend usado por moderngl; EGL surfaceless con Mesa. |
| AO por rayos | **trimesh** | 5.2.2 | MIT | `mesh.ray.intersects_location` / `intersects_first`; AO por vértice. `embreex` (BSD-3) opcional para acelerar. |
| Codificación KTX2 | **KTX-Software** | 4.4.2 | Apache-2.0 | CLI `ktx create --layers N --encode uastc --generate-mipmap`; release Linux x86_64 oficial. |
| Codificador alternativo | **basis_universal** | 1.16.4 | Apache-2.0 | Fallback si KTX no puede con un caso de array. |
| Parseo KTX2 | **ktx-parse** | 2.0.0 | MIT | Da `vkFormat`, `pixelWidth/Height`, `layerCount`, `levelCount` y los bloques por capa/mip. |
| Transcodificación | **Universal-Texture-Transcoders** | Khronos | Apache-2.0 | `uastc_bc7.wasm`, `uastc_astc.wasm`, `uastc_rgba8_*.wasm`; 10–20 KB cada uno. |
| Alternativa transcoder | **msc_basis_transcoder** (KTX Web zip) | 4.4.2 | Apache-2.0 | Fallback completo si el transcoder por formato no cubre un caso. |
| Referencia de loader | **Three.js `KTX2Loader`** | 0.187.0 | MIT | Confirma `CompressedArrayTexture`, `layerCount` y mips; **no** se añade Three como dependencia. |
| Shader octaédrico | **Godot-Octahedral-Impostors** | v2.0 | MIT | `sampler2DArray`, hemi/full octa, 3 vistas, parallax con depth, dither. |
| Baker + math | **tangram-impostors** | main 2026 | MIT | MRT albedo/normal-depth, `bleedAtlasEdges`, base hemi, pesos de 3 vistas, precisión Float32. |
| Referencia hemi | **agargaro/octahedral-impostor** | main | MIT | Define `EZ_USE_HEMI_OCTAHEDRON` y layout de atlas. |
| Blue noise | **MomentsInGraphics/BlueNoise** + texturas CC0 | — | CC0-1.0 | Textura 64×64/128×128 estándar, sin ruido procedural. |
| Alternativas evaluadas | `wgpu-py` BSD-2, `@loaders.gl/textures` MIT | — | — | Válidas, pero más pesadas; no las elijo. |

**Descartado por licencia:** `ictusbrucks/ImpostorBaker` (Ryan Brucks) no declara licencia. Se usa solo como
referencia conceptual, **sin copiar código**.

## 3. Contrato de datos

### `TreeInstance` — 28 bytes, little-endian

| Offset | Tipo | Campo | Unidad |
|---:|---|---|---|
| 0 | `float32 x3` | `rtc` | yardas, relativo al centro del tile |
| 12 | `uint16` | `yaw` | `0..65535` → `[0, 2π)` |
| 14 | `uint16` | `species` | índice global (máx. 65.535) |
| 16 | `float32` | `scale` | uniforme |
| 20 | `uint16` | `seed` | variación de color/viento |
| 22 | `uint8` | `flags` | bit0 follaje, bit1 sombra, bit2 viento, bit3 hero |
| 23 | `int8` | `lodBias` | desplaza el umbral en píxeles |
| 24 | `uint32` | `reserved` | 0 |

GPU: `a_rtc` (3×f32, offset 0), `a_yaw`/`a_species` (`u16`, offsets 12/14, `vertexAttribIPointer`),
`a_scale` (f32, 16), `a_seed` (`u16`, 20), `a_flags`/`a_lodBias` (`u8`/`i8`, 22/23). Stride 28.

**RTC + float64:** el centro del tile se guarda en `f64`; en cada frame la CPU calcula
`u_matrixRel = mainMatrix * T(cameraOrigin)` en `float64` y sube `float32`. El vertex shader suma
`tileCenterRel + rtc`. Precisión de centímetros en todo el mundo, sin jitter.

### Tile `WTI1` — cabecera de 64 bytes

| Offset | Tipo | Campo |
|---:|---|---|
| 0 | `char[4]` | `"WTI1"` |
| 4 | `uint16` | version = 1 |
| 6 | `uint16` | headerBytes = 64 |
| 8 | `int16` | tileWx |
| 10 | `int16` | tileWy |
| 12 | `uint16` | speciesCount |
| 14 | `uint16` | groupCount |
| 16 | `uint32` | instanceCount |
| 20 | `uint32` | speciesTableOffset |
| 24 | `uint32` | instanceOffset |
| 28 | `uint32` | groupOffset |
| 32 | `float64` | centerX (yardas) |
| 40 | `float64` | centerY |
| 48 | `float64` | centerZ |
| 56 | `uint64` | reserved |

- **Species table (16 B):** `speciesHash u32`, `globalSpecies u16`, `page u16`, `layerBase u32`,
  `viewsPerSide u8`, `tileSizeLog2 u8`, `flags u16`.
- **Draw group (12 B):** `page u16`, `firstInstance u32`, `instanceCount u32`, `reserved u16`. Los grupos se
  ordenan por página para que el runtime haga un `drawArraysInstanced` por página y tile.
- Archivo: `/tiles/foliage/{wx}_{wy}.wti`; `index.json` global.

### Bundle por especie

```
/tiles/foliage/species/<hash>/
  meta.json                 # bounds, pivote, altura, radio, views, page/layerBase, LOD, SSS, bake
  lod0.wmesh … lodN.wmesh    # mallas cercanas (reutiliza la extracción M2)
/tiles/foliage/pages/
  0000_albedo.ktx2          # TEXTURE_2D_ARRAY, RGBA8 sRGB, UASTC
  0000_surface.ktx2         # TEXTURE_2D_ARRAY, RGBA8 UNORM, UASTC
```

- `meta.json`: `schema`, `hash`, `source.m2Fdid/path`, `bounds`, `pivot`, `heightYards`, `radiusYards`,
  `viewsPerSide`, `layerCount`, `tileSize`, `page`, `layerBase`, `alphaClamp`, `depthRange`, `lodThresholds`,
  `sss`, `wind`, `meshes[]`, `bake{version,baker,ktx,uastc,aoRays,mips}`.
- `speciesHash`: BLAKE2b de `path + fdid + lod + bakeVersion`, 64 bits; colisión comprobada en el bake.
  `globalSpecies` es el índice u16 que usa la instancia.
- **Páginas compartidas** (decisión recomendada): un KTX2 de 2.048 capas agrupa 32 especies de 64 vistas.
  Evita miles de draw calls. `species/<hash>/meta.json` guarda `page`/`layerBase`; los KTX2 viven en `pages/`.

## 4. KTX2 y GPU

**Atlas 1 — `RGBA8_SRGB`:** RGB albedo, A alpha.
**Atlas 2 — `RGBA8_UNORM`:** RG normal en espacio objeto (`n*0.5+0.5`), B depth lineal `0..1`, A AO.

- Mips: premultiplicar alpha, filtrar, des-premultiplicar; normales renormalizadas; depth/AO lineales. Si los
  mips de `ktx create` producen halos, se generan en Python y se pasan con `--levels`.
- Comando base:
  ```bash
  ktx create --format VK_FORMAT_R8G8B8A8_SRGB --encode uastc \
    --layers 2048 --generate-mipmap albedo_page_0000.ktx2 png/*
  ```
  El equivalente UNORM para `surface`.
- Runtime:
  - BC7 si `EXT_texture_compression_bptc`; ASTC 4×4 si `WEBGL_compressed_texture_astc`; RGBA8 con
    `uastc_rgba8_*.wasm` si no hay compresión.
  - `compressedTexImage3D(TEXTURE_2D_ARRAY, level, internalFormat, w, h, layers, 0, blocks)`.
  - `MAX_ARRAY_TEXTURE_LAYERS` decide el tamaño de página (2.048 típico en desktop).
  - `textureGrad` con gradientes de la UV de la tarjeta; evita costuras por derivadas entre las 3 muestras.
- Presupuesto BC7/UASTC = 1 byte/píxel (16 B por bloque 4×4):

| Vista | Capas | Tile | Por atlas | 2 atlas/especie | 200 especies |
|---|---:|---:|---:|---:|---:|
| base 8×8 | 64 | 128 px | 1 MB | 2 MB | 400 MB |
| hero 12×12 | 144 | 256 px | 9 MB | 18 MB | 10 hero → 180 MB |
| far opcional 8×8 | 64 | 64 px | 0,25 MB | 0,5 MB | 100 MB |

Con mips, +33 %. En una 7900 XTX de 24 GB es holgado; el punto crítico es el número real de especies.

## 5. Shader

**Vertex**
1. `viewDirObj = rotateY(-yaw) * normalize(cameraPos - treePos)`.
2. Hemi-octa (Godot/tangram):
   ```glsl
   d.y = max(d.y, 0.001);
   d = normalize(d);
   vec3 o = d / (abs(d.x) + d.y + abs(d.z));
   vec2 uv = vec2(0.5 * (o.x + o.z + 1.0), 0.5 * (o.z - o.x + 1.0));
   ```
3. `g = uv * 7.0` (8×8); celda `floor`, `f = fract`; triángulo superior/inferior y pesos:
   - superior: `(1-f.y, f.x, f.y-f.x)`, frames `cell`, `cell+1,1`, `cell.0,1`
   - inferior: `(1-f.x, f.x-f.y, f.y)`, frames `cell`, `cell+1,0`, `cell+1,1`
4. Salidas `flat`: 3 índices de capa + 3 pesos; `v_lodFade`, `v_worldPos`, `v_viewRay`.

**Fragment**
- 3 `textureGrad` a `uAlbedo`, 3 a `uSurface`; mezcla ponderada; `discard` por alpha.
- Parallax: `uv += rayZW * (0.5 - depth) * depthScale`, clamp; re-muestrear con `textureGrad`.
- Normal: `n = normalize(tangent*n.x + binormal*n.y + cardNormal*n.z)`, con normal del atlas.
- Luz: mismo bloque GLSL que buildings (`SUN_DIR`, `SUN_COLOR`, `SKY_AMBIENT`, `GROUND_AMBIENT`) + SSS barato:
  `wrap = clamp((dot(n, sun)+0.5)/1.5,0,1)` y
  `sss = sssColor * pow(clamp(dot(-n,sun),0,1), 2.0) * 0.15`.
- `gl_FragDepth`: reconstruir el punto de la superficie con `depth` a lo largo del rayo y proyectarlo con
  `u_matrixRel`; `gl_FragDepth = clip.z/clip.w*0.5+0.5`. Se prueba en Hito 0; si el depth de MapLibre da
  artefactos, fallback al plano de la tarjeta con bias.
- Transición: `h_px` por altura proyectada; `mesh` si `> 64 px`, impostor si `< 56 px`; ventana de dithering
  con blue noise 64×64, `discard` complementario.
- Sombras: AO horneado + **contact shadow** instanced (quad radial sobre el terreno). Shadow map real se
  difiere: MapLibre no expone un receptor de sombras para capas custom.

## 6. Baker

1. Extraer especies por `FileDataID` único; medir cuántas son.
2. AO por vértice con `trimesh`/`embreex` (32–64 rayos hemisféricos); cachear por hash.
3. `moderngl` EGL + FBO MRT:
   - attachment 0: albedo + alpha;
   - attachment 1: normal objeto + depth + AO;
   - depth 24; alpha test; sin blending;
   - una vista por render (FBO de 128×128/256×256), readback y empaquetado en NumPy `(layers,h,w,4)`.
4. Alpha dilation BFS 4–8 px en RGB/alpha y en normal/depth/AO (referencia: `bleedAtlasEdges` de tangram).
5. Mips + `ktx create`; verificar con `ktx info` y un render de prueba.
6. Docker: stage/servicio `baker` separado con `libegl1`, `libgl1-mesa-dri`, `libgbm1`, `ktx` 4.4.2,
   `moderngl`, `trimesh`; `LIBGL_ALWAYS_SOFTWARE=1` y `EGL_PLATFORM=surfaceless`. No inflar el importer normal.
7. Escena de verificación: una página Vite con malla vs impostor lado a lado, misma cámara y luz; test de
   píxeles/SSIM y comparación visual.

## 7. Hitos verificables

| Hito | Entrega | Criterio de aceptación |
|---|---|---|
| **0. Spike** | 1 especie, 8×8, MRT, 2 KTX2, página de comparación | Se ve igual o mejor que la malla a 64–128 px; sin halos; KTX2 carga en BC7 |
| **1. Contrato + extracción** | `.wti`, `species/meta.json`, `index.json`, conteo de especies | Round-trip binario y tests; 207k instancias caben en ~6 MB; especies medidas |
| **2. Loader KTX2** | `ktx-parse` + transcoders + `TEXTURE_2D_ARRAY` + fallback | BC7/ASTC/RGBA8 según GPU; mips y capas correctas; test unitario |
| **3. Capa `foliage`** | Instancing, 3 vistas, parallax, `gl_FragDepth`, luz/SSS, LOD + blue noise | Todos los árboles visibles de lejos, sin popping; 60 fps de objetivo |
| **4. Híbrido 3D + sombras** | Malla cercana instanced, dithering, contact shadows, retirar follaje de WMB | Transición sin costura; edificios intactos; volumen de árboles reducido |
| **5. Bake masivo** | 0, 1, 2991; presupuesto real; docs y Caddy | Tiempo/VRAM medidos; `mise run test/check` verde; change archivado |

## 8. Decisiones pendientes de aprobación

1. **Páginas compartidas** de 2.048 capas (recomendado) vs un KTX2 por especie. Las páginas evitan ~6.000 draw
   calls; el contrato sigue teniendo `species/<hash>/`.
2. **128 px base / 256 px hero**; añadir tier 64 px solo si el conteo real de especies supera ~500.
3. **Hemisferio superior** como se pidió, con `viewLayout` versionado para añadir esfera completa sin tocar
   instancias (si se quiere street view, conviene hornear full sphere ya).
4. **AO con trimesh/embreex** (más dependencias, mejor calidad) vs aproximación por SSAO.
5. **Baker en imagen/servicio separado** para no inflar el importer.

## Apéndice: técnicas de árboles evaluadas

Los árboles de N64 casi nunca eran dibujos planos: eran **sprites pre-renderizados desde un modelo 3D**
mostrados como billboard, es decir, impostores. La diferencia moderna es que se hornean varias vistas, se
corrige el parallax, se filtran bien los mips y se selecciona la vista por dirección de cámara.

| Técnica | Qué es | Coste por árbol | Pros | Contras |
|---|---|---|---|---|
| Billboard simple | Quad que mira a cámara | 2 triángulos | Trivial, barato | Se nota el canto; popping al girar |
| Billboard cilíndrico | Quad que gira solo en Z | 2 triángulos | Ideal para mapas inclinados | Se aplana visto desde arriba |
| Cross-quads / fan | 2–3 planos cruzados | 4–6 triángulos | Clásico N64/PS1, robusto | Sin volumen real; canto visible de cerca |
| Impostor cilíndrico | Atlas de N vistas de yaw | 2 triángulos | 3D aparente, barato, sin canto | No cubre primera persona |
| **Impostor octaédrico** | Atlas de vistas en esfera/hemisferio | 2 triángulos | Volumen real desde cualquier ángulo; estándar moderno | Bake más caro; atlas más grande |
| Impostor con parallax | Quad + depth falso, ray-march | 2 triángulos + shader | Silueta y volumen convincentes de cerca | Shader más complejo; artefactos si el depth es malo |
| LOD híbrido | Malla cerca + impostor lejos | Variable | Lo mejor de ambos | Dos pipelines y transición fina |
| Nanite / geometría virtual | Clusterización y LOD automático en GPU | Variable | Sin LOD manual; todo 3D | Requiere WebGPU/UE; no viable en MapLibre WebGL2; el follaje alpha es su punto débil |
| Gaussian splatting | Nube de gaussianas | Muy alto | Fotorrealismo | No es un LOD, no ordena bien, carísimo para 207k árboles |

**Por qué se elige impostor octaédrico + malla cercana:** el impostor es el techo de LOD para follaje en todos
los motores; Nanite puede sustituir la malla cercana, pero un árbol a 2 km seguirá siendo un quad. Las
instancias son minúsculas (todos los árboles siempre cargados), el alpha cutout evita ordenar transparencias y
la malla 3D solo se dibuja dentro del radio de LOD cercano.

## Censo de especies (Hito 1, 2026-12-05)

Medición read-only con `scripts/count_species.py` y `scripts/census_foliage.py`, sobre los placements `MDDF`
deduplicados de los mapas 0, 1 y 2991:

| Métrica | Valor |
|---|---:|
| M2 únicos (FileDataID) | 4.403 |
| Paths de follaje/vegetación (`is_foliage_path`) | 785 |
| Con texturas alpha | 666 |
| Follaje con geometría sana (extensión ≥ 4 yd, 40–12.000 triángulos) | 483 |
| **Horneables con al menos una textura alpha local** | **483** |

**Corrección importante (2026-12-06):** el censo anterior daba 25 porque `CascStorage.read_fdid` resolvía el
FileDataID a la variante de locale preferida (enUS) y fallaba cuando esa variante no estaba instalada, aunque el
cliente (locale esMX) tuviera otra variante válida. El pipeline de `buildings` ya usaba `locate_local_fdids`, por eso
sacó 5.634 texturas sin problema. Ahora `read_fdid` prefiere la variante instalada y, si no, usa cualquiera presente
en los `.idx`; el censo vuelve a dar **483 de 483**. El cliente está completo para el follaje: no hace falta CDN.

**Decisión de presupuesto:** 483 especies a 128 px y 64 vistas = 30.912 capas → 16 páginas de 2.048 capas,
~1,4 GB de VRAM con BC7 y mips (dos atlas por página). El tier de 64 px solo haría falta si el conteo superara
~1.000 especies.

**Costo del censo:** 394 s de parseo filtrado por path más 184 s de escaneo de ADTs. Es un paso de I+D, no algo
que el import normal repita: el bake puede cachear la lista de especies horneables.

**Convención del atlas (corregida):** la codificación octaédrica es una **hemisfera superior alrededor de +Z**
(arriba). El spike original usaba +Y, lo que ponía una vista lateral en el centro y dejaba sin cubrir la mitad norte
de las direcciones. `hemi_decode` y el shader del visor usan ahora `x = u - v`, `y = -1 + u + v`, `z = 1 - |x| - |y|`
(centro = vista superior, borde = horizonte).

**Primer bake real (map 0, anterior):** 12 especies de árbol/arbusto, 72 tiles `.wti`, 1.455 instancias; página 0 de
768 capas, 16 MB albedo + 16 MB surface, 32,4 MB en el volumen. Caddy sirve `.ktx2`, `.wti` e `index.json`, con 204
para archivos faltantes. La capa `foliage` del visor ya existe: instancing, 3 vistas, parallax, `gl_FragDepth`, BC7
por el transcoder oficial de Basis Universal y `index.json` con el encuadre exacto (`centerZ`/`halfExtent`).



