import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  createApprovalStore,
  createContextStore,
  createConversationStore,
  createProjectStore,
  createRunStore,
  type ApprovalStore,
  type ConversationStore,
  type EnqueueRun,
  type RunStore,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  schema,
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
  type RunSupervisor,
} from "@founderos/worker/runs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readEvents } from "../../../packages/agents/test/read-events";
import { createChatApi, type ChatApi } from "../src/chat/api";
import { createRedactor } from "../src/chat/projection";
import { csrfHeader } from "../src/csrf";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3019" });
const workspace = {
  id: randomUUID(),
  dir: "/tmp/founderos-chat-test/workspace",
};
let db: Database;
let boss: ReturnType<typeof createQueueClient>;
let conversations: ConversationStore;
let runs: RunStore;
let approvals: ApprovalStore;
let api: ChatApi;
let disabledApi: ChatApi;
/** A second API over the same stores, for the shutdown test: draining never ends. */
let stoppingApi: ChatApi;
// Its database answers the first question about the session and no other.
let hangingApi: ChatApi;
let supervisor: RunSupervisor;
let cookie: string;
let teardown: (() => Promise<void>) | undefined;

type Init = {
  body?: unknown;
  cookie?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

let projectId: string;

function request(method: string, path: string, init: Init = {}) {
  const mutation = method !== "GET";
  const session = init.cookie === undefined ? cookie : init.cookie;
  // Every chat request names the project the page shows.
  const url = new URL(path, config.origin);
  if (!url.searchParams.has("project") && url.pathname !== "/api/projects")
    url.searchParams.set("project", projectId);
  return new Request(url, {
    method,
    headers: {
      host: config.host,
      ...(mutation && { origin: config.origin, [csrfHeader]: "1" }),
      ...(session && { cookie: session }),
      ...(init.body !== undefined && { "content-type": "application/json" }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal,
  });
}

const params = <P extends Record<string, string>>(value: P) => ({
  params: Promise.resolve(value),
});

async function body<T = Record<string, unknown>>(response: Response) {
  return (await response.json()) as T;
}

type Frame = {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
  retry?: string;
};

/** Reads SSE frames until `stop` returns true or the stream ends. */
async function readFrames(
  response: Response,
  stop: (frames: Frame[]) => boolean = () => false,
  abort?: AbortController,
) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const frame: Frame = {};
      for (const line of raw.split("\n")) {
        if (line.startsWith(":")) frame.comment = line.slice(1).trim();
        else {
          const [field, ...rest] = line.split(":");
          const value = rest.join(":").replace(/^ /, "");
          if (
            field === "id" ||
            field === "event" ||
            field === "data" ||
            field === "retry"
          )
            frame[field] = value;
        }
      }
      frames.push(frame);
    }
    if (stop(frames)) {
      abort?.abort();
      await reader.cancel();
      break;
    }
  }
  return frames;
}

const runEvents = (frames: Frame[]) =>
  frames
    .filter((frame) => frame.event === "run_event")
    .map(
      (frame) =>
        JSON.parse(frame.data!) as { seq: number; type: string } & Record<
          string,
          unknown
        >,
    );

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  what: string,
  ms = 20_000,
) {
  const until = Date.now() + ms;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < until);
  throw new Error(`Timed out waiting for ${what}`);
}

async function conversation() {
  const response = await api.createConversation(
    request("POST", "/api/conversations", { body: { title: "Chat API test" } }),
  );
  expect(response.status).toBe(201);
  return body<{ conversation: { id: string }; branch: { id: string } }>(
    response,
  );
}

async function turn(branchId: string, content: string, target: ChatApi = api) {
  return target.startTurn(
    request("POST", `/api/branches/${branchId}/turns`, {
      body: { content, providerId: "fixture" },
    }),
    params({ branchId }),
  );
}

async function startedTurn(content: string) {
  const { branch } = await conversation();
  const response = await turn(branch.id, content);
  expect(response.status).toBe(202);
  const started = await body<{
    runId: string;
    userMessage: { id: string };
    assistantMessage: { id: string };
  }>(response);
  return { ...started, branchId: branch.id };
}

function events(runId: string, init: Init = {}, target: ChatApi = api) {
  return target.runEvents(
    request("GET", `/api/runs/${runId}/events`, init),
    params({ runId }),
  );
}

function decide(approvalId: string, decision: Record<string, unknown>) {
  return api.decideApproval(
    request("POST", `/api/approvals/${approvalId}/decision`, {
      body: decision,
    }),
    params({ approvalId }),
  );
}

