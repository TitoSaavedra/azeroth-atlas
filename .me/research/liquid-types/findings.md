# Hallazgos: `LiquidType.db2` en WoW Forever (`1.60.1.71139`)

Fecha: 2026-12-03. Build del cliente: `1.60.1.71139` (producto `wowf`). Script: `scripts/probe_liquid_type.py`.

## Ubicación y formato en CASC

- **Archivo:** `dbfilesclient/liquidtype.db2` (FileDataID estándar `1371380`).
- **Tamaño:** `15 438` bytes, completamente legible en CASC **sin cifrado** (`tact_key_hash = 0`).
- **Cabecera WDC5:**
  - `magic = WDC5`, `version_num = 5`, `schema_string = 'WOWSTATIC_1_60_1_70399'`
  - `record_count = 57`, `field_count = 21`, `record_size = 40`, `string_table_size = 3766`
  - `table_hash = 0x6613bed3`, `layout_hash = 0xd1eceec9` (coincide exactamente con `WoWDBDefs` `LiquidType.dbd` para `1.60.1.71139`)
  - `min_id = 1`, `max_id = 1354`, `flags = 0x4` (usa `id_list` explícita al final de la sección, `id_list_size = 228` bytes), `section_count = 1`.
- **Codificación de color:** tanto `MinimapStaticCol` como `Color[0..2]` son enteros `uint32` little-endian en formato `0xAARRGGBB` (`#RRGGBB` en los bits bajos). En los tipos clásicos (IDs 1–21, 1174–1284, 1347–1349) `Color[0..2]` es `0x00000000` y solo se rellena `MinimapStaticCol`; en los tipos `PBRWater` (`MaterialID = 130`), `Color[0..2]` define la paleta de agua (superficial / profundo / niebla).

## Tabla de los 25 IDs presentes en `liquid.py` y el import

`SoundBank`: `0 = Water`, `1 = Ocean`, `2 = Magma`, `3 = Slime`.

