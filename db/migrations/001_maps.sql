-- One row per imported map (Eastern Kingdoms = 0). Written by the importer, read by the API.
CREATE TABLE IF NOT EXISTS maps (
  id            integer PRIMARY KEY,
  internal_name text        NOT NULL,
  build         text        NOT NULL,
  min_zoom      integer,
  max_zoom      integer,
  tile_size     integer,
  adt_min_x     integer,
  adt_max_x     integer,
  adt_min_y     integer,
  adt_max_y     integer,
  imported_at   timestamptz NOT NULL DEFAULT now()
);
