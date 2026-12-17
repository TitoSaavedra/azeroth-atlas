import path from "node:path";

/**
 * Runtime configuration, read once from the environment.
 * Nothing here is logged verbatim: DATABASE_URL carries credentials.
 */
export interface AppConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly logLevel: string;
  readonly serviceName: string;
  readonly annotationsDir: string;
  /** Origin of the router daemon (`ROUTER_URL`), without a trailing slash. */
  readonly routerUrl: string;
}

const DEFAULT_ROUTER_URL = "http://127.0.0.1:3103";
const ROUTER_URL_MESSAGE = "ROUTER_URL must be an http URL without path, query, fragment or credentials";

/**
 * Validate the router URL: an `http:` origin with no path, query, fragment or credentials.
 *
 * @param raw - The raw `ROUTER_URL` value.
 * @returns The origin without a trailing slash.
 * @throws Error when the value is not such an origin.
 */
function parseRouterUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(ROUTER_URL_MESSAGE);
  }
  const hasPath = url.pathname !== "/";
  const hasCredentials = url.username !== "" || url.password !== "";
  const hasQueryOrFragment = raw.includes("?") || raw.includes("#");
  if (url.protocol !== "http:" || hasPath || hasCredentials || hasQueryOrFragment) {
    throw new Error(ROUTER_URL_MESSAGE);
  }
  return `http://${url.host}`;
}

/**
 * Parse and validate runtime configuration from environment variables.
 *
 * @param env - Environment variable map to read from.
 * @returns Validated runtime configuration.
 * @throws Error when `DATABASE_URL` is missing, `PORT` is not a valid TCP port, or `ROUTER_URL` is not an `http:` origin.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set");
  }

  const rawPort = env.PORT ?? "3102";
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT must be a valid TCP port, got "${rawPort}"`);
  }

  const rawAnnotationsDir = env.ANNOTATIONS_DIR?.trim();
  const annotationsDir = rawAnnotationsDir
    ? path.resolve(rawAnnotationsDir)
    : path.resolve(process.cwd(), "data/annotations");

  const routerUrl = parseRouterUrl(env.ROUTER_URL ?? DEFAULT_ROUTER_URL);

  return {
    port,
    databaseUrl,
    logLevel: env.LOG_LEVEL ?? "info",
    serviceName: env.OTEL_SERVICE_NAME ?? "wowmap-api",
    annotationsDir,
    routerUrl,
  };
}
