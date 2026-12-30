import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  assembleContext,
  createContextStore,
  createConversationStore,
  createDocumentService,
  createDocumentStore,
  createProjectStore,
  createRunStore,
  createApprovalStore,
  settleContext,
  storedManifest,
  supervisorEvent,
  textNotOwn,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  schema,
  type Database,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type { AgentProvider, AgentRequest } from "@founderos/providers";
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
import { csrfHeader } from "../src/csrf";

const config = localWebConfig({ FOUNDEROS_WEB_PORT: "3023" });
const workspace = { id: randomUUID(), dir: "" };
const second = randomUUID();
let first: string;
let db: Database;
let pool: ReturnType<typeof createPool>;
let boss: ReturnType<typeof createQueueClient>;
let api: ChatApi;
let cookie: string;
let service: ReturnType<typeof createDocumentService>;
let teardown: (() => Promise<void>) | undefined;
/** Every request a provider received. */
const sent: AgentRequest[] = [];
/** The session each claimed run was given, as the worker logs it. */
const claimedSession = new Map<string, string>();

beforeAll(async () => {
  const fixture = await createTestDatabase();
  pool = createPool(fixture.config, {
    applicationName: "founderos-test-context",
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
  workspace.dir = await realpath(await mkdtemp(join(tmpdir(), "context-")));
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
  service = createDocumentService({
    workspace,
    store: createDocumentStore(db),
    projects: () => projects.listProjects(workspace.id),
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
    redact: createRedactor([]),
  });
});

afterAll(async () => {
  await teardown?.();
  if (workspace.dir) await rm(workspace.dir, { recursive: true, force: true });
});

const context = () => createContextStore(db);

async function document(project: string, name: string, content: string) {
  const made = await service.create({
    projectId: project,
    scope: "project",
    path: `knowledge/${name}.md`,
    content,
  });
  if (made.status !== "saved") throw new Error(made.status);
  return made.document;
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

async function conversation() {
  const made = await createConversationStore(db).createConversation({
    title: "Context",
    projectId: first,
  });
  if (made.status !== "created") throw new Error(made.reason);
  return made.branch.id;
}

async function turn(
  branchId: string,
  choice: { add?: string[]; leaveOut?: string[] } = {},
  modelId?: string,
) {
  const response = await api.startTurn(
    request(`/api/branches/${branchId}/turns`, {
      content: "fixture:markdown",
      providerId: "fixture",
      ...(modelId === undefined ? {} : { modelId }),
      context: { add: [], leaveOut: [], ...choice },
    }),
    { params: Promise.resolve({ branchId }) },
  );
  const data = (await response.json()) as {
    runId: string;
    error?: { code: string };
  };
  return {
    status: response.status,
    runId: data.runId,
    code: data.error?.code,
  };
}

async function rerun(runId: string, confirmed: string[] = []) {
  const response = await api.rerun(
    request(`/api/runs/${runId}/rerun`, { confirmed }),
    { params: Promise.resolve({ runId }) },
  );
  const data = (await response.json()) as {
    runId?: string;
    error?: {
      code: string;
      problems?: { documentId: string; problem: string }[];
    };
  };
  return { status: response.status, ...data };
}

/** Runs the queued turn with a worker, and returns the finished run. */
async function work(
  runId: string,
  /** Runs after the claim and before the documents are checked. */
  afterClaim: (stopWorker: () => Promise<unknown>) => Promise<unknown> = () =>
    Promise.resolve(),
  database = db,
) {
  const inner = createWorkerFixtureProvider(db);
  const provider: AgentProvider = {
    ...inner,
    execute: (input, signal) => {
      sent.push(input);
      return inner.execute(input, signal);
    },
    resume: (input, signal) => {
      sent.push(input);
      return inner.resume(input, signal);
    },
  };
  const supervisor = await startRunSupervisor({
    db: database,
    workspaceId: workspace.id,
    workspaceDir: workspace.dir,
    boss,
    providers: new Map([["fixture", provider]]),
    prepareSandbox: async () => {
      await afterClaim(() => supervisor.stop());
    },
    log: (entry) => {
      if (entry.event === "founderos_run_started" && entry.runId)
        claimedSession.set(entry.runId, entry.detail ?? "");
    },
  });
  try {
    const until = Date.now() + 25_000;
    for (;;) {
      const run = await createRunStore(db).get(runId);
      if (run && !["queued", "running"].includes(run.state)) return run;
      if (Date.now() > until) throw new Error("The run did not finish");
      await delay(50);
    }
  } finally {
    await supervisor.stop();
  }
}

const promptOf = (runId: string) =>
  sent.find((entry) => entry.runId === runId)?.prompt;

describe("recorded run context", () => {
  it("pins revisions, applies choices and runs again", async () => {
    const rule = await document(first, "rule", "Never spend money.");
    const liked = await document(first, "liked", "Short answers.");
    const extra = await document(first, "extra", "Extra facts.");
    const foreign = await document(second, "foreign", "Other project.");
    await context().setRole(workspace.id, first, rule.id, "constraint");
    await context().setRole(workspace.id, first, liked.id, "preference");
    expect(
      await context().setRole(workspace.id, first, foreign.id, "preference"),
    ).toEqual({ status: "not_found" });
    expect((await context().view(workspace.id, first)).revision).toBe(2);

    const branch = await conversation();
    expect((await turn(branch, { leaveOut: [rule.id] })).code).toBe(
      "constraint_required",
    );
    expect((await turn(branch, { add: [foreign.id] })).code).toBe(
      "document_unavailable",
    );

    const started = await turn(branch, {
      add: [extra.id],
      leaveOut: [liked.id],
    });
    expect(started.status).toBe(202);
    // Edited after the turn was created: the pinned revision is sent.
    await service.save({
      id: extra.id,
      projectId: first,
      content: "Newer facts.",
      expectedRevision: extra.currentRevision,
    });
    expect((await work(started.runId)).state).toBe("succeeded");
    expect(promptOf(started.runId)).toContain("Extra facts.");
    expect(promptOf(started.runId)).toContain("Never spend money.");
    expect(promptOf(started.runId)).not.toContain("Newer facts.");
    expect(promptOf(started.runId)).not.toContain("Short answers.");
    const manifest = await storedManifest(db, started.runId);
    expect(manifest).toMatchObject({
      settingsRevision: 2,
      added: [extra.id],
      leftOut: [liked.id],
      items: [
        { documentId: rule.id, role: "constraint", revision: 1 },
        { documentId: extra.id, role: "reference", revision: 1 },
      ],
      omitted: [{ documentId: liked.id, reason: "owner" }],
    });

    const changed = await rerun(started.runId);
    expect(changed.error).toMatchObject({
      code: "context_changed",
      problems: [{ documentId: extra.id, problem: "changed" }],
    });
    const again = await rerun(started.runId, [`${extra.id}:changed`]);
    expect(again.status).toBe(202);
    await work(again.runId!);
    expect(promptOf(again.runId!)).toContain("Extra facts.");

    await service.exclude(extra.id, first);
    const excluded = await rerun(started.runId);
    expect(excluded.error?.problems).toMatchObject([
      { documentId: extra.id, problem: "excluded" },
    ]);
    await service.exclude(rule.id, first);
    expect((await rerun(started.runId, [])).error?.code).toBe(
      "constraint_unavailable",
    );
    expect((await turn(branch)).code).toBe("constraint_unavailable");
    await context().setRole(workspace.id, first, rule.id, null);
    await context().setRole(workspace.id, first, liked.id, null);
  });

  it("withholds what was excluded before the run started", async () => {
    const note = await document(first, "note", "Withdrawn note.");
    const must = await document(first, "must", "Required rule.");
    await context().setRole(workspace.id, first, note.id, "preference");
    const branch = await conversation();
    const soft = await turn(branch);
    await service.exclude(note.id, first);
    expect((await work(soft.runId)).state).toBe("succeeded");
    expect(promptOf(soft.runId)).not.toContain("Withdrawn note.");

    // Recovery and later reads see the outcome that was recorded first.
    await service.include(note.id, first);
    const again = await assembleContext(db, {
      runId: soft.runId,
      workspaceDir: workspace.dir,
      prompt: "x",
      hasHistory: false,
    });
    expect(again.outcome?.sent).toEqual([note.id]);
    await settleContext(db, {
      runId: soft.runId,
      ownerId: "test",
      outcome: again.outcome,
    });
    const outcome = (await db.select().from(schema.runContextOutcomes)).find(
      (row) => row.runId === soft.runId,
    );
    expect(outcome?.outcome).toEqual({
      sent: [],
      withheld: [{ documentId: note.id, reason: "excluded" }],
    });

    await context().setRole(workspace.id, first, must.id, "constraint");
    const hard = await turn(branch);
    await service.exclude(must.id, first);
    const failed = await work(hard.runId);
    expect(failed.state).toBe("failed");
    expect(failed.error?.code).toBe("policy_blocked");
    expect(promptOf(hard.runId)).toBeUndefined();
    await context().setRole(workspace.id, first, must.id, null);
    await context().setRole(workspace.id, first, note.id, null);
  });

  it("starts a fresh session when constraints change", async () => {
    const branch = await conversation();
    const one = await turn(branch);
    await work(one.runId);
    const two = await turn(branch);
    await work(two.runId);
    expect(
      sent.find((s) => s.runId === two.runId)?.providerSessionId,
    ).toBeDefined();
    const rule = await document(first, "late", "A new rule.");
    await context().setRole(workspace.id, first, rule.id, "constraint");
    const three = await turn(branch);
    await work(three.runId);
    expect(
      sent.find((s) => s.runId === three.runId)?.providerSessionId,
    ).toBeUndefined();
    await context().setRole(workspace.id, first, rule.id, null);
  });

  const requestOf = (runId: string) => sent.find((s) => s.runId === runId);

  async function outcomeOf(runId: string) {
    const rows = await db.select().from(schema.runContextOutcomes);
    return rows.find((row) => row.runId === runId)?.outcome;
  }

  /** The last event of a run. */
  async function endOf(runId: string) {
    const rows = await db.select().from(schema.runEvents);
    return rows
      .filter((row) => row.runId === runId)
      .sort((a, b) => b.seq - a.seq)[0]?.event;
  }

  async function ran(branch: string, choice: { add?: string[] } = {}) {
    const { runId } = await turn(branch, choice);
    expect((await work(runId)).state).toBe("succeeded");
    return runId;
  }

  async function refusedAfterClaim(branch: string, documentId: string) {
    const { runId } = await turn(branch);
    const run = await work(runId, () => service.exclude(documentId, first));
    expect(run).toMatchObject({
      state: "failed",
      providerSessionId: expect.any(String) as string,
      error: { code: "policy_blocked" },
    });
    expect(requestOf(runId)).toBeUndefined();
    const next = await ran(branch);
    expect(requestOf(next)?.providerSessionId).toBeUndefined();
  }

  it("never continues a session given a since withdrawn reference", async () => {
    const early = await document(first, "early", "Early reference.");
    const branch = await conversation();
    await ran(branch, { add: [early.id] });
    const two = await ran(branch);
    expect(requestOf(two)?.providerSessionId).toBeDefined();
    // Given only by an earlier turn, and excluded after the claim.
    await refusedAfterClaim(branch, early.id);

    // Excluded before the claim, two turns back.
    const late = await document(first, "older", "Older reference.");
    const other = await conversation();
    await ran(other, { add: [late.id] });
    await ran(other);
    await service.exclude(late.id, first);
    const three = await ran(other);
    expect(requestOf(three)?.providerSessionId).toBeUndefined();
  });

  /** The server's forecast of the next turn's session. */
  async function forecast(
    branchId: string,
    choice: { add?: string[]; leaveOut?: string[] } = {},
    modelId?: string,
  ) {
    const query = new URLSearchParams({
      providerId: "fixture",
      project: first,
    });
    if (modelId) query.set("modelId", modelId);
    for (const id of choice.add ?? []) query.append("add", id);
    for (const id of choice.leaveOut ?? []) query.append("leaveOut", id);
    const response = await api.forecastTurn(
      new Request(
        `${config.origin}/api/branches/${branchId}/turns?${query.toString()}`,
        { headers: { host: config.host, cookie } },
      ),
      { params: Promise.resolve({ branchId }) },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      session: { status: string; changed?: string[] } | null;
    };
    return body.session;
  }

  /** Forecasts the next turn, runs it, and expects the run to agree. */
  async function agrees(
    branchId: string,
    expected: string,
    choice: { add?: string[]; leaveOut?: string[] } = {},
    modelId?: string,
  ) {
    const said = await forecast(branchId, choice, modelId);
    expect(said?.status).toBe(expected);
    const { runId } = await turn(branchId, choice, modelId);
    await work(runId);
    expect(claimedSession.get(runId)).toBe(`native_session:${expected}`);
    return said;
  }

  // Each turn starts and stops a worker, so these take longer.
  it("forecasts the session the run then gets after a change", async () => {
    const liked = await document(first, "liked-forecast", "Brief answers.");
    await context().setRole(workspace.id, first, liked.id, "preference");
    const reference = await document(first, "ref-forecast", "Reference.");

    // A new chat, then a turn that continues.
    const branch = await conversation();
    await agrees(branch, "new");
    await agrees(branch, "resumed");
    // Asking again changes nothing.
    expect(await forecast(branch)).toEqual({ status: "resumed" });

    // A marked document is left out, then edited, then unmarked.
    expect(
      await agrees(branch, "new_after_change", { leaveOut: [liked.id] }),
    ).toMatchObject({ changed: ["context"] });
    await agrees(branch, "new_after_change");
    await agrees(branch, "resumed");
    await service.save({
      id: liked.id,
      projectId: first,
      content: "Very brief answers.",
      expectedRevision: liked.currentRevision,
    });
    await agrees(branch, "new_after_change");
    await context().setRole(workspace.id, first, liked.id, null);
    await agrees(branch, "new_after_change");

    // A document the session was given is withdrawn.
    await agrees(branch, "resumed", { add: [reference.id] });
    await agrees(branch, "resumed");
    await service.exclude(reference.id, first);
    await agrees(branch, "new_after_change");

    // A change of model.
    expect(
      await agrees(branch, "new_after_change", {}, "fixture-other"),
    ).toMatchObject({ changed: ["modelId"] });
    await agrees(branch, "new_after_change");
  }, 90_000);

  it("forecasts the session the run then gets after a turn that failed", async () => {
    // A refused turn.
    const branch = await conversation();
    const refusedRef = await document(first, "refused-forecast", "Refused.");
    await agrees(branch, "new", { add: [refusedRef.id] });
    const { runId } = await turn(branch);
    expect(
      (await work(runId, () => service.exclude(refusedRef.id, first))).state,
    ).toBe("failed");
    // The session was given a document that is now withdrawn.
    await agrees(branch, "new_after_change");

    // Failed before the provider was called: the session continues.
    await agrees(branch, "resumed");
    const unprepared = await turn(branch);
    expect(
      (await work(unprepared.runId, () => Promise.reject(new Error("no"))))
        .state,
    ).toBe("failed");
    await agrees(branch, "resumed");

    // Cancelled while it was queued: the session continues too.
    const unclaimed = await turn(branch);
    await createRunStore(db).requestTermination(
      unclaimed.runId,
      "owner_cancel",
    );
    await agrees(branch, "resumed");
    // The page then says the same of the run.
    const shown = await api.getBranch(
      new Request(`${config.origin}/api/branches/${branch}?project=${first}`, {
        headers: { host: config.host, cookie },
      }),
      { params: Promise.resolve({ branchId: branch }) },
    );
    const { runs } = (await shown.json()) as {
      runs: { id: string; session: string | null }[];
    };
    const at = runs.findIndex(({ id }) => id === unclaimed.runId);
    expect(runs.slice(at).map(({ session }) => session)).toEqual([
      null,
      "resumed",
    ]);

    // Failed before a session existed: nothing to continue.
    const sessionless = await turn(branch, {}, "fixture-other");
    expect(
      (await work(sessionless.runId, () => Promise.reject(new Error("no"))))
        .state,
    ).toBe("failed");
    await agrees(branch, "new", {}, "fixture-other");

    // A stop the provider never confirmed, in a turn that had a session.
    const stopped = await turn(branch, {}, "fixture-other");
    const store = createRunStore(db);
    const claim = await store.claim(
      stopped.runId,
      "test",
      60_000,
      workspace.id,
    );
    if (claim.status !== "claimed") throw new Error(claim.status);
    await store.append(
      stopped.runId,
      "test",
      supervisorEvent(
        {
          runId: stopped.runId,
          providerSessionId: claim.request.providerSessionId!,
        },
        {
          type: "run.interrupted",
          cause: "provider_disconnected",
          sideEffects: "unknown",
        },
      ),
      "supervisor",
    );
    await agrees(branch, "new_after_unconfirmed_stop");

    // Nothing is forecast while a turn waits.
    const waiting = await turn(branch);
    expect(await forecast(branch)).toBeNull();
    await work(waiting.runId);
  }, 90_000);

  it("refuses a resumed session when a document goes while reading", async () => {
    const note = await document(first, "during", "Read, then excluded.");
    const branch = await conversation();
    await ran(branch, { add: [note.id] });
    const { runId } = await turn(branch, { add: [note.id] });
    const claim = await createRunStore(db).claim(
      runId,
      "test",
      60_000,
      workspace.id,
    );
    if (claim.status !== "claimed") throw new Error(claim.status);
    const { providerSessionId } = claim.request;
    expect(providerSessionId).toBeDefined();
    expect(
      await assembleContext(db, {
        runId,
        workspaceDir: workspace.dir,
        prompt: claim.request.prompt,
        hasHistory: false,
        session: {
          branchId: branch,
          providerSessionId: providerSessionId!,
        },
        onRead: () => service.exclude(note.id, first),
      }),
    ).toEqual({
      status: "refused",
      reason: "session_withdrawn",
      outcome: {
        sent: [],
        withheld: [{ documentId: note.id, reason: "excluded" }],
      },
    });
  });

  it("guards preferences in a conflict and the owner profile", async () => {
    const held = await document(first, "held", "Held preference.");
    await context().setRole(workspace.id, first, held.id, "preference");
    const branch = await conversation();
    await ran(branch);
    const hold = {
      workspaceId: workspace.id,
      path: "elsewhere.md",
      reason: `h:${held.id}`,
    };
    const conflicted = await turn(branch);
    const failed = await work(conflicted.runId, () =>
      db.insert(schema.documentProblems).values(hold),
    );
    expect(failed.state).toBe("failed");
    expect(requestOf(conflicted.runId)).toBeUndefined();
    await pool.query("delete from document_problems where reason = $1", [
      hold.reason,
    ]);
    await context().setRole(workspace.id, first, held.id, null);

    const profile = await service.create({
      projectId: first,
      scope: "owner",
      path: "brain/founder.md",
      content: "Owner facts.",
    });
    if (profile.status !== "saved") throw new Error(profile.status);
    await context().setOwnerProfile(first, true);
    const own = await conversation();
    const one = await ran(own);
    expect(promptOf(one)).toContain("Owner facts.");
    await refusedAfterClaim(own, profile.document.id);
    const without = await ran(own);
    expect(await storedManifest(db, without)).toMatchObject({
      items: [],
      omitted: [{ documentId: profile.document.id, reason: "unavailable" }],
    });
    await context().setOwnerProfile(first, false);
  });

  it("withholds the owner profile once it is turned off", async () => {
    const profile = (await db.select().from(schema.documents)).find(
      (row) => row.scope === "owner",
    );
    await service.include(profile!.id, first);
    await context().setOwnerProfile(first, true);

    // Turned off while the turn waits for a worker.
    const branch = await conversation();
    const waiting = await turn(branch);
    await context().setOwnerProfile(first, false);
    expect((await work(waiting.runId)).state).toBe("succeeded");
    expect(promptOf(waiting.runId)).not.toContain("Owner facts.");
    expect(await outcomeOf(waiting.runId)).toEqual({
      sent: [],
      withheld: [{ documentId: profile!.id, reason: "unavailable" }],
    });

    // Turned off after the claim, for a session that was already given it.
    await context().setOwnerProfile(first, true);
    const resumed = await conversation();
    expect(promptOf(await ran(resumed))).toContain("Owner facts.");
    const { runId } = await turn(resumed);
    const refused = await work(runId, () =>
      context().setOwnerProfile(first, false),
    );
    expect(refused).toMatchObject({
      state: "failed",
      providerSessionId: expect.any(String) as string,
      error: { code: "policy_blocked" },
    });
    expect(requestOf(runId)).toBeUndefined();
  });

  /** Checks a turn's documents for a new session, excluding one during a read. */
  async function excludedWhileReading(
    add: string[],
    choose: (readId: string) => string | undefined,
  ) {
    const { runId } = await turn(await conversation(), { add });
    const claim = await createRunStore(db).claim(
      runId,
      "test",
      60_000,
      workspace.id,
    );
    if (claim.status !== "claimed") throw new Error(claim.status);
    expect(claim.request.providerSessionId).toBeUndefined();
    let excluded: string | undefined;
    const result = await assembleContext(db, {
      runId,
      workspaceDir: workspace.dir,
      prompt: claim.request.prompt,
      hasHistory: false,
      onRead: async (id) => {
        if (excluded) return;
        excluded = choose(id);
        if (excluded) await service.exclude(excluded, first);
      },
    });
    return { result, excluded };
  }

  it("withholds from a new session what goes while later documents are read", async () => {
    const texts = new Map<string, string>();
    for (const name of ["pair-a", "pair-b"]) {
      const text = `Facts of ${name}.`;
      texts.set((await document(first, name, text)).id, text);
    }
    const { result, excluded } = await excludedWhileReading(
      [...texts.keys()],
      (id) => id,
    );
    const kept = [...texts.keys()].find((id) => id !== excluded)!;
    if (result.status !== "ready") throw new Error(result.reason);
    expect(result.prompt).toContain(texts.get(kept));
    expect(result.prompt).not.toContain(texts.get(excluded!));
    expect(result.outcome).toEqual({
      sent: [kept],
      withheld: [{ documentId: excluded, reason: "excluded" }],
    });
  });

  it("refuses a new session when a constraint goes while later documents are read", async () => {
    const rule = await document(first, "firm", "A firm rule.");
    const note = await document(first, "firm-note", "A later note.");
    await context().setRole(workspace.id, first, rule.id, "constraint");
    const { result } = await excludedWhileReading([note.id], (id) =>
      id === note.id ? rule.id : undefined,
    );
    await context().setRole(workspace.id, first, rule.id, null);
    expect(result).toEqual({
      status: "refused",
      reason: "constraint_withheld",
      outcome: {
        sent: [],
        withheld: [{ documentId: rule.id, reason: "excluded" }],
      },
    });
  });

  it("starts no provider when stopped while the sandbox is prepared", async () => {
    const { runId } = await turn(await conversation());
    const run = await work(runId, () =>
      createRunStore(db).requestTermination(runId, "owner_cancel"),
    );
    expect(requestOf(runId)).toBeUndefined();
    expect(run.state).toBe("cancelled");
    expect(await endOf(runId)).toMatchObject({
      type: "run.interrupted",
      payload: { cause: "cancel_requested", sideEffects: "none" },
    });
    expect(await outcomeOf(runId)).toBeUndefined();
  });

  it("ends as stopped when the sandbox then fails", async () => {
    const { runId } = await turn(await conversation());
    const run = await work(runId, async () => {
      await createRunStore(db).requestTermination(runId, "owner_cancel");
      throw new Error("No sandbox");
    });
    expect(requestOf(runId)).toBeUndefined();
    expect(run).toMatchObject({ state: "cancelled", error: null });
  });

  /** Runs a turn with a document and stops it while that document is read. */
  async function stoppedWhileReading(
    runId: string,
    intent: "owner_cancel" | "worker_shutdown",
    stop: (stopWorker: () => Promise<unknown>) => unknown = () =>
      createRunStore(db).requestTermination(runId, intent),
    database = db,
  ) {
    const client = await pool.connect();
    let stopped: Promise<unknown> = Promise.resolve();
    try {
      const run = await work(
        runId,
        async (stopWorker) => {
          await client.query("begin");
          await client.query(
            "lock table document_revisions in access exclusive mode",
          );
          stopped = (async () => {
            try {
              const until = Date.now() + 10_000;
              for (;;) {
                const { rowCount } = await pool.query(
                  "select 1 from pg_locks where relation = 'document_revisions'::regclass and not granted",
                );
                if (rowCount) break;
                if (Date.now() > until) throw new Error("No read was held");
                await delay(20);
              }
              await stop(stopWorker);
            } finally {
              await client.query("commit");
            }
          })();
          stopped.catch(() => undefined);
        },
        database,
      );
      await stopped;
      return run;
    } finally {
      client.release();
    }
  }

  it.each([
    ["owner_cancel", "cancelled", "cancel_requested"],
    ["worker_shutdown", "interrupted", "provider_disconnected"],
  ] as const)(
    "sends and records nothing when stopped while documents are read: %s",
    async (intent, state, cause) => {
      const note = await document(first, `read-${intent}`, "Read, not sent.");
      const gone = await document(first, `gone-${intent}`, "Excluded.");
      const { runId } = await turn(await conversation(), {
        add: [note.id, gone.id],
      });
      await service.exclude(gone.id, first);
      const run = await stoppedWhileReading(runId, intent);
      expect(requestOf(runId)).toBeUndefined();
      expect(run.state).toBe(state);
      expect(await endOf(runId)).toMatchObject({
        type: "run.interrupted",
        payload: { cause, sideEffects: "none" },
      });
      expect(await outcomeOf(runId)).toEqual({
        sent: [],
        withheld: [{ documentId: gone.id, reason: "excluded" }],
      });
    },
  );

  it("records nothing as sent when the shutdown itself is not recorded yet", async () => {
    const note = await document(first, "read-unrecorded", "Read, not sent.");
    const { runId } = await turn(await conversation(), { add: [note.id] });
    let holding = false;
    let record!: () => void;
    const recorded = new Promise<void>((resolve) => (record = resolve));
    // Holds back the first transaction of the shutdown.
    const held = new Proxy(db, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return (...input: unknown[]) => {
          const call = () => Reflect.apply(value, target, input) as unknown;
          if (key !== "transaction" || !holding) return call();
          holding = false;
          return recorded.then(call);
        };
      },
    });
    const run = await stoppedWhileReading(
      runId,
      "worker_shutdown",
      async (stopWorker) => {
        holding = true;
        void stopWorker();
        // The document stays locked until the shutdown is held back.
        const until = Date.now() + 10_000;
        while (holding && Date.now() < until) await delay(20);
        void (async () => {
          while (!(await outcomeOf(runId)) && Date.now() < until)
            await delay(20);
          record();
        })();
      },
      held,
    );
    expect(holding).toBe(false);
    expect(requestOf(runId)).toBeUndefined();
    expect(run.state).toBe("interrupted");
    expect(await outcomeOf(runId)).toEqual({ sent: [], withheld: [] });
  });

  it("ends as stopped when a constraint is also withheld", async () => {
    const rule = await document(first, "stop-rule", "A withdrawn rule.");
    const note = await document(first, "stop-note", "A note.");
    await context().setRole(workspace.id, first, rule.id, "constraint");
    const { runId } = await turn(await conversation(), { add: [note.id] });
    await service.exclude(rule.id, first);
    const run = await stoppedWhileReading(runId, "owner_cancel");
    await context().setRole(workspace.id, first, rule.id, null);
    expect(requestOf(runId)).toBeUndefined();
    expect(run).toMatchObject({ state: "cancelled", error: null });
    expect(await outcomeOf(runId)).toEqual({
      sent: [],
      withheld: [{ documentId: rule.id, reason: "excluded" }],
    });
  });

  it("sees a stop being recorded as the provider is about to start", async () => {
    const note = await document(first, "last-moment", "Almost sent.");
    const { runId } = await turn(await conversation(), { add: [note.id] });
    const claim = await createRunStore(db).claim(
      runId,
      "test",
      60_000,
      workspace.id,
    );
    if (claim.status !== "claimed") throw new Error(claim.status);
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query(
        "update runs set termination_intent = 'owner_cancel', termination_requested_at = now() where id = $1",
        [runId],
      );
      let decided = false;
      const settled = settleContext(db, {
        runId,
        ownerId: "test",
        outcome: { sent: [note.id], withheld: [] },
      }).finally(() => (decided = true));
      await delay(300);
      expect(decided).toBe(false);
      await client.query("commit");
      expect(await settled).toEqual({
        status: "stopped",
        intent: "owner_cancel",
      });
    } finally {
      client.release();
    }
    expect(await outcomeOf(runId)).toEqual({ sent: [], withheld: [] });
  });

  it("records nothing as sent for a stop only the worker knows of", async () => {
    const note = await document(first, "unstored-stop", "Not sent.");
    const { runId } = await turn(await conversation(), { add: [note.id] });
    const claim = await createRunStore(db).claim(
      runId,
      "test",
      60_000,
      workspace.id,
    );
    if (claim.status !== "claimed") throw new Error(claim.status);
    expect(
      await settleContext(db, {
        runId,
        ownerId: "test",
        outcome: { sent: [note.id], withheld: [] },
        stopping: "worker_shutdown",
      }),
    ).toEqual({ status: "stopped", intent: "worker_shutdown" });
    expect(await outcomeOf(runId)).toEqual({ sent: [], withheld: [] });
  });

  it("names only real changes of role since a run", async () => {
    const kept = await document(first, "kept-role", "Left out this time.");
    const later = await document(first, "later-role", "Marked afterwards.");
    await context().setRole(workspace.id, first, kept.id, "preference");
    const { runId } = await turn(await conversation(), {
      leaveOut: [kept.id],
    });
    const changes = async () =>
      (await context().forRuns(workspace.id, first, [runId])).get(runId)
        ?.changes;
    await context().setRole(workspace.id, first, later.id, "preference");
    expect(await changes()).toEqual([`"${later.title}" is now a preference.`]);
    await context().setRole(workspace.id, first, kept.id, "constraint");
    expect(await changes()).toContain(`"${kept.title}" is now a constraint.`);
    await context().setRole(workspace.id, first, kept.id, null);
    await context().setRole(workspace.id, first, later.id, null);
    await work(runId);
  });

  it("names only changes of role since a turn was run again", async () => {
    const gone = await document(first, "role-gone", "Unmarked before.");
    const set = await document(first, "role-set", "Marked before.");
    const later = await document(first, "role-later", "Marked after.");
    const mark = (id: string, role: "preference" | null) =>
      context().setRole(workspace.id, first, id, role);
    await mark(gone.id, "preference");
    const original = await ran(await conversation());
    await mark(set.id, "preference");
    await mark(gone.id, null);
    const again = await rerun(original);
    expect(again.status).toBe(202);
    const runId = again.runId!;
    await work(runId);
    const changes = async () =>
      (await context().forRuns(workspace.id, first, [runId])).get(runId)
        ?.changes;
    expect(await changes()).toEqual([]);
    await mark(later.id, "preference");
    expect(await changes()).toEqual([`"${later.title}" is now a preference.`]);
    // In force when the turn was made, though not among its documents.
    await mark(set.id, null);
    expect(await changes()).toEqual([
      `"${set.title}" is no longer a preference.`,
      `"${later.title}" is now a preference.`,
    ]);
    await mark(later.id, null);
  });

  it("reports what a new constraint pushes over the limit", async () => {
    const big = await document(first, "large", "x".repeat(40 * 1024));
    const branch = await conversation();
    const runId = await ran(branch, { add: [big.id] });
    const rule = await document(first, "heavy", "y".repeat(40 * 1024));
    await context().setRole(workspace.id, first, rule.id, "constraint");
    expect((await rerun(runId)).error?.problems).toMatchObject([
      { documentId: rule.id, problem: "added" },
      { documentId: big.id, problem: "limit" },
    ]);
    await context().setRole(workspace.id, first, rule.id, null);
  });

  it("tells documents that took in a reply or captured text from the owner's own", async () => {
    const own = await document(first, "own-words", "Mine");
    const reply = await document(first, "took-reply", "Reply");
    const captured = await document(first, "took-capture", "Captured");
    const same = await document(first, "same-text", "Reply");
    const branch = await conversation();
    const [message] = await db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .limit(1);
    expect(branch).toBeTruthy();
    for (const [target, author, outside] of [
      [own, "owner", false],
      [reply, "model", false],
      [captured, "owner", true],
    ] as const) {
      const id = randomUUID();
      await db.insert(schema.knowledgeProposals).values({
        id,
        projectId: first,
        sourceMessageId: message!.id,
        state: "proposed",
        version: 1,
      });
      await db.insert(schema.knowledgeProposalVersions).values({
        proposalId: id,
        version: 1,
        author,
        outside,
        text: "t",
        textSha256: "a".repeat(64),
        kind: "fact",
        reason: "r",
        mode: "append",
        scope: "project",
        path: target.path,
        title: target.title,
        documentId: target.id,
        expectedRevision: target.currentRevision,
      });
      await db.insert(schema.knowledgeProposalEvents).values({
        proposalId: id,
        version: 1,
        type: "approved",
        resultSha256: target.currentRevision,
        documentId: target.id,
      });
    }
    expect(
      await textNotOwn(
        db,
        [own, reply, captured, same].map((one) => one.id),
      ),
    ).toEqual(new Set([reply.id, captured.id, same.id]));
  });

  it("keeps manifests and outcomes unchanged", async () => {
    for (const statement of [
      "update run_context_manifests set manifest = '{}'",
      "delete from run_context_manifests",
      "update run_context_outcomes set outcome = '{}'",
      "delete from run_context_outcomes",
      "truncate run_context_manifests",
    ]) {
      await expect(pool.query(statement)).rejects.toThrow(
        "run context records are append-only",
      );
    }
  });
});
