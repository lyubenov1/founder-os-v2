import { randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConversationStore } from "../src/conversations.js";
import { createProjectStore, type ProjectStore } from "../src/projects.js";
import { createRunStore } from "../src/runs.js";
import { fixtureRunSpec, noEnqueue } from "./helpers.js";

let pool: pg.Pool;
let projects: ProjectStore;
let conversations: ReturnType<typeof createConversationStore>;
let drop: () => Promise<void>;
const workspaceId = randomUUID();

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-projects",
    max: 10,
  });
  await runMigrations(pool);
  projects = createProjectStore(createDatabase(pool));
  conversations = createConversationStore(createDatabase(pool));
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

async function register(id: string) {
  const outcome = await projects.registerWorkspace(id);
  if (outcome.status !== "registered") throw new Error(outcome.reason);
  return outcome.initialProject;
}

describe("project store", () => {
  it("registers once, however often and concurrently it is called", async () => {
    expect(await projects.getInitialProject(workspaceId)).toBeNull();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => register(workspaceId)),
    );
    expect(new Set(results.map((project) => project.id)).size).toBe(1);
    expect(await register(workspaceId)).toEqual(results[0]);
    expect(await projects.listProjects(workspaceId)).toEqual([results[0]]);
  });

  it("creates further projects idempotently and keeps workspaces apart", async () => {
    const other = randomUUID();
    await register(other);
    const input = { id: randomUUID(), workspaceId, name: "Second" };
    expect((await projects.createProject(input)).status).toBe("created");
    expect((await projects.createProject(input)).status).toBe("existing");
    for (const change of [{ name: "Renamed" }, { workspaceId: other }]) {
      expect(await projects.createProject({ ...input, ...change })).toEqual({
        status: "rejected",
        reason: "conflict",
      });
    }
    expect(
      await projects.createProject({ ...input, workspaceId: randomUUID() }),
    ).toEqual({ status: "rejected", reason: "not_found" });
    expect(await projects.getProject(other, input.id)).toBeNull();
    expect(await projects.listProjects(other)).toHaveLength(1);
  });

  it("refuses a turn that names another workspace than the conversation's project", async () => {
    const project = await register(workspaceId);
    const created = await conversations.createConversation({
      title: "Scoped",
      projectId: project.id,
    });
    if (created.status !== "created") throw new Error(created.reason);
    expect(
      await conversations.startTurn(
        { branchId: created.branch.id, content: "Hi", run: fixtureRunSpec() },
        noEnqueue,
      ),
    ).toEqual({ status: "rejected", reason: "scope_conflict" });
  });

  async function storedRun(
    conversationProject: string | null,
    runProject: string | null,
    executionWorkspace: string,
    waiting = false,
  ) {
    const [user, assistant, run] = [randomUUID(), randomUUID(), randomUUID()];
    const ids = [randomUUID(), randomUUID()];
    await pool.query(
      "INSERT INTO conversations (id, title, project_id) VALUES ($1, 'Raw', $2)",
      [ids[0], conversationProject],
    );
    await pool.query(
      "INSERT INTO conversation_branches (id, conversation_id) VALUES ($2, $1)",
      ids,
    );
    await pool.query(
      `INSERT INTO messages (id, conversation_id, branch_id, position, role, status, content, completed_at)
       VALUES ($1, $3, $4, 1, 'user', 'completed', 'Hello', now()),
              ($2, $3, $4, 2, 'assistant', 'pending', '', NULL)`,
      [user, assistant, ...ids],
    );
    await pool.query(
      `INSERT INTO runs (id, kind, project_id, conversation_id, branch_id, user_message_id,
         assistant_message_id, provider_id, billing_mode, contract_version, agent_version_id,
         skill_version_ids, policy_version_id, context_manifest_id, execution,
         state, owner_id, lease_expires_at, started_at)
       VALUES ($1, 'chat', $2, $3, $4, $5, $6, 'fixture', 'local', 2, 'agent', '{}', 'policy',
         'manifest', $7,
         CASE WHEN $8 THEN 'awaiting_approval' ELSE 'queued' END::run_state,
         CASE WHEN $8 THEN 'worker:test' END,
         CASE WHEN $8 THEN now() + interval '1 hour' END,
         CASE WHEN $8 THEN now() END)`,
      [
        run,
        runProject,
        ...ids,
        user,
        assistant,
        JSON.stringify({
          ...fixtureRunSpec().execution,
          workspaceId: executionWorkspace,
        }),
        waiting,
      ],
    );
    return { run, conversationId: ids[0]!, branchId: ids[1]! };
  }

  it("never starts a run that names another workspace than its project's", async () => {
    const project = await register(workspaceId);
    const { run: runId } = await storedRun(
      project.id,
      project.id,
      randomUUID(),
    );
    await expect(
      pool.query(
        `UPDATE runs SET state = 'running', owner_id = 'worker:test',
           lease_expires_at = now(), started_at = now() WHERE id = $1`,
        [runId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(
      await createRunStore(createDatabase(pool)).claim(
        runId,
        "worker:test",
        60_000,
        workspaceId,
      ),
    ).toEqual({ status: "refused", reason: "scope_conflict" });
  });

  it("never starts a stored run without a project, which can still be cancelled", async () => {
    await register(workspaceId);
    const runs = createRunStore(createDatabase(pool));
    const { run, branchId } = await storedRun(null, null, workspaceId);
    await expect(
      pool.query(
        `UPDATE runs SET state = 'running', owner_id = 'worker:test',
           lease_expires_at = now(), started_at = now() WHERE id = $1`,
        [run],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    expect(await runs.claim(run, "worker:test", 60_000, workspaceId)).toEqual({
      status: "refused",
      reason: "scope_conflict",
    });
    expect(await runs.inWorkspace(run, workspaceId)).toBe(false);
    expect((await runs.get(run))?.state).toBe("queued");
    const spec = fixtureRunSpec();
    expect(
      await conversations.startTurn(
        {
          branchId,
          content: "Hi",
          run: { ...spec, execution: { ...spec.execution, workspaceId } },
        },
        noEnqueue,
      ),
    ).toEqual({ status: "rejected", reason: "scope_conflict" });
    // Registering again assigns nothing.
    await register(workspaceId);
    expect((await runs.get(run))?.projectId).toBeNull();
    expect(await runs.requestTermination(run, "owner_cancel")).toEqual({
      status: "cancelled",
    });

    const waiting = await storedRun(null, null, workspaceId, true);
    await expect(
      pool.query("UPDATE runs SET state = 'running' WHERE id = $1", [
        waiting.run,
      ]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("never changes the project of a conversation or run", async () => {
    const project = await register(workspaceId);
    const stored = await storedRun(project.id, project.id, workspaceId);
    for (const [table, id] of [
      ["conversations", stored.conversationId],
      ["runs", stored.run],
    ]) {
      await expect(
        pool.query(`UPDATE ${table} SET project_id = NULL WHERE id = $1`, [id]),
      ).rejects.toMatchObject({ code: "23001" });
    }
  });

  it("refuses a run in another project than its conversation", async () => {
    const project = await register(workspaceId);
    const other = await register(randomUUID());
    await expect(
      storedRun(project.id, other.id, workspaceId),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("never changes or deletes a project's identity", async () => {
    const project = await register(workspaceId);
    for (const statement of [
      "UPDATE projects SET is_initial = false WHERE id = $1",
      "DELETE FROM projects WHERE id = $1",
    ]) {
      await expect(pool.query(statement, [project.id])).rejects.toMatchObject({
        code: "23001",
      });
    }
  });
});
