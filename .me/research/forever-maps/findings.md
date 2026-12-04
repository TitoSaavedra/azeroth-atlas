# Hallazgos: Mapas de WoW Forever e islas aisladas (`1.60.1.71139`)

Fecha: 2026-12-04. Cliente: producto `wowf`, build `1.60.1.71139` (`esMX` local). Script: `scripts/probe_forever_maps.py`.

## 1. Formato y legibilidad de los DB2 en CASC

- **`dbfilesclient/map.db2` (FDID `1349477`):**
  - Cabecera WDC5: `schema='WOWSTATIC_1_60_1_70399'`, `layout_hash=0xd43afac3`, `record_count=81` (`min_id=0`, `max_id=3218`, `flags=0x4`), `4` secciones.
  - **Sección 0 (`73` registros):** completamente legible **sin cifrado** (`tact_key_hash=0x0`, bloques BLTE 0 y 1 en modo `Z`).
  - **Secciones 1–3 (`8` registros: `2 + 5 + 1`):** cifradas con TACT (`tact_key_hash != 0`, bloques BLTE 2–4 en modo `E`).
  - Nota técnica de WDC5 multi-sección: en archivos WDC5 con `section_count > 1`, los punteros de cadenas inline siguen usando como base virtual `header.record_count * header.record_size` (`81 * 44`), por lo que en `Section[0]` la posición real en la tabla de cadenas se obtiene restando ese tamaño virtual.
- **`dbfilesclient/uimap.db2` (FDID `1957206`):**
  - 100% legible **sin cifrado** (`WDC5`, `layout_hash=0xdb51d55f`, `60` registros, 1 sección).
- **`dbfilesclient/uimapassignment.db2` (FDID `1957219`):**
  - 100% legible **sin cifrado** (`WDC5`, `layout_hash=0xc9cc8dfb`, `61` registros, 1 sección).

## 2. Mapas nuevos de WoW Forever (`map_id >= 2000`)

### 2.1. Mapas de mundo abierto (`InstanceType == 0`) y `Islas Lanza Negra` (`InstanceType == 3`)

En los `73` registros descifrables de `Map.db2`, el directorio interno (`Directory`) coincide con el `map_id` (`world/maps/<id>/<id>.wdt`). Los mapas de mundo abierto nuevos (más `2997`, que aunque tiene `InstanceType=3` figura como zona insular en `UiMap`) son:

| `map_id` | `Directory` | `MapName` (`esMX`) | `InstanceType` | `WdtFDID` | ADTs en `MAID` | ADTs con tierra (`z > 0.5m`) | Footprint (`min_x..max_x, min_y..max_y`) | Observaciones / `AreaID`s principales |
|---:|---|---|---:|---:|---:|---:|---|---|
| `2868` | `2868` | Tierras de la Peste del Este (fase de la banda escarlata) | `0:OpenWorld` | `6402491` | `12` | `12` | `40..43, 26..29` | Fase de EPL/Nuevo Avalon (`139`, `2400`, `16335`, `2266`) |
| `2980` | `2980` | Ciudad de Dalaran | `0:OpenWorld` | `7090844` | `16` | `16` | `30..33, 30..33` | Copia mundo abierto de Dalaran (`AreaID=0`) |
| **`2991`** | `2991` | **Isla Zephras** | `0:OpenWorld` | `7198644` | **`72`** | `72` | **`25..33, 22..29`** | **Isla nueva oficial** (`17221: Muro Celeste`, `16593: Isla Zephras`, `16623: Tierras Altas de Shen'dar`) |
| **`2995`** | `2995` | **Cráter de Hyjal** | `0:OpenWorld` | `7245741` | **`35`** | `35` | **`33..39, 20..24`** | Cráter de Hyjal (`17852: Cráter de Hyjal`) |
| `2996` | `2996` | Garganta Grito de Guerra (Invierno) | `0:OpenWorld` | `7251896` | `9` | `9` | `28..30, 28..30` | Variante invernal de WSG (`16603..16605`) |
| **`2997`** | `2997` | **Islas Lanza Negra** | `3:PvP/BG` | `7251908` | **`25`** | `24` | **`26..30, 30..34`** | Archipiélago Lanza Negra (`16606: Islas Lanza Negra`, `16609`, `16607`, `16610`) |
| `3021` | `3021` | Reinos del Este Preservados | `0:OpenWorld` | `7456538` | `60` | `47` | `27..36, 38..43` | Subregión preservada de EK (`AreaID=0`) |
| `3104` | `3104` | Nada Que Ver Aquí | `0:OpenWorld` | `7898491` | `240` | `0` | `22..36, 20..35` | Grilla plana/subacuática vacía (`max_z <= 0.5m`, `AreaID=0`) |
| `3217` | `3217` | Cortacielos de Dalaran | `0:OpenWorld` | `0` | `0` | `0` | `<no_wdt>` | `MapType=3` (sin WDT/ADTs) |
| `3218` | `3218` | Cortacielos de Mulgore | `0:OpenWorld` | `0` | `0` | `0` | `<no_wdt>` | `MapType=3` (sin WDT/ADTs) |

