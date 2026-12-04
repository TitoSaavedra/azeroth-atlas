-- Annotations and threaded replies for visual/spatial map review.
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE IF NOT EXISTS annotations (
  id                bigserial PRIMARY KEY,
  tool_type         text        NOT NULL CHECK (tool_type IN ('pin', 'rect', 'polygon', 'arrow')),
  kind              text        CHECK (kind IS NULL OR kind IN ('bug', 'visual', 'idea', 'question')),
  status            text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  body              text        NOT NULL,
  geom              geometry(Geometry, 4326) NOT NULL,
  geometry_world    jsonb       NOT NULL,
  context           jsonb       NOT NULL,
  snapshot_filename text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS annotations_geom_gix
  ON annotations USING GIST (geom);

CREATE INDEX IF NOT EXISTS annotations_status_created_idx
  ON annotations (status, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS annotation_replies (
  id            bigserial PRIMARY KEY,
  annotation_id bigint      NOT NULL REFERENCES annotations(id) ON DELETE CASCADE,
  author        text        NOT NULL,
  body          text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS annotation_replies_annotation_idx
  ON annotation_replies (annotation_id, created_at, id);
