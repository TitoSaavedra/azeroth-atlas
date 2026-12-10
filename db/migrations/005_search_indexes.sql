-- Full-text (es/en), accent-insensitive, and trigram search indexes for map points and NPCs.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- IMMUTABLE wrapper required by PostgreSQL generated columns and functional indexes.
CREATE OR REPLACE FUNCTION public.immutable_unaccent(text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
AS $$
  SELECT public.unaccent('public.unaccent', $1);
$$;

ALTER TABLE map_points
  ADD COLUMN IF NOT EXISTS search_text_norm text GENERATED ALWAYS AS (
    lower(
      public.immutable_unaccent(
        trim(coalesce(label, '') || ' ' || coalesce(sublabel, ''))
      )
    )
  ) STORED,
  ADD COLUMN IF NOT EXISTS search_tsv_es tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('spanish', public.immutable_unaccent(coalesce(label, ''))), 'A')
    || setweight(to_tsvector('spanish', public.immutable_unaccent(coalesce(sublabel, ''))), 'B')
  ) STORED,
  ADD COLUMN IF NOT EXISTS search_tsv_en tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', public.immutable_unaccent(coalesce(label, ''))), 'A')
    || setweight(to_tsvector('english', public.immutable_unaccent(coalesce(sublabel, ''))), 'B')
  ) STORED;

ALTER TABLE npcs
  ADD COLUMN IF NOT EXISTS search_text_norm text GENERATED ALWAYS AS (
    lower(
      public.immutable_unaccent(
        trim(coalesce(name, '') || ' ' || coalesce(subname, ''))
      )
    )
  ) STORED,
  ADD COLUMN IF NOT EXISTS search_tsv_es tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('spanish', public.immutable_unaccent(coalesce(name, ''))), 'A')
    || setweight(to_tsvector('spanish', public.immutable_unaccent(coalesce(subname, ''))), 'B')
  ) STORED,
  ADD COLUMN IF NOT EXISTS search_tsv_en tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', public.immutable_unaccent(coalesce(name, ''))), 'A')
    || setweight(to_tsvector('english', public.immutable_unaccent(coalesce(subname, ''))), 'B')
  ) STORED;

CREATE INDEX IF NOT EXISTS map_points_search_tsv_es_gin
  ON map_points USING GIN (search_tsv_es);

CREATE INDEX IF NOT EXISTS map_points_search_tsv_en_gin
  ON map_points USING GIN (search_tsv_en);

CREATE INDEX IF NOT EXISTS map_points_search_text_norm_trgm_gin
  ON map_points USING GIN (search_text_norm gin_trgm_ops);

CREATE INDEX IF NOT EXISTS npcs_search_tsv_es_gin
  ON npcs USING GIN (search_tsv_es);

CREATE INDEX IF NOT EXISTS npcs_search_tsv_en_gin
  ON npcs USING GIN (search_tsv_en);

CREATE INDEX IF NOT EXISTS npcs_search_text_norm_trgm_gin
  ON npcs USING GIN (search_text_norm gin_trgm_ops);
