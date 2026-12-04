# Findings: how much 2D detail the client really has

Date: 2026-11-29. Client build 1.60.1.71139. Probe: `scripts/texture_sizes.py`.

## Ready-made images per ADT (533 yards)
| MAID slot | What it is | Size |
|---|---|---|
| `minimap_texture` | The in-game minimap. It shows the ground plus buildings, trees, water and baked shading | **512 × 512** |
| `map_texture` | A baked ground texture for distant terrain: ground only, with no water, buildings or shading | 512 × 512 |
| `map_texture_n` | Its normal map | 256 × 256 |

Checked on ADTs 32_48 and 35_26. The minimap is already the best ready-made image, about 1 yard per pixel, which is
what we use. wowforevermap's terrain tiles are also one ADT per 512 px tile.

## Getting more detail
The only real source is to **bake the ground ourselves from the terrain texture layers** (`tex0`: tileset textures
plus 64 × 64 alpha maps per chunk) at 2048 or 4096 px per ADT, then shade it with the heights. This gives sharper
ground, but it has no buildings, trees or water, which only the minimap has. Those would have to be layered on top
(the planned water layer and low-poly buildings). It is a sizable piece of work: alpha map decoding, layer blending,
shading, and 4 to 64× more tile storage.

## The square cut-outs
The straight-edged black squares are not in the game. They are ADTs that don't exist (open sea or void). The client
ships no minimap there, and our map shows the plain background. In game the ocean simply continues. Fix: draw a sea
layer under the tiles (the animated water planned in the mission), so continents end at the coastline and not at ADT
squares.

---

## Bake Full HD desde `_tex0.adt` + root `.adt` (2026-12-03)

Fecha: 2026-12-03. Build del cliente: `1.60.1.71139` (`wowf`). Script: `scripts/probe_tex0_hd.py`.

### Cobertura y formato medido en WDT / `_tex0.adt` / root `.adt`
- **Cobertura WDT (`MAID`):** tanto `azeroth.wdt` (`775971`, 736 ADTs) como `kalimdor.wdt` (`782779`, 988 ADTs) tienen `tex0_adt` y `root_adt` en **el 100 % de los 1 724 slots poblados**. Ambos WDT tienen `MPHD_flags = 0x3ca` (`adt_has_mccv` + `adt_has_height_texturing` + `wdt_has_maid`).
- **Estructura de `_tex0.adt` (sin `MTEX`):**
  - Usa **`MDID`** (lista de FileDataIDs de texturas diffuse `*_s.blp`) y **`MHID`** (height textures, todo ceros en los 3 ADTs probados), además de `MAMP = 0`. No hay `MTEX` ni `MCSH` (shadow map) en ninguno de los 3 ADTs.
  - En los 3 ADTs inspeccionados (`azeroth_32_48`, `azeroth_31_53`, `kalimdor_36_32`), todos los 256 `MCNK` tienen capas `MCLY`:
    - `azeroth_32_48` (Elwynn): promedio **3.49** capas/chunk (min 2, máx 4); `MCAL` **4 096 bytes** (`64×64` 8-bit big alpha) en las 637 capas alpha (636 RLE `0x300` + 1 sin comprimir `0x100`).
    - `azeroth_31_53` (Stranglethorn): promedio **3.61** capas/chunk (min 1, máx 4); `MCAL` **4 096 bytes** en las 667 capas alpha (664 `0x300` + 3 `0x100`).
    - `kalimdor_36_32` (Durotar): promedio **3.75** capas/chunk (min 2, máx 5); `MCAL` **4 096 bytes** en las 705 capas alpha (687 `0x300` + 18 `0x100`).
- **Root `.adt` (alturas y shading):**
  - Los **256 / 256 `MCNK`** de los 3 ADTs contienen **`MCVT`** limpio (`145` floats, 0 NaNs), **`MCNR`** (448 bytes de normales) y **`MCCV`** (`145` colores BGRA de vertex shading).
- **Texturas `MDID` (`BLP`) y trampa crítica en `RootFile`:**
  - Las texturas `MDID` apuntan a variantes `*_s.blp`, donde **RGB contiene el diffuse** y el canal Alpha contiene el mapa especular/rugosidad (verificado en `elwynngrassbase_s.blp` vs `elwynngrassbase.blp`: mismo promedio RGB `(91.0, 104.4, 2.2)`, alpha `23.5` vs `255.0`). Al hacer el bake de terreno se debe descartar el canal alpha del BLP y convertir a RGB.
  - **Descubrimiento clave de CASC (`wowread/root.py`):** casi todas las texturas `tileset/*.blp` tienen **2 registros en `RootFile` (`TSFM`)** con las mismas `locale_flags = 0x173f6`: uno con `content_flags = 0x12080001` (variante high-res/bajo demanda que **no** está en los índices locales y falla con `MissingFileError`) y otro con `content_flags = 0x12080000` (estándar **`256×256`**, 88 580 B, presente localmente y sin cifrar). `RootFile.resolve()` hoy se queda con el primer bloque por locale; al resolver `MDID` filtrando por presencia en el índice local, **27 / 27** BLPs de los 3 ADTs y **252 / 252** BLPs únicos muestreados en 173 ADTs (10 % del mundo) decodifican con **0 errores** (`256×256`, salvo `tileset/generic/black_s.blp` que es `128×128`).

