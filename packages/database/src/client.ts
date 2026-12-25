import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import type { DatabaseConfig } from "./config.js";
import * as schema from "./schema.js";

export type PoolOptions = {
  /** Shown in pg_stat_activity, e.g. "founderos-web" or "founderos-worker". */
  readonly applicationName: string;
  readonly max?: number;
  /**
   * Called when an idle connection fails, for example after a database restart.
   * The pool discards that connection and opens a new one on the next query. The
   * default logs the error message, which never includes connection details.
   */
  readonly onIdleError?: (error: Error) => void;
};

export function createPool(config: DatabaseConfig, options: PoolOptions) {
  const pool = new pg.Pool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    application_name: options.applicationName,
    max: options.max ?? 10,
    connectionTimeoutMillis: 5_000,
  });
  // Without a listener, pg's idle-client "error" event crashes the process.
  pool.on(
    "error",
    options.onIdleError ??
      ((error) => {
        console.error(
          `${options.applicationName}: idle database connection failed: ${error.message}`,
        );
      }),
  );
  return pool;
}

export function createDatabase(pool: pg.Pool) {
  return drizzle({ client: pool, schema });
}

export type Database = ReturnType<typeof createDatabase>;
