import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createPool } from "../src/client.js";
import { readMigrations, runMigrations } from "../src/migrations.js";
import { createTestDatabase, type TestDatabase } from "../src/testing.js";
import { migrationsThrough } from "./upgrade-helpers.js";

let database: TestDatabase;
let pool: pg.Pool;
const opportunity = randomUUID();
const project = randomUUID();

const rows = async (table: string) =>
  (
    await pool.query<{ row: object }>(
      `SELECT to_jsonb(t) AS row FROM ${table} t`,
    )
  ).rows;

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool(database.config, {
    applicationName: "founderos-test-upgrade-growth",
  });
  // Found by name: the number changes when the migration is generated again.
  const added = (await readMigrations()).find(({ tag }) =>
    tag.endsWith("_add_growth"),
  )!;
  const older = await migrationsThrough(added.index - 1);
  try {
    await runMigrations(pool, older.folder);
  } finally {
    await older.remove();
  }
  const [workspace, venture] = [randomUUID(), randomUUID()];
  await pool.query("INSERT INTO workspaces (id) VALUES ($1)", [workspace]);
  await pool.query(
    "INSERT INTO projects (id, workspace_id, name, is_initial) VALUES ($1, $2, 'Old', true)",
    [project, workspace],
  );
  await pool.query(
    "INSERT INTO opportunities (id, project_id, stage, decision_seq) VALUES ($1, $2, 'venture', 1)",
    [opportunity, project],
  );
  await pool.query(
    `INSERT INTO opportunity_revisions (opportunity_id, seq, fields) VALUES ($1, 1, '{"name":"One"}')`,
    [opportunity],
  );
  await pool.query(
    "INSERT INTO ventures (id, project_id, opportunity_id) VALUES ($1, $2, $3)",
    [venture, project, opportunity],
  );
  await pool.query(
    `INSERT INTO venture_revisions (venture_id, seq, fields) VALUES ($1, 1, '{"name":"One"}')`,
    [venture],
  );
});

afterAll(async () => {
  await pool?.end();
  await database?.drop();
});

it("keeps existing records when leads are added, and a rerun does nothing", async () => {
  const tables = [
    "projects",
    "opportunities",
    "opportunity_revisions",
    "ventures",
    "venture_revisions",
  ];
  const read = () => Promise.all(tables.map(rows));
  const before = await read();
  await runMigrations(pool);
  expect(await read()).toEqual(before);
  expect(await rows("growth_leads")).toEqual([]);

  // The upgraded records can be used, and stay on a rerun.
  const company = randomUUID();
  await pool.query(
    "INSERT INTO growth_companies (id, project_id, name, domain, source) VALUES ($1, $2, 'Example', 'example.com', 'x')",
    [company, project],
  );
  await pool.query(
    "INSERT INTO growth_leads (id, project_id, company_id, opportunity_id) VALUES ($1, $2, $3, $4)",
    [randomUUID(), project, company, opportunity],
  );
  const lead = await rows("growth_leads");
  expect(await runMigrations(pool)).toMatchObject({ applied: [] });
  expect(await read()).toEqual(before);
  expect(await rows("growth_leads")).toEqual(lead);
});

it("keeps recorded interactions when corrections are added", async () => {
  const older = await createTestDatabase();
  const olderPool = createPool(older.config, {
    applicationName: "founderos-test-upgrade-corrections",
  });
  try {
    const added = (await readMigrations()).find(({ tag }) =>
      tag.endsWith("_correct_growth_records"),
    )!;
    const before = await migrationsThrough(added.index - 1);
    try {
      await runMigrations(olderPool, before.folder);
    } finally {
      await before.remove();
    }
    const [workspace, owner, subject, company, lead, reply] = Array.from(
      { length: 6 },
      () => randomUUID(),
    );
    for (const [statement, values] of [
      ["INSERT INTO workspaces (id) VALUES ($1)", [workspace]],
      [
        "INSERT INTO projects (id, workspace_id, name, is_initial) VALUES ($1, $2, 'Old', true)",
        [owner, workspace],
      ],
      [
        "INSERT INTO opportunities (id, project_id, stage, decision_seq) VALUES ($1, $2, 'validated', 1)",
        [subject, owner],
      ],
      [
        "INSERT INTO growth_companies (id, project_id, name, domain, source) VALUES ($1, $2, 'Example', 'example.com', 'x')",
        [company, owner],
      ],
      [
        "INSERT INTO growth_leads (id, project_id, company_id, opportunity_id) VALUES ($1, $2, $3, $4)",
        [lead, owner, company, subject],
      ],
      [
        "INSERT INTO growth_interactions (id, lead_id, type, occurred_on, note) VALUES ($1, $2, 'reply', '2026-01-05', 'Yes')",
        [reply, lead],
      ],
    ] as const) {
      await olderPool.query(statement, [...values]);
    }
    const read = async () =>
      (
        await olderPool.query<{ id: string }>(
          "SELECT * FROM growth_interactions",
        )
      ).rows;
    const recorded = await read();
    expect(await runMigrations(olderPool)).toMatchObject({
      applied: expect.arrayContaining([added.tag]) as unknown,
    });
    expect(await read()).toEqual(recorded);
    await olderPool.query(
      "INSERT INTO growth_corrections (interaction_id, seq, note, reason) VALUES ($1, 1, '', 'x')",
      [reply],
    );
    expect(await runMigrations(olderPool)).toMatchObject({ applied: [] });
    expect(await read()).toEqual(recorded);
  } finally {
    await olderPool.end();
    await older.drop();
  }
});