> Nota sobre nombres buscados (`SkyElf`, `KulTiras`, `Kezan`, `Gilneas`, `TelAbim`, `Darkspear`): en los archivos locales de `wowf` **no** existen WDTs con esos nombres legibles en texto ni `TelAbim` / `SkyElf` en `Map.db2` Sección 0 (los de Retail como `kultiras.wdt` / `gilneas.wdt` están en el listfile comunitario pero no presentes en los índices locales de `wowf`). Sí están `Isla Zephras` (`2991`, con subzona `Tierras Altas de Shen'dar` / *Muro Celeste*) e `Islas Lanza Negra` (`2997`, *Darkspear Islands*).

### 2.2. Mapas de instancia/banda nuevos (`map_id >= 2000`, `InstanceType in {1, 2, 3}`)

| `map_id` | `MapName` | `InstanceType` | `WdtFDID` | ADTs | Footprint |
|---:|---|---|---:|---:|---|
| `2720` | La Cuenca Abrasadora | `1:Party` | `5554791` | `12` | `37..39, 45..48` |
| `2784` | Barranco del Demonio | `1:Party` | `5900942` | `9` | `36..38, 27..29` |
| `2789` | Escara Impía | `2:Raid` | `5922434` | `9` | `35..37, 53..55` |
| `2791` | Acantilados de la Tormenta | `2:Raid` | `5930564` | `20` | `41..45, 25..28` |
| `2804` | La Vega de Cristal | `2:Raid` | `6081492` | `9` | `28..30, 43..45` |
| `2806` | Guarida Sombría | `1:Party` | `6099506` | `9` | `31..33, 21..23` |
| `2807` | El incendio de Andorhal | `1:Party` | `6099634` | `25` | `33..37, 26..30` |
| `2817` | Túmulo Lluvia de Estrellas | `1:Party` | `6155791` | `9` | `38..40, 17..19` |
| `2832` | Arboleda de las Pesadillas | `2:Raid` | `6227405` | `36` | `27..40, 24..52` |
| `2853` | Paso de la Muerte | `1:Party` | `6357503` | `12` | `34..36, 50..53` |
| `2856` | Enclave Escarlata | `2:Raid` | `6372264` | `42` | `38..44, 25..30` |
| `2875` | Criptas de Karazhan | `1:Party` | `6420120` | `12` | `34..36, 50..53` |
| `2902` | Estrado del Escarabajo | `1:Party` | `6635982` | `25` | `27..31, 46..50` |
| `2921` | Naxxramas | `1:Party` | `6789271` | `24` | `37..42, 24..27` |
| `2959` | Ciudad de Dalaran | `1:Party` | `6982267` | `25` | `29..33, 29..33` |
| `2998` | Sitio de Excavación: Los Humedales | `1:Party` | `7252920` | `39` | `33..39, 36..42` |
| `2999` | Ruinas de Lordaeron | `1:Party` | `7255103` | `9` | `30..32, 27..29` |
| `3005` | La Batalla por Gilneas | `3:PvP/BG` | `7338374` | `16` | `28..31, 29..32` |
| `3065` | El Salón de Señores Feudales | `1:Party` | `7713294` | `81` | `27..35, 25..33` |
| `3109` | Mansión Mantoniebla | `1:Party` | `7937200` | `0` | `<FDID no en root/encoding>` |