| ID | Nombre (`Name`) | SoundBank | Mat | Flags | `MinimapStaticCol` | `Color[0..2]` (`#RRGGBB`) | Textura base (`Texture[0]`) |
|---:|---|---|---:|---:|---|---|---|
| `5` | Slow Water | 0: Water | 1 | `0x000f` | `#12A0D5` (`a=0x9F`) | `—` | `XTextures\river\lake_a.%d.blp` |
| `7` | Slow Magma | 2: Magma | 2 | `0x0078` | `#D06800` (`a=0xFF`) | `—` | `XTextures\lava\lava.%d.blp` |
| `1240` | PBRWater - Generic - Lake | 0: Water | 130 | `0x100f` | `#B6F4F5` (`a=0xFF`) | `#5FB7D4`, `#9BBFEC`, `#71B2DC` | `12fx_water_elwynn_foam_high.blp` |
| `1250` | PBRWater - Generic - Ocean | 0: Water | 130 | `0x140f` | `#B6F4F5` (`a=0xFF`) | `#B3DBC6`, `#48AAB0`, `#336D7C` | `12fx_water_elwynn_foam_high.blp` |
| `1267` | 10FX - Generic - Lava - Molten - Exterior - (0.3 Depth) | 2: Magma | 13 | `0x025b` | `#FF3A00` (`a=0xFF`) | `—` | `fx_lava_shallow_molten.blp` |
| `1268` | 1.60.0 FX - Fel - Generic - Bright - Puddle | 2: Magma | 13 | `0x0068` | `#26D000` (`a=0xFF`) | `—` | `felwood_deep.blp` |
| `1269` | 1.60.0 FX - Fel - Generic - Bright - Lake | 2: Magma | 13 | `0x0068` | `#26D000` (`a=0xFF`) | `—` | `felwood_deep.blp` |
| `1284` | 8SWA Tar Pits - (C60) | 2: Magma | 13 | `0x007e` | `#0D0F16` (`a=0xFF`) | `—` | `feldeeptar02.blp` |
| `1288` | PBRWater - Generic - River | 0: Water | 130 | `0x000f` | `#B6F4F5` (`a=0xFF`) | `#5FB7D4`, `#9BBFEC`, `#71B2DC` | `12fx_water_elwynn_foam_high.blp` |
| `1297` | PBRWater - Generic - Swamp - Green | 0: Water | 130 | `0x100f` | `#A89C1C` (`a=0xFF`) | `#B5AC7F`, `#8A995C`, `#63743D` | `c60fx_water_swamp_wave.blp` |
| `1306` | PBRWater - Winterspring - Hotspring | 0: Water | 130 | `0x100f` | `#9BD6F5` (`a=0xFF`) | `#7596E8`, `#57A9FF`, `#65A5DB` | `12fx_water_elwynn_foam_depth.blp` |
| `1313` | PBRWater - Generic - Swamp - Brown | 0: Water | 130 | `0x100f` | `#B2891E` (`a=0xFF`) | `#B5AC7F`, `#8A995C`, `#63743D` | `c60fx_water_swamp_wave_dull.blp` |
| `1319` | PBRWater - Generic - SpringWater - Forest | 0: Water | 130 | `0x100f` | `#B6F4F5` (`a=0xFF`) | `#5DB6D4`, `#9CCBFF`, `#3D8EC1` | `12fx_water_elwynn_foam_high.blp` |
| `1320` | PBRWater - Teldrassil - City | 0: Water | 130 | `0x000f` | `#B6F4F5` (`a=0xFF`) | `#5DB6D4`, `#87BEFF`, `#2A85C1` | `12fx_water_elwynn_foam_high.blp` |
| `1324` | PBRWater - Generic - Lake - Forest | 0: Water | 130 | `0x100f` | `#B6F4F5` (`a=0xFF`) | `#5FB7D4`, `#9BBFEC`, `#71B2DC` | `12fx_water_elwynn_foam_high.blp` |
| `1325` | PBRWater - Generic - Lake - Large | 0: Water | 130 | `0x100f` | `#B6F4F5` (`a=0xFF`) | `#5FB7D4`, `#9BBFEC`, `#71B2DC` | `12fx_water_elwynn_foam_high.blp` |
| `1337` | PBRWater - Feralas | 0: Water | 130 | `0x000f` | `#B6F4F5` (`a=0xFF`) | `#A1C8DB`, `#50AF7E`, `#2D735F` | `12fx_water_elwynn_foam_high.blp` |
| **`1338`** | **PBRWater - Tanaris - Sandy Puddle** | **0: Water** | **130** | `0x020f` | **`#8E5D27`** (`a=0xFF`) | **`#DCD7C6`, `#E9CDB2`, `#D5A67C`** | `12fx_water_elwynn_foam_high.blp` |
| **`1339`** | **PBRWater - Desolace** | **0: Water** | **130** | `0x000f` | **`#8E5D27`** (`a=0xFF`) | **`#DCD7C6`, `#906C48`, `#C48543`** | `12fx_water_elwynn_foam_high.blp` |
| **`1340`** | **PBRWater - Generic - Lake - Dirty** | **0: Water** | **130** | `0x100f` | **`#AA7F3C`** (`a=0xFF`) | **`#DCD7C6`, `#F8C390`, `#C4925C`** | `12fx_water_muddy_foam_rim.blp` |
| `1343` | PBRWater - Generic - SpringWater - ClearSkies | 0: Water | 130 | `0x100f` | `#B6F4F5` (`a=0xFF`) | `#5DB6D4`, `#9CCBFF`, `#3D8EC1` | `12fx_water_elwynn_foam_high.blp` |
| `1345` | PBRWater - Fel Tainted - Small Puddle | 0: Water | 130 | `0x100f` | `#007F09` (`a=0xFF`) | `#4C9E58`, `#00FF13`, `#625519` | `12fx_water_elwynn_foam_high.blp` |
| `1347` | 1.60.0 FX - Fel - Generic - Bright - Pond | 2: Magma | 13 | `0x0068` | `#26D000` (`a=0xFF`) | `—` | `felwood_deep.blp` |
| `1348` | 1.60.0 FX - Fel - Generic - Bright - Lake - 02 | 2: Magma | 13 | `0x0068` | `#26D000` (`a=0xFF`) | `—` | `felwood_deep.blp` |
| `1349` | 1.60.0 FX - Fel - Generic - Bright - Puddle - 02 | 2: Magma | 13 | `0x0068` | `#26D000` (`a=0xFF`) | `—` | `felwood_deep.blp` |

## Hallazgos clave y sorpresas

