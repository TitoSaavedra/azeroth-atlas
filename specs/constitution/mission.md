# Mission

## Goal
A local map app for **WoW Forever** that shows the whole game world in one view: terrain, buildings, foliage, water,
and every point type (services, gathering nodes, mob spawns, objects, transports), with routes and guides later.
All content comes from a local import. At runtime the app works offline.

## Users
One user: the owner, on their own machine. They need to:
- find herbs, ore, fishing pools, mob spawns and drops;
- place their own points;
- see routes and step-by-step guides.

## Product feel
- Fluid zoom, pan and tilt (2D to 3D) with animated camera transitions.
- Living map: animated water, pins that react to hover, routes that draw themselves.
- Searchable layers and filters.
- Animations respect `prefers-reduced-motion`.
- Estimated or unknown data is labelled "estimated" or "no data". Never shown as exact.
- The UI is bilingual: Spanish (neutral, no voseo) and English.

## Non-goals
- No export or write-back to the WoW client. No addon or FlowUp string output.
- No public hosting or distribution.
- No first-person walking and no animated creatures in the current scope.
- No drop percentages without a source.
- No use of FlowUp walk-grid or route data. Routing comes from our own navmesh.

## Hard constraints
- **Game data source:** only the local WoW Forever (`_forever_`) install. Assets, coordinates or versions from any other
  client are forbidden.
- **Read-only install:** the install is read once, by the importer, and never written.
- **Local data stays local:** imported Blizzard and addon data is never committed or published. The public repository
  holds source code and specs only.
- **Research location:** notes live in `.me/research/{topic}/`. Downloaded or game-derived files stay in a temp folder.
- **Agent context:** `.me/sessions/` is never read or searched.
- **Platform:** the renderer runs on WebGPU only. Browsers without WebGPU get a clear message, not a fallback path.
