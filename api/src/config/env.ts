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
}

/**
 * Parse and validate runtime configuration from environment variables.
 *
 * @param env - Environment variable map to read from.
 * @returns Validated runtime configuration.
 * @throws Error when `DATABASE_URL` is missing or `PORT` is not a valid TCP port.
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

  return {
    port,
    databaseUrl,
    logLevel: env.LOG_LEVEL ?? "info",
    serviceName: env.OTEL_SERVICE_NAME ?? "wowmap-api",
    annotationsDir,
  };
}
