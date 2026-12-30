import { once } from "node:events";
import { open } from "node:fs/promises";
import type { Server } from "node:net";
import {
  createPool,
  readMigrationStatus,
  type DatabaseConfig,
} from "@founderos/database";
import { spawnLocked } from "@founderos/database/runtime";
import type { Entries } from "./backup-files.js";
import { CommandError } from "./commands.js";
import type { DatabaseContainer } from "./doctor.js";

type Pool = ReturnType<typeof createPool>;

/** A database, reached by its port for queries and by its container for tools. */
export type DatabaseTarget = {
  readonly config: DatabaseConfig;
  readonly container: DatabaseContainer;
  /** The held operation lock, which a tool that outlives this process keeps. */
  readonly lock?: Server;
};

export async function withPool<T>(
  config: DatabaseConfig,
  work: (pool: Pool) => Promise<T>,
) {
  const pool = createPool(config, {
    applicationName: "founderos-backup",
    max: 1,
    onIdleError: () => undefined,
  });
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

/** Lists every table, read in one snapshot and one time zone. Writes nothing. */
export function tableList(config: DatabaseConfig) {
  return withPool(config, async (pool) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await client.query("SET LOCAL TimeZone = 'UTC'");
      const { rows: queries } = await client.query<{ sql: string }>(
        `SELECT format(
                  'SELECT %L AS name, count(*) || '' '' || md5(coalesce(string_agg(h, '''' ORDER BY h COLLATE "C"), '''')) AS entry FROM (SELECT md5(founderos_row::text) AS h FROM %I.%I founderos_row) s',
                  schemaname || '.' || tablename, schemaname, tablename) AS sql
           FROM pg_tables
          WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
          ORDER BY schemaname, tablename`,
      );
      const tables: Entries = [];
      for (const { sql } of queries) {
        const { rows } = await client.query<{
          name: string;
          entry: string;
        }>(sql);
        tables.push([rows[0]!.name, rows[0]!.entry]);
      }
      await client.query("ROLLBACK");
      return tables;
    } finally {
      client.release(true);
    }
  });
}

/** Refuses while anything else is connected, and a database of other code. */
export function inspectSource(config: DatabaseConfig) {
  return withPool(config, async (pool) => {
    const { rows } = await pool.query<{ clients: number; bytes: string }>(
      `SELECT (SELECT count(*)::int FROM pg_stat_activity
                WHERE datname = current_database() AND backend_type = 'client backend'
                  AND pid <> pg_backend_pid() AND application_name <> 'pg_dump') AS clients,
              pg_database_size(current_database()) AS bytes`,
    );
    if (rows[0]!.clients > 0)
      throw new CommandError(
        "Something still uses the database. Stop the web app, the worker and any other client first.",
      );
    if ((await readMigrationStatus(pool)).status === "invalid")
      throw new CommandError(
        "The database does not match this checkout's code. Use the commit that it runs with.",
      );
    return { bytes: Number(rows[0]!.bytes) };
  });
}

export function knowsWorkspace(config: DatabaseConfig, workspaceId: string) {
  return withPool(config, async (pool) => {
    const { rowCount } = await pool.query(
      "SELECT 1 FROM workspaces WHERE id = $1",
      [workspaceId],
    );
    return rowCount === 1;
  });
}

/**
 * Runs pg_dump or pg_restore in the container, writing or reading one file.
 * Its messages can quote rows, so they are never shown.
 */
async function tool(
  { config, container, lock }: DatabaseTarget,
  [name, ...args]: [string, ...string[]],
  path: string,
  flags: "wx" | "r",
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const file = await open(path, flags, 0o600);
  try {
    const child = spawnLocked(
      lock,
      "docker",
      [
        ...["--host", container.host, "exec", "-i", container.id, name],
        ...["-U", config.user, "-d", config.database, ...args],
      ],
      {
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        stdio:
          flags === "r"
            ? [file.fd, "ignore", "ignore"]
            : ["ignore", file.fd, "ignore"],
        signal,
      },
    );
    const [code] = (await once(child, "close")) as [number | null];
    signal?.throwIfAborted();
    if (code !== 0) throw new CommandError(`${name} failed.`);
    if (flags === "wx") await file.sync();
  } finally {
    await file.close();
  }
}

export const dump = (
  target: DatabaseTarget,
  path: string,
  signal?: AbortSignal,
) => tool(target, ["pg_dump", "-Fc"], path, "wx", signal);

export const load = (
  target: DatabaseTarget,
  path: string,
  signal?: AbortSignal,
) => tool(target, ["pg_restore", "--exit-on-error"], path, "r", signal);