1. **`1338`, `1339` y `1340` sí son agua (`SoundBank = 0: Water`, `MaterialID = 130`), pero marrón/arenosa:**
   - `1338` (`PBRWater - Tanaris - Sandy Puddle`): charcos arenosos/barrosos de Tanaris (`#8E5D27` en minimapa, paleta `#DCD7C6 / #E9CDB2 / #D5A67C`).
   - `1339` (`PBRWater - Desolace`): agua turbia de Desolace (`#8E5D27` en minimapa, paleta `#DCD7C6 / #906C48 / #C48543`).
   - `1340` (`PBRWater - Generic - Lake - Dirty`): lagos fangosos (`#AA7F3C` en minimapa, textura `12fx_water_muddy_foam_rim.blp`).
   - En el mapa web, hacerlos transparentes contra un océano azul uniforme puede chocar visualmente (o conviene teñir la capa de agua según el `LiquidType` / `Color[1]`).
2. **Bug de clasificación detectado en `1284` (`8SWA Tar Pits - (C60)`):**
   - Actualmente `1284` está en `TRANSPARENT_LIQUID_TYPES` porque en el minimapa se veía casi negro (`#0D0F16`), pero en `LiquidType.db2` es **pozo de brea/alquitrán** (`SoundBank = 2: Magma`, `MaterialID = 13`, textura `xtextures\fel\feldeeptar02.blp`). Debe quedarse opaco (no es agua).
3. **Líquidos Fel (`1268`, `1269`, `1347`, `1348`, `1349` vs `1345`):**
   - Los 5 primeros (`1.60.0 FX - Fel - Generic - Bright - *`) usan `SoundBank = 2 (Magma)` y `MaterialID = 13` (shader de lava con color verde neón `#26D000`), por lo que haberlos dejado opacos en `liquid.py` fue correcto.
   - `1345` (`PBRWater - Fel Tainted - Small Puddle`) sí es `SoundBank = 0 (Water)`, `MaterialID = 130`, pero teñido verde tóxico (`#007F09` / `#00FF13`). Conviene decidir si permanece opaco (para conservar su tinte verde en el minimapa) o se renderiza con su color real en la capa de agua.
4. **Otros IDs en el DB2 (57 totales):**
   - El DB2 completo tiene solo 57 filas e incluye variantes nuevas de WoW Forever (`1251/1279 SkyElfLand`, `1287/1296 Darkspear Islands`, `1341 Fel Tainted - Lake`, `1344 Stormwind - Canals`, `1350 Orgrimmar`, `1354 PBRWater - WMO - Interior - Murky`) que pueden mapearse dinámicamente desde `LiquidType.db2` en lugar de listas hardcodeadas.

---

## Hallazgos: separación río/lago/océano en `MH2O` y dirección de flujo de ríos (`2026-12-04`)

Fecha: 2026-12-04. Build del cliente: `1.60.1.71139` (producto `wowf`). Script: `scripts/probe_river_flow.py`.
Cobertura medida: escaneo completo de los `736` ADTs poblados de `azeroth` (`591` con `MH2O`, `103 303` instancias) y `988` ADTs de `kalimdor` (`757` con `MH2O`, `130 612` instancias), más `LiquidType.db2` y `LiquidObject.db2`.

### 1. Cómo separa el cliente ríos, lagos y océano en `LiquidType.db2` y `LiquidObject.db2`

- **`LiquidType.db2` no contiene ningún campo de dirección de flujo (ni vector 2D ni ángulo).**
- **Diferencias reales entre `1288` (River), `1240` (Lake) y `1250` (Ocean) en `LiquidType.db2` (`MaterialID = 130`, `SoundBank = 0`):**
  - **`Flags`:**
    - `1288` (`PBRWater - Generic - River`): `0x000f` (sin bit `0x1000` ni `0x0400`; igual que `5` Slow Water, `1320`, `1337`, `1344` Stormwind Canals).
    - `1240` (`PBRWater - Generic - Lake`), `1319`, `1324`, `1325`, `1343`, `1350`: `0x100f` (bit `0x1000` activo).
    - `1250` (`PBRWater - Generic - Ocean`): `0x140f` (bits `0x1000` + `0x0400` activos).
  - **`Float[0..37]` (col 18, 38 floats de parámetros `PBRWater`):** entre `1240` (Lake) y `1288` (River), 33 de los 38 floats son idénticos y solo cambian 5 escalares de ola/espuma (`Float[7]=0.84 vs 0.92`, `Float[9]=1.0 vs 1.2`, `Float[11]=0.45 vs 0.0`, `Float[13]=1.6 vs 0.444`, `Float[25]=0.5 vs 0.35`). `col20` (`Float[4]`) es idéntico en ambos (`[0.0064, 0.1649, 2.5851, -1.735]`) y solo cambia en `1250` Ocean (`[0.0063, 0.0851, 2.6806, -1.7513]`).