### 2.3. WDTs locales adicionales en CASC (no enlazados en `Map.db2` Sección 0)

Probablemente corresponden a los `8` mapas cifrados de las secciones 1–3 de `Map.db2`:

- `world/maps/2772/2772.wdt` (FDID `5836760`): `1` ADT (`23..23, 27..27`), único legible sin cifrar.
- `world/maps/2970/2970.wdt` (`6992746`), `2974/2974.wdt` (`7011642`), `2994/2994.wdt` (`7244526`), `3001/3001.wdt` (`7278158`), `3039/3039.wdt` (`7540069`): todos cifrados en BLTE (`mode E`).

## 3. Jerarquía en `UiMap.db2` y `UiMapAssignment.db2`

### Hijos directos de Azeroth (`parentUiMapID == 947`)

| `UiMapID` | `Name` | `Type` | `Flags` | `Region` en `UiMapAssignment` (`947` / propio) |
|---:|---|---:|---:|---|
| `1414` | Kalimdor | `2` (Continente) | `0x0` | `(-12800.0, -9600.0)..(12266.7, 6933.3)` (UI `x=0.040..0.408`) |
| `1415` | Reinos del Este | `2` (Continente) | `0x0` | `(-16000.0, -7466.7)..(6933.3, 8000.0)` (UI `x=0.550..0.897`) |
| **`2521`** | **Isla Zephras** | `3` (Zona) | `0x2` | `(1247.9, -1331.2)..(4956.2, 4231.2)` (enlazada al bloque Azeroth `46784`) |

### Otras entradas `UiMapID >= 2000` de Forever

| `UiMapID` | `ParentUiMapID` | `Name` | `Type` | `AreaID` (`UiMapAssignment`) | Notas |
|---:|---:|---|---:|---:|---|
| `2482` | `1414` (Kalimdor) | Monte Hyjal | `3` (Zona) | `616` | Zona abierta dentro de `Kalimdor` (`1`) |
| `2524` | `1414` (Kalimdor) | Islas Lanza Negra | `6` (Micro/BG) | `16606` | Asociada a mapa `2997` / Kalimdor en UI |
| `2548` | `1415` (Reinos del Este) | Claros del Río | `3` (Zona) | `16591` | Nueva zona dentro de `Reinos del Este` (`0`) |
| `2652` | `1414` (Kalimdor) | Shen'dralas | `3` (Zona) | `16651` | Nueva zona dentro de `Kalimdor` (`1`) |
| `2665` | `0` | Isla Zephras | `3` (Zona) | `0` | Entrada auxiliar/duplicada de Isla Zephras |

## 4. Detección de islas aisladas/debug en `azeroth` (`0`) y `kalimdor` (`1`)

Se evaluó 8-conectividad en la grilla `64×64` bajo dos criterios:
1. **Ocupación en `MAID`** (todos los slots con `root_adt != 0`).
2. **Tierra emergida (`max_z > 0.5 m` en `MCVT`)**, para detectar islas rodeadas por ADTs de océano presentes en `MAID`.

### 4.1. `kalimdor` (`map_id = 1`, offset mundo actual `+4, +32`)

- **Total `MAID`:** `988` ADTs (`0..48, 0..55`), dividido en **2 componentes `MAID`**:
  - Componente principal: `979` ADTs (`19..48, 9..55` -> mundo `23..52, 41..87`).
  - **Componente aislada `MAID` (`<= 10` ADTs): `9` ADTs (`0..2, 0..2`) — GM Island (`AreaID = 876: GMIsland`).**
    - Solo `(1, 1)` tiene terreno sobre el nivel del mar (`z = [-514.4, +169.5]`); los 8 ADTs circundantes son fondo marino profundo (`max_z <= -336.2 m`).
- **Componentes con tierra (`z > 0.5 m`):** `632` ADTs (`356` solo subacuáticos), **3 componentes**:
  - Componente principal: `627` ADTs (`24..46, 10..52`).
  - **GM Island (núcleo emergido):** `1` ADT en **`adt=(1, 1)`** -> **`world=(5, 33)`**.
  - **Islas de Mares del Sur (sur de Tanaris):** `4` ADTs en **`adt=(40..41, 53..54)`** -> **`world=(44..45, 85..86)`** (`AreaID = 2317: SouthSeas`, islas de mundo reales al sur de Tanaris).

