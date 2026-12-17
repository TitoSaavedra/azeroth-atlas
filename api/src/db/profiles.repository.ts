import type pg from "pg";
import type { NormalizedProfile } from "../services/profile-validation.js";

/** A stored profile: the normalized fields plus identity and timestamps. */
export interface ProfileRow extends NormalizedProfile {
  id: number;
  createdAt: string;
  updatedAt: string;
}

/** SQL of the `character_profiles` table. */
export interface ProfilesRepository {
  /**
   * Read every profile.
   *
   * @returns The profiles ordered by id.
   * @throws Error when the query fails.
   */
  list(): Promise<ProfileRow[]>;

  /**
   * Read one profile.
   *
   * @param id - Profile id.
   * @returns The profile, or null when absent.
   * @throws Error when the query fails.
   */
  get(id: number): Promise<ProfileRow | null>;

  /**
   * Read the default profile.
   *
   * @returns The profile flagged as default, or null when none is.
   * @throws Error when the query fails.
   */
  getDefault(): Promise<ProfileRow | null>;

  /**
   * Insert a profile in one transaction, clearing other defaults first when `row.isDefault`.
   *
   * @param row - The normalized profile.
   * @returns The stored row.
   * @throws Error when a statement fails; the transaction is rolled back.
   */
  insert(row: NormalizedProfile): Promise<ProfileRow>;

  /**
   * Replace a profile in one transaction, with the same default rule and `updated_at = now()`.
   *
   * @param id - Profile id.
   * @param row - The normalized profile.
   * @returns The stored row, or null when the id does not exist (nothing is changed).
   * @throws Error when a statement fails; the transaction is rolled back.
   */
  replace(id: number, row: NormalizedProfile): Promise<ProfileRow | null>;

  /**
   * Delete a profile unless it is the default, decided in one statement.
   *
   * @param id - Profile id.
   * @returns `"deleted"`, `"not_found"` or `"is_default"`.
   * @throws Error when the query fails.
   */
  delete(id: number): Promise<"deleted" | "not_found" | "is_default">;
}

/** Raw `character_profiles` row as `pg` returns it. */
interface RawProfileRow {
  id: string;
  name: string;
  faction: NormalizedProfile["faction"];
  level: number;
  movement_mode: NormalizedProfile["movementMode"];
  speed_bonus_pct: number;
  locked_taxi_node_ids: number[];
  hearthstone_enabled: boolean;
  hearthstone_npc_id: number | null;
  enemy_hub_warnings: boolean;
  is_default: boolean;
  created_at: Date;
  updated_at: Date;
}

const COLUMNS = `id, name, faction, level, movement_mode, speed_bonus_pct, locked_taxi_node_ids,
  hearthstone_enabled, hearthstone_npc_id, enemy_hub_warnings, is_default, created_at, updated_at`;

const CLEAR_DEFAULTS_SQL = `UPDATE character_profiles SET is_default = false WHERE is_default`;
// Clears only when the id exists, so a replace of a missing id changes nothing.
const CLEAR_OTHER_DEFAULTS_SQL = `UPDATE character_profiles SET is_default = false
  WHERE is_default AND id <> $1 AND EXISTS (SELECT 1 FROM character_profiles WHERE id = $1)`;

const INSERT_SQL = `INSERT INTO character_profiles
  (name, faction, level, movement_mode, speed_bonus_pct, locked_taxi_node_ids,
   hearthstone_enabled, hearthstone_npc_id, enemy_hub_warnings, is_default)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  RETURNING ${COLUMNS}`;

const REPLACE_SQL = `UPDATE character_profiles SET
  name = $2, faction = $3, level = $4, movement_mode = $5, speed_bonus_pct = $6, locked_taxi_node_ids = $7,
  hearthstone_enabled = $8, hearthstone_npc_id = $9, enemy_hub_warnings = $10, is_default = $11, updated_at = now()
  WHERE id = $1
  RETURNING ${COLUMNS}`;

