# Validation: clean-map-style

| # | Check | How | Result |
|---|-------|-----|--------|
| 1 | Clean style is the default on a first visit | Clear `wowmap.style`, reload, open Options | Pending owner |
| 2 | Buildings are flat coloured with no visible window/roof texture | Compare Map vs Realistic at city zoom | Pending owner |
| 3 | No trees in the clean style, Trees row disabled with hint | Open Options | Pending owner |
| 4 | Water is calmer (less surf/foam/glints), palette and flow keep | Compare coast and lakes | Pending owner |
| 5 | Hillshade is softer, terrain relief still readable | Toggle 2D / 2.5D | Pending owner |
| 6 | Realistic restores textures, trees and full water | Switch to Realistic and pan | Pending owner |
| 7 | Style choice survives a reload | Pick Realistic, reload | Pending owner |
| 8 | Buildings stay flush with the terrain (no floating) | Zoom into a hill city | Pending owner |
| 9 | Unit tests and type checks pass | `mise run test`, `mise run check` | Pending |

## Notes
- No importer or tile re-bake is involved; only the web app changes.
