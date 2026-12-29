import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool } from "../src/client.js";
import { runMigrations } from "../src/migrations.js";
import { createTestDatabase, type TestDatabase } from "../src/testing.js";
import { migrationsThrough } from "./upgrade-helpers.js";

let database: TestDatabase;
let pool: pg.Pool;
const validated = randomUUID();
const parked = randomUUID();

const rows = async (table: string) =>
  (
    await pool.query<{ row: object }>(
      `SELECT to_jsonb(t) AS row FROM ${table} t`,
    )
  ).rows;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool(database.config, {
    applicationName: "founderos-test-upgrade-ventures",
  });
  const older = await migrationsThrough(17);
  try {
    await runMigrations(pool, older.folder);
  } finally {
    await older.remove();
  }
  const [workspace, project] = [randomUUID(), randomUUID()];
  await pool.query("INSERT INTO workspaces (id) VALUES ($1)", [workspace]);
  await pool.query(
    "INSERT INTO projects (id, workspace_id, name, is_initial) VALUES ($1, $2, 'Old', true)",
    [project, workspace],
  );
  await pool.query(
    `INSERT INTO opportunities (id, project_id, stage, resume_stage, decision_seq)
     VALUES ($1, $3, 'validated', NULL, 1), ($2, $3, 'parked', 'screening', 1)`,
    [validated, parked, project],
  );
  await pool.query(
    `INSERT INTO opportunity_revisions (opportunity_id, seq, fields)
     VALUES ($1, 1, '{"name":"One"}'), ($2, 1, '{"name":"Two"}')`,
    [validated, parked],
  );
  await pool.query(
    `INSERT INTO opportunity_decisions (opportunity_id, seq, from_stage, to_stage, rationale, alternatives, evidence)
     VALUES ($1, 1, 'validating', 'validated', 'Paid.', '', '["x"]'),
            ($2, 1, 'screening', 'parked', 'Later.', '', NULL)`,
    [validated, parked],
  );
});

afterAll(async () => {
  await pool?.end();
  await database?.drop();
});

it("keeps opportunities when ventures are added, and a rerun does nothing", async () => {
  const tables = [
    "opportunities",
    "opportunity_revisions",
    "opportunity_decisions",
  ];
  const read = () => Promise.all(tables.map(rows));
  const before = await read();
  await runMigrations(pool);
  expect(await read()).toEqual(before);
  expect(await rows("ventures")).toEqual([]);

  const applied = await runMigrations(pool);
  expect(applied).toMatchObject({ applied: [] });
  expect(await read()).toEqual(before);
  await pool.query("UPDATE opportunities SET stage = 'venture' WHERE id = $1", [
    validated,
  ]);
});
