# Findings: MapWise addon (design reference only)

Date: 2026-11-29. The owner liked its animations and routes. We keep our own design and only take ideas.

## The addon
- CurseForge: https://www.curseforge.com/wow/addons/mapwise-world-map-terrain-maps-quest-guide-dungeon-loot
- The author is PrevoidR, and the licence is **All Rights Reserved**, so we reuse no code and no assets.
- It is for WoW Forever only (game version 1.60.1). The latest release is 3.0.13 (2026-11-29), and it ships new
  versions very often.
- **The download is blocked.** CurseForge answers 403 through Cloudflare. A browser-automation attempt was denied by
  the permission classifier, and nobody tried to get around that. To analyze the code and the animations we need the
  zip downloaded by hand, or a short video recorded by the owner.

## What the listing screenshots show (static, no animation visible)
- **Layout:**
  - a top bar with the continent picker, the search box ("Zone, NPC, quest, item…") and settings;
  - the map on the left, and a right panel with the tabs Nearby / Search / Quests / Route.
- **Map:**
  - "Map" (parchment) and "Terrain" modes, with an "Automatic" switch by zoom;
  - cursor and player coordinates, and zoom as a percentage.
- **Routes:**
  - comparison cards (Land / Eco / Flight / Combined) with the estimated time and the fare;
  - numbered steps;
  - each leg type has its own accent color, and the line on the map matches it;
  - "Orange dashes = unverified connection".
- **Quests:** a parchment card with the rewards and a "Create route" button. The objective area is a translucent blue
  fill with a dashed border, and a yellow line leads to the target.
- **Checkpoints:** fixed checkpoints with a "forgiving pass-through" ring. You can pause or resume at any time, and the
  route catches up when you pass waypoints early.
- **Resources:** filters (All / Herbs / Ore), each row with "N locations · Shown/Hidden" and a toggle.
- **Dungeons:**
  - a floor selector, with the boss room highlighted;
  - chips for Bosses / Quests / Vendor / Resources / Loot;
  - loot in quality colors, with "Drop chance unknown" and "unconfirmed" labels.

## Ideas for our stack (MapLibre + Svelte + three.js)
| Idea | Phase |
|---|---|
| Right panel with Nearby / Search / Quests / Route tabs, sliding in (about 220 ms) | V1 |
| Layer filters with "N locations · Shown/Hidden" | V1 |
| Honest drop labels: unknown, unconfirmed, estimated (already a rule of ours) | V1 |
| Pins pop in when a layer switches on (scale with an overshoot ease, staggered), and grow slightly on hover | V1 |
| Objective areas as a translucent fill with a dashed border | V1 |
| Terrain ↔ world map switch that keeps the visible area, with a cross-fade | V1 / V4 |
| Alt+click to add user notes | V1 |
| Route comparison cards: time, fare and mode, in the same palette as the line | V3 |
| One color per leg type, numbered steps, dashed lines for unverified legs | V3 |
| Route drawn progressively (animated dash offset), with a pulsing current step | V3 |
| Route that auto-advances as you pass waypoints, and a multi-quest tour | V3 |
| Damped orbit in 3D | V2 |
| Dungeon screen with a floor picker and highlighted boss rooms | End |

Use our own palette: MapWise's navy with gold frames is its visual signature.
