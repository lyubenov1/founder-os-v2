import { randomUUID } from "node:crypto";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { UNKNOWN_USAGE, type AgentEvent } from "@founderos/providers";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConversationStore } from "../src/conversations.js";
import { createProjectStore } from "../src/projects.js";
import { countOpenRuns, createRunStore } from "../src/runs.js";
import {
  fixtureRunSpec,
  noEnqueue,
  TEST_WORKSPACE_ID,
  testProjectId,
} from "./helpers.js";

/* The Overview's active-run count reads the `runs` table. */

let pool: pg.Pool;
let db: Database;
let drop: () => Promise<void>;

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-run-counts",
  });
  await runMigrations(pool);
  db = createDatabase(pool);
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

const owner = "worker:test";

function event(
  runId: string,
  type: AgentEvent["type"],
  payload: unknown,
): AgentEvent {
  return {
    contractVersion: 2,
    runId,
    providerSessionId: `thr_${runId}`,
    providerTurnId: "turn_1",
    timestamp: new Date().toISOString(),
    type,
    payload,
  } as AgentEvent;
}

/** A queued run on its own conversation, so runs don't share a branch. */
async function queued(projectId?: string, workspaceId = TEST_WORKSPACE_ID) {
  const conversations = createConversationStore(db);
  const created = await conversations.createConversation({
    title: "Count",
    projectId: projectId ?? (await testProjectId(db)),
  });
  if (created.status !== "created") throw new Error(created.reason);
  const spec = fixtureRunSpec();
  const started = await conversations.startTurn(
    {
      branchId: created.branch.id,
      content: "Hello",
      run: { ...spec, execution: { ...spec.execution, workspaceId } },
    },
    noEnqueue,
  );
  if (started.status !== "started") throw new Error(started.reason);
  return started.runId;
}

async function running() {
  const runId = await queued();
  const claim = await createRunStore(db).claim(
    runId,
    owner,
    60_000,
    TEST_WORKSPACE_ID,
  );
  if (claim.status !== "claimed") throw new Error(claim.status);
  return runId;
}

async function append(runId: string, next: AgentEvent) {
  const outcome = await createRunStore(db).append(runId, owner, next);
  if (outcome.status !== "appended") throw new Error(outcome.status);
  return outcome.state;
}

describe("countOpenRuns", () => {
  it("counts zero when there are no runs", async () => {
    expect(await countOpenRuns(db, TEST_WORKSPACE_ID)).toEqual({
      total: 0,
      byState: { queued: 0, running: 0, awaiting_approval: 0 },
    });
  });

  it("counts queued, running and awaiting-approval runs, and no ended run", async () => {
    await queued();
    await queued();
    await running();
    const waiting = await running();
    expect(
      await append(
        waiting,
        event(waiting, "approval.requested", {
          approvalId: randomUUID(),
          providerRequestId: "n:1",
          kind: "command",
          summary: "Run ls",
          actionHash: "a".repeat(64),
          expiresAt: null,
        }),
      ),
    ).toBe("awaiting_approval");

    const succeeded = await running();
    expect(
      await append(
        succeeded,
        event(succeeded, "run.completed", { usage: UNKNOWN_USAGE }),
      ),
    ).toBe("succeeded");
    const cancelled = await queued();
    expect(
      await createRunStore(db).requestTermination(cancelled, "owner_cancel"),
    ).toMatchObject({ status: "cancelled" });

    expect(await countOpenRuns(db, TEST_WORKSPACE_ID)).toEqual({
      total: 4,
      byState: { queued: 2, running: 1, awaiting_approval: 1 },
    });
  });

  it("counts only runs of the workspace's open projects", async () => {
    const projects = createProjectStore(db);
    const workspaceId = randomUUID();
    const registered = await projects.registerWorkspace(workspaceId);
    if (registered.status !== "registered") throw new Error(registered.reason);
    const first = registered.initialProject.id;
    const second = randomUUID();
    await projects.createProject({ id: second, workspaceId, name: "Second" });
    await queued(first, workspaceId);
    await queued(second, workspaceId);
    await queued(second, workspaceId);
    const total = async (workspace: string, project?: string) =>
      (await countOpenRuns(db, workspace, project)).total;

    expect(await total(workspaceId)).toBe(3);
    expect(await total(workspaceId, first)).toBe(1);
    expect(await total(workspaceId, second)).toBe(2);
    expect(await total(TEST_WORKSPACE_ID)).toBe(4);
    // A project of another workspace is not counted.
    expect(await total(TEST_WORKSPACE_ID, first)).toBe(0);

    // The Overview links to open projects only.
    await pool.query("UPDATE projects SET archived_at = now() WHERE id = $1", [
      second,
    ]);
    expect(await total(workspaceId)).toBe(1);
  });

  it("does not count a run without a project", async () => {
    const before = await countOpenRuns(db, TEST_WORKSPACE_ID);
    const runId = await queued();
    const client = await pool.connect();
    try {
      // Only runs from before projects existed have none.
      await client.query("SET session_replication_role = replica");
      await client.query("UPDATE runs SET project_id = NULL WHERE id = $1", [
        runId,
      ]);
    } finally {
      await client.query("RESET session_replication_role");
      client.release();
    }
    expect(await countOpenRuns(db, TEST_WORKSPACE_ID)).toEqual(before);
  });
});