const DELETE_SQL = `WITH target AS (
    SELECT id FROM character_profiles WHERE id = $1
  ), deleted AS (
    DELETE FROM character_profiles WHERE id = $1 AND NOT is_default RETURNING id
  )
  SELECT (SELECT count(*) FROM target)::int AS found, (SELECT count(*) FROM deleted)::int AS removed`;

/**
 * Convert a raw row: `bigserial` id to a number and `timestamptz` to ISO strings.
 *
 * @param row - Row as `pg` returns it.
 * @returns The profile row.
 */
function toProfileRow(row: RawProfileRow): ProfileRow {
  return {
    id: Number(row.id),
    name: row.name,
    faction: row.faction,
    level: row.level,
    movementMode: row.movement_mode,
    speedBonusPct: row.speed_bonus_pct,
    lockedTaxiNodeIds: row.locked_taxi_node_ids,
    hearthstone: { enabled: row.hearthstone_enabled, npcId: row.hearthstone_npc_id },
    enemyHubWarnings: row.enemy_hub_warnings,
    isDefault: row.is_default,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Column values of a profile in the order of the write statements.
 *
 * @param row - The normalized profile.
 * @returns The parameter list without the id.
 */
function writeParams(row: NormalizedProfile): unknown[] {
  return [
    row.name,
    row.faction,
    row.level,
    row.movementMode,
    row.speedBonusPct,
    row.lockedTaxiNodeIds,
    row.hearthstone.enabled,
    row.hearthstone.npcId,
    row.enemyHubWarnings,
    row.isDefault,
  ];
}

/**
 * Create the repository of the `character_profiles` table.
 *
 * @param pool - The shared connection pool.
 * @returns The repository.
 */
export function createProfilesRepository(pool: pg.Pool): ProfilesRepository {
  /**
   * Run work on one client inside BEGIN and COMMIT; roll back and rethrow on failure; always release.
   *
   * @param work - Statements to run on the client.
   * @returns The value of `work`.
   * @throws Error when `work` or a transaction statement fails.
   */
  async function inTransaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    async list() {
      const result = await pool.query<RawProfileRow>(`SELECT ${COLUMNS} FROM character_profiles ORDER BY id`);
      return result.rows.map(toProfileRow);
    },

    async get(id) {
      const result = await pool.query<RawProfileRow>(`SELECT ${COLUMNS} FROM character_profiles WHERE id = $1`, [id]);
      const row = result.rows[0];
      return row === undefined ? null : toProfileRow(row);
    },

    async getDefault() {
      const result = await pool.query<RawProfileRow>(
        `SELECT ${COLUMNS} FROM character_profiles WHERE is_default LIMIT 1`,
      );
      const row = result.rows[0];
      return row === undefined ? null : toProfileRow(row);
    },

    async insert(row) {
      return inTransaction(async (client) => {
        if (row.isDefault) {
          await client.query(CLEAR_DEFAULTS_SQL);
        }
        const result = await client.query<RawProfileRow>(INSERT_SQL, writeParams(row));
        const stored = result.rows[0];
        if (stored === undefined) {
          throw new Error("insert returned no row");
        }
        return toProfileRow(stored);
      });
    },

    async replace(id, row) {
      return inTransaction(async (client) => {
        if (row.isDefault) {
          await client.query(CLEAR_OTHER_DEFAULTS_SQL, [id]);
        }
        const result = await client.query<RawProfileRow>(REPLACE_SQL, [id, ...writeParams(row)]);
        const stored = result.rows[0];
        if (stored === undefined) {
          return null;
        }
        return toProfileRow(stored);
      });
    },

    async delete(id) {
      const result = await pool.query<{ found: number; removed: number }>(DELETE_SQL, [id]);
      const outcome = result.rows[0];
      if (outcome === undefined || outcome.found === 0) {
        return "not_found";
      }
      return outcome.removed > 0 ? "deleted" : "is_default";
    },
  };
}
