# Hito 0 — spike de impostor de follaje

Un árbol real de Elwynn (`elwynntreecanopy01`, M2 `189927`) horneado a dos arrays de 64 capas:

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