beforeAll(async () => {
  const fixture = await createTestDatabase();
  const pool = createPool(fixture.config, {
    applicationName: "founderos-chat-test",
    max: 10,
  });
  db = createDatabase(pool);
  boss = createQueueClient(fixture.config, "producer");
  teardown = async () => {
    try {
      await supervisor?.stop();
      await boss.stop({ graceful: false });
    } finally {
      try {
        await pool.end();
      } finally {
        await fixture.drop();
      }
    }
  };
  await runMigrations(pool);
  await boss.start({ attempts: 1 });
  await ensureRunQueue(boss);
  conversations = createConversationStore(db);
  runs = createRunStore(db);
  approvals = createApprovalStore(db, { onRejection: () => {} });
  const projects = createProjectStore(db);
  const registered = await projects.registerWorkspace(workspace.id);
  if (registered.status !== "registered") throw new Error(registered.reason);
  projectId = registered.initialProject.id;
  const owners = createOwnerStore(db);
  const signedIn = await owners.redeemCode(await owners.issueCode());
  if (!signedIn) throw new Error("Could not sign in");
  cookie = `${config.cookieName}=${signedIn.token}`;
  const enqueue: EnqueueRun = runEnqueuer(boss);
  const options = {
    config,
    owners: () => owners,
    conversations: () => conversations,
    runs: () => runs,
    approvals: () => approvals,
    context: () => createContextStore(db),
    projects: () => projects,
    enqueue: () => Promise.resolve(enqueue),
    workspace: () => Promise.resolve(workspace),
    redact: createRedactor(["/tmp/founderos-chat-test"]),
    sse: { pollMs: 50, heartbeatMs: 300, sessionMs: 100 },
  };
  api = createChatApi({ ...options, fixtureEnabled: true });
  disabledApi = createChatApi({ ...options, fixtureEnabled: false });
  stoppingApi = createChatApi({ ...options, fixtureEnabled: true });
  let asked = false;
  hangingApi = createChatApi({
    ...options,
    owners: () => ({
      ...owners,
      getOwner: (token) =>
        asked
          ? new Promise(() => {})
          : ((asked = true), owners.getOwner(token)),
    }),
    sse: { ...options.sse, answerMs: 200 },
    fixtureEnabled: true,
  });
  supervisor = await startRunSupervisor({
    workspaceId: workspace.id,
    db,
    // These runs name placeholder paths; sandbox.test.ts covers the folder.
    prepareSandbox: () => Promise.resolve(),
    boss,
    providers: new Map([["fixture", createWorkerFixtureProvider(db)]]),
    leaseMs: 3_000,
    renewMs: 200,
    reconcileMs: 1_000,
    stopGraceMs: 2_000,
    approvalPollMs: 50,
    log: () => {},
  });
});

afterAll(async () => {
  await teardown?.();
});

describe("projects API", () => {
  const post = (value: unknown) =>
    api.createProject(request("POST", "/api/projects", { body: value }));

  it("answers a conflict while a live reply is in progress", async () => {
    const { branch } = await conversation();
    const sent = await conversations.startTurn(
      {
        branchId: branch.id,
        content: "live",
        run: {
          providerId: "codex-app-server",
          billingMode: "plan",
          agentVersionId: "agent-v1",
          skillVersionIds: [],
          policyVersionId: "policy-v1",
          contextManifestId: "manifest-v1",
          execution: {
            workspaceId: workspace.id,
            sandboxDir: "/tmp/founderos-chat-test",
            tools: [],
            limits: {
              maxDurationMs: 60_000,
              maxOutputBytes: 1_000,
              maxToolCalls: 0,
            },
          },
        },
      },
      () => Promise.resolve(),
    );
    if (sent.status !== "started") throw new Error(sent.reason);
    await runs.claim(sent.runId, "worker:test", 60_000, workspace.id);
    const refused = await post({ id: randomUUID(), name: "Early" });
    expect(refused.status).toBe(409);
    expect(await body(refused)).toEqual({
      error: {
        code: "live_run_active",
        message: expect.stringContaining('project "Default project"') as string,
      },
    });
    await db.$client.query(
      "UPDATE runs SET state = 'failed', ended_at = now(), owner_id = NULL, lease_expires_at = NULL, side_effects = 'none', error = '{}' WHERE id = $1",
      [sent.runId],
    );
  });

  it("creates a project once and lists only allowed fields", async () => {
    const input = { id: randomUUID(), name: "Second" };
    expect((await post(input)).status).toBe(201);
    expect((await post(input)).status).toBe(200);
    expect((await post({ ...input, name: "Other" })).status).toBe(409);
    expect((await post({ ...input, workspaceId: randomUUID() })).status).toBe(
      400,
    );
    const listed = await body<{ projects: Record<string, unknown>[] }>(
      await api.listProjects(request("GET", "/api/projects")),
    );
    expect(listed.projects.map((project) => project.name)).toEqual([
      "Default project",
      "Second",
    ]);
    expect(listed.projects[0]).not.toHaveProperty("workspaceId");
  });
});