- **`LiquidObject.db2` (`57` filas, IDs `5921..21528`, FDID `1308058`):**
  - Aunque `LiquidObject.db2` sí posee columnas `FlowDirection` (grados, p. ej. `90`, `112`, `180`, `250`, `280`) y `FlowSpeed`, el cliente `wowf` recortó la tabla a 57 filas mientras que los ADTs siguen referenciando IDs históricos/modernos:
    - En **Azeroth**: `160` `LiquidObjectID >= 42` distintos en `MH2O`, de los cuales **solo 8** existen en `LiquidObject.db2` (`152` ausentes, incluidos `42`, `5946`, `5962`, `20340`, `20355`).
    - En **Kalimdor**: `197` `LiquidObjectID >= 42` distintos en `MH2O`, de los cuales **solo 21** existen en `LiquidObject.db2` (`176` ausentes).
  - Por tanto, **`LiquidObject.db2` no sirve como fuente completa de `FlowDirection`/`FlowSpeed` para los ADTs del cliente**.

### 2. Qué `liquid_type` aparecen en `MH2O` en ríos, lagos y océano reales

- **Océano (`1250`):** separación 100% limpia y exclusiva para mar/playas a cota `0.00`.
  - Azeroth: `95 129` instancias en `459` ADTs (`5 967 490` celdas), `LO = 42`, `0.0%` con pendiente.
  - Kalimdor: `125 325` instancias en `585` ADTs (`7 856 585` celdas), `LO = 42`, `0.0%` con pendiente.
- **Ríos vs lagos en `MH2O`:** **NO están separados limpiamente por `liquid_type`.** Muchos ríos reales usan `1240` (Lake) o `1319` (SpringWater - Forest), o mezclan capas `1240` + `1288`:
  - **Distribución global de agua interior:**
    - **Azeroth:** `1325` Lake Large (`2013` inst, `29` ADTs), `1240` Lake (`1911` inst, `81` ADTs), `1288` River (`1789` inst, `70` ADTs), `1297` Swamp Green (`1506` inst, `25` ADTs), `1343` SpringWater ClearSkies (`603` inst, `16` ADTs), `1324` Lake Forest (`97` inst, `3` ADTs), `1319` SpringWater Forest (`80` inst, `5` ADTs), `1313` Swamp Brown (`61` inst, `4` ADTs).
    - **Kalimdor:** `1313` Swamp Brown (`1165` inst, `15` ADTs), `1319` SpringWater Forest (`1013` inst, `51` ADTs), `1240` Lake (`793` inst, `48` ADTs), `1297` Swamp Green (`417` inst, `10` ADTs), `1337` Feralas (`389` inst, `16` ADTs), `1339` Desolace (`204` inst, `9` ADTs), `1343` SpringWater ClearSkies (`192` inst, `7` ADTs), `1340` Lake Dirty (`166` inst, `7` ADTs), `1288` River (`164` inst, `10` ADTs), `1320` Teldrassil City (`156` inst, `4` ADTs), `5` Slow Water (`138` inst, `9` ADTs).
  - **Casos reales medidos:**
    - **Río Elwynn–Westfall–Duskwood (`azeroth_30..34, 48..53`):**
      - `azeroth_32_49` (norte de Elwynn): `1324` Lake Forest (`60` inst) + `1288` River (`15` inst, `lo=20340`, bajando hacia `S` de `70.4 -> 57.6`).
      - `azeroth_31_49` (bajada a Westfall): **100% `1240` Lake (`34` inst, `lo=5962`)** pese a tener cascadas con fuerte pendiente (`71.6 -> 33.4` hacia `SW`).
      - `azeroth_30_50`, `31_50`, `32_50`, `31_51..53`: **doble capa superpuesta** en los mismos chunks: `layer 0` = `1240` plano (`21.23`, `lo=5946`) y `layer 1` = `1288` (`21.24..21.28`, `lo=20355`). En `30_53` (`lo=6005`) cae al mar `1250` (`61.36 -> 48.69 -> 0.0`).
    - **Río Southfury (`kalimdor_36..39, 26..34`, Durotar / Barrens / Ashenvale):**
      - Cabecera en Ashenvale (`36_26`, `36_27`, `37_27`): **100% `1319` (`SpringWater - Forest`)**, con pendiente en casi todos los chunks (`12/31`, `43/44`, `65/65`), bajando de `244.2 -> 92.8`.
      - Tramo medio/bajo entre Durotar y Barrens (`38_27..28`, `39_28..33`, `36_33..34`): **usa `1240` (`Lake`)** bajando en escalones (`92.8 -> 37.6 -> 25.3 -> 17.8 -> 15.5`, hasta desembocar en `39_33` al océano `1250` a `0.0`). **Cero instancias de `1288` en el Southfury.**
    - **Lagos reales:**
      - Crystal Lake / Stonecairn en Elwynn (`33_49`, `34_49`, `33_50`): lagos planos en `1240` (`65.5` / `38.5`), mientras que sus desagües/cascadas usan `1288` (`lo=20347`, bajando hacia `S`/`SE`).
      - Loch Modan (`37_40..42`, `38_40..42`): `1325` (`Lake - Large`) plano a cota `297.6`, con afluentes en `1319`.

