import type pg from "pg";

export type DatabaseStatus = "ok" | "down";

export interface HealthReport {
  status: "ok" | "degraded";
  db: DatabaseStatus;
}

export interface HealthService {
  check(): Promise<HealthReport>;
}

/**
 * Reports the database status. Errors are returned as data, not thrown, and logged by the caller.
 *
 * @param pool - PostgreSQL connection pool to probe.
 * @returns Health service instance.
 */
export function createHealthService(pool: pg.Pool): HealthService {
  return {
    async check() {
      try {
        await pool.query("SELECT 1");
        return { status: "ok", db: "ok" };
      } catch {
        return { status: "degraded", db: "down" };
      }
    },
  };
}
