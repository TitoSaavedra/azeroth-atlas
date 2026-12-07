# Mission

## What we're building
A standalone local map app for **WoW Forever**, modeled on wowforevermap.com but "vitaminized": one map that shows
everything at once. It has three views: a top-down terrain view, the parchment world map and a top-down 3D view. On
that map you see every in-game point type (services, gathering nodes, mob spawns, objects and transports), and later
real routes and guides. All content lives inside the app's own database and files. The WoW install is read once, by
the importer. At runtime the app never touches the game or the internet.

## Who it's for
A single player, the owner, on their own machine. They want one tool where they can:
- look up where herbs, ore and fishing pools are, where mobs spawn and what they drop;
- place their own points;
- see real routes and step-by-step guides.

They don't want a companion addon. Nothing is exported back into the game client.

## Tone / product feel
- Feels like Google Maps for Azeroth: fluid zoom and pan, clean layer toggles and searchable filters.
- Pins look as good as OpenMap's, with a MapGenie-style side panel.
- **A living, animated map** (owner requirement, 2026-11-29). Everything moves smoothly:
  - camera fly-to animations between places;
  - animated water (flowing rivers and sea, ripples, whirlpools), in 2D and in 3D;
  - pins that pop in, react on hover and pulse;
  - routes that draw themselves, with flowing dashes.

  Animations respect `prefers-reduced-motion`.
- Honest about data quality: anything approximate is labeled "estimated" or "no data", never shown as exact.
- The UI is bilingual (Spanish and English, with neutral Spanish).

## What success looks like
First milestone (V1): `mise run up` and `mise run import` give you a local map at `http://127.0.0.1:3100`. It shows
the Forever terrain view for all continents, with every point type as filterable pins, a search box, a mob card
(drops without percentages) and points you can add yourself. Every map image and every point comes from the local
client and addon data that was imported into Postgres.

## Non-goals
- **WoW Forever (`_forever_`) only:** all game assets, tiles, models, and client data must come **exclusively** from a local WoW Forever (`_forever_`) installation. Assets, coordinates, or versions from any other WoW client (Retail, Era, TBC, WotLK, Cataclysm, etc.) are strictly forbidden.
- **Public repo (`azeroth-atlas`) scope:** the public repository hosts only source code and specs — never imported Blizzard client data or addon data.
- No export to the WoW client (no FlowUp `FLOWUPR1:` strings, no addon data written back).
- No public hosting or distribution. Maps and models belong to Blizzard, and the Questie, GatherMate2 and FlowUp data
  is All Rights Reserved or unclear. The app is for personal local use only.
- No reuse of FlowUp's walk grid or route data, even locally. Routing is computed from our own navmesh.
- First-person walking ("street view") and an animated "living world" of 3D creatures are not planned. They stay as
  optional dreams at the very end.
- No drop percentages invented where no source exists.
