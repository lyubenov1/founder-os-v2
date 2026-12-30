import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createContextStore,
  createConversationStore,
  createProjectStore,
  createRunHistoryStore,
  createRunStore,
  decodeCursor,
  type HistoryCursor,
  createApprovalStore,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { createOwnerStore, localWebConfig } from "@founderos/security";
import { createWorkerFixtureProvider } from "@founderos/worker/fixture-provider";
import { createQueueClient } from "@founderos/worker/queue";
import {
  ensureRunQueue,
  runEnqueuer,
  startRunSupervisor,
} from "@founderos/worker/runs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createChatApi, type ChatApi } from "../src/chat/api";
import { createRedactor } from "../src/chat/projection";
import { createHistoryApi, type HistoryApi } from "../src/history/api";
import { csrfHeader } from "../src/csrf";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3024" });
const workspace = { id: randomUUID(), dir: "" };
const second = randomUUID();
let first: string;
let db: Database;
let pool: ReturnType<typeof createPool>;
let boss: ReturnType<typeof createQueueClient>;
let api: ChatApi;
let cookie: string;
let history: HistoryApi;
let teardown: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const fixture = await createTestDatabase();
  pool = createPool(fixture.config, {
    applicationName: "founderos-test-history",
    max: 10,
  });
  await runMigrations(pool);
  db = createDatabase(pool);
  boss = createQueueClient(fixture.config, "worker");
  await boss.start();
  await ensureRunQueue(boss);
  teardown = async () => {
    await boss.stop({ graceful: true, timeout: 5_000 });
    await pool.end();
    await fixture.drop();
  };
  const owners = createOwnerStore(db);
  const session = await owners.redeemCode(await owners.issueCode());
  if (!session) throw new Error("Sign-in failed.");
  cookie = `${config.cookieName}=${session.token}`;
  workspace.dir = await realpath(await mkdtemp(join(tmpdir(), "history-")));
  await mkdir(join(workspace.dir, "brain"));
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspace.id);
  if (registered.status !== "registered") throw new Error(registered.reason);
  first = registered.initialProject.id;
  await projects.createProject({
    id: second,
    workspaceId: workspace.id,
    name: "Second",
  });
  api = createChatApi({
    config,
    owners: () => owners,
    conversations: () => createConversationStore(db),
    runs: () => createRunStore(db),
    approvals: () => createApprovalStore(db),
    projects: () => projects,
    context: () => createContextStore(db),
    enqueue: () => Promise.resolve(runEnqueuer(boss)),
    workspace: () => Promise.resolve(workspace),
    fixtureEnabled: true,
    liveProvidersEnabled: true,
    redact: createRedactor([]),
  });
  history = createHistoryApi({
    config,
    owners: () => owners,
    history: () => createRunHistoryStore(db),
    runs: () => createRunStore(db),
    approvals: () => createApprovalStore(db),
    projects: () => projects,
    context: () => createContextStore(db),
    conversations: () => createConversationStore(db),
    workspace: () => Promise.resolve(workspace),
    redact: createRedactor([]),
  });
});

let worker: Awaited<ReturnType<typeof startWorker>> | undefined;

afterAll(async () => {
  await worker?.stop();
  await teardown?.();
  if (workspace.dir) await rm(workspace.dir, { recursive: true, force: true });
});

const startWorker = () =>
  startRunSupervisor({
    db,
    workspaceId: workspace.id,
    workspaceDir: workspace.dir,
    boss,
    providers: new Map([["fixture", createWorkerFixtureProvider(db)]]),
    prepareSandbox: () => Promise.resolve(),
    log: () => {},
  });

async function reaches(runId: string, state: string) {
  const until = Date.now() + 25_000;
  for (;;) {
    const run = await createRunStore(db).get(runId);
    if (run?.state === state) return;
    if (Date.now() > until) throw new Error(`The run did not reach ${state}`);
    await delay(50);
  }
}

