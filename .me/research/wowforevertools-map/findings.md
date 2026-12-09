# Research: wowforevertools.com/map

- **URL:** https://wowforevertools.com/map
- **Date:** 2026-12-08
- **Scope:** Feature & UX reference for World of Warcraft: Forever interactive map (Eastern Kingdoms, Kalimdor, Zephras Isle).

## Layers & Toggles Observed

- **Zone Names & Borders:** Regional boundaries across continents.
- **Level Ranges:** Intended level brackets per zone (e.g. `1–10` up to `55–60`).
- **Faction Control:** Dynamic zone tinting (Alliance, Horde, Contested).
- **Flight Paths:** All 70 flight masters; hovering a flight master reveals its connected routes.
- **Boat & Zeppelin Routes:** Maritime and aerial transport paths across ports and towers.
- **Points of Interest & Town Services:** Innkeepers, repair vendors, stable masters, bankers, auctioneers, mailboxes.
- **Dungeons & Raids:** Instance entrances across the world.

## Interactive Tools

- **"Where to level" (Level Highlighting):** Input character level to highlight suitable leveling zones.
- **2D & 3D Viewing:** Seamless switching in the browser.

## Alignment with Azeroth Atlas

- `map_points` + typed `npcs` (`004_map_points_and_npcs.sql`) and `GET /api/layers/:layer` + `PointsLayer` cover services, flight masters, and future enemy/mob/instance layers.
- Follow-up SDD change `transport-routes-and-vehicles` will cover dashed hover-animated flight/boat/zeppelin routes and low-poly vehicle models.