### Viabilidad real: `1024 px` vs `2048 px` por ADT
- Cada ADT tiene `16×16` chunks y un `MCAL` de `64×64` por chunk → resolución nativa exacta del splatmap = `16 × 64 = 1024 × 1024 px` por ADT (`~0.52 yardas/px`), con cada textura `256×256` repitiéndose típicamente varias veces por chunk (`1024–2048 px` efectivos).
- **`1024 × 1024` px/ADT (zoom 8, recomendado para 2D):** coincide 1:1 con el tamaño del `MCAL` (`64 px/chunk`), duplica linealmente la nitidez respecto al minimapa actual (`512 px`), evita interpolar en exceso el alpha map y mantiene el coste bajo.
- **`2048 × 2048` px/ADT (zoom 9):** solo aporta nitidez extra dentro de la textura diffuse repetida (`256×256` tiled), pero el `MCAL` de transiciones (`64×64`) ya queda reescalado `2×` (sin detalle real adicional en bordes de caminos/rocas) y **cuadruplica** el coste de CPU, I/O y almacenamiento frente a `1024 px`. Solo vale la pena si también se quiere zoom 9 ultra cercano.

### Combinación con edificios, árboles y sombreado
- `_tex0.adt` + `MCVT`/`MCNR`/`MCCV` solo producen **terreno desnudo** (sin edificios WMO, árboles M2, puentes ni caminos de objetos).
- **Cómo combinarlos:**
  1. **Sombreado del terreno:** calcular iluminación direccional con `MCNR` + `MCCV` (vertex shading del root `.adt`) para recuperar el relieve y tinte de zona sin depender de `MCSH` (ausente).
  2. **Edificios y árboles:**
     - **Opción A (recomendada a mediano plazo, alineada con `3d-technique` / `lod-buildings`):** mantener el terreno HD en 2D/3D limpio y renderizar **WMOs (edificios) + M2 grandes** en la capa 3D/vectorial encima (o proyectar sus huellas/siluetas top-down). Así el usuario ve los tejados nítidos al hacer zoom en lugar de píxeles estirados del minimapa de 512 px.
     - **Opción B (híbrida transitoria / fallback):** no mezclar el minimapa de 512 px sobre el terreno HD (emborronaría el suelo); si aún no están los edificios 3D, seguir sirviendo el minimapa `512 px` hasta zoom 7 y usar el bake HD solo como capa base cuando los edificios estén listos.

### Estimación de tiempo y espacio (1 724 ADTs)
- **Lectura CASC medida:** leer `root + tex0` toma `~220 ms/ADT` en frío (1 hilo); leer/decodificar los ~7–16 BLPs únicos del ADT toma `~1.2–1.4 s` la primera vez, pero el **cache compartido de ~250–400 BLPs únicos** amortiza el I/O de BLPs a prácticamente **0 ms/ADT** en el import completo.
- **Tiempo total estimado (con `numpy` / `Pillow` vectorizado, 8 workers en paralelo):**
  - Bake por ADT (`1024 px`): `~40–80 ms` CPU + WebP encode → **~1.5–3 minutos** para los 1 724 ADTs + pirámide.
  - Bake por ADT (`2048 px`): `~150–300 ms` CPU + WebP encode → **~6–12 minutos** para los 1 724 ADTs + pirámide.
- **Espacio en disco estimado (WebP `quality=85`, +33 % por la pirámide superior `z0..zmax-1`):**
  - Actual (`512×512`, zoom 7): ~42 KB/tile en muestra → **~95–120 MB** total.
  - **`1024×1024` (zoom 8):** ~90–140 KB/tile (más detalle que el minimapa reescalado) → **~210–320 MB** total (1 724 tiles base + ~575 tiles de pirámide, asumiendo que `z0..z7` conservan `512 px` o `1024 px`).
  - **`2048×2048` (zoom 9):** ~210–350 KB/tile → **~500–800 MB** base + pirámide (si los tiles de salida se mantienen en `512×512` WebP subdivididos en `4×4` por ADT, serían `27 584` archivos base + pirámide).

