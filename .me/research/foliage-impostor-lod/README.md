# Follaje impostor LOD — estado y spike (Hito 0)

## Estado (2026-12-05)

- **Hito 0 aprobado** por el owner. Arriba: un árbol real de Elwynn
  (`elwynntreecanopy01`, M2 `189927`) horneado a dos arrays de 64 capas.
- **Hito 1 (parcial)**: contrato `WTI1` en `importer/src/wowmap_import/foliage.py`, helper RTC en
  `web/src/map/foliage-rtc.ts` y censo de especies.
- **Pendiente Hito 1b**: promover el baker a `importer/`, empaquetar páginas KTX2 y escribir
  `/tiles/foliage/index.json` + los `.wti` por ADT.
- **Pendiente Hito 2**: loader KTX2/BC7 propio (`ktx-parse` + transcoder Khronos), sin Three.
- **Pendiente Hito 3**: capa `foliage` en MapLibre (instancing, 3 vistas, parallax, `gl_FragDepth`, LOD).
- **Pendiente Hito 4/5**: malla 3D cercana + dither + sombras, y bake masivo de mapas 0/1/2991.

## Censo de especies

| Métrica | Valor |
|---|---:|
| M2 únicos (maps 0/1/2991) | 4.403 |
| Paths de follaje/vegetación | 785 |
| Con alpha | 666 |
| Follaje con geometría sana | 483 |
| **Horneables con textura local** | **25** |

Con 25 especies, 128 px y 64 vistas: ~67 MB de VRAM con mips, una página de 2.048 capas. El tier de 64 px se
activa si el conteo horneable se acerca a ~500 (por ejemplo, si se descargan las texturas remotas). Scripts:
`scripts/count_species.py` y `scripts/census_foliage.py`.

El clasificador `is_foliage_path` es obligatorio: sin él, 190 modelos con alpha entran como “follaje”, pero
incluyen faroles, carteles y cajas. El test `--limit 3` selecciona árboles de Elwynn y hornea la página 0.

**Bake real de map 0:** 12 especies de árbol/arbusto, 72 tiles `.wti`, 1.455 instancias; página 0 de 768 capas,
16 MB por atlas, 32,4 MB en el volumen `wowmap-tiles`. Caddy sirve `.ktx2`/`.wti`/`index.json` y responde 204
para archivos faltantes.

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