describe("project scope", () => {
  async function otherProject() {
    const id = randomUUID();
    const created = await api.createProject(
      request("POST", "/api/projects", { body: { id, name: `P ${id}` } }),
    );
    expect(created.status).toBe(201);
    return id;
  }

  it("answers not found on every route for another or unknown project", async () => {
    const { conversationId, branchId, runId, messageId, approvalId, hash } =
      await (async () => {
        const made = await conversation();
        const response = await turn(made.branch.id, "fixture:stream");
        const sent = await body<{
          runId: string;
          userMessage: { id: string };
        }>(response);
        return {
          conversationId: made.conversation.id,
          branchId: made.branch.id,
          runId: sent.runId,
          messageId: sent.userMessage.id,
          approvalId: randomUUID(),
          hash: "a".repeat(64),
        };
      })();
    for (const project of [await otherProject(), randomUUID()]) {
      const query = `?project=${project}`;
      const get = (path: string) => request("GET", `${path}${query}`);
      const post = (path: string, value?: unknown) =>
        request("POST", `${path}${query}`, { body: value });
      const responses = await Promise.all([
        api.getConversation(get("/api/c"), params({ conversationId })),
        api.renameConversation(
          request("PUT", `/api/c${query}`, { body: { title: "Moved" } }),
          params({ conversationId }),
        ),
        api.getBranch(get("/api/b"), params({ branchId })),
        api.createBranch(post("/api/branches", { parentMessageId: messageId })),
        api.startTurn(
          post("/api/t", { content: "x", providerId: "fixture" }),
          params({ branchId }),
        ),
        api.getRun(get("/api/r"), params({ runId })),
        api.runEvents(get("/api/e"), params({ runId })),
        api.cancelRun(post("/api/x"), params({ runId })),
        api.decideApproval(
          post("/api/a", {
            runId,
            actionHash: hash,
            decision: "deny",
          }),
          params({ approvalId }),
        ),
      ]);
      expect(responses.map((response) => response.status)).toEqual(
        responses.map(() => 404),
      );
    }
  });

  it("takes no decision on another project's approval", async () => {
    const { runId } = await startedTurn("fixture:approval");
    const approval = await waitFor(async () => {
      const [record] = await approvals.listForRun(runId);
      const run = await runs.get(runId);
      return run?.state === "awaiting_approval" ? record : undefined;
    }, "the approval request");
    const decideIn = (project: string) =>
      api.decideApproval(
        request("POST", `/api/approvals/a/decision?project=${project}`, {
          body: { runId, actionHash: approval.actionHash, decision: "deny" },
        }),
        params({ approvalId: approval.id }),
      );
    expect((await decideIn(await otherProject())).status).toBe(404);
    expect((await approvals.get(approval.id))?.state).toBe("pending");
    expect((await decideIn(projectId)).status).toBe(200);
  });

  it.each(["", "unverified"])("refuses project=%j", async (value) => {
    const path = `/api/conversations?project=${value}`;
    expect((await api.listConversations(request("GET", path))).status).toBe(
      400,
    );
    expect(
      (await api.createConversation(request("POST", path, { body: {} })))
        .status,
    ).toBe(400);
  });

  it("refuses an archived project", async () => {
    const id = await otherProject();
    await db.$client.query(
      "UPDATE projects SET archived_at = now() WHERE id = $1",
      [id],
    );
    const listed = await api.listConversations(
      request("GET", `/api/conversations?project=${id}`),
    );
    expect(listed.status).toBe(404);
  });
});

describe("chat API request boundary", () => {
  it("rejects a cross-origin mutation before reading the session or body", async () => {
    const response = await api.createConversation(
      request("POST", "/api/conversations", {
        body: { title: "Evil" },
        headers: {
          origin: "http://evil.example",
          "sec-fetch-site": "cross-site",
        },
      }),
    );
    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({
      error: { code: "request_rejected" },
    });
  });

  it("rejects a mutation without the same-origin request header", async () => {
    const plain = new Request(`${config.origin}/api/conversations`, {
      method: "POST",
      headers: {
        host: config.host,
        origin: config.origin,
        cookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "No CSRF header" }),
    });
    const response = await api.createConversation(plain);
    expect(response.status).toBe(403);
    expect(
      await conversations.listConversations(100, projectId),
    ).not.toContainEqual(expect.objectContaining({ title: "No CSRF header" }));
  });

  it("rejects an unauthenticated SSE request and a cross-origin one", async () => {
    const { runId } = await startedTurn("fixture:stream");
    const anonymous = await events(runId, { cookie: null });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("content-type")).toMatch(/^application\/json/);
    const crossOrigin = await events(runId, {
      headers: {
        origin: "http://evil.example",
        "sec-fetch-site": "cross-site",
      },
    });
    expect(crossOrigin.status).toBe(403);
    const wrongHost = await api.runEvents(
      new Request(`http://localhost:3019/api/runs/${runId}/events`, {
        headers: { host: "localhost:3019", cookie },
      }),
      params({ runId }),
    );
    expect(wrongHost.status).toBe(403);
    const forged = await events(runId, {
      cookie: `${config.cookieName}=${"a".repeat(43)}`,
    });
    expect(forged.status).toBe(401);
  });

  it("rejects malformed bodies and unknown providers with typed reasons", async () => {
    const { branch } = await conversation();
    const missing = await api.startTurn(
      request("POST", `/api/branches/${branch.id}/turns`, {
        body: { content: "hi" },
      }),
      params({ branchId: branch.id }),
    );
    expect(missing.status).toBe(400);
    const codex = await api.startTurn(
      request("POST", `/api/branches/${branch.id}/turns`, {
        body: { content: "hi", providerId: "codex-app-server" },
      }),
      params({ branchId: branch.id }),
    );
    expect(codex.status).toBe(409);
    expect(await body(codex)).toMatchObject({
      error: { code: "provider_unavailable" },
    });
    const fixtureOff = await turn(branch.id, "fixture:stream", disabledApi);
    expect(fixtureOff.status).toBe(409);
    const unknownBranch = await turn(randomUUID(), "fixture:stream");
    expect(unknownBranch.status).toBe(404);
    expect(await runs.listForBranch(branch.id)).toEqual([]);
  });
});

