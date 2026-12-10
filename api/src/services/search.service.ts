import type { Logger } from "pino";
import type { LayerName } from "../repositories/layers.repo.js";
import type { SearchLang, SearchRepository, SearchResultRow } from "../repositories/search.repo.js";

/** Maximum query length accepted by search; longer inputs are truncated. */
export const MAX_SEARCH_QUERY_LENGTH = 120;

/** Default number of results returned when `limit` is omitted. */
export const DEFAULT_SEARCH_LIMIT = 20;

/** Minimum allowed value for `limit`. */
export const MIN_SEARCH_LIMIT = 1;

/** Maximum allowed value for `limit`. */
export const MAX_SEARCH_LIMIT = 100;

/** Default language when `lang` is omitted. */
export const DEFAULT_SEARCH_LANG: SearchLang = "en";

/** One ranked search result returned by `GET /api/search`. */
export interface SearchResultDto {
  readonly id: number;
  readonly layer: LayerName;
  readonly kind: string;
  readonly icon: string;
  readonly mapId: number;
  readonly npcId: number | null;
  readonly label: string;
  readonly sublabel: string | null;
  readonly category: string | null;
  readonly serviceKind: string | null;
  readonly faction: string | null;
  readonly rank: number | null;
  readonly lng: number;
  readonly lat: number;
  readonly score: number;
}

/** Envelope returned by `GET /api/search`. */
export interface SearchResponseDto {
  readonly query: string;
  readonly lang: SearchLang;
  readonly results: readonly SearchResultDto[];
}

/** Input parameters for {@link SearchService.search}. */
export interface SearchInput {
  readonly query?: string | undefined;
  readonly lang?: string | undefined;
  readonly limit?: number | undefined;
  readonly traceparent?: string | undefined;
}

/** Error codes raised when `GET /api/search` query parameters are invalid. */
export type SearchQueryErrorCode = "invalid_lang" | "invalid_limit";

/** Error thrown when search query parameters fail validation. */
export class InvalidSearchQueryError extends Error {
  readonly code: SearchQueryErrorCode;

  /**
   * Create an {@link InvalidSearchQueryError}.
   *
   * @param code - Machine-readable validation error code.
   * @param message - Human-readable validation message.
   */
  constructor(code: SearchQueryErrorCode, message: string) {
    super(message);
    this.name = "InvalidSearchQueryError";
    this.code = code;
  }
}

/** Service for validating and executing map point and NPC searches. */
export interface SearchService {
  /**
   * Validate query parameters and return ranked search results.
   *
   * @param input - Raw query text, language, limit and optional trace context.
   * @returns Search response envelope.
   * @throws InvalidSearchQueryError when `lang` or `limit` is invalid.
   */
  search(input: SearchInput): Promise<SearchResponseDto>;
}

/**
 * Validate and resolve the search language.
 *
 * @param rawLang - Optional raw language value.
 * @returns Validated `SearchLang` (`"es"` or `"en"`).
 * @throws InvalidSearchQueryError with `invalid_lang` when not `"es"` or `"en"`.
 */
function resolveLang(rawLang: string | undefined): SearchLang {
  if (rawLang === undefined || rawLang === "") {
    return DEFAULT_SEARCH_LANG;
  }
  if (rawLang === "es" || rawLang === "en") {
    return rawLang;
  }
  throw new InvalidSearchQueryError("invalid_lang", `Unsupported search lang: ${rawLang}`);
}

/**
 * Validate and resolve the search result limit.
 *
 * @param rawLimit - Optional numeric limit.
 * @returns Validated integer limit in `[1, 100]`.
 * @throws InvalidSearchQueryError with `invalid_limit` when outside `[1, 100]` or not an integer.
 */
function resolveLimit(rawLimit: number | undefined): number {
  if (rawLimit === undefined) {
    return DEFAULT_SEARCH_LIMIT;
  }
  const isValidLimit = Number.isInteger(rawLimit) && rawLimit >= MIN_SEARCH_LIMIT && rawLimit <= MAX_SEARCH_LIMIT;
  if (!isValidLimit) {
    throw new InvalidSearchQueryError(
      "invalid_limit",
      `Search limit must be an integer between ${MIN_SEARCH_LIMIT} and ${MAX_SEARCH_LIMIT}`,
    );
  }
  return rawLimit;
}

/**
 * Map a database search row into its public camelCase DTO shape.
 *
 * @param row - Database row from {@link SearchRepository}.
 * @returns Public search result DTO.
 */
function toSearchResultDto(row: SearchResultRow): SearchResultDto {
  return {
    id: row.id,
    layer: row.layer,
    kind: row.kind,
    icon: row.icon,
    mapId: row.map_id,
    npcId: row.npc_id,
    label: row.label,
    sublabel: row.sublabel,
    category: row.category,
    serviceKind: row.service_kind,
    faction: row.faction,
    rank: row.rank,
    lng: row.lng,
    lat: row.lat,
    score: row.score,
  };
}

/**
 * Create a {@link SearchService} backed by {@link SearchRepository}.
 *
 * @param repo - Search repository.
 * @param logger - Structured Pino logger.
 * @returns Configured search service instance.
 */
export function createSearchService(repo: SearchRepository, logger: Logger): SearchService {
  return {
    async search(input: SearchInput): Promise<SearchResponseDto> {
      const started = performance.now();
      const lang = resolveLang(input.lang);
      const limit = resolveLimit(input.limit);
      const normalizedQuery = (input.query ?? "").trim().slice(0, MAX_SEARCH_QUERY_LENGTH);
      const logContext = {
        lang,
        limit,
        queryLength: normalizedQuery.length,
        ...(input.traceparent === undefined ? {} : { traceparent: input.traceparent }),
      };

      logger.info(logContext, "search started");

      if (normalizedQuery.length === 0) {
        const durationMs = Math.round(performance.now() - started);
        logger.info({ ...logContext, count: 0, duration_ms: durationMs }, "search finished");
        return {
          query: "",
          lang,
          results: [],
        };
      }

      const rows = await repo.search(normalizedQuery, lang, limit);
      const results = rows.map(toSearchResultDto);
      const durationMs = Math.round(performance.now() - started);
      logger.info({ ...logContext, count: results.length, duration_ms: durationMs }, "search finished");

      return {
        query: normalizedQuery,
        lang,
        results,
      };
    },
  };
}
