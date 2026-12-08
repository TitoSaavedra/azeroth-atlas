-- Decoupled map points and typed NPC metadata (services, flight masters, and future enemy ranks).
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS npcs (
    id integer PRIMARY KEY,
    name text NOT NULL,
    subname text,
    faction text NOT NULL DEFAULT 'neutral' CHECK (faction IN ('alliance', 'horde', 'neutral')),
    category text NOT NULL CHECK (
        category IN ('service', 'flight_master', 'normal', 'elite', 'rare', 'rare_elite', 'boss')
    ),
    service_kind text CHECK (
        service_kind IN (
            'vendor',
            'repair',
            'innkeeper',
            'banker',
            'auctioneer',
            'stable',
            'class_trainer',
            'prof_trainer',
            'spirit',
            'mailbox',
            'barber',
            'transmogrifier'
        )
    ),
    rank integer NOT NULL DEFAULT 0,
    npc_flags bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS npcs_category_idx
    ON npcs (category, service_kind);

CREATE TABLE IF NOT EXISTS map_points (
    id bigserial PRIMARY KEY,
    layer text NOT NULL CHECK (layer IN ('services', 'flights', 'mobs', 'transport', 'gather', 'user')),
    kind text NOT NULL,
    icon text NOT NULL,
    map_id integer NOT NULL REFERENCES maps(id) ON DELETE CASCADE,
    npc_id integer REFERENCES npcs(id) ON DELETE SET NULL,
    label text NOT NULL,
    sublabel text,
    meta jsonb NOT NULL DEFAULT '{}'::jsonb,
    geom geometry(Point, 4326) NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS map_points_geom_gix
    ON map_points USING GIST (geom);

CREATE INDEX IF NOT EXISTS map_points_layer_map_idx
    ON map_points (layer, map_id);

CREATE INDEX IF NOT EXISTS map_points_npc_idx
    ON map_points (npc_id)
    WHERE npc_id IS NOT NULL;