describe("conversation rename", () => {
  const rename = (conversationId: string, value: unknown) =>
    api.renameConversation(
      request("PUT", `/api/conversations/${conversationId}`, {
        body: value,
      }),
      params({ conversationId }),
    );
  const titleOf = async (conversationId: string) =>
    (
      await body<{ conversation: { title: string } }>(
        await api.getConversation(
          request("GET", `/api/conversations/${conversationId}`),
          params({ conversationId }),
        ),
      )
    ).conversation.title;

  it("keeps the new title after a turn, the last save winning, without moving it", async () => {
    const older = await conversation();
    const newer = await conversation();
    expect(
      (await rename(older.conversation.id, { title: " First " })).status,
    ).toBe(200);
    const last = await rename(older.conversation.id, { title: "Second" });
    expect(last.status).toBe(200);
    expect(await body(last)).toMatchObject({
      conversation: { id: older.conversation.id, title: "Second" },
    });
    const listed = await body<{
      conversations: { id: string; title: string }[];
    }>(await api.listConversations(request("GET", "/api/conversations")));
    const ids = listed.conversations.map((item) => item.id);
    expect(ids.indexOf(newer.conversation.id)).toBeLessThan(
      ids.indexOf(older.conversation.id),
    );
    expect(
      listed.conversations.find((item) => item.id === older.conversation.id)
        ?.title,
    ).toBe("Second");
    expect((await turn(older.branch.id, "fixture:stream")).status).toBe(202);
    expect(await titleOf(older.conversation.id)).toBe("Second");
  });

  it("refuses titles outside the limits, a NUL, extra fields and unknown ids", async () => {
    const { conversation: made } = await conversation();
    for (const value of [
      { title: "" },
      { title: "   " },
      { title: "x".repeat(201) },
      { title: "a\0b" },
      { title: "Ok", extra: true },
      {},
    ]) {
      const response = await rename(made.id, value);
      expect(response.status).toBe(400);
      expect(await body(response)).toMatchObject({
        error: { code: "invalid_input" },
      });
    }
    expect((await rename(made.id, { title: "x".repeat(200) })).status).toBe(
      200,
    );
    for (const id of [randomUUID(), "not-a-uuid"])
      expect((await rename(id, { title: "Ok" })).status).toBe(404);
    expect(await titleOf(made.id)).toBe("x".repeat(200));
  });

  it("refuses a NUL in a new conversation's title", async () => {
    const response = await api.createConversation(
      request("POST", "/api/conversations", { body: { title: "a\0b" } }),
    );
    expect(response.status).toBe(400);
  });
});

