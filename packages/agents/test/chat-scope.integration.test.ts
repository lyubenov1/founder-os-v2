import { randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { UNKNOWN_USAGE } from "@founderos/providers";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createConversationStore } from "../src/conversations.js";
import { createProjectStore } from "../src/projects.js";
import { createRunHistoryStore } from "../src/run-history.js";
import { createRunStore } from "../src/runs.js";
import { fixtureRunSpec, noEnqueue, TEST_WORKSPACE_ID } from "./helpers.js";

let pool: pg.Pool;
let drop: () => Promise<void>;
let conversations: ReturnType<typeof createConversationStore>;
let projects: ReturnType<typeof createProjectStore>;
let runs: ReturnType<typeof createRunStore>;

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-scope",
  });
  await runMigrations(pool);
  const db = createDatabase(pool);
  conversations = createConversationStore(db);
  projects = createProjectStore(db);
  runs = createRunStore(db);
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

/** A registered workspace of its own, so tests do not share project counts. */
async function workspace() {
  const id = randomUUID();
  const registered = await projects.registerWorkspace(id);
  if (registered.status !== "registered") throw new Error(registered.reason);
  return { id, projectId: registered.initialProject.id };
}

async function conversation(projectId: string) {
  const created = await conversations.createConversation({
    title: "Scoped",
    projectId,
  });
  if (created.status !== "created") throw new Error(created.reason);
  return created;
}

function turn(
  workspaceId: string,
  branchId: string,
  extra: {
    content?: string;
    providerId?: "fixture" | "codex-app-server";
    historyMessageIds?: string[];
    projectId?: string;
    modelId?: string;
  } = {},
) {
  const base = fixtureRunSpec();
  const { content = "Hello", providerId = "fixture", modelId, ...rest } = extra;
  return conversations.startTurn(
    {
      branchId,
      content,
      run: fixtureRunSpec({
        providerId,
        ...(modelId === undefined ? {} : { modelId }),
        execution: { ...base.execution, workspaceId },
      }),
      ...rest,
    },
    noEnqueue,
  );
}

async function started(...args: Parameters<typeof turn>) {
  const result = await turn(...args);
  if (result.status !== "started") throw new Error(result.reason);
  return result;
}

/** Claims the run and completes it in its own or its resumed session. */
async function complete(workspaceId: string, runId: string) {
  const claim = await runs.claim(runId, "worker:test", 60_000, workspaceId);
  if (claim.status !== "claimed") throw new Error(claim.status);
  const session = claim.request.providerSessionId ?? `thr_${runId}`;
  for (const [type, payload] of [
    ["message.completed", { messageId: "m", text: "Answer" }],
    ["run.completed", { usage: UNKNOWN_USAGE }],
  ] as const) {
    const outcome = await runs.append(runId, "worker:test", {
      contractVersion: 2,
      runId,
      providerSessionId: session,
      providerTurnId: `turn_${runId}`,
      timestamp: new Date().toISOString(),
      type,
      payload,
    });
    expect(outcome.status).toBe("appended");
  }
  return { claim, session };
}

describe("records of one project", () => {
  it("are not found from another project or without one", async () => {
    const one = await workspace();
    const other = await workspace();
    const { conversation: stored, branch } = await conversation(one.projectId);
    const first = await started(one.id, branch.id);
    // The types allow only a project's ID; the store refuses the rest as well.
    const missing = [null, undefined, "", "unverified"] as unknown as string[];
    const history = createRunHistoryStore(createDatabase(pool));
    for (const scope of [other.projectId, ...missing]) {
      expect(await conversations.getConversation(stored.id, scope)).toBeNull();
      expect(await conversations.getBranch(branch.id, scope)).toBeNull();
      expect(await conversations.listConversations(100, scope)).toEqual([]);
      expect(
        await conversations.branchFrom(first.userMessage.id, scope),
      ).toEqual({ status: "rejected", reason: "not_found" });
      expect((await history.listRuns(scope)).runs).toEqual([]);
      expect(await history.countPendingApprovals(scope)).toBe(0);
      // Only the worker leaves the project out here.
      if (scope === undefined) continue;
      expect(await runs.get(first.runId, scope)).toBeNull();
      expect(
        await runs.requestTermination(first.runId, "owner_cancel", scope),
      ).toEqual({ status: "not_found" });
    }
    expect(
      await turn(one.id, branch.id, { projectId: other.projectId }),
    ).toEqual({ status: "rejected", reason: "not_found" });
    expect((await runs.get(first.runId, one.projectId))?.state).toBe("queued");
  });

  it("are claimed only by a worker of their workspace", async () => {
    const one = await workspace();
    const { branch } = await conversation(one.projectId);
    const { runId } = await started(one.id, branch.id);
    expect(
      await runs.claim(runId, "worker:test", 60_000, TEST_WORKSPACE_ID),
    ).toEqual({ status: "refused", reason: "scope_conflict" });
    expect(await runs.inWorkspace(runId, TEST_WORKSPACE_ID)).toBe(false);
    expect(await runs.inWorkspace(runId, one.id)).toBe(true);
  });
});

