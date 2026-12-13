import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ApiError,
  NetworkError,
  createApiClient,
  type LegMode,
  type RouteRequestDto,
  type RouteResponseDto,
  type StopUnwalkableDetailDto,
  type UnavailableCode,
  type WarningCode,
} from "../src/index.js";

const FIXTURE_DIR = new URL("../../../api/test/fixtures/route/", import.meta.url);

/** One call the fake fetch saw. */
interface Seen {
  url: string;
  init: RequestInit;
}

/**
 * Read one fixture as parsed JSON.
 *
 * @param name - File name in the route fixtures folder.
 * @returns The parsed value.
 */
function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), "utf8"));
}

/**
 * Build a client over a fake fetch.
 *
 * @param respond - Produces the response, or throws.
 * @returns The client and the calls the fake saw.
 */
function clientOver(respond: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fake = ((input: string | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    seen.push(call);
    return Promise.resolve(respond(call));
  }) as typeof fetch;
  return { client: createApiClient({ baseUrl: "http://api.example.test", fetch: fake }), seen };
}

/**
 * Read the string body of a recorded call.
 *
 * @param call - The recorded call.
 * @returns The body, or an empty string when it is not a string.
 */
function bodyText(call: Seen | undefined): string {
  const body = call?.init.body;
  return typeof body === "string" ? body : "";
}

/**
 * Build a JSON response.
 *
 * @param status - HTTP status.
 * @param body - Value to serialize.
 * @returns The response.
 */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const REQUEST = fixture("request-p1-full.json") as RouteRequestDto;
const FILES = readdirSync(FIXTURE_DIR).filter((name) => !name.startsWith("request-"));
const RESPONSE_FILES = FILES.filter((name) => !name.startsWith("error-"));
const ERROR_FILES = FILES.filter((name) => name.startsWith("error-"));

/**
 * Run the route call and return the rejection.
 *
 * @param respond - The fake server.
 * @returns The thrown value.
 */
async function failureOf(respond: () => Response): Promise<unknown> {
  const { client } = clientOver(respond);
  return client.route(REQUEST).catch((error: unknown) => error);
}

describe("client route() request", () => {
  it("posts the JSON body to /api/route with a traceparent", async () => {
    const { client, seen } = clientOver(() => json(200, fixture("two-stops-walk-elevator.json")));
    await client.route(REQUEST);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("http://api.example.test/api/route");
    expect(seen[0]?.init.method).toBe("POST");
    expect(JSON.parse(bodyText(seen[0]))).toEqual(REQUEST);
    const headers = new Headers(seen[0]?.init.headers);
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
  });

  it("passes the caller's abort signal to fetch", async () => {
    const { client, seen } = clientOver(() => json(200, fixture("two-stops-walk-elevator.json")));
    const controller = new AbortController();
    await client.route(REQUEST, { signal: controller.signal });
    expect(seen[0]?.init.signal).toBe(controller.signal);
  });

  it("rejects with NetworkError when no response arrives", async () => {
    const failure = await failureOf(() => {
      throw new TypeError("fetch failed");
    });
    expect(failure).toBeInstanceOf(NetworkError);
  });
});

describe("client route() 200 bodies", () => {
  it.each(RESPONSE_FILES)("resolves %s to an equal value", async (name) => {
    const body = fixture(name);
    const { client } = clientOver(() => json(200, body));
    const result: RouteResponseDto = await client.route(REQUEST);
    expect(result).toEqual(body);
  });
});

describe("client route() error bodies", () => {
  it.each(ERROR_FILES)("rejects %s with an equal ApiError", async (name) => {
    const match = /^error-(\d{3})-([a-z_]+)\.json$/.exec(name);
    const body = fixture(name) as { error: string; message: string; details: unknown[]; requestId: string | null };
    const failure = await failureOf(() => json(Number(match?.[1]), body));
    expect(failure).toBeInstanceOf(ApiError);
    const error = failure as ApiError;
    expect(error.status).toBe(Number(match?.[1]));
    expect(error.code).toBe(match?.[2]);
    expect(error.message).toBe(body.message);
    expect(error.details).toEqual(body.details);
    expect(error.requestId).toBe(body.requestId);
  });

  it("lets a caller narrow stop_unwalkable details by code", async () => {
    const failure = (await failureOf(() => json(422, fixture("error-422-stop_unwalkable.json")))) as ApiError;
    const details = failure.details as unknown as StopUnwalkableDetailDto[];
    expect(details.map((detail) => detail.nearestYd)).toEqual([57.3, null]);
  });
});

