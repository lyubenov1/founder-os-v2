import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../src/client.js";
import { runMigrations } from "../src/migrations.js";
import { createTestDatabase, type TestDatabase } from "../src/testing.js";
import { migrationsThrough } from "./upgrade-helpers.js";

let database: TestDatabase;
let pool: pg.Pool;
const runId = randomUUID();
const approvals = {
  pending: randomUUID(),
  approved: randomUUID(),
  denied: randomUUID(),
};

const rows = async () =>
  (
    await pool.query<Record<string, unknown>>(
      "SELECT * FROM approval_requests ORDER BY id",
    )
  ).rows;

const setState = (id: string, state: string) =>
  pool.query(
    "UPDATE approval_requests SET state = $2::approval_state WHERE id = $1",
    [id, state],
  );

async function seed() {
  const [conversation, branch, user, assistant] = [1, 2, 3, 4].map(() =>
    randomUUID(),
  );
  await pool.query("INSERT INTO conversations (id, title) VALUES ($1, 'Old')", [
    conversation,
  ]);
  await pool.query(
    "INSERT INTO conversation_branches (id, conversation_id) VALUES ($1, $2)",
    [branch, conversation],
  );
  await pool.query(
    `INSERT INTO messages (id, conversation_id, branch_id, position, role, status, content, completed_at)
     VALUES ($1, $3, $4, 1, 'user', 'completed', 'Hello', now()),
            ($2, $3, $4, 2, 'assistant', 'pending', '', NULL)`,
    [user, assistant, conversation, branch],
  );
  await pool.query(
    `INSERT INTO runs (id, kind, conversation_id, branch_id, user_message_id, assistant_message_id,
       provider_id, billing_mode, contract_version, agent_version_id, skill_version_ids,
       policy_version_id, context_manifest_id, execution)
     VALUES ($1, 'chat', $2, $3, $4, $5, 'fixture', 'local', 1, 'agent', '{}', 'policy', 'manifest', '{}')`,
    [runId, conversation, branch, user, assistant],
  );
  for (const [name, id] of Object.entries(approvals)) {
    await pool.query(
      `INSERT INTO approval_requests (id, run_id, subject_kind, provider_request_id, kind, summary,
         action_hash, policy_version_id, risk_tier, expires_at)
       VALUES ($1, $2, 'provider_request', $3, 'command', 'List files', $4, 'policy', 'R2',
         now() + interval '1 hour')`,
      [id, runId, name, "a".repeat(64)],
    );
  }
  await setState(approvals.approved, "approved");
  await setState(approvals.denied, "denied");
}

beforeAll(async () => {
  database = await createTestDatabase();
  pool = createPool(database.config, {
    applicationName: "founderos-test-upgrade",
  });
  const older = await migrationsThrough(5);
  try {
    await runMigrations(pool, older.folder);
  } finally {
    await older.remove();
  }
  await seed();
});

afterAll(async () => {
  await pool?.end();
  await database?.drop();
});

describe("upgrading to approval previews", () => {
  it("keeps existing approvals, and only refuses to approve one without a preview", async () => {
    const before = await rows();
    await runMigrations(pool);
    expect(await rows()).toEqual(
      before.map((row) => ({ ...row, preview: null })),
    );

    await expect(setState(approvals.pending, "approved")).rejects.toMatchObject(
      { code: "FOE02" },
    );
    await expect(
      pool.query(
        `UPDATE approval_requests SET preview = '{"kind":"command"}' WHERE id = $1`,
        [approvals.pending],
      ),
    ).rejects.toMatchObject({ code: "23001" });
    await setState(approvals.pending, "denied");
    await setState(approvals.approved, "revoked");
  });

  it("refuses a preview that is not a bounded object", async () => {
    for (const preview of [
      "[]",
      JSON.stringify({ text: "x".repeat(33_000) }),
    ]) {
      await expect(
        pool.query(
          `INSERT INTO approval_requests (id, run_id, subject_kind, provider_request_id, kind, summary,
             preview, action_hash, policy_version_id, risk_tier, expires_at)
           VALUES ($1, $2, 'provider_request', $3, 'command', 'List files', $4, $5, 'policy', 'R2',
             now() + interval '1 hour')`,
          [randomUUID(), runId, randomUUID(), preview, "a".repeat(64)],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
  });
});
