-- Seed one editable default starter profile when none exists yet so first-time routing works immediately.
INSERT INTO character_profiles (
  name,
  faction,
  level,
  movement_mode,
  speed_bonus_pct,
  locked_taxi_node_ids,
  hearthstone_enabled,
  hearthstone_npc_id,
  enemy_hub_warnings,
  is_default
)
SELECT
  'Default',
  'horde',
  60,
  'walk',
  0,
  '{}',
  false,
  NULL,
  true,
  true
WHERE NOT EXISTS (SELECT 1 FROM character_profiles);
