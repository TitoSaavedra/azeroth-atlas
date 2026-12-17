import type { Logger } from "pino";
import type { ProfileRow, ProfilesRepository } from "../db/profiles.repository.js";
import type { RouteDataRepository } from "../db/route-data.repository.js";
import type { ErrorDetail } from "../http/error-body.js";
import {
  validateProfileInput,
  type HearthstoneSetting,
  type MovementMode,
  type NormalizedProfile,
} from "./profile-validation.js";
import type { RouterProfile } from "./router-profile.js";
import type { Faction } from "./route-data.types.js";

export type { RouterProfile };

/** A stored profile as the API returns it. Twin of `ProfileDto` in `packages/api-client/src/dto.ts`. */
export interface ProfileDto {
  id: number;
  name: string;
  faction: Faction;
  level: number;
  movementMode: MovementMode;
  speedBonusPct: number;
  lockedTaxiNodeIds: number[];
  hearthstone: HearthstoneSetting;
  enemyHubWarnings: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Raised when a profile does not exist (E4), or when a route request has no default profile. */
export class ProfileNotFoundError extends Error {
  /** Problems to report: empty, or `no_default_profile` at `profileId`. */
  readonly details: ErrorDetail[];

  /**
   * Create the error.
   *
   * @param details - Problems to report; defaults to none.
   */
  constructor(details: ErrorDetail[] = []) {
    super("The profile does not exist.");
    this.name = "ProfileNotFoundError";
    this.details = details;
  }
}

/** Raised when a profile body or route overrides are invalid (E6). */
export class ProfileValidationError extends Error {
  /** Every problem found. */
  readonly details: ErrorDetail[];

  /**
   * Create the error.
   *
   * @param details - Every problem found.
   */
  constructor(details: ErrorDetail[]) {
    super("The profile is invalid.");
    this.name = "ProfileValidationError";
    this.details = details;
  }
}

/** Raised when the default profile is deleted (E5). */
export class ProfileIsDefaultError extends Error {
  /** Create the error with its fixed message. */
  constructor() {
    super("The default profile cannot be deleted.");
    this.name = "ProfileIsDefaultError";
  }
}

/** Profile use cases. */
export interface ProfilesService {
  /**
   * List every profile.
   *
   * @returns The profiles ordered by id.
   * @throws Error when the repository fails.
   */
  list(): Promise<ProfileDto[]>;

  /**
   * Read one profile.
   *
   * @param id - Profile id.
   * @returns The profile.
   * @throws ProfileNotFoundError when it does not exist.
   */
  get(id: number): Promise<ProfileDto>;

  /**
   * Validate (every problem), check references, insert; `isDefault` clears the other defaults in the same transaction.
   *
   * @param body - The parsed request body.
   * @returns The stored profile.
   * @throws ProfileValidationError when the body is invalid.
   */
  create(body: unknown): Promise<ProfileDto>;

  /**
   * Full replace with the same rules as {@link ProfilesService.create}.
   *
   * @param id - Profile id.
   * @param body - The parsed request body.
   * @returns The stored profile.
   * @throws ProfileValidationError when the body is invalid.
   * @throws ProfileNotFoundError when the profile does not exist.
   */
  update(id: number, body: unknown): Promise<ProfileDto>;

  /**
   * Delete a profile.
   *
   * @param id - Profile id.
   * @throws ProfileNotFoundError when it does not exist.
   * @throws ProfileIsDefaultError when it is the default profile.
   */
  remove(id: number): Promise<void>;

