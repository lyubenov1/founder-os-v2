import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../src/client.js";
import { runMigrations } from "../src/migrations.js";
import { createTestDatabase, type TestDatabase } from "../src/testing.js";
import { migrationsThrough } from "./upgrade-helpers.js";

let database: TestDatabase;
let pool: pg.Pool;
const workspace = randomUUID();
const project = randomUUID();
const signal = randomUUID();
const claim = randomUUID();
const insight = randomUUID();
const conversation = randomUUID();

const tables = [
  "conversations",
  "signal_claim_versions",
  "signal_assessments",
  "signal_insights",
  "knowledge_proposals",
];

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool(database.config, {
    applicationName: "founderos-test-upgrade-sources",
  });
  const older = await migrationsThrough(17);
  try {
    await runMigrations(pool, older.folder);
  } finally {
    await older.remove();
  }
  await pool.query("INSERT INTO workspaces (id) VALUES ($1)", [workspace]);
  await pool.query(
    "INSERT INTO projects (id, workspace_id, name) VALUES ($1, $2, 'Old')",
    [project, workspace],
  );
  await pool.query(
    `INSERT INTO signals (id, workspace_id, project_id, title, content, sha256, author, question)
     VALUES ($1, $2, $3, 'Old', 'Old text', encode(sha256('Old text'), 'hex'), '', '')`,
    [signal, workspace, project],
  );
  await pool.query(
    "INSERT INTO signal_claims (id, signal_id) VALUES ($1, $2)",
    [claim, signal],
  );
  await pool.query(
    `INSERT INTO signal_claim_versions (claim_id, signal_id, version, statement, kind, status, evidence)
     VALUES ($1, $2, 1, 'Old claim', 'fact', 'supported', '[{"note":"Seen"}]')`,
    [claim, signal],
  );
  await pool.query(
    `INSERT INTO signal_assessments (signal_id, version, verdict, summary, limitations, scores, weights)
     VALUES ($1, 1, 'actionable', 'Old', '', '{}', '{}')`,
    [signal],
  );
  await pool.query(
    `INSERT INTO signal_insights (id, signal_id, statement, implications, tags)
     VALUES ($1, $2, 'Old', 'Old', '{}')`,
    [insight, signal],
  );
  await pool.query(
    `INSERT INTO knowledge_proposals (id, project_id, source_kind, source_record_id, source_sha256, state, version)
     VALUES ($1, $2, 'insight', $3, repeat('a', 64), 'proposed', 1)`,
    [randomUUID(), project, insight],
  );
  await pool.query(
    "INSERT INTO conversations (id, title, project_id) VALUES ($1, 'Old', $2)",
    [conversation, project],
  );
});

afterAll(async () => {
  await pool?.end();
  await database?.drop();
});

describe("upgrading to recorded sources", () => {
  it("keeps every record, with no source, also when run again", async () => {
    const read = async () =>
      Object.fromEntries(
        await Promise.all(
          tables.map(async (table) => [
            table,
            (
              await pool.query<Record<string, unknown>>(
                `SELECT * FROM ${table}`,
              )
            ).rows[0]!,
          ]),
        ),
      ) as Record<string, Record<string, unknown>>;
    const before = await read();
    await runMigrations(pool);
    const after = await read();
    for (const table of tables) {
      const column = table === "conversations" ? "signal_id" : "source_run_id";
      // A proposal keeps its own columns, and an old one is never the app's.
      expect(after[table]).toEqual(
        table === "knowledge_proposals"
          ? { ...before[table], automatic: false }
          : { ...before[table], [column]: null },
      );
    }
    await runMigrations(pool);
    expect(await read()).toEqual(after);
    // An old conversation is never said to have been started from a signal.
    await expect(
      pool.query("UPDATE conversations SET signal_id = $1 WHERE id = $2", [
        signal,
        conversation,
      ]),
    ).rejects.toThrow(/cannot change/);
  });
});