Detalle completo de los 9 ADTs de **GM Island** (`kalimdor`):

| `adt_x, adt_y` | `world_x, world_y` | `min_z .. max_z` (m) | `AreaID` |
|---|---|---|---|
| `(0, 0)` | `(4, 32)` | `-515.2 .. -512.4` | `876: GMIsland` |
| `(0, 1)` | `(4, 33)` | `-515.2 .. -336.2` | `876: GMIsland` |
| `(0, 2)` | `(4, 34)` | `-515.2 .. -514.4` | `876: GMIsland` |
| `(1, 0)` | `(5, 32)` | `-515.2 .. -443.4` | `876: GMIsland` |
| **`(1, 1)`** | **`(5, 33)`** | **`-514.4 .. +169.5`** | **`876: GMIsland` (tierra)** |
| `(1, 2)` | `(5, 34)` | `-515.2 .. -441.1` | `876: GMIsland` |
| `(2, 0)` | `(6, 32)` | `-515.2 .. -494.9` | `876: GMIsland` |
| `(2, 1)` | `(6, 33)` | `-515.2 .. -446.7` | `876: GMIsland` |
| `(2, 2)` | `(6, 34)` | `-515.2 .. -498.1` | `876: GMIsland` |

Detalle de las **Islas de Mares del Sur** (`kalimdor`, sur de Tanaris, reales in-game):

| `adt_x, adt_y` | `world_x, world_y` | `min_z .. max_z` (m) | `AreaID` |
|---|---|---|---|
| `(40, 53)` | `(44, 85)` | `-463.4 .. +76.1` | `2317: SouthSeas` |
| `(40, 54)` | `(44, 86)` | `-515.2 .. +76.1` | `2317: SouthSeas` |
| `(41, 53)` | `(45, 85)` | `-511.0 .. +59.8` | `2317: SouthSeas` |
| `(41, 54)` | `(45, 86)` | `-515.2 .. +65.9` | `2317: SouthSeas` |

### 4.2. `azeroth` (`map_id = 0`, offset mundo actual `+56, +18`)

- **Total `MAID`:** `736` ADTs (`23..45, 20..61` -> mundo `79..101, 38..79`), **1 única componente conectada `MAID`** (sin huecos en la grilla porque los ADTs oceánicos también están poblados en `MAID`).
- **Componentes con tierra (`z > 0.5 m`):** `476` ADTs (`260` solo subacuáticos), **2 componentes**:
  - Componente principal: `470` ADTs (`26..44, 23..60`).
  - **Componente aislada pequeña (`6` ADTs):** **`adt=(25..27, 56..57)`** -> **`world=(81..83, 74..75)`** — **Isla de Gillijim** (`AreaID = 408: Gillijim'sIsle`, bordeando `2338: SouthSeas` y `2339: TheGreatSea`), ubicada al oeste de Vega de Tuercespina. (En Classic/Vanilla original fue una isla descartada/alfa; en Forever conviene verificar si forma parte del mundo jugable o es remanente sin uso).

Detalle de **Isla de Gillijim** (`azeroth`):

| `adt_x, adt_y` | `world_x, world_y` | `min_z .. max_z` (m) | `AreaID` |
|---|---|---|---|
| `(25, 56)` | `(81, 74)` | `-515.0 .. +33.7` | `408: Gillijim'sIsle` |
| `(25, 57)` | `(81, 75)` | `-515.6 .. +56.2` | `408: Gillijim'sIsle` |
| `(26, 56)` | `(82, 74)` | `-447.9 .. +24.2` | `408: Gillijim'sIsle` |
| `(26, 57)` | `(82, 75)` | `-515.6 .. +55.5` | `408: Gillijim'sIsle` |
| `(27, 56)` | `(83, 74)` | `-510.9 .. +26.7` | `2339: TheGreatSea`, `2338: SouthSeas` |
| `(27, 57)` | `(83, 75)` | `-515.0 .. +46.4` | `2338: SouthSeas` |