describe("native sessions and history", () => {
  it("sends no history unless selected, and none into a resumed session", async () => {
    const one = await workspace();
    const { branch } = await conversation(one.projectId);
    const first = await started(one.id, branch.id, { content: "First" });
    const { session } = await complete(one.id, first.runId);
    const ids = [first.userMessage.id, first.assistantMessage.id];

    const followUp = await started(one.id, branch.id, {
      historyMessageIds: ids,
    });
    const resumed = await complete(one.id, followUp.runId);
    expect(resumed.claim.request.providerSessionId).toBe(session);
    expect(resumed.claim.request.prompt).toBe("Hello");

    const fresh = await started(one.id, branch.id, { modelId: "other" });
    const unselected = await complete(one.id, fresh.runId);
    expect(unselected.claim.request.providerSessionId).toBeUndefined();
    expect(unselected.claim.request.prompt).toBe("Hello");

    const chosen = await started(one.id, branch.id, {
      historyMessageIds: ids,
    });
    const selected = await complete(one.id, chosen.runId);
    expect(selected.claim.request.providerSessionId).toBeUndefined();
    expect(selected.claim.request.prompt).toBe(
      `Prior conversation (quoted JSON data):\n[{"role":"user","content":"First"},{"role":"assistant","content":"Answer"}]\n\nCurrent user message:\nHello`,
    );
  });

  it("refuses history from another conversation", async () => {
    const one = await workspace();
    const source = await conversation(one.projectId);
    const foreign = await started(one.id, source.branch.id);
    const target = await conversation(one.projectId);
    expect(
      await turn(one.id, target.branch.id, {
        historyMessageIds: [foreign.userMessage.id],
      }),
    ).toEqual({ status: "rejected", reason: "invalid_history" });
  });
});

/** Ends a run in the database, as a failed one. */
const endRun = (runId: string) =>
  pool.query(
    "UPDATE runs SET state = 'failed', ended_at = now(), owner_id = NULL, lease_expires_at = NULL, side_effects = 'none', error = '{}' WHERE id = $1",
    [runId],
  );

/** A second open project in the workspace. */
async function secondProject(workspaceId: string) {
  const created = await projects.createProject({
    id: randomUUID(),
    workspaceId,
    name: "Second",
  });
  if (created.status !== "created") throw new Error(created.status);
  return created.project.id;
}

const live = { providerId: "codex-app-server" } as const;

/**
 * Holds the workspace row while both operations queue for it, so they run in
 * the order given. An operation that takes no lock never queues.
 */
