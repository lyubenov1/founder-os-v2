import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPool } from "../src/client.js";
import {
  MigrationError,
  readMigrations,
  runMigrations,
} from "../src/migrations.js";
import { createTestDatabase, type TestDatabase } from "../src/testing.js";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function freshDatabase(): Promise<{
  database: TestDatabase;
  pool: pg.Pool;
}> {
  const database = await createTestDatabase();
  cleanups.push(() => database.drop());
  const pool = createPool(database.config, {
    applicationName: "founderos-test",
    max: 4,
  });
  cleanups.push(() => pool.end());
  return { database, pool };
}

type Entry = { tag: string; when: number; sql: string };

/** Writes a Drizzle-format migration folder for scenarios the real folder cannot show. */
async function migrationFolder(entries: Entry[]) {
  const dir = await mkdtemp(join(tmpdir(), "founderos-migrations-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "meta"));
  const journal = {
    version: "7",
    dialect: "postgresql",
    entries: entries.map((entry, idx) => ({
      idx,
      version: "7",
      when: entry.when,
      tag: entry.tag,
      breakpoints: true,
    })),
  };
  await writeFile(join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  for (const entry of entries) {
    await writeFile(join(dir, `${entry.tag}.sql`), entry.sql);
  }
  return pathToFileURL(`${dir}/`);
}

async function historyCount(pool: pg.Pool) {
  const { rows } = await pool.query<{ count: string }>(
    `SELECT count(*) FROM "drizzle"."__drizzle_migrations"`,
  );
  return Number(rows[0]?.count);
}

async function advisoryLocks(pool: pg.Pool) {
  const { rows } = await pool.query<{ count: string }>(
    "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
  );
  return Number(rows[0]?.count);
}

async function tableExists(pool: pg.Pool, name: string) {
  const { rows } = await pool.query<{ found: string | null }>(
    "SELECT to_regclass($1) AS found",
    [name],
  );
  return rows[0]?.found !== null;
}

describe("checked-in migrations on a fresh database", () => {
  it("apply once and rerun cleanly", async () => {
    const { pool } = await freshDatabase();
    const tags = (await readMigrations()).map((migration) => migration.tag);

    const first = await runMigrations(pool);
    expect(first).toEqual({ applied: tags, previouslyApplied: 0 });

    const second = await runMigrations(pool);
    expect(second).toEqual({ applied: [], previouslyApplied: tags.length });
    expect(await historyCount(pool)).toBe(tags.length);
  });

  it("serialize concurrent runners so each migration applies once", async () => {
    const { database, pool } = await freshDatabase();
    const other = createPool(database.config, {
      applicationName: "founderos-test-2",
    });
    cleanups.push(() => other.end());
    const tags = (await readMigrations()).map((migration) => migration.tag);

    const results = await Promise.all([
      runMigrations(pool),
      runMigrations(other),
    ]);

    expect(results.map((result) => result.applied.length).sort()).toEqual([
      0,
      tags.length,
    ]);
    expect(await historyCount(pool)).toBe(tags.length);
  });

  it("enable pgvector with working distance search and HNSW indexes", async () => {
    const { pool } = await freshDatabase();
    await runMigrations(pool);

    const { rows: extension } = await pool.query<{ extversion: string }>(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    );
    expect(extension[0]?.extversion).toBe("0.8.7");

    await pool.query(
      "CREATE TABLE probe_vectors (id int PRIMARY KEY, embedding vector(3))",
    );
    await pool.query(
      "CREATE INDEX ON probe_vectors USING hnsw (embedding vector_cosine_ops)",
    );
    await pool.query(
      "INSERT INTO probe_vectors VALUES (1, '[1,0,0]'), (2, '[0,1,0]'), (3, '[0.9,0.1,0]')",
    );
    const { rows } = await pool.query<{ id: number }>(
      "SELECT id FROM probe_vectors ORDER BY embedding <=> '[1,0,0]' LIMIT 2",
    );
    expect(rows.map((row) => row.id)).toEqual([1, 3]);
  });

  it("support indexed full-text search", async () => {
    const { pool } = await freshDatabase();
    await runMigrations(pool);

    await pool.query(
      `CREATE TABLE probe_documents (
         id int PRIMARY KEY,
         body text NOT NULL,
         search tsvector GENERATED ALWAYS AS (to_tsvector('english', body)) STORED
       )`,
    );
    await pool.query("CREATE INDEX ON probe_documents USING gin (search)");
    await pool.query(
      `INSERT INTO probe_documents (id, body) VALUES
         (1, 'Teams review new designs with customer interviews'),
         (2, 'Quarterly metrics for the warehouse')`,
    );
    const { rows } = await pool.query<{ id: number }>(
      `SELECT id FROM probe_documents
       WHERE search @@ websearch_to_tsquery('english', 'customer interview')`,
    );
    expect(rows.map((row) => row.id)).toEqual([1]);
  });
});

describe("migration failures", () => {
  const base = {
    tag: "0000_base",
    when: 1_000,
    sql: "CREATE TABLE base_table (id int);",
  };

  it("roll back only the failing migration and name it", async () => {
    const { pool } = await freshDatabase();
    const broken = {
      tag: "0001_broken",
      when: 2_000,
      sql: "CREATE TABLE partial_table (id int);\n--> statement-breakpoint\nCREATE TABLEE nope (id int);",
    };

    const failure = await runMigrations(
      pool,
      await migrationFolder([base, broken]),
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(MigrationError);
    expect(failure).toMatchObject({
      migration: "0001_broken",
      sqlState: "42601",
      appliedBeforeFailure: ["0000_base"],
    });
    expect((failure as Error).message).toMatch(
      /^Migration 0001_broken failed and was rolled back: syntax error.*Applied earlier in this run: 0000_base\.$/,
    );
    expect(await tableExists(pool, "base_table")).toBe(true);
    expect(await tableExists(pool, "partial_table")).toBe(false);
    expect(await historyCount(pool)).toBe(1);
    expect(await advisoryLocks(pool)).toBe(0);

    const fixed = { ...broken, sql: "CREATE TABLE partial_table (id int);" };
    const retry = await runMigrations(
      pool,
      await migrationFolder([base, fixed]),
    );
    expect(retry).toEqual({ applied: ["0001_broken"], previouslyApplied: 1 });
  });

  it("let a later migration use an enum value an earlier one added to an existing type", async () => {
    const { pool } = await freshDatabase();
    const create = {
      tag: "0000_create_status",
      when: 1_000,
      sql: "CREATE TYPE status AS ENUM ('a');",
    };
    await runMigrations(pool, await migrationFolder([create]));

    // An upgrade run: PostgreSQL rejects using 'b' (SQLSTATE 55P04) if the
    // ALTER TYPE and the use share a transaction on an already-committed type.
    const result = await runMigrations(
      pool,
      await migrationFolder([
        create,
        {
          tag: "0001_add_status_b",
          when: 2_000,
          sql: "ALTER TYPE status ADD VALUE 'b';",
        },
        {
          tag: "0002_use_status_b",
          when: 3_000,
          sql: "CREATE TABLE items (state status NOT NULL DEFAULT 'b');\n--> statement-breakpoint\nINSERT INTO items DEFAULT VALUES;",
        },
      ]),
    );

    expect(result.applied).toEqual(["0001_add_status_b", "0002_use_status_b"]);
    const { rows } = await pool.query<{ state: string }>(
      "SELECT state FROM items",
    );
    expect(rows).toEqual([{ state: "b" }]);
    expect(await advisoryLocks(pool)).toBe(0);
  });

  it("reject a migration edited after it was applied", async () => {
    const { pool } = await freshDatabase();
    await runMigrations(pool, await migrationFolder([base]));

    const edited = await migrationFolder([
      { ...base, sql: "CREATE TABLE renamed (id int);" },
    ]);

    await expect(runMigrations(pool, edited)).rejects.toThrow(
      /Migration 0000_base was edited after it was applied/,
    );
  });

  it("reject an older unapplied migration instead of skipping it", async () => {
    const { pool } = await freshDatabase();
    const later = {
      tag: "0001_later",
      when: 3_000,
      sql: "CREATE TABLE later_table (id int);",
    };
    await runMigrations(pool, await migrationFolder([base, later]));

    // A branch generated this before `later` merged, then renumbered it on rebase.
    const stale = {
      tag: "0002_stale",
      when: 2_000,
      sql: "CREATE TABLE stale_table (id int);",
    };
    const folder = await migrationFolder([base, later, stale]);

    await expect(runMigrations(pool, folder)).rejects.toMatchObject({
      migration: "0002_stale",
      message: expect.stringMatching(
        /older than the latest applied migration/,
      ) as unknown,
    });
    expect(await tableExists(pool, "stale_table")).toBe(false);
  });

  it("reject a database that is ahead of the checkout", async () => {
    const { pool } = await freshDatabase();
    const next = {
      tag: "0001_next",
      when: 2_000,
      sql: "CREATE TABLE next_table (id int);",
    };
    await runMigrations(pool, await migrationFolder([base, next]));

    await expect(
      runMigrations(pool, await migrationFolder([base])),
    ).rejects.toThrow(/does not contain/);
  });

  it("report connection and authentication failures without the password", async () => {
    const { database } = await freshDatabase();
    const wrongPassword = "wrong-password-0123456789";
    const scenarios = [
      { ...database.config, password: wrongPassword },
      { ...database.config, port: 1 },
    ];
    for (const config of scenarios) {
      const pool = createPool(config, {
        applicationName: "founderos-test-bad",
        max: 1,
      });
      cleanups.push(() => pool.end());
      const failure = (await runMigrations(pool).catch(
        (error: unknown) => error,
      )) as Error;
      expect(failure).toBeInstanceOf(MigrationError);
      expect(failure.message).toMatch(/^Could not connect to the database: /);
      // Only PostgreSQL SQLSTATE codes are reported as such (28P01: bad password).
      expect(failure).toMatchObject({
        sqlState: config.port === 1 ? undefined : "28P01",
      });
      expect(failure.message).not.toContain(database.config.password);
      expect(failure.message).not.toContain(wrongPassword);
    }
  });
});

describe("connection pools", () => {
  async function terminateIdleConnection(pool: pg.Pool, admin: pg.Pool) {
    const client = await pool.connect();
    const { rows } = await client.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );
    client.release();
    await admin.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid]);
  }

  it("report a failed idle connection to the handler and keep working", async () => {
    const { database, pool: admin } = await freshDatabase();
    const onIdleError = vi.fn();
    const pool = createPool(database.config, {
      applicationName: "founderos-test-idle",
      max: 1,
      onIdleError,
    });
    cleanups.push(() => pool.end());

    await terminateIdleConnection(pool, admin);

    await vi.waitFor(() => expect(onIdleError).toHaveBeenCalledOnce());
    const { rows } = await pool.query<{ ok: number }>("SELECT 1 AS ok");
    expect(rows).toEqual([{ ok: 1 }]);
  });

  it("log idle connection failures by default without connection details", async () => {
    const { database, pool: admin } = await freshDatabase();
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    cleanups.push(() => {
      logged.mockRestore();
      return Promise.resolve();
    });
    const pool = createPool(database.config, {
      applicationName: "founderos-test-idle",
      max: 1,
    });
    cleanups.push(() => pool.end());

    await terminateIdleConnection(pool, admin);

    await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce());
    const message = String(logged.mock.calls[0]?.[0]);
    expect(message).toMatch(
      /^founderos-test-idle: idle database connection failed: /,
    );
    expect(message).not.toContain(database.config.password);
  });
});

describe("test databases", () => {
  it("are isolated per call and removed by drop", async () => {
    const first = await createTestDatabase();
    const second = await createTestDatabase();
    expect(first.name).not.toBe(second.name);

    await first.drop();
    await second.drop();

    const admin = await createTestDatabase();
    cleanups.push(() => admin.drop());
    const pool = createPool(admin.config, {
      applicationName: "founderos-test",
      max: 1,
    });
    cleanups.push(() => pool.end());
    const { rows } = await pool.query<{ datname: string }>(
      "SELECT datname FROM pg_database WHERE datname = ANY($1)",
      [[first.name, second.name]],
    );
    expect(rows).toEqual([]);
  });
});
