-- Route data imported from the client tables, the curated transport file and the M1 innkeeper rows.
-- Written only by `python -m wowmap_import route-data-db` in one transaction per generation; read by the API.
-- Coordinates: client world yards per map (x north, y west, z up), unscaled, no baseline.
CREATE TABLE IF NOT EXISTS route_imports (
  generation        text        PRIMARY KEY CHECK (generation ~ '^[0-9a-f]{16}$'),
  build             text        NOT NULL,
  curated_version   integer     NOT NULL,
  curated_revision  integer     NOT NULL,
  snapshot_sha256   text        NOT NULL CHECK (snapshot_sha256 ~ '^[0-9a-f]{64}$'),
  summary           jsonb       NOT NULL,
  imported_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS route_imports_imported_at_idx ON route_imports (imported_at DESC);

CREATE TABLE IF NOT EXISTS taxi_nodes (
  id             integer          PRIMARY KEY,
  map_id         integer          NOT NULL,
  name           text             NOT NULL,
  x_yd           double precision NOT NULL,
  y_yd           double precision NOT NULL,
  z_yd           double precision NOT NULL,
  raw_flags      bigint           NOT NULL,
  faction_mask   smallint         NOT NULL CHECK (faction_mask BETWEEN 0 AND 3),
  faction_source text             NOT NULL CHECK (faction_source IN ('client', 'curated', 'none')),
  on_grid        boolean          NOT NULL
);

CREATE TABLE IF NOT EXISTS taxi_paths (
  id                 integer          PRIMARY KEY,
  from_node_id       integer          NOT NULL REFERENCES taxi_nodes (id),
  to_node_id         integer          NOT NULL REFERENCES taxi_nodes (id),
  cost_copper        bigint           NOT NULL CHECK (cost_copper >= 0),
  fare_is_estimated  boolean          NOT NULL,
  length_yd          double precision NOT NULL CHECK (length_yd >= 0),
  stop_delay_s       double precision NOT NULL CHECK (stop_delay_s >= 0),
  delay_is_estimated boolean          NOT NULL
);

CREATE TABLE IF NOT EXISTS taxi_path_points (
  path_id    integer          NOT NULL REFERENCES taxi_paths (id) ON DELETE CASCADE,
  node_index integer          NOT NULL,
  map_id     integer          NOT NULL,
  x_yd       double precision NOT NULL,
  y_yd       double precision NOT NULL,
  z_yd       double precision NOT NULL,
  flags      bigint           NOT NULL,
  delay_s    double precision NOT NULL CHECK (delay_s >= 0),
  PRIMARY KEY (path_id, node_index)
);

CREATE TABLE IF NOT EXISTS areas (
  id                 integer  PRIMARY KEY,
  map_id             integer  NOT NULL,
  parent_id          integer  NOT NULL,
  name               text     NOT NULL,
  faction_group_mask smallint NOT NULL,
  flags0             bigint   NOT NULL,
  flags1             bigint   NOT NULL,
  min_level          smallint,
  max_level          smallint,
  level_source       text     NOT NULL CHECK (level_source IN ('curated', 'content_tuning_area',
                       'content_tuning_uimap', 'exploration_level', 'questie_npcs', 'none')),
  level_is_estimated boolean  NOT NULL,
  level_from_area_id integer,
  hub_faction        text     CHECK (hub_faction IN ('alliance', 'horde')),
  hub_source         text     NOT NULL CHECK (hub_source IN ('faction_mask', 'curated', 'none')),
  hub_from_area_id   integer,
  is_sanctuary       boolean  NOT NULL
);
CREATE INDEX IF NOT EXISTS areas_parent_idx ON areas (parent_id);

CREATE TABLE IF NOT EXISTS transport_routes (
  key               text    PRIMARY KEY,
  kind              text    NOT NULL CHECK (kind IN ('boat', 'zeppelin', 'tram', 'portal', 'crossing')),
  name_en           text    NOT NULL,
  name_es           text    NOT NULL,
  faction           text    NOT NULL CHECK (faction IN ('alliance', 'horde', 'neutral')),
  fare_copper       bigint  NOT NULL CHECK (fare_copper >= 0),
  fare_is_estimated boolean NOT NULL,
  min_level         smallint CHECK (min_level BETWEEN 1 AND 255),
  taxi_path_id      integer
);

CREATE TABLE IF NOT EXISTS transport_stops (
  route_key       text             NOT NULL REFERENCES transport_routes (key) ON DELETE CASCADE,
  stop_key        text             NOT NULL,
  stop_index      integer          NOT NULL,
  map_id          integer          NOT NULL,
  x_yd            double precision NOT NULL,
  y_yd            double precision NOT NULL,
  z_yd            double precision NOT NULL,
  board_radius_yd double precision NOT NULL CHECK (board_radius_yd > 0 AND board_radius_yd <= 40),
  name_en         text             NOT NULL,
  name_es         text             NOT NULL,
  on_grid         boolean          NOT NULL,
  PRIMARY KEY (route_key, stop_key)
);

CREATE TABLE IF NOT EXISTS transport_hops (
  route_key         text             NOT NULL REFERENCES transport_routes (key) ON DELETE CASCADE,
  from_stop         text             NOT NULL,
  to_stop           text             NOT NULL,
  ride_s            double precision NOT NULL CHECK (ride_s >= 0),
  ride_is_estimated boolean          NOT NULL,
  wait_s            double precision NOT NULL CHECK (wait_s >= 0),
  wait_is_estimated boolean          NOT NULL,
  PRIMARY KEY (route_key, from_stop, to_stop)
);

CREATE TABLE IF NOT EXISTS elevators (
  link_id           integer          PRIMARY KEY CHECK (link_id > 0),
  key               text             NOT NULL UNIQUE,
  geometry_hash     text             NOT NULL CHECK (geometry_hash ~ '^[0-9a-f]{16}$'),
  name_en           text             NOT NULL,
  name_es           text             NOT NULL,
  map_id            integer          NOT NULL,
  bottom_x_yd       double precision NOT NULL,
  bottom_y_yd       double precision NOT NULL,
  bottom_z_yd       double precision NOT NULL,
  top_x_yd          double precision NOT NULL,
  top_y_yd          double precision NOT NULL,
  top_z_yd          double precision NOT NULL,
  radius_yd         double precision NOT NULL CHECK (radius_yd > 0),
  bidirectional     boolean          NOT NULL,
  ride_s            double precision NOT NULL CHECK (ride_s >= 0),
  ride_is_estimated boolean          NOT NULL,
  wait_s            double precision NOT NULL CHECK (wait_s >= 0),
  wait_is_estimated boolean          NOT NULL
);

CREATE TABLE IF NOT EXISTS route_constants (
  name         text             PRIMARY KEY CHECK (name IN ('flight_speed_yd_s', 'hearthstone_cast_s',
                 'board_s', 'alight_s', 'flight_connect_s', 'remount_s')),
  value        double precision NOT NULL,
  is_estimated boolean          NOT NULL
);

CREATE TABLE IF NOT EXISTS route_innkeepers (
  npc_id      integer          PRIMARY KEY,
  name        text             NOT NULL,
  faction     text             NOT NULL CHECK (faction IN ('alliance', 'horde', 'neutral')),
  map_id      integer          NOT NULL,
  x_yd        double precision NOT NULL,
  y_yd        double precision NOT NULL,
  spawn_count integer          NOT NULL CHECK (spawn_count >= 1)
);