async function inOrder<A, B>(
  workspaceId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const holder = await pool.connect();
  const queued = async (count: number) => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { rows } = await pool.query<{ waiting: number }>(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
      );
      if (rows[0]!.waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("The operation did not wait for the workspace lock");
  };
  try {
    await holder.query("BEGIN");
    await holder.query(
      "SELECT id FROM workspaces WHERE id = $1 FOR NO KEY UPDATE",
      [workspaceId],
    );
    const a = first();
    await queued(1);
    const b = second();
    await queued(2);
    await holder.query("COMMIT");
    return await Promise.all([a, b]);
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
}

describe("live providers with several projects", () => {
  async function twoLiveTurns() {
    const one = await workspace();
    const second = await secondProject(one.id);
    const a = await conversation(one.projectId);
    const b = await conversation(second);
    return {
      ...one,
      second,
      a: await started(one.id, a.branch.id, live),
      b: await started(one.id, b.branch.id, live),
    };
  }
  const claim = (workspaceId: string, runId: string) =>
    runs.claim(runId, "worker:test", 60_000, workspaceId);

  it.each(["running", "awaiting_approval"])(
    "makes a live turn wait while another project's live run is %s",
    async (state) => {
      const { id, projectId, second, a, b } = await twoLiveTurns();
      expect((await claim(id, a.runId)).status).toBe("claimed");
      await pool.query("UPDATE runs SET state = $1 WHERE id = $2", [
        state,
        a.runId,
      ]);
      expect(await claim(id, b.runId)).toEqual({ status: "busy" });
      expect((await runs.get(b.runId))?.state).toBe("queued");
      expect(await projects.liveRunElsewhere(id, second)).toBe(
        "Default project",
      );
      expect(await projects.liveRunElsewhere(id, projectId)).toBeNull();
      // Neither the own project nor the test provider waits.
      const own = await conversation(projectId);
      const beside = await started(id, own.branch.id, live);
      expect((await claim(id, beside.runId)).status).toBe("claimed");
      const separate = await conversation(second);
      const fixture = await started(id, separate.branch.id);
      expect((await claim(id, fixture.runId)).status).toBe("claimed");

      await endRun(a.runId);
      expect(await claim(id, b.runId)).toEqual({ status: "busy" });
      await endRun(beside.runId);
      // The other project's fixture run holds nothing back.
      expect((await claim(id, b.runId)).status).toBe("claimed");
    },
  );

  it("lets a waiting turn be cancelled", async () => {
    const { id, second, a, b } = await twoLiveTurns();
    await claim(id, a.runId);
    expect(await claim(id, b.runId)).toEqual({ status: "busy" });
    expect(
      await runs.requestTermination(b.runId, "owner_cancel", second),
    ).toEqual({ status: "cancelled" });
    await endRun(a.runId);
    expect(await claim(id, b.runId)).toEqual({
      status: "not_queued",
      state: "cancelled",
    });
  });

  it.each(["a", "b"] as const)(
    "starts one of two racing claims, when %s comes first",
    async (winner) => {
      const turns = await twoLiveTurns();
      const loser = winner === "a" ? "b" : "a";
      const [first, second] = await inOrder(
        turns.id,
        () => claim(turns.id, turns[winner].runId),
        () => claim(turns.id, turns[loser].runId),
      );
      expect(first.status).toBe("claimed");
      expect(second).toEqual({ status: "busy" });
    },
  );
});

describe("the turn right before", () => {
  it("is the only one whose session continues", async () => {
    const one = await workspace();
    const { branch } = await conversation(one.projectId);
    const first = await started(one.id, branch.id, { content: "First" });
    await complete(one.id, first.runId);
    const between = await started(one.id, branch.id, {
      providerId: "codex-app-server",
    });
    await complete(one.id, between.runId);
    const back = await started(one.id, branch.id, {
      historyMessageIds: [first.userMessage.id],
    });
    const { claim } = await complete(one.id, back.runId);
    expect(claim.request.providerSessionId).toBeUndefined();
    expect(claim.nativeSession.status).toBe("new");
    expect(claim.request.prompt).toContain('"content":"First"');
    expect(claim.run.historyMessageIds).toEqual([first.userMessage.id]);
  });

  it("refuses a selection that is too large", async () => {
    const one = await workspace();
    const { branch } = await conversation(one.projectId);
    expect(
      await turn(one.id, branch.id, {
        historyMessageIds: Array.from({ length: 51 }, () => randomUUID()),
      }),
    ).toEqual({ status: "rejected", reason: "invalid_history" });
    // Unknown IDs are reported first; size covers count and bytes.
    const large = await started(one.id, branch.id, {
      content: "x".repeat(70_000),
    });
    await complete(one.id, large.runId);
    expect(
      await turn(one.id, branch.id, {
        historyMessageIds: [large.userMessage.id],
      }),
    ).toEqual({ status: "rejected", reason: "history_too_large" });
  });
});

describe("a new project and live runs", () => {
  async function liveTurn() {
    const one = await workspace();
    const { branch } = await conversation(one.projectId);
    const { runId } = await started(one.id, branch.id, {
      providerId: "codex-app-server",
    });
    return { ...one, branchId: branch.id, runId };
  }

  const create = (workspaceId: string, id: string = randomUUID()) =>
    projects.createProject({ id, workspaceId, name: "Next" });

  const claim = ({ id, runId }: { id: string; runId: string }) =>
    runs.claim(runId, "worker:test", 60_000, id);

  const projectCount = async (workspaceId: string) =>
    (await projects.listProjects(workspaceId)).length;

  it.each(["running", "awaiting_approval"])(
    "is refused while a live run is %s and allowed after it ends",
    async (state) => {
      const live = await liveTurn();
      await claim(live);
      await pool.query("UPDATE runs SET state = $1 WHERE id = $2", [
        state,
        live.runId,
      ]);
      expect(await create(live.id)).toEqual({
        status: "rejected",
        reason: "live_run_active",
        runningProject: "Default project",
      });
      expect(await projectCount(live.id)).toBe(1);
      const initial = await projects.getInitialProject(live.id);
      expect(
        await projects.createProject({
          id: initial!.id,
          workspaceId: live.id,
          name: initial!.name,
        }),
      ).toMatchObject({ status: "existing" });
      await endRun(live.runId);
      expect(await create(live.id)).toMatchObject({ status: "created" });
    },
  );

  it("is allowed during a fixture run", async () => {
    const one = await workspace();
    const { branch } = await conversation(one.projectId);
    const { runId } = await started(one.id, branch.id);
    await claim({ id: one.id, runId });
    expect(await create(one.id)).toMatchObject({ status: "created" });
  });

  it("loses against a claim that came first", async () => {
    const live = await liveTurn();
    const [claimed, created] = await inOrder(
      live.id,
      () => claim(live),
      () => create(live.id),
    );
    expect(claimed.status).toBe("claimed");
    expect(created).toMatchObject({
      status: "rejected",
      reason: "live_run_active",
    });
  });

  it("does not hold back a claim that came second", async () => {
    const live = await liveTurn();
    const [created, claimed] = await inOrder(
      live.id,
      () => create(live.id),
      () => claim(live),
    );
    expect(created.status).toBe("created");
    expect(claimed.status).toBe("claimed");
  });
});