function request(path: string, body: unknown, project = first) {
  return new Request(`${config.origin}${path}?project=${project}`, {
    method: "POST",
    headers: {
      host: config.host,
      origin: config.origin,
      cookie,
      [csrfHeader]: "1",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function read(path: string, project: string) {
  const url = new URL(`${config.origin}${path}`);
  url.searchParams.set("project", project);
  return new Request(url, {
    headers: { host: config.host, origin: config.origin, cookie },
  });
}

const params = <P>(value: P) => ({ params: Promise.resolve(value) });

async function turn(project: string, content: string) {
  const made = await createConversationStore(db).createConversation({
    title: "History",
    projectId: project,
  });
  if (made.status !== "created") throw new Error(made.reason);
  const branchId = made.branch.id;
  const response = await api.startTurn(
    request(
      `/api/branches/${branchId}/turns`,
      { content, providerId: "fixture" },
      project,
    ),
    params({ branchId }),
  );
  expect(response.status).toBe(202);
  return ((await response.json()) as { runId: string }).runId;
}

type RunPage = { runs: { id: string; state: string }[]; next: string | null };

async function runs(project: string, query = "") {
  const response = await history.listRuns(
    read(`/api/history/runs${query}`, project),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as RunPage;
}

describe("run and approval history", () => {
  it("keeps each project's runs, approvals and exports to itself", async () => {
    worker = await startWorker();
    const finished = await turn(first, "fixture:stream");
    await reaches(finished, "succeeded");
    const waiting = await turn(first, "fixture:approval");
    await reaches(waiting, "awaiting_approval");
    const other = await turn(second, "fixture:stream");

    expect((await runs(first)).runs.map((run) => run.id)).toEqual([
      waiting,
      finished,
    ]);
    expect((await runs(second)).runs.map((run) => run.id)).toEqual([other]);
    expect((await runs(first, "?state=succeeded")).runs).toMatchObject([
      { id: finished },
    ]);
    expect((await runs(first, "?until=2000-01-01T00:00:00.000Z")).runs).toEqual(
      [],
    );
    expect(
      (await history.listRuns(read("/api/history/runs", "unverified"))).status,
    ).toBe(400);

    for (const handler of [history.getRun, history.exportRun]) {
      const response = await handler(
        read(`/api/history/runs/${finished}`, second),
        params({ runId: finished }),
      );
      expect(response.status).toBe(404);
    }

    const count = async (project: string) =>
      (
        (await (
          await history.countPending(
            read("/api/history/approvals/count", project),
          )
        ).json()) as { pending: number }
      ).pending;
    expect(await count(first)).toBe(1);
    expect(await count(second)).toBe(0);
    const approvals = async (project: string) =>
      (await (
        await history.listApprovals(read("/api/history/approvals", project))
      ).json()) as {
        pending: {
          id: string;
          runId: string;
          actionHash: string;
          preview: unknown;
        }[];
        past: { id: string; state: string; decision: string | null }[];
      };
    expect((await approvals(second)).pending).toEqual([]);
    const [pending] = (await approvals(first)).pending;
    expect(pending).toMatchObject({ runId: waiting });
    expect(pending!.preview).not.toBeNull();

    const decision = await api.decideApproval(
      request(`/api/approvals/${pending!.id}/decision`, {
        runId: waiting,
        actionHash: pending!.actionHash,
        decision: "deny",
      }),
      params({ approvalId: pending!.id }),
    );
    expect(decision.status).toBe(200);
    await reaches(waiting, "succeeded");
    await reaches(other, "succeeded");
    await worker.stop();
    const after = await approvals(first);
    expect(after.pending).toEqual([]);
    expect(after.past).toMatchObject([
      { id: pending!.id, state: "denied", decision: "denied" },
    ]);

    const response = await history.exportRun(
      read(`/api/history/runs/${waiting}/export`, first),
      params({ runId: waiting }),
    );
    expect(response.headers.get("content-disposition")).toContain("attachment");
    const text = await response.text();
    const file = JSON.parse(text) as {
      truncated: unknown;
      events: unknown[];
      run: { state: string };
    };
    const stored = await createRunStore(db).get(waiting);
    expect(file.truncated).toBeNull();
    expect(file.run.state).toBe("succeeded");
    expect(file.events).toHaveLength(stored!.lastEventSeq);
    expect(stored!.providerSessionId).not.toBeNull();
    for (const hidden of [
      stored!.providerSessionId!,
      stored!.providerTurnId!,
      "providerRequestId",
      "providerSessionId",
      "fixture-request",
      workspace.dir,
      cookie.split("=")[1]!,
    ])
      expect(text).not.toContain(hidden);
  });

  it("pages older runs steadily while new ones arrive", async () => {
    const store = createRunHistoryStore(db);
    const before = (await store.listRuns(first)).runs.map((run) => run.id);
    const added = [
      await turn(first, "fixture:stream"),
      await turn(first, "fixture:stream"),
    ];
    const one = await store.listRuns(first, { limit: 1 });
    expect(one.runs.map((run) => run.id)).toEqual([added[1]]);
    await turn(first, "fixture:stream");
    const seen: string[] = [];
    let next = one.next;
    while (next) {
      const page = await store.listRuns(first, {
        limit: 1,
        before: decodeCursor(next)!,
      });
      seen.push(...page.runs.map((run) => run.id));
      next = page.next;
    }
    expect(seen).toEqual([added[0], ...before]);
    expect(
      (await runs(first, "?state=active")).runs.map((run) => run.state),
    ).toEqual(["queued", "queued", "queued"]);
    const bad = await history.listRuns(
      read("/api/history/runs?before=nonsense", first),
    );
    expect(bad.status).toBe(400);
  });

  it("breaks ties between equal timestamps by ID", async () => {
    // A stopped worker revokes the waiting approval, leaving a second past one.
    worker = await startWorker();
    const waiting = await turn(first, "fixture:approval");
    await reaches(waiting, "awaiting_approval");
    await worker.stop();

    // Stored times are fixed by triggers, which only this test database drops.
    const at = "2026-01-01T00:00:00.123456Z";
    for (const [table, column] of [
      ["runs", "created_at"],
      ["approval_requests", "requested_at"],
    ]) {
      await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
      await pool.query(`UPDATE ${table} SET ${column} = $1`, [at]);
      await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
    }

    const store = createRunHistoryStore(db);
    const walk = async (
      page: (before?: HistoryCursor) => Promise<{
        ids: string[];
        next: string | null;
      }>,
    ) => {
      const ids: string[] = [];
      let before: HistoryCursor | undefined;
      for (;;) {
        const found = await page(before);
        ids.push(...found.ids);
        if (!found.next) return ids;
        before = decodeCursor(found.next)!;
      }
    };
    const newestIdFirst = (ids: string[]) => [...ids].sort().reverse();

    const all = (await store.listRuns(first, { limit: 100 })).runs;
    const runIds = await walk(async (before) => {
      const page = await store.listRuns(first, {
        limit: 1,
        ...(before ? { before } : {}),
      });
      return { ids: page.runs.map((run) => run.id), next: page.next };
    });
    expect(runIds).toEqual(newestIdFirst(all.map((run) => run.id)));

    const past = (await store.pastApprovals(first, undefined, 100)).items;
    expect(past.length).toBeGreaterThan(1);
    const approvalIds = await walk(async (before) => {
      const page = await store.pastApprovals(first, before, 1);
      return { ids: page.items.map((item) => item.id), next: page.next };
    });
    expect(approvalIds).toEqual(newestIdFirst(past.map((item) => item.id)));
  });

  it("counts the approvals of every project when none is named", async () => {
    worker = await startWorker();
    const waiting = await turn(second, "fixture:approval");
    await reaches(waiting, "awaiting_approval");
    const all = await history.countPending(
      new Request(`${config.origin}/api/history/approvals/count`, {
        headers: { host: config.host, origin: config.origin, cookie },
      }),
    );
    expect(await all.json()).toEqual({ pending: 1 });
    expect(
      await createRunHistoryStore(db).pendingInWorkspace(workspace.id),
    ).toEqual({ count: 1, firstProjectId: second });
    expect(
      await createRunHistoryStore(db).pendingInWorkspace(randomUUID()),
    ).toEqual({ count: 0, firstProjectId: null });
    // An expired approval is not waiting, though its run still is.
    await pool.query("ALTER TABLE approval_requests DISABLE TRIGGER USER");
    await pool.query(
      "UPDATE approval_requests SET requested_at = now() - interval '2 minutes', expires_at = now() - interval '1 second' WHERE state = 'pending'",
    );
    await pool.query("ALTER TABLE approval_requests ENABLE TRIGGER USER");
    expect(await createRunStore(db).get(waiting)).toMatchObject({
      state: "awaiting_approval",
    });
    expect(
      (await createRunHistoryStore(db).pendingInWorkspace(workspace.id)).count,
    ).toBe(0);
    await worker.stop();
  });

  it("exports every branch of a conversation, only from its own project", async () => {
    worker = await startWorker();
    const conversations = createConversationStore(db);
    const made = await conversations.createConversation({
      title: "Export",
      projectId: first,
    });
    if (made.status !== "created") throw new Error(made.reason);
    const send = async (branchId: string, body: object) => {
      const response = await api.startTurn(
        request(`/api/branches/${branchId}/turns`, {
          providerId: "fixture",
          ...body,
        }),
        params({ branchId }),
      );
      expect(response.status).toBe(202);
      return (await response.json()) as {
        runId: string;
        userMessage: { id: string };
        assistantMessage: { id: string };
      };
    };
    const one = await send(made.branch.id, { content: "fixture:markdown" });
    await reaches(one.runId, "succeeded");
    const long = await send(made.branch.id, { content: "fixture:long" });
    await reaches(long.runId, "running");
    const forked = await conversations.branchFrom(
      one.assistantMessage.id,
      first,
    );
    if (forked.status !== "created") throw new Error(forked.reason);
    const failed = await send(forked.branch.id, {
      content: "fixture:no-such-script",
      historyMessageIds: [one.userMessage.id],
    });
    await reaches(failed.runId, "failed");

    const exported = async (project = first) =>
      history.exportConversation(
        read(`/api/history/conversations/${made.conversation.id}`, project),
        params({ conversationId: made.conversation.id }),
      );
    expect((await exported(second)).status).toBe(404);
    type File = {
      truncated: unknown;
      branches: {
        id: string;
        messages: {
          position: number;
          status: string;
          content: string;
          note?: string;
        }[];
      }[];
    };
    const running = (await (await exported()).json()) as File;
    expect(running.branches[0]!.messages[3]).toMatchObject({
      status: "streaming",
      content: "",
      note: expect.stringContaining("had not ended") as string,
      turn: { state: "running", endedAt: null },
    });

    // The scripted reply has written some words by now.
    await delay(500);
    await createRunStore(db).requestTermination(
      long.runId,
      "owner_cancel",
      first,
    );
    await reaches(long.runId, "cancelled");
    await worker.stop();

    const response = await exported();
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="conversation-${made.conversation.id}.json"`,
    );
    const text = await response.text();
    const file = JSON.parse(text) as File;
    expect(file).toMatchObject({
      format: "founderos-conversation",
      truncated: null,
      branches: [
        {
          id: made.branch.id,
          parentBranchId: null,
          parentMessageId: null,
          messageCount: 4,
          omittedMessages: 0,
        },
        {
          id: forked.branch.id,
          parentBranchId: made.branch.id,
          parentMessageId: one.assistantMessage.id,
          messageCount: 2,
        },
      ],
    });
    const [root, branch] = file.branches;
    expect(root!.messages.map((message) => message.position)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(root!.messages[1]).toMatchObject({
      status: "completed",
      turn: {
        runId: one.runId,
        state: "succeeded",
        providerId: "fixture",
        requestedModelId: null,
        billingMode: "local",
        context: { items: [], omitted: [] },
      },
    });
    expect(root!.messages[3]).toMatchObject({
      status: "cancelled",
      note: expect.stringContaining("did not complete") as string,
      content: expect.stringContaining("Working") as string,
      turn: { state: "cancelled" },
    });
    expect(branch!.messages[1]).toMatchObject({
      status: "failed",
      turn: {
        state: "failed",
        error: { message: "No fixture script has this name." },
        selectedEarlierMessageIds: [one.userMessage.id],
      },
    });
    const stored = await createRunStore(db).get(one.runId);
    for (const hidden of [
      stored!.providerSessionId!,
      "providerSessionId",
      workspace.dir,
      cookie.split("=")[1]!,
    ])
      expect(text).not.toContain(hidden);
  });
});

describe("live turns of two projects", () => {
  it("accepts both, names the project the second waits for, and cancels it", async () => {
    const store = createConversationStore(db);
    const send = async (project: string) => {
      const made = await store.createConversation({
        title: "Live",
        projectId: project,
      });
      if (made.status !== "created") throw new Error(made.reason);
      const branchId = made.branch.id;
      const response = await api.startTurn(
        request(
          `/api/branches/${branchId}/turns`,
          { content: "Hello", providerId: "codex-app-server" },
          project,
        ),
        params({ branchId }),
      );
      // No worker runs, so nothing reaches a provider.
      expect(response.status).toBe(202);
      const { runId } = (await response.json()) as { runId: string };
      return { branchId, runId };
    };
    const shown = async (
      project: string,
      { branchId, runId }: { branchId: string; runId: string },
    ) => {
      const branch = (await (
        await api.getBranch(
          read(`/api/branches/${branchId}`, project),
          params({ branchId }),
        )
      ).json()) as { runs: { waitsForProject: string | null }[] };
      const detail = (await (
        await history.getRun(
          read(`/api/history/runs/${runId}`, project),
          params({ runId }),
        )
      ).json()) as { run: { waitsForProject: string | null } };
      return [branch.runs[0]!.waitsForProject, detail.run.waitsForProject];
    };
    const running = await send(first);
    const waiting = await send(second);
    expect(await shown(second, waiting)).toEqual([null, null]);

    const runs = createRunStore(db);
    const claim = (runId: string) =>
      runs.claim(runId, "worker:test", 60_000, workspace.id);
    expect((await claim(running.runId)).status).toBe("claimed");
    expect(await claim(waiting.runId)).toEqual({ status: "busy" });
    expect(await shown(second, waiting)).toEqual([
      "Default project",
      "Default project",
    ]);
    expect(await shown(first, running)).toEqual([null, null]);

    const cancelled = await api.cancelRun(
      request(`/api/runs/${waiting.runId}/cancel`, {}, second),
      params({ runId: waiting.runId }),
    );
    expect(cancelled.status).toBeLessThan(300);
    expect((await runs.get(waiting.runId))?.state).toBe("cancelled");
    expect(await shown(second, waiting)).toEqual([null, null]);
  });
});
