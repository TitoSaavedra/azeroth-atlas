/**
 * Runtime configuration, read once from the environment.
 * Nothing here is logged verbatim: DATABASE_URL carries credentials.
 */
export interface AppConfig {
  readonly port: number;
  readonly databaseUrl: string;
  readonly logLevel: string;
  readonly serviceName: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is not set");
  }

  const port = Number(env.PORT ?? "3102");
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT must be a valid TCP port, got "${env.PORT}"`);
  }

  return {
    port,
    databaseUrl,
    logLevel: env.LOG_LEVEL ?? "info",
    serviceName: env.OTEL_SERVICE_NAME ?? "wowmap-api",
  };
}