describe("ApiError.details", () => {
  it("keeps object entries as sent", async () => {
    const entries = [
      { stopIndex: 1, nearestYd: 2.5 },
      { path: "x", problem: "range" },
    ];
    const failure = (await failureOf(() => json(422, { error: "x", details: entries }))) as ApiError;
    expect(failure.details).toEqual(entries);
  });

  it("drops non-object entries", async () => {
    const failure = (await failureOf(() => json(400, { error: "x", details: [1, "a", null, { a: 1 }] }))) as ApiError;
    expect(failure.details).toEqual([{ a: 1 }]);
  });

  it("is empty when the body has no details", async () => {
    const failure = (await failureOf(() => json(400, { error: "x" }))) as ApiError;
    expect(failure.details).toEqual([]);
  });

  it("is empty for a body that is not JSON", async () => {
    const failure = (await failureOf(() => new Response("<html>bad gateway</html>", { status: 502 }))) as ApiError;
    expect(failure.details).toEqual([]);
    expect(failure.code).toBe("http_error");
  });

  it("keeps a stop_unwalkable detail with nearestYd null as sent", async () => {
    const entry = { stopIndex: 0, nearestYd: null };
    const failure = (await failureOf(() => json(422, { error: "stop_unwalkable", details: [entry] }))) as ApiError;
    expect(failure.details).toEqual([entry]);
  });
});

describe("ApiError.requestId", () => {
  it("is the body's requestId when it is a string", async () => {
    const failure = (await failureOf(() => json(404, { error: "x", requestId: "req-42" }))) as ApiError;
    expect(failure.requestId).toBe("req-42");
  });

  it("is null when the body's requestId is null", async () => {
    const failure = (await failureOf(() => json(400, { error: "x", requestId: null }))) as ApiError;
    expect(failure.requestId).toBeNull();
  });

  it("is null when the body has no requestId", async () => {
    const failure = (await failureOf(() => json(400, { error: "x" }))) as ApiError;
    expect(failure.requestId).toBeNull();
  });

  it("is null when the body's requestId is not a string", async () => {
    const failure = (await failureOf(() => json(400, { error: "x", requestId: 7 }))) as ApiError;
    expect(failure.requestId).toBeNull();
  });

  it("is null for a body that is not JSON", async () => {
    const failure = (await failureOf(() => new Response("oops", { status: 500 }))) as ApiError;
    expect(failure.requestId).toBeNull();
  });
});

describe("contract lists", () => {
  const LEG_MODES = {
    walk: true,
    swim: true,
    steep: true,
    flight: true,
    boat: true,
    zeppelin: true,
    tram: true,
    elevator: true,
    portal: true,
    crossing: true,
    hearthstone: true,
  } satisfies Record<LegMode, true>;
  const WARNING_CODES = {
    high_level_zone: true,
    enemy_hub: true,
    zone_level_unknown: true,
    approximate_long_route: true,
    transport_data_missing: true,
    tiles_missing: true,
    search_capped: true,
    hearthstone_bind_missing: true,
    hearthstone_bind_unreachable: true,
  } satisfies Record<WarningCode, true>;
  const UNAVAILABLE_CODES = {
    unreachable_by_ground: true,
    no_danger_on_fastest: true,
    no_safer_route: true,
    not_requested: true,
  } satisfies Record<UnavailableCode, true>;

  /**
   * Collect the values the 200 fixtures use.
   *
   * @returns The modes, warning codes and unavailable codes found.
   */
  function found() {
    const modes = new Set<string>();
    const warnings = new Set<string>();
    const unavailable = new Set<string>();
    for (const name of RESPONSE_FILES) {
      const body = fixture(name) as RouteResponseDto;
      for (const warning of body.warnings) {
        warnings.add(warning.code);
      }
      for (const entry of body.unavailable) {
        unavailable.add(entry.code);
      }
      for (const variant of body.variants) {
        for (const code of variant.summary.warningCodes) {
          warnings.add(code);
        }
        for (const leg of variant.legs) {
          modes.add(leg.mode);
          for (const warning of leg.warnings) {
            warnings.add(warning.code);
          }
        }
      }
    }
    return { modes, warnings, unavailable };
  }

  it("LegMode equals the set of modes the fixtures use", () => {
    expect([...found().modes].sort()).toEqual(Object.keys(LEG_MODES).sort());
  });

  it("WarningCode equals the set of warning codes the fixtures use", () => {
    expect([...found().warnings].sort()).toEqual(Object.keys(WARNING_CODES).sort());
  });

  it("UnavailableCode equals the set of codes the fixtures use", () => {
    expect([...found().unavailable].sort()).toEqual(Object.keys(UNAVAILABLE_CODES).sort());
  });
});