### 3. `LVF`, `UVMap` y alturas en `MH2O` para calcular la dirección del flujo

- **Todos los tipos de agua (`1288`, `1240`, `1324`, `1325`, `1319`, `1343`, `1297`, `1313`, `1320`, `1337`, `1338`, `1339`, `1340`, `1345`, `1250`, `5`) tienen `bytes_per_vertex = 5` (`LVF 0`: `height_map` 4B `float` + `depth_map` 1B `uint8`).**
- **Ninguna instancia de agua en Azeroth ni en Kalimdor trae `UVMap` (`LVF 1` o `3`).**
  - Las únicas instancias con `UVMap` en todo el escaneo son **lava y fel/tar**: `7` Slow Magma en Azeroth (`114` inst, `BPV=8`, `LVF 1`) y `1267/1268/1269/1284/1347/1348/1349` en Kalimdor (`446` inst, `BPV=9`, `LVF 3`).
- **Pendientes en `min_height_level` / `max_height_level` y `height_map`:**
  - En `1288` (River):
    - **Azeroth:** `574 / 1789` (`32.1%`) tienen `max_height - min_height > 0.01` (`429` suave `0.01..0.5`, `69` moderada `0.5..2`, `76` fuerte `> 2`), y `304 / 1789` presentan gradiente medible en los vértices activos de `height_map` (`> 0.005` yd/tile). El `67.9%` (`1215 / 1789`) son planos dentro de su chunk.
    - **Kalimdor:** `21 / 164` (`12.8%`) tienen pendiente en cabecera (`20 / 164` con gradiente en `height_map`).
  - **Importante al leer `height_map`:** los vértices que no pertenecen a ninguna celda activa del `exists` bitmap contienen `0.0`, por lo que cualquier cálculo de gradiente debe filtrar solo los vértices adyacentes a celdas activas.
  - **Conclusión práctica para el flujo en el mapa web:**
    - `UVMap` no existe en agua (`0` casos) y `LiquidObject.db2` está truncado (`152/160` IDs faltantes en Azeroth).
    - **La señal real disponible en el cliente para inferir la dirección de corriente es la altura (`height_map` + `min/max_height`):**
      1. En tramos con pendiente (`~32%` de `1288` en Azeroth, y también en ríos marcados como `1240` o `1319`), el gradiente local de `height_map` dentro del chunk apunta directamente aguas abajo (`S`, `SW`, `SE`, `E`, verificable en Elwynn–Westfall y cabecera de Southfury).
      2. En tramos escalonados/planos entre cascadas (p. ej. Southfury bajo `37.6 -> 17.8 -> 0.0`), la dirección debe resolverse por **flujo geodésico / descenso de altura entre chunks y ADTs conectados** (grafo de agua desde cotas altas hacia cotas bajas y hacia el océano `h = 0.0`, usando la máscara de agua conectada), no solo por `liquid_type == 1288` ni por el gradiente aislado de un chunk plano.
