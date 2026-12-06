# Follaje impostor LOD — estado y spike (Hito 0)

## Estado (2026-12-06)

- **Hito 0 aprobado** por el owner. Arriba: un árbol real de Elwynn
  (`elwynntreecanopy01`, M2 `189927`) horneado a dos arrays de 64 capas.
- **Hito 1 (hecho)**: contrato `WTI1`, helper RTC, censo, CLI `foliage`, baker y `.wti` por ADT.
- **Hito 2 (hecho)**: loader KTX2/BC7 propio con el transcoder oficial de Basis Universal
  (`web/src/map/ktx2.ts`), sin Three en el bundle.
- **Hito 3 (en curso)**: capa `foliage` en MapLibre con instancing, 3 vistas, parallax y `gl_FragDepth`; falta el
  LOD por píxeles + dither y el presupuesto de FPS/VRAM.
- **Pendiente Hito 4/5**: malla 3D cercana + sombras de contacto, quitar árboles del `WMB2`, baker Docker y cierre.

## Censo de especies

| Métrica | Valor |
|---|---:|
| M2 únicos (maps 0/1/2991) | 4.403 |
| Paths de follaje/vegetación | 785 |
| Con alpha | 666 |
| Follaje con geometría sana | 483 |
| **Horneables con textura local** | **483** |

El censo anterior daba 25 por un bug del resolutor: `read_fdid` elegía la variante de locale preferida (enUS) y
fallaba si no estaba instalada, aunque el cliente esMX tuviera otra variante válida. Corregido en
`wowread/storage.py`; ahora el censo da 483 de 483. Con 483 especies, 128 px y 64 vistas son 30.912 capas, 15
páginas de 2.048 y ~1,4 GB de VRAM con BC7 y mips. Scripts: `scripts/count_species.py` y
`scripts/census_foliage.py`.

El clasificador `is_foliage_path` es obligatorio: sin él, 190 modelos con alpha entran como "follaje", pero
incluyen faroles, carteles y cajas. El test `--limit 3` selecciona árboles de Elwynn y hornea la página 0.

**Bake completo (2026-12-06):** mapas 0, 1 y 2991; 472 especies tras validar mallas (11 se descartan por tener
más de 4 texturas), 15 páginas de 2.048 capas, ~44,8 MB por atlas y página (~1,4 GB en total). El visor ya dibuja
la capa `foliage` con BC7 y profundidad correcta; la validación visual final en Elwynn/Duskwood queda pendiente de
publicar el bake.

## KTX2 del spike

- `albedo.ktx2`: `RGBA8_SRGB`, RGB albedo + A alpha, UASTC, 8 mips.
- `surface.ktx2`: `RGBA8_UNORM`, RG normal en **espacio de tarjeta** (`z >= 0`), B depth lineal, A AO.

Los KTX2 se validan con `ktx validate`. El visor del spike usa `albedo.bin`/`surface.bin` (RGBA8) para
aislar el shader de impostor; el loader KTX2/BC7 es el Hito 2. Los artefactos están en `web/public/spike/` y
no se versionan (datos del cliente).

## Reproducir

```powershell
$env:LIBKTX_LIB_DIR = "C:\ruta\a\KTX-Software\bin"
uv run --project importer --with moderngl --with pyktx `
  python .me/research/foliage-impostor-lod/scripts/bake_spike.py --fdid 189927
pnpm --filter web dev
```

Abrir `http://127.0.0.1:5173/spike/impostor.html`.

## Notas del spike

- Normal de tarjeta: el baker transforma cada normal de cara al basis `(right, up, forward)` de la vista y la
  invierte si `z < 0`; el shader reconstruye `z = sqrt(1 - x² - y²)`.
- Mips de `surface`: peso = alpha de albedo del nivel fuente; la normal se renormaliza y depth/AO se promedian
  con el mismo peso.
- El atlas de albedo usa 2 texturas M2 empaquetadas en una rejilla 2×2 y UVs remapeadas; así la malla y el
  impostor comparten una sola textura.
- Three.js solo se usa en esta página de desarrollo (`devDependency`); no entra al bundle de la app.
- `mise run check` no incluye `web/spike`; es un arnés de validación visual, no producción.

## Verificación headless del visor (2026-12-06)

La capa se comprobó sin navegador manual con Edge + `playwright-core`:

1. `npm i playwright-core` en una carpeta temporal (no en el repo).
2. `chromium.launch({ executablePath: <ruta a msedge.exe> })` con `--ignore-gpu-blocklist`; D3D11 real,
   `EXT_texture_compression_bptc` disponible.
3. `addInitScript` pone `localStorage['wowmap.style'] = 'realistic'` (los árboles solo se dibujan en ese estilo).
4. Esperar `window.__wowmap` (hook solo de desarrollo en `world-map.ts`), hacer `jumpTo` al punto y capturar.

Capturas de referencia: Elwynn en `(74.53, 44.06)`, zoom 8-10, pitch 45-55. El centro de la vista "Reinos del Este"
está en `(74.53, 13.92)`; el zoom máximo real del mapa es 10 (por eso `FOLIAGE_MIN_ZOOM` es 8, no 10,5).
