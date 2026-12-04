-- Each map's offset on the shared world grid, in ADTs (Kalimdor west, Eastern Kingdoms east). Written by the
-- importer from its layout table, read by the API. Rows imported before this migration stay NULL until the next import.
ALTER TABLE maps ADD COLUMN IF NOT EXISTS world_x integer;
ALTER TABLE maps ADD COLUMN IF NOT EXISTS world_y integer;