describe("chat API with the fixture provider", () => {
  it("replays a reconnect mid-run without duplicates or gaps and ends on the terminal state", async () => {
    const { runId } = await startedTurn("fixture:stream");
    const abort = new AbortController();
    const first = await readFrames(
      await events(runId, { signal: abort.signal }),
      (frames) => runEvents(frames).length >= 5,
      abort,
    );
    expect(first[0]?.retry).toBe("2000");
    const before = runEvents(first);
    expect(before.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(first.at(-1)?.id).toBe("5");

    // Disconnecting never cancels the run: it keeps streaming while no one listens.
    await delay(400);
    const mid = await runs.get(runId);
    expect(mid?.terminationIntent).toBeNull();
    expect(mid?.lastEventSeq).toBeGreaterThan(5);

    const second = await readFrames(
      await events(runId, { headers: { "last-event-id": "5" } }),
    );
    const after = runEvents(second);
    const all = [...before, ...after];
    const stored = await readEvents(runs, runId);
    if (stored.status !== "ok") throw new Error(stored.status);
    expect(all.map((event) => event.seq)).toEqual(
      stored.events.map((event) => event.seq),
    );
    expect(new Set(all.map((event) => event.seq)).size).toBe(all.length);
    expect(all.at(-1)?.type).toBe("run.completed");
    expect(second.at(-1)).toMatchObject({ event: "end" });
    expect(JSON.parse(second.at(-1)!.data!)).toEqual({
      state: "succeeded",
      lastSeq: stored.lastSeq,
    });

    // A reconnect after the end replays nothing and ends at once.
    const late = await readFrames(
      await events(runId, {
        headers: { "last-event-id": String(stored.lastSeq) },
      }),
    );
    expect(runEvents(late)).toEqual([]);
    expect(late.at(-1)?.event).toBe("end");

    // The `after` query parameter serves a first connection the same way.
    const fromQuery = await readFrames(
      await api.runEvents(
        request("GET", `/api/runs/${runId}/events?after=20`),
        params({ runId }),
      ),
    );
    expect(runEvents(fromQuery)[0]?.seq).toBe(21);
  });

  it("redacts a Codex-home path split across deltas, live and across a reconnect", async () => {
    const { runId } = await startedTurn("fixture:paths");
    const live = runEvents(await readFrames(await events(runId)));
    const deltas = (list: typeof live) =>
      list
        .filter((event) => event.type === "message.delta")
        .map((event) => event.text as string);
    const forbidden = ["codex-home", "auth.json", "codex-"];
    const liveText = deltas(live).join("");
    for (const secret of forbidden) expect(liveText).not.toContain(secret);
    expect(
      live.find((event) => event.type === "message.completed"),
    ).toMatchObject({
      text: "Reading [path] now.",
    });

    // A client that already had the first delta resumes right after it.
    const firstDelta = live.find((event) => event.type === "message.delta")!;
    const resumed = runEvents(
      await readFrames(
        await events(runId, {
          headers: { "last-event-id": String(firstDelta.seq) },
        }),
      ),
    );
    const joined = [firstDelta.text as string, ...deltas(resumed)].join("");
    for (const secret of forbidden) expect(joined).not.toContain(secret);
    expect(resumed.map((event) => event.seq)[0]).toBe(firstDelta.seq + 1);
  });

  it("delivers the end of an unfinished reply on the terminal event, live and on reconnect", async () => {
    const { runId } = await startedTurn("fixture:long");
    const response = await events(runId);
    // Cancel once the whole partial reply is stored (session.started and five deltas).
    await waitFor(async () => {
      const run = await runs.get(runId);
      return run && run.lastEventSeq >= 6 ? run : undefined;
    }, "the long run to stream");
    await api.cancelRun(
      request("POST", `/api/runs/${runId}/cancel`),
      params({ runId }),
    );
    const live = runEvents(await readFrames(response));
    const reply = (list: typeof live) => {
      const deltas = list
        .filter((event) => event.type === "message.delta")
        .map((event) => event.text as string)
        .join("");
      const terminal = list.at(-1)!;
      const unfinished = (terminal.unfinishedMessages ?? []) as {
        text: string;
      }[];
      return { deltas, terminal, unfinished };
    };
    const first = reply(live);
    expect(first.terminal.type).toBe("run.interrupted");
    expect(first.unfinished).toHaveLength(1);
    // The persisted partial reply of the fixture:long script.
    const persisted = "Working on a long task.";
    expect(first.unfinished[0]!.text).toBe(persisted);
    expect(first.deltas).not.toBe(persisted);
    expect(persisted.startsWith(first.deltas)).toBe(true);
    const again = reply(
      runEvents(
        await readFrames(
          await events(runId, { headers: { "last-event-id": "2" } }),
        ),
      ),
    );
    expect(again.unfinished).toEqual(first.unfinished);
  });

  it("rejects a cursor that is not a stored sequence number", async () => {
    const { runId } = await startedTurn("fixture:stream");
    for (const cursor of ["abc", "-1", "1.5", "99999"]) {
      const response = await events(runId, {
        headers: { "last-event-id": cursor },
      });
      expect(response.status).toBe(400);
      expect(await body(response)).toEqual({
        error: { code: "invalid_cursor" },
      });
    }
    const unknown = await events(randomUUID());
    expect(unknown.status).toBe(404);
  });

  it("never sends native IDs, native codes or local paths to the browser", async () => {
    const { runId, branchId } = await startedTurn("fixture:stream");
    const frames = await readFrames(await events(runId));
    const run = await api.getRun(
      request("GET", `/api/runs/${runId}`),
      params({ runId }),
    );
    const branch = await api.getBranch(
      request("GET", `/api/branches/${branchId}`),
      params({ branchId }),
    );
    const everything = JSON.stringify([
      frames,
      await run.json(),
      await branch.json(),
    ]);
    for (const secret of [
      "fixture-session",
      "fixture-turn",
      "providerSessionId",
      "providerTurnId",
      "providerEventId",
      "providerRequestId",
      "providerCode",
      "sandboxDir",
      "/tmp/founderos-chat-test",
      workspace.id,
      "founderos-chat-policy",
    ]) {
      expect(everything).not.toContain(secret);
    }
  });

  it("lists conversations and returns the branch transcript with the follow-up and branch", async () => {
    const { runId, branchId, assistantMessage } =
      await startedTurn("fixture:stream");
    const pendingBranch = await api.createBranch(
      request("POST", "/api/branches", {
        body: { parentMessageId: assistantMessage.id },
      }),
    );
    if (pendingBranch.status !== 201) {
      expect(pendingBranch.status).toBe(409);
      expect(await body(pendingBranch)).toEqual({
        error: { code: "parent_not_final" },
      });
    }
    await readFrames(await events(runId));
    const followUp = await turn(branchId, "fixture:stream");
    expect(followUp.status).toBe(202);
    const { runId: secondRun } = await body<{ runId: string }>(followUp);
    await readFrames(await events(secondRun));

    const branched = await api.createBranch(
      request("POST", "/api/branches", {
        body: { parentMessageId: assistantMessage.id },
      }),
    );
    expect(branched.status).toBe(201);
    const { branch } = await body<{
      branch: { id: string; parentMessageId: string };
    }>(branched);
    expect(branch.parentMessageId).toBe(assistantMessage.id);

    const view = await body<{
      messages: { role: string; status: string; content: string }[];
      runs: { state: string; providerId: string }[];
    }>(
      await api.getBranch(
        request("GET", `/api/branches/${branchId}`),
        params({ branchId }),
      ),
    );
    expect(
      view.messages.map((message) => [message.role, message.status]),
    ).toEqual([
      ["user", "completed"],
      ["assistant", "completed"],
      ["user", "completed"],
      ["assistant", "completed"],
    ]);
    expect(view.messages[1]?.content).toContain("fixture provider");
    expect(view.runs.map((run) => run.state)).toEqual([
      "succeeded",
      "succeeded",
    ]);

    const forked = await body<{ messages: unknown[] }>(
      await api.getBranch(
        request("GET", `/api/branches/${branch.id}`),
        params({ branchId: branch.id }),
      ),
    );
    expect(forked.messages).toHaveLength(2);

    const list = await body<{ conversations: { id: string }[] }>(
      await api.listConversations(request("GET", "/api/conversations")),
    );
    const conversationId = (await conversations.getBranch(branchId, projectId))!
      .conversationId;
    expect(list.conversations[0]?.id).toBe(conversationId);
    const detail = await body<{ branches: unknown[] }>(
      await api.getConversation(
        request("GET", `/api/conversations/${conversationId}`),
        params({ conversationId }),
      ),
    );
    expect(detail.branches).toHaveLength(2);
  });

  it("cancels a long run once and treats repeated cancels as no-ops", async () => {
    const { runId } = await startedTurn("fixture:long");
    await waitFor(async () => {
      const run = await runs.get(runId);
      return run?.state === "running" && run.lastEventSeq >= 2
        ? run
        : undefined;
    }, "the long run to stream");
    const cancel = () =>
      api.cancelRun(
        request("POST", `/api/runs/${runId}/cancel`),
        params({ runId }),
      );
    const first = await cancel();
    expect(first.status).toBe(202);
    expect(await body(first)).toEqual({ status: "cancel_requested" });
    const second = await cancel();
    expect(second.status).toBe(200);
    expect(await body(second)).toEqual({ status: "cancel_already_requested" });

    const frames = await readFrames(await events(runId));
    expect(runEvents(frames).at(-1)).toMatchObject({
      type: "run.interrupted",
      cause: "cancel_requested",
    });
    expect(JSON.parse(frames.at(-1)!.data!)).toMatchObject({
      state: "cancelled",
    });
    const third = await cancel();
    expect(await body(third)).toEqual({
      status: "already_ended",
      state: "cancelled",
    });
    const events1 = await readEvents(runs, runId);
    const events2 = await readEvents(runs, runId);
    expect(events2).toEqual(events1);

    const unknown = await api.cancelRun(
      request("POST", "/api/runs/x/cancel"),
      params({ runId: randomUUID() }),
    );
    expect(unknown.status).toBe(404);
  });

  it("ends an open stream when its session ends, and leaves the run alone", async () => {
    const owners = createOwnerStore(db);
    const signIn = async (previous?: string) =>
      (await owners.redeemCode(await owners.issueCode(), previous))!.token;
    const ways: [string, (token: string) => Promise<unknown>][] = [
      ["signed out", (token) => owners.revokeSession(token)],
      ["replaced", (token) => signIn(token)],
      [
        "expired",
        (token) =>
          db.$client.query(
            "update owner_sessions set expires_at = now() - interval '1 second' where token_hash = $1",
            [createHash("sha256").update(token).digest("hex")],
          ),
      ],
    ];
    const { runId } = await startedTurn("fixture:long");
    for (const [way, end] of ways) {
      const token = await signIn();
      const session = `${config.cookieName}=${token}`;
      let ending: Promise<unknown> | undefined;
      const frames = await readFrames(
        await events(runId, { cookie: session }),
        (seen) => {
          if (seen.some((frame) => frame.event === "run_event"))
            ending ??= end(token);
          return false;
        },
      );
      await ending;
      expect(frames.at(-1), way).toEqual({
        event: "stream_error",
        data: '{"code":"sign_in_required"}',
      });
      const again = await events(runId, {
        cookie: session,
        headers: { "last-event-id": "1" },
      });
      expect(again.status, way).toBe(401);
    }
    const run = await runs.get(runId);
    expect(run?.terminationIntent).toBeNull();
    expect(["queued", "running"]).toContain(run?.state);
    await api.cancelRun(
      request("POST", `/api/runs/${runId}/cancel`),
      params({ runId }),
    );
  });

  it("ends an open stream when the database stops answering", async () => {
    const { runId } = await startedTurn("fixture:long");
    const frames = await readFrames(await events(runId, {}, hangingApi));
    expect(frames.at(-1)).toEqual({
      event: "stream_error",
      data: '{"code":"unavailable"}',
    });
    expect(hangingApi.openStreamCount()).toBe(0);
    await api.cancelRun(
      request("POST", `/api/runs/${runId}/cancel`),
      params({ runId }),
    );
  });

  it("closes open streams on shutdown without stopping their runs", async () => {
    const { runId } = await startedTurn("fixture:long");
    const response = await events(runId, {}, stoppingApi);
    const frames = readFrames(response);
    await waitFor(
      () =>
        Promise.resolve(stoppingApi.openStreamCount() > 0 ? true : undefined),
      "the stream to open",
    );
    stoppingApi.closeStreams();
    const closed = await frames;
    expect(closed.some((frame) => frame.event === "end")).toBe(false);
    expect(stoppingApi.openStreamCount()).toBe(0);
    const run = await runs.get(runId);
    expect(run?.terminationIntent).toBeNull();
    expect(["queued", "running"]).toContain(run?.state);
    // A reconnect to the stopping server ends at once with only the retry delay.
    const retry = await readFrames(await events(runId, {}, stoppingApi));
    expect(retry).toEqual([{ retry: "2000" }]);
    await api.cancelRun(
      request("POST", `/api/runs/${runId}/cancel`),
      params({ runId }),
    );
  });

  async function awaitApproval(runId: string) {
    const abort = new AbortController();
    const frames = await readFrames(
      await events(runId, { signal: abort.signal }),
      (seen) =>
        runEvents(seen).some((event) => event.type === "approval.requested") &&
        seen.some((frame) => frame.comment === "heartbeat"),
      abort,
    );
    const requested = runEvents(frames).find(
      (event) => event.type === "approval.requested",
    )!;
    return {
      frames,
      approvalId: requested.approvalId as string,
      actionHash: requested.actionHash as string,
    };
  }

  it("rejects mismatched and replayed decisions, records the owner and delivers a denial", async () => {
    const { runId } = await startedTurn("fixture:approval");
    const { frames, approvalId, actionHash } = await awaitApproval(runId);
    // An idle stream sends heartbeats while the run waits.
    expect(frames.some((frame) => frame.comment === "heartbeat")).toBe(true);

    const wrongHash = await decide(approvalId, {
      runId,
      actionHash: "0".repeat(64),
      decision: "approve_once",
    });
    expect(wrongHash.status).toBe(409);
    expect(await body(wrongHash)).toEqual({
      error: { code: "action_hash_mismatch", state: "pending" },
    });
    const wrongRun = await decide(approvalId, {
      runId: randomUUID(),
      actionHash,
      decision: "approve_once",
    });
    expect(await body(wrongRun)).toEqual({
      error: { code: "run_mismatch", state: "pending" },
    });
    const unknown = await decide(randomUUID(), {
      runId,
      actionHash,
      decision: "deny",
    });
    expect(unknown.status).toBe(404);
    const malformed = await decide(approvalId, {
      runId,
      actionHash,
      decision: "approve_always",
    });
    expect(malformed.status).toBe(400);

    const denied = await decide(approvalId, {
      runId,
      actionHash,
      decision: "deny",
    });
    expect(denied.status).toBe(200);
    expect(await body(denied)).toMatchObject({
      approval: { id: approvalId, state: "denied" },
    });
    const replay = await decide(approvalId, {
      runId,
      actionHash,
      decision: "deny",
    });
    expect(replay.status).toBe(409);
    expect(await body(replay)).toEqual({
      error: { code: "already_decided", state: "denied" },
    });

    const rest = await readFrames(
      await events(runId, {
        headers: { "last-event-id": frames.filter((f) => f.id).at(-1)!.id! },
      }),
    );
    const tail = runEvents(rest);
    expect(tail.map((event) => event.type)).toEqual([
      "approval.resolved",
      "message.completed",
      "run.completed",
    ]);
    expect(tail[0]).toMatchObject({ outcome: "denied", resolvedBy: "owner" });
    expect(tail[1]).toMatchObject({ text: "The command was not run." });

    const trace = await approvals.trace(approvalId);
    expect(trace.map((entry) => [entry.toState, entry.actor.kind])).toEqual([
      ["pending", "provider"],
      ["denied", "owner"],
    ]);
    const [owner] = await db
      .select({ id: schema.owners.id })
      .from(schema.owners);
    expect(trace[1]?.actor).toEqual({ kind: "owner", id: String(owner!.id) });
  });

  it("never approves an action once the owner cancelled the run", async () => {
    const { runId } = await startedTurn("fixture:approval");
    const { approvalId, actionHash } = await awaitApproval(runId);
    const cancel = await api.cancelRun(
      request("POST", `/api/runs/${runId}/cancel`),
      params({ runId }),
    );
    expect(cancel.status).toBe(202);
    // Observe the terminal event before deciding, so we exercise revocation
    // rather than racing the worker's transition out of stopping.
    const frames = await readFrames(await events(runId));
    const approved = await decide(approvalId, {
      runId,
      actionHash,
      decision: "approve_once",
    });
    expect(approved.status).toBe(409);
    expect(await body(approved)).toMatchObject({
      error: { code: "revoked" },
    });
    const types = runEvents(frames).map((event) => event.type);
    expect(types).not.toContain("tool.started");
    expect(JSON.parse(frames.at(-1)!.data!)).toMatchObject({
      state: "cancelled",
    });
    expect((await approvals.get(approvalId))?.state).toBe("revoked");
  });

  it("delivers an approval that the provider consumes before acting", async () => {
    const { runId } = await startedTurn("fixture:approval");
    const { approvalId, actionHash } = await awaitApproval(runId);
    const approved = await decide(approvalId, {
      runId,
      actionHash,
      decision: "approve_once",
    });
    expect(approved.status).toBe(200);
    const frames = await readFrames(await events(runId));
    const types = runEvents(frames).map((event) => event.type);
    expect(types.slice(-5)).toEqual([
      "approval.resolved",
      "tool.started",
      "tool.completed",
      "message.completed",
      "run.completed",
    ]);
    expect((await approvals.get(approvalId))?.state).toBe("consumed");
  });

  // Claim a run without enqueuing it, so no worker can finish it while the
  // API request under test is in flight.
  async function heldApproval(leaseMs: number, expiresInMs: number) {
    const { branch } = await conversation();
    const started = await conversations.startTurn(
      {
        branchId: branch.id,
        content: "held by the test",
        run: {
          providerId: "fixture",
          billingMode: "local",
          agentVersionId: "agent-v1",
          skillVersionIds: [],
          policyVersionId: "policy-v1",
          contextManifestId: "manifest-v1",
          execution: {
            workspaceId: workspace.id,
            sandboxDir: "/tmp/founderos-chat-test/sandbox",
            tools: [],
            limits: {
              maxDurationMs: 60_000,
              maxOutputBytes: 1_000,
              maxToolCalls: 0,
            },
          },
        },
      },
      () => Promise.resolve(),
    );
    if (started.status !== "started") throw new Error(started.reason);
    const claim = await runs.claim(
      started.runId,
      "worker:test",
      leaseMs,
      workspace.id,
    );
    expect(claim.status).toBe("claimed");
    const requested = await approvals.request({
      runId: started.runId,
      providerRequestId: "test-request",
      kind: "command",
      summary: "Run ls",
      actionHash: "e".repeat(64),
      preview: { kind: "command" as const, command: "ls", cwd: "/sandbox" },
      policyVersionId: "policy-v1",
      riskTier: "R1",
      expiresInMs,
    });
    if (requested.status !== "requested") throw new Error(requested.reason);
    return {
      runId: started.runId,
      approvalId: requested.approval.id,
      actionHash: "e".repeat(64),
    };
  }

  it("refuses approval while cancellation is pending before revocation", async () => {
    const { runId, approvalId, actionHash } = await heldApproval(
      60_000,
      30_000,
    );
    const cancel = await api.cancelRun(
      request("POST", `/api/runs/${runId}/cancel`),
      params({ runId }),
    );
    expect(cancel.status).toBe(202);
    const approved = await decide(approvalId, {
      runId,
      actionHash,
      decision: "approve_once",
    });
    expect(approved.status).toBe(409);
    expect(await body(approved)).toMatchObject({
      error: { code: "run_stopping" },
    });
    expect((await approvals.get(approvalId))?.state).toBe("pending");
  });

  it("rejects a decision on an expired approval with a typed reason", async () => {
    const { runId, approvalId, actionHash } = await heldApproval(1_500, 200);
    await delay(350);
    const expired = await decide(approvalId, {
      runId,
      actionHash,
      decision: "approve_once",
    });
    expect(expired.status).toBe(409);
    expect(await body(expired)).toEqual({
      error: { code: "expired", state: "expired" },
    });
  });
});
