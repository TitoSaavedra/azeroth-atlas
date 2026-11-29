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