  /**
   * The router profile for a route request: the profile `profileId`, else the default; `overrides` replaces the given
   * fields after shape validation; the hearthstone bind comes from `route_innkeepers`.
   *
   * @param profileId - Requested profile id, or undefined for the default.
   * @param overrides - The request's `overrides`, of any type; undefined means none.
   * @returns The profile the router consumes.
   * @throws ProfileNotFoundError when the id does not exist, or with `no_default_profile` when none is given and no
   *   default exists.
   * @throws ProfileValidationError when the overrides are invalid, with paths prefixed `overrides.`.
   */
  resolveRouterProfile(profileId: number | undefined, overrides: unknown): Promise<RouterProfile>;
}

/** Dependencies of {@link createProfilesService}. */
export interface ProfilesServiceDeps {
  profiles: ProfilesRepository;
  routeData: RouteDataRepository;
  logger: Logger;
}

const OVERRIDABLE_KEYS = [
  "name",
  "faction",
  "level",
  "movementMode",
  "speedBonusPct",
  "lockedTaxiNodeIds",
  "hearthstone",
  "enemyHubWarnings",
  "isDefault",
] as const;

/**
 * Convert a stored row to its DTO.
 *
 * @param row - Stored row.
 * @returns The DTO, with every field present.
 */
function toDto(row: ProfileRow): ProfileDto {
  return {
    id: row.id,
    name: row.name,
    faction: row.faction,
    level: row.level,
    movementMode: row.movementMode,
    speedBonusPct: row.speedBonusPct,
    lockedTaxiNodeIds: row.lockedTaxiNodeIds,
    hearthstone: { enabled: row.hearthstone.enabled, npcId: row.hearthstone.npcId },
    enemyHubWarnings: row.enemyHubWarnings,
    isDefault: row.isDefault,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Create the profiles service.
 *
 * @param deps - Repositories and logger.
 * @returns The service.
 */
export function createProfilesService(deps: ProfilesServiceDeps): ProfilesService {
  const { profiles, routeData, logger } = deps;

  /**
   * Validate a body and, when route data is imported, check the taxi node and innkeeper ids against it.
   *
   * @param body - The parsed request body.
   * @returns The normalized profile.
   * @throws ProfileValidationError with every problem found.
   */
  async function validateForWrite(body: unknown): Promise<NormalizedProfile> {
    const validation = validateProfileInput(body);
    if ("details" in validation) {
      throw new ProfileValidationError(validation.details);
    }
    const profile = validation.value;
    const latestImport = await routeData.latestImport();
    if (latestImport === null) {
      return profile;
    }
    const details: ErrorDetail[] = [];
    const known = await routeData.existingTaxiNodeIds(profile.lockedTaxiNodeIds);
    profile.lockedTaxiNodeIds.forEach((id, index) => {
      if (!known.has(id)) {
        details.push({ path: `lockedTaxiNodeIds.${String(index)}`, problem: "unknown_taxi_node" });
      }
    });
    const npcId = profile.hearthstone.npcId;
    if (npcId !== null && (await routeData.innkeeper(npcId)) === null) {
      details.push({ path: "hearthstone.npcId", problem: "not_an_innkeeper" });
    }
    if (details.length > 0) {
      throw new ProfileValidationError(details);
    }
    return profile;
  }

  /**
   * Merge route overrides over a stored profile and validate the result by shape only.
   *
   * @param stored - The stored profile.
   * @param overrides - The request's `overrides`; undefined means none.
   * @returns The normalized profile with the overrides applied.
   * @throws ProfileValidationError with paths prefixed `overrides.`.
   */
  function applyOverrides(stored: ProfileRow, overrides: unknown): NormalizedProfile {
    if (overrides === undefined) {
      return stored;
    }
    if (typeof overrides !== "object" || overrides === null || Array.isArray(overrides)) {
      throw new ProfileValidationError([{ path: "overrides", problem: "type" }]);
    }
    const merged: Record<string, unknown> = {};
    for (const key of OVERRIDABLE_KEYS) {
      merged[key] = Object.hasOwn(overrides, key) ? (overrides as Record<string, unknown>)[key] : stored[key];
    }
    const validation = validateProfileInput(merged);
    if ("details" in validation) {
      const prefixed = validation.details.map((detail) => ({ ...detail, path: `overrides.${detail.path}` }));
      throw new ProfileValidationError(prefixed);
    }
    return validation.value;
  }

  return {
    async list() {
      const rows = await profiles.list();
      return rows.map(toDto);
    },

    async get(id) {
      const row = await profiles.get(id);
      if (row === null) {
        throw new ProfileNotFoundError();
      }
      return toDto(row);
    },

    async create(body) {
      const profile = await validateForWrite(body);
      const row = await profiles.insert(profile);
      logger.info({ profile_id: row.id, operation: "create" }, "profile.saved");
      return toDto(row);
    },

    async update(id, body) {
      const profile = await validateForWrite(body);
      const row = await profiles.replace(id, profile);
      if (row === null) {
        throw new ProfileNotFoundError();
      }
      logger.info({ profile_id: row.id, operation: "update" }, "profile.saved");
      return toDto(row);
    },

    async remove(id) {
      const outcome = await profiles.delete(id);
      if (outcome === "not_found") {
        throw new ProfileNotFoundError();
      }
      if (outcome === "is_default") {
        throw new ProfileIsDefaultError();
      }
      logger.info({ profile_id: id, operation: "delete" }, "profile.saved");
    },

    async resolveRouterProfile(profileId, overrides) {
      const stored = profileId === undefined ? await profiles.getDefault() : await profiles.get(profileId);
      if (stored === null) {
        const details =
          profileId === undefined ? [{ path: "profileId", problem: "no_default_profile" }] : ([] as ErrorDetail[]);
        throw new ProfileNotFoundError(details);
      }
      const effective = applyOverrides(stored, overrides);
      const { hearthstone } = effective;
      const innkeeper =
        hearthstone.enabled && hearthstone.npcId !== null ? await routeData.innkeeper(hearthstone.npcId) : null;
      const bind = innkeeper === null ? null : { mapId: innkeeper.mapId, x: innkeeper.x, y: innkeeper.y };
      return {
        faction: effective.faction,
        level: effective.level,
        movementMode: effective.movementMode,
        speedBonusPct: effective.speedBonusPct,
        lockedTaxiNodeIds: effective.lockedTaxiNodeIds,
        hearthstone: { enabled: hearthstone.enabled, npcId: hearthstone.npcId, bind },
        enemyHubWarnings: effective.enemyHubWarnings,
      };
    },
  };
}
