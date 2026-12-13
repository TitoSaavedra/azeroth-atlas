-- Character profiles for route planning. User data: an import never changes or deletes it.
CREATE TABLE IF NOT EXISTS character_profiles (
  id                   bigserial   PRIMARY KEY,
  name                 text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  faction              text        NOT NULL CHECK (faction IN ('alliance', 'horde')),
  level                smallint    NOT NULL CHECK (level BETWEEN 1 AND 255),
  movement_mode        text        NOT NULL CHECK (movement_mode IN ('walk', 'mount60', 'mount100')),
  speed_bonus_pct      smallint    NOT NULL DEFAULT 0 CHECK (speed_bonus_pct BETWEEN 0 AND 100),
  locked_taxi_node_ids integer[]   NOT NULL DEFAULT '{}',
  hearthstone_enabled  boolean     NOT NULL DEFAULT false,
  hearthstone_npc_id   integer,
  enemy_hub_warnings   boolean     NOT NULL DEFAULT true,
  is_default           boolean     NOT NULL DEFAULT false,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT hearthstone_enabled OR hearthstone_npc_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS character_profiles_one_default ON character_profiles (is_default) WHERE is_default;
