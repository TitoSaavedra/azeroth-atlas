import pg from "pg";

/**
 * Creates the shared connection pool. Queries are traced by the pg auto-instrumentation.
 *
 * @param databaseUrl - PostgreSQL connection URI.
 * @returns Configured PostgreSQL connection pool.
 */
export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
}
