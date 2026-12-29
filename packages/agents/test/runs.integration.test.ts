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
import { createApprovalStore } from "../src/approvals.js";
import {
  createConversationStore,
  type ConversationStore,
} from "../src/conversations.js";
import {
  createRunStore,
  WORKER_LOST_NOTE,
  type RunStore,
  supervisorEvent,
} from "../src/runs.js";
import {
  fixtureRunSpec,
  noEnqueue,
  testProjectId,
  TEST_WORKSPACE_ID,
} from "./helpers.js";
import { readEvents } from "./read-events.js";
import type { RunSpec } from "../src/conversations.js";

let pool: pg.Pool;
let db: Database;
let conversations: ConversationStore;
let runs: RunStore;
let drop: () => Promise<void>;
let projectId: string;

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-runs",
    max: 12,
  });
  await runMigrations(pool);
  db = createDatabase(pool);
  conversations = createConversationStore(db);
  runs = createRunStore(db);
  projectId = await testProjectId(db);
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

const owner = "worker:test";
const threadOf = (runId: string) => `thr_${runId}`;
const usage = UNKNOWN_USAGE;

function event(
  runId: string,
  type: AgentEvent["type"],
  payload: unknown,
  // One native thread per run: two active runs may not share a thread.
  ids: { providerSessionId?: string; providerTurnId?: string } = {
    providerSessionId: threadOf(runId),
    providerTurnId: "turn_1",
  },
): AgentEvent {
  return {
    contractVersion: 2,
    runId,
    ...ids,
    timestamp: new Date().toISOString(),
    type,
    payload,
  } as AgentEvent;
}

async function conversation() {
  const created = await conversations.createConversation({
    title: "Plan",
    projectId,
  });
  if (created.status !== "created") throw new Error(created.reason);
  return created;
}

async function turn(
  branchId: string,
  content = "Hello",
  spec: Partial<RunSpec> = {},
) {
  const started = await conversations.startTurn(
    { branchId, content, run: fixtureRunSpec(spec) },
    noEnqueue,
  );
  if (started.status !== "started") throw new Error(started.reason);
  return started;
}

async function claimed(branchId?: string) {
  const branch = branchId ?? (await conversation()).branch.id;
  const started = await turn(branch);
  const claim = await runs.claim(
    started.runId,
    owner,
    60_000,
    TEST_WORKSPACE_ID,
  );
  if (claim.status !== "claimed") throw new Error(claim.status);
  return { ...started, branchId: branch, claim };
}

/** Appends provider events. A resumed run's events carry its resumed session, as a provider's would. */
async function append(runId: string, ...events: AgentEvent[]) {
  const session = (await runs.get(runId))?.providerSessionId ?? undefined;
  const outcomes = [];
  for (const next of events) {
    outcomes.push(
      await runs.append(
        runId,
        owner,
        session !== undefined && next.providerSessionId !== undefined
          ? { ...next, providerSessionId: session }
          : next,
      ),
    );
  }
  return outcomes;
}

function sqlState(error: unknown) {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if ("code" in e && typeof e.code === "string") return e.code;
  }
  return undefined;
}

async function expectSqlState(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error, `expected SQLSTATE ${code}`).toBeDefined();
  expect(sqlState(error)).toBe(code);
}

describe("conversations and branches", () => {
  it("stores a turn atomically with its job, and rolls everything back when enqueueing fails", async () => {
    const { branch } = await conversation();
    const failed = conversations.startTurn(
      { branchId: branch.id, content: "lost", run: fixtureRunSpec() },
      () => Promise.reject(new Error("queue unavailable")),
    );
    await expect(failed).rejects.toThrow("queue unavailable");
    expect(await conversations.transcript(branch.id)).toEqual([]);

    let job: { runId: string; threadKey: string } | undefined;
    const started = await conversations.startTurn(
      { branchId: branch.id, content: "kept", run: fixtureRunSpec() },
      (_tx, enqueued) => {
        job = enqueued;
        return Promise.resolve();
      },
    );
    if (started.status !== "started") throw new Error(started.reason);
    expect(job).toEqual({
      runId: started.runId,
      threadKey: `branch:${branch.id}`,
    });
    expect(started.userMessage).toMatchObject({
      role: "user",
      status: "completed",
      position: 1,
      content: "kept",
    });
    expect(started.assistantMessage).toMatchObject({
      role: "assistant",
      status: "pending",
      position: 2,
      content: "",
    });
    expect(await runs.get(started.runId)).toMatchObject({
      state: "queued",
      providerId: "fixture",
      billingMode: "local",
      lastEventSeq: 0,
      userMessageId: started.userMessage.id,
      assistantMessageId: started.assistantMessage.id,
    });
  });

  it("points each branch to its parent message and reconstructs every branch's transcript", async () => {
    const { conversation: conv, branch: root } = await conversation();
    const first = await claimed(root.id);
    await append(
      first.runId,
      event(first.runId, "message.completed", {
        messageId: "m1",
        text: "Answer one",
      }),
      event(first.runId, "run.completed", { usage }),
    );
    const second = await claimed(root.id);
    await append(
      second.runId,
      event(
        second.runId,
        "message.completed",
        { messageId: "m2", text: "Answer two" },
        {
          providerSessionId: "thr_1b",
        },
      ),
      event(
        second.runId,
        "run.completed",
        { usage },
        { providerSessionId: "thr_1b" },
      ),
    );

    // Fork after the first answer.
    const forked = await conversations.branchFrom(
      first.assistantMessage.id,
      projectId,
    );
    if (forked.status !== "created") throw new Error(forked.reason);
    expect(forked.branch).toMatchObject({
      conversationId: conv.id,
      parentMessageId: first.assistantMessage.id,
    });
    const third = await claimed(forked.branch.id);
    await append(
      third.runId,
      event(
        third.runId,
        "message.completed",
        { messageId: "m3", text: "Alternative" },
        {
          providerSessionId: "thr_2",
        },
      ),
      event(
        third.runId,
        "run.completed",
        { usage },
        { providerSessionId: "thr_2" },
      ),
    );
    // A branch of a branch.
    const nested = await conversations.branchFrom(
      third.assistantMessage.id,
      projectId,
    );
    if (nested.status !== "created") throw new Error(nested.reason);
    await turn(nested.branch.id, "Deeper");

    const summary = (
      messages: { role: string; content: string; position: number }[] | null,
    ) => messages?.map((m) => `${m.position}:${m.role}:${m.content}`);
    expect(summary(await conversations.transcript(root.id))).toEqual([
      "1:user:Hello",
      "2:assistant:Answer one",
      "3:user:Hello",
      "4:assistant:Answer two",
    ]);
    expect(summary(await conversations.transcript(forked.branch.id))).toEqual([
      "1:user:Hello",
      "2:assistant:Answer one",
      "3:user:Hello",
      "4:assistant:Alternative",
    ]);
    expect(summary(await conversations.transcript(nested.branch.id))).toEqual([
      "1:user:Hello",
      "2:assistant:Answer one",
      "3:user:Hello",
      "4:assistant:Alternative",
      "5:user:Deeper",
      "6:assistant:",
    ]);
    expect(
      (await conversations.listBranches(conv.id)).map((b) => b.id),
    ).toEqual([root.id, forked.branch.id, nested.branch.id]);
  });

  it("refuses a branch from unfinished text, a missing message, or another conversation's message", async () => {
    const { branch } = await conversation();
    const started = await turn(branch.id);
    expect(
      await conversations.branchFrom(started.assistantMessage.id, projectId),
    ).toEqual({
      status: "rejected",
      reason: "parent_not_final",
    });
    expect(await conversations.branchFrom(randomUUID(), projectId)).toEqual({
      status: "rejected",
      reason: "not_found",
    });
    // The composite foreign key keeps a branch inside its conversation.
    const other = await conversation();
    await expectSqlState(
      pool.query(
        "INSERT INTO conversation_branches (id, conversation_id, parent_message_id) VALUES ($1, $2, $3)",
        [randomUUID(), other.conversation.id, started.userMessage.id],
      ),
      "23503",
    );
  });

  it("never changes a final message or deletes conversation records", async () => {
    const run = await claimed();
    await append(
      run.runId,
      event(run.runId, "message.completed", { messageId: "m", text: "Final" }),
      event(run.runId, "run.completed", { usage }),
    );
    await expectSqlState(
      pool.query("UPDATE messages SET content = 'rewritten' WHERE id = $1", [
        run.assistantMessage.id,
      ]),
      "23001",
    );
    await expectSqlState(
      pool.query("UPDATE messages SET content = 'rewritten' WHERE id = $1", [
        run.userMessage.id,
      ]),
      "23001",
    );
    for (const table of [
      "messages",
      "conversation_branches",
      "conversations",
      "runs",
    ]) {
      await expectSqlState(pool.query(`DELETE FROM ${table}`), "23001");
      await expectSqlState(pool.query(`TRUNCATE ${table} CASCADE`), "23001");
    }
  });
});

describe("runs and ordered events", () => {
  it("claims a run once, even when deliveries race", async () => {
    const { branch } = await conversation();
    const started = await turn(branch.id);
    const claims = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        runs.claim(started.runId, `worker:${index}`, 60_000, TEST_WORKSPACE_ID),
      ),
    );
    expect(claims.filter((claim) => claim.status === "claimed")).toHaveLength(
      1,
    );
    expect(
      claims
        .filter((claim) => claim.status === "not_queued")
        .map((c) => "state" in c && c.state),
    ).toEqual(Array(7).fill("running"));
    const winner = claims.find((claim) => claim.status === "claimed");
    if (winner?.status !== "claimed") throw new Error("no claim");
    expect(winner.request).toMatchObject({
      runId: started.runId,
      prompt: "Hello",
      conversationId: started.userMessage.conversationId,
      billingMode: "local",
    });
    expect(winner.request.providerSessionId).toBeUndefined();
    expect(
      await conversations.getMessage(started.assistantMessage.id),
    ).toMatchObject({
      status: "streaming",
    });
  });

  it("stores events once, in order, with gapless sequence numbers, and replays them", async () => {
    const run = await claimed();
    const stream = [
      event(run.runId, "session.started", {
        providerId: "fixture",
        resumed: false,
        modelId: null,
      }),
      event(run.runId, "message.delta", { messageId: "m", text: "Hel" }),
      event(run.runId, "message.delta", { messageId: "m", text: "lo" }),
      event(run.runId, "message.completed", { messageId: "m", text: "Hello" }),
      event(run.runId, "run.completed", { usage }),
    ];
    const outcomes = await append(run.runId, ...stream);
    expect(outcomes.map((o) => o.status === "appended" && o.seq)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(outcomes.at(-1)).toMatchObject({ state: "succeeded" });

    // A late duplicate of any event is refused and stores nothing.
    expect(await runs.append(run.runId, owner, stream[1])).toMatchObject({
      status: "rejected",
      reason: "not_active",
      state: "succeeded",
    });
    const replay = await readEvents(runs, run.runId);
    if (replay.status !== "ok") throw new Error(replay.status);
    expect(replay.events.map((e) => [e.seq, e.event.type])).toEqual([
      [1, "session.started"],
      [2, "message.delta"],
      [3, "message.delta"],
      [4, "message.completed"],
      [5, "run.completed"],
    ]);
    expect(replay.events.map((e) => e.event)).toEqual(stream);
    expect(
      (await readEvents(runs, run.runId, 3)).status === "ok" &&
        (await readEvents(runs, run.runId, 3)),
    ).toMatchObject({
      events: [{ seq: 4 }, { seq: 5 }],
      lastSeq: 5,
    });
    expect(await runs.get(run.runId)).toMatchObject({
      state: "succeeded",
      providerSessionId: threadOf(run.runId),
      providerTurnId: "turn_1",
      ownerId: null,
      leaseExpiresAt: null,
      sideEffects: null,
      usage,
    });
    expect(
      await conversations.getMessage(run.assistantMessage.id),
    ).toMatchObject({
      status: "completed",
      content: "Hello",
    });
  });

  it("orders concurrent appends from one owner without gaps", async () => {
    const run = await claimed();
    const deltas = Array.from({ length: 20 }, (_, index) =>
      event(run.runId, "message.delta", { messageId: "m", text: `${index},` }),
    );
    const outcomes = await Promise.all(
      deltas.map((delta) => runs.append(run.runId, owner, delta)),
    );
    expect(outcomes.every((o) => o.status === "appended")).toBe(true);
    const seqs = outcomes
      .map((o) => (o.status === "appended" ? o.seq : 0))
      .sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    const replay = await readEvents(runs, run.runId);
    expect(replay.status === "ok" && replay.lastSeq).toBe(20);
  });

  it("rejects invalid events, stream violations and other owners without writing", async () => {
    const run = await claimed();
    const valid = event(run.runId, "message.delta", {
      messageId: "m",
      text: "ok",
    });
    expect(
      await runs.append(run.runId, owner, { ...valid, payload: { text: "" } }),
    ).toMatchObject({
      status: "rejected",
      reason: "invalid_event",
    });
    expect(
      await runs.append(run.runId, owner, { ...valid, contractVersion: 3 }),
    ).toMatchObject({
      status: "rejected",
      reason: "invalid_event",
    });
    expect(
      await runs.append(run.runId, owner, { ...valid, runId: randomUUID() }),
    ).toMatchObject({
      status: "rejected",
      reason: "invalid_event",
    });
    expect(
      await runs.append(
        run.runId,
        owner,
        event(run.runId, "tool.started", { toolCallId: "t" }),
      ),
    ).toMatchObject({
      status: "rejected",
      reason: "stream_violation",
      problems: ["event 0 (tool.started): tool call was not requested"],
    });
    expect(await runs.append(run.runId, "worker:other", valid)).toMatchObject({
      status: "rejected",
      reason: "not_owner",
    });
    expect(
      await runs.append(run.runId, owner, {
        ...valid,
        providerSessionId: "thr_other",
      }),
    ).toMatchObject({ status: "appended", seq: 1 });
    expect(await runs.append(run.runId, owner, valid)).toMatchObject({
      status: "rejected",
      reason: "stream_violation",
      problems: ["event 1 (message.delta): provider session ID changed"],
    });
    expect(await runs.get(run.runId)).toMatchObject({
      lastEventSeq: 1,
      state: "running",
    });
    // The checker recovers from storage after a rejection.
    expect(
      await runs.append(run.runId, owner, {
        ...valid,
        providerSessionId: "thr_other",
      }),
    ).toMatchObject({ status: "appended", seq: 2 });
  });

  it("moves through awaiting approval and refuses success while an approval is open", async () => {
    const run = await claimed();
    const approvalId = randomUUID();
    const requested = event(run.runId, "approval.requested", {
      approvalId,
      providerRequestId: "n:1",
      kind: "command",
      summary: "Run ls",
      actionHash: "a".repeat(64),
      expiresAt: null,
    });
    expect(await runs.append(run.runId, owner, requested)).toMatchObject({
      state: "awaiting_approval",
    });
    expect(
      await runs.append(
        run.runId,
        owner,
        event(run.runId, "run.completed", { usage }),
      ),
    ).toMatchObject({ status: "rejected", reason: "invalid_transition" });
    expect(
      await runs.append(
        run.runId,
        owner,
        event(run.runId, "approval.resolved", {
          approvalId,
          outcome: "denied",
          resolvedBy: "owner",
        }),
      ),
    ).toMatchObject({ state: "running", seq: 2 });
    expect(
      await runs.append(
        run.runId,
        owner,
        event(run.runId, "run.completed", { usage }),
      ),
    ).toMatchObject({ state: "succeeded", seq: 3 });
  });

  it("maps terminal events to run states and finalizes the assistant message", async () => {
    const failedRun = await claimed();
    const error = {
      code: "usage_limit",
      message: "Plan usage is exhausted.",
      retryable: false,
      providerCode: null,
      retryAfter: null,
    };
    await append(
      failedRun.runId,
      event(failedRun.runId, "message.delta", {
        messageId: "m",
        text: "Partial",
      }),
      event(failedRun.runId, "run.failed", {
        error,
        sideEffects: "possible",
        usage,
      }),
    );
    expect(await runs.get(failedRun.runId)).toMatchObject({
      state: "failed",
      error,
      sideEffects: "possible",
      interruptCause: null,
    });
    expect(
      await conversations.getMessage(failedRun.assistantMessage.id),
    ).toMatchObject({
      status: "failed",
      content: "Partial",
    });

    // cancel_requested without an owner cancellation is an interruption.
    const unasked = await claimed();
    await append(
      unasked.runId,
      event(unasked.runId, "run.interrupted", {
        cause: "cancel_requested",
        sideEffects: "none",
        usage,
      }),
    );
    expect(await runs.get(unasked.runId)).toMatchObject({
      state: "interrupted",
      interruptCause: "cancel_requested",
      sideEffects: "none",
    });

    const disconnected = await claimed();
    await append(
      disconnected.runId,
      event(disconnected.runId, "run.interrupted", {
        cause: "provider_disconnected",
        sideEffects: "unknown",
        usage,
      }),
    );
    expect(await runs.get(disconnected.runId)).toMatchObject({
      state: "interrupted",
      interruptCause: "provider_disconnected",
      sideEffects: "unknown",
    });
  });

  it("records the owner's cancellation before the provider stops, and cancels a queued run at once", async () => {
    const { branch } = await conversation();
    const queued = await turn(branch.id);
    expect(await runs.requestTermination(queued.runId, "owner_cancel")).toEqual(
      {
        status: "cancelled",
      },
    );
    expect(await runs.get(queued.runId)).toMatchObject({
      state: "cancelled",
      terminationIntent: "owner_cancel",
      interruptCause: "cancel_requested",
      sideEffects: "none",
      startedAt: null,
      lastEventSeq: 1,
    });
    expect(
      await conversations.getMessage(queued.assistantMessage.id),
    ).toMatchObject({
      status: "cancelled",
    });
    expect(
      await runs.claim(queued.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toEqual({
      status: "not_queued",
      state: "cancelled",
    });

    const queuedAgain = await turn(branch.id);
    expect(
      await runs.requestTermination(queuedAgain.runId, "worker_shutdown"),
    ).toMatchObject({
      status: "rejected",
      reason: "invalid_input",
    });
    expect(await runs.get(queuedAgain.runId)).toMatchObject({
      state: "queued",
      terminationIntent: null,
    });

    const running = await claimed();
    expect(
      await runs.requestTermination(running.runId, "owner_cancel"),
    ).toEqual({
      status: "requested",
      intent: "owner_cancel",
    });
    expect(
      await runs.requestTermination(running.runId, "worker_shutdown"),
    ).toEqual({
      status: "already_requested",
      intent: "owner_cancel",
    });
    expect(await runs.renewLease(running.runId, owner, 60_000)).toEqual({
      status: "renewed",
      state: "running",
      terminationIntent: "owner_cancel",
    });
    await append(
      running.runId,
      event(running.runId, "run.interrupted", {
        cause: "cancel_requested",
        sideEffects: "none",
        usage,
      }),
    );
    const cancelled = await runs.get(running.runId);
    expect(cancelled).toMatchObject({
      state: "cancelled",
      terminationIntent: "owner_cancel",
    });
    expect(Date.parse(cancelled!.terminationRequestedAt!)).toBeLessThanOrEqual(
      Date.parse(cancelled!.endedAt!),
    );
    expect(
      await runs.requestTermination(running.runId, "owner_cancel"),
    ).toEqual({
      status: "already_terminal",
      state: "cancelled",
    });
    expect(await runs.renewLease(running.runId, owner, 60_000)).toEqual({
      status: "lost",
    });
  });

  it("reconciles a run whose owner's lease lapsed as interrupted with unknown side effects", async () => {
    const { branch } = await conversation();
    const started = await turn(branch.id);
    await runs.claim(started.runId, owner, 200, TEST_WORKSPACE_ID);
    await append(
      started.runId,
      event(started.runId, "message.delta", {
        messageId: "m",
        text: "Half an answer",
      }),
      event(started.runId, "tool.requested", {
        toolCallId: "t",
        toolName: "shell",
        kind: "command",
        summary: "ls",
      }),
      event(started.runId, "tool.started", { toolCallId: "t" }),
    );
    // The next turn on the branch is held until the abandoned one is settled.
    const next = await turn(branch.id);
    expect(
      await runs.claim(next.runId, "worker:next", 60_000, TEST_WORKSPACE_ID),
    ).toEqual({
      status: "busy",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(await runs.reconcileAbandoned()).toEqual([started.runId]);
    expect(await runs.reconcileAbandoned()).toEqual([]);
    const run = await runs.get(started.runId);
    expect(run).toMatchObject({
      state: "interrupted",
      interruptCause: "worker_lost",
      sideEffects: "unknown",
      reconciliation: WORKER_LOST_NOTE,
      lastEventSeq: 4,
      ownerId: null,
    });
    expect(run?.reconciledAt).not.toBeNull();
    const replay = await readEvents(runs, started.runId);
    if (replay.status !== "ok") throw new Error(replay.status);
    expect(replay.events.at(-1)?.event).toMatchObject({
      type: "run.interrupted",
      providerSessionId: threadOf(started.runId),
      providerTurnId: "turn_1",
      payload: { cause: "process_exited", sideEffects: "unknown" },
    });
    expect(
      await conversations.getMessage(started.assistantMessage.id),
    ).toMatchObject({
      status: "interrupted",
      content: "Half an answer",
    });
    // The old owner can no longer write.
    expect(
      await runs.append(
        started.runId,
        owner,
        event(started.runId, "tool.completed", {
          toolCallId: "t",
          summary: null,
          artifactId: null,
        }),
      ),
    ).toMatchObject({ status: "rejected", reason: "not_active" });
    // The provider never confirmed the lost turn ended, so the next turn starts a new native session.
    const resumed = await runs.claim(
      next.runId,
      "worker:next",
      60_000,
      TEST_WORKSPACE_ID,
    );
    expect(resumed).toMatchObject({
      status: "claimed",
      nativeSession: { status: "new_after_unconfirmed_stop" },
    });
    expect(
      resumed.status === "claimed" ? resumed.request.providerSessionId : null,
    ).toBeUndefined();
  });
});

describe("database guarantees", () => {
  it("rejects transitions outside the run state machine and keeps terminal runs immutable except reconciliation", async () => {
    const { branch } = await conversation();
    const queued = await turn(branch.id);
    await expectSqlState(
      pool.query(
        "UPDATE runs SET state = 'succeeded', ended_at = now() WHERE id = $1",
        [queued.runId],
      ),
      "23514",
    );
    const done = await claimed();
    await append(done.runId, event(done.runId, "run.completed", { usage }));
    for (const change of [
      "state = 'failed', error = '{}', side_effects = 'none'",
      "usage = '{}'",
      "provider_turn_id = 'turn_2'",
      "model_id = 'other'",
    ]) {
      await expectSqlState(
        pool.query(`UPDATE runs SET ${change} WHERE id = $1`, [done.runId]),
        "23001",
      );
    }
    await pool.query(
      "UPDATE runs SET reconciled_at = now(), reconciliation = 'checked' WHERE id = $1",
      [done.runId],
    );
    expect(await runs.get(done.runId)).toMatchObject({
      state: "succeeded",
      reconciliation: "checked",
    });
  });

  it("keeps native IDs and termination intent set once, and executed configuration fixed", async () => {
    const run = await claimed();
    await append(
      run.runId,
      event(run.runId, "message.delta", { messageId: "m", text: "x" }),
    );
    for (const change of [
      "provider_session_id = 'thr_other'",
      "billing_mode = 'api'",
      "skill_version_ids = ARRAY['s2']",
    ]) {
      await expectSqlState(
        pool.query(`UPDATE runs SET ${change} WHERE id = $1`, [run.runId]),
        "23001",
      );
    }
    await runs.requestTermination(run.runId, "owner_cancel");
    await expectSqlState(
      pool.query(
        "UPDATE runs SET termination_intent = NULL, termination_requested_at = NULL WHERE id = $1",
        [run.runId],
      ),
      "23001",
    );
  });

  it("keeps the event log append-only, in sequence and without gaps", async () => {
    const run = await claimed();
    await append(
      run.runId,
      event(run.runId, "message.delta", { messageId: "m", text: "x" }),
    );
    await expectSqlState(
      pool.query("UPDATE run_events SET type = 'warning' WHERE run_id = $1", [
        run.runId,
      ]),
      "23001",
    );
    await expectSqlState(pool.query("DELETE FROM run_events"), "23001");
    await expectSqlState(pool.query("TRUNCATE run_events"), "23001");
    const payload = JSON.stringify(
      event(run.runId, "message.delta", { messageId: "m", text: "y" }),
    );
    // An event must carry the number the run just claimed.
    await expectSqlState(
      pool.query(
        "INSERT INTO run_events (run_id, seq, type, event) VALUES ($1, 3, 'message.delta', $2)",
        [run.runId, payload],
      ),
      "23514",
    );
    // Claiming a number without storing its event fails at commit.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE runs SET last_event_seq = 2 WHERE id = $1", [
        run.runId,
      ]);
      await client.query("UPDATE runs SET last_event_seq = 3 WHERE id = $1", [
        run.runId,
      ]);
      await client.query(
        "INSERT INTO run_events (run_id, seq, type, event) VALUES ($1, 3, 'message.delta', $2)",
        [run.runId, payload],
      );
      await expectSqlState(client.query("COMMIT"), "23503");
    } finally {
      client.release();
    }
    await expectSqlState(
      pool.query("UPDATE runs SET last_event_seq = 5 WHERE id = $1", [
        run.runId,
      ]),
      "23514",
    );
    expect(await readEvents(runs, run.runId)).toMatchObject({
      status: "ok",
      lastSeq: 1,
    });

    const ended = await claimed();
    await append(ended.runId, event(ended.runId, "run.completed", { usage }));
    await expectSqlState(
      pool.query(
        "INSERT INTO run_events (run_id, seq, type, event) VALUES ($1, 2, 'warning', $2)",
        [ended.runId, JSON.stringify({ type: "warning" })],
      ),
      "23001",
    );
  });

  it("allows one active run per native thread", async () => {
    const first = await claimed();
    const second = await claimed();
    const shared = { providerSessionId: "thr_shared" };
    expect(
      await runs.append(
        first.runId,
        owner,
        event(first.runId, "warning", { code: "w", message: "one" }, shared),
      ),
    ).toMatchObject({ status: "appended" });
    expect(
      await runs.append(
        second.runId,
        owner,
        event(second.runId, "warning", { code: "w", message: "two" }, shared),
      ),
    ).toEqual({ status: "rejected", reason: "thread_busy" });
    expect(await runs.get(second.runId)).toMatchObject({
      lastEventSeq: 0,
      providerSessionId: null,
    });
  });

  it("allows one active run per branch", async () => {
    const run = await claimed();
    const other = await turn(run.branchId);
    await expectSqlState(
      pool.query(
        "UPDATE runs SET state = 'running', owner_id = 'x', lease_expires_at = now() + interval '1 minute', started_at = now() WHERE id = $1",
        [other.runId],
      ),
      "23505",
    );
  });

  it("refuses an approval for a run that does not exist or is not running", async () => {
    const approvals = createApprovalStore(db, { onRejection: () => {} });
    const input = {
      providerRequestId: "n:1",
      kind: "command" as const,
      summary: "Run ls",
      actionHash: "b".repeat(64),
      policyVersionId: "policy-v1",
      riskTier: "R2" as const,
      expiresInMs: 60_000,
    };
    expect(
      await approvals.request({ ...input, runId: randomUUID() }),
    ).toMatchObject({
      status: "rejected",
      reason: "not_found",
    });
    // The foreign key refuses it even without the store.
    await expectSqlState(
      pool.query(
        `INSERT INTO approval_requests (id, run_id, subject_kind, provider_request_id, kind, summary,
           action_hash, policy_version_id, risk_tier, expires_at)
         VALUES ($1, $2, 'provider_request', 'n:1', 'command', 'Run ls', $3, 'policy-v1', 'R2',
           now() + interval '1 minute')`,
        [randomUUID(), randomUUID(), "b".repeat(64)],
      ),
      "23503",
    );
    const { branch } = await conversation();
    const queued = await turn(branch.id);
    expect(
      await approvals.request({ ...input, runId: queued.runId }),
    ).toMatchObject({
      status: "rejected",
      reason: "run_not_active",
    });
    const run = await claimed();
    expect(
      (await approvals.request({ ...input, runId: run.runId })).status,
    ).toBe("requested");
    const { rows } = await pool.query<{ confdeltype: string }>(
      "SELECT confdeltype FROM pg_constraint WHERE conname = 'approval_requests_run_id_fk'",
    );
    // 'r' is ON DELETE RESTRICT.
    expect(rows).toEqual([{ confdeltype: "r" }]);
  });
});

describe("recovery and binding edge cases", () => {
  const request = {
    providerRequestId: "n:9",
    kind: "command" as const,
    summary: "Run ls",
    actionHash: "e".repeat(64),
    preview: { kind: "command" as const, command: "ls", cwd: "/sandbox" },
    policyVersionId: "policy-v1",
    riskTier: "R2" as const,
    expiresInMs: 60_000,
  };

  it("revokes open approvals in the transaction that ends the run, on every terminal path", async () => {
    const approvals = createApprovalStore(db, { onRejection: () => {} });
    const ends: [string, (runId: string) => Promise<unknown>][] = [
      [
        "completed",
        (runId) =>
          runs.append(runId, owner, event(runId, "run.completed", { usage })),
      ],
      [
        "failed",
        (runId) =>
          runs.append(
            runId,
            owner,
            event(runId, "run.failed", {
              error: {
                code: "internal",
                message: "Broke",
                retryable: false,
                providerCode: null,
                retryAfter: null,
              },
              sideEffects: "possible",
              usage,
            }),
          ),
      ],
      [
        "reconciled",
        async (runId) => {
          await pool.query(
            "UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
            [runId],
          );
          await runs.reconcileAbandoned();
        },
      ],
    ];
    for (const [name, end] of ends) {
      const run = await claimed();
      const approved = await approvals.request({
        ...request,
        runId: run.runId,
      });
      const open = await approvals.request({
        ...request,
        runId: run.runId,
        providerRequestId: "n:10",
      });
      if (approved.status !== "requested" || open.status !== "requested") {
        throw new Error("request failed");
      }
      const decided = await approvals.decide(
        {
          contractVersion: 2,
          runId: run.runId,
          approvalId: approved.approval.id,
          providerRequestId: "n:9",
          actionHash: "e".repeat(64),
          decision: "approve_once",
          decidedAt: new Date().toISOString(),
        },
        { kind: "owner", id: "1" },
      );
      expect(decided.status, name).toBe("recorded");
      await end(run.runId);
      expect((await runs.get(run.runId))?.endedAt, name).not.toBeNull();
      for (const approval of [approved.approval, open.approval]) {
        expect((await approvals.get(approval.id))?.state, name).toBe("revoked");
        expect((await approvals.trace(approval.id)).at(-1), name).toMatchObject(
          {
            toState: "revoked",
            actor: { kind: "system" },
            reason: "The run ended.",
          },
        );
      }
      expect(
        await approvals.consume({
          approvalId: approved.approval.id,
          runId: run.runId,
          providerRequestId: "n:9",
          actionHash: "e".repeat(64),
        }),
        name,
      ).toMatchObject({ status: "rejected", reason: "revoked" });
    }
  });

  it("refuses to consume an approval once its run is no longer running", async () => {
    const approvals = createApprovalStore(db, { onRejection: () => {} });
    const run = await claimed();
    const approved = await approvals.request({ ...request, runId: run.runId });
    if (approved.status !== "requested") throw new Error(approved.reason);
    await approvals.decide(
      {
        contractVersion: 2,
        runId: run.runId,
        approvalId: approved.approval.id,
        providerRequestId: "n:9",
        actionHash: "e".repeat(64),
        decision: "approve_once",
        decidedAt: new Date().toISOString(),
      },
      { kind: "owner", id: "1" },
    );
    // Simulate a run that ended without the store's revocation.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE runs DISABLE TRIGGER runs_guard_update_or_delete",
      );
      await client.query(
        "UPDATE runs SET state = 'interrupted', owner_id = NULL, lease_expires_at = NULL, ended_at = now(), side_effects = 'unknown', interrupt_cause = 'worker_lost' WHERE id = $1",
        [run.runId],
      );
      await client.query(
        "ALTER TABLE runs ENABLE TRIGGER runs_guard_update_or_delete",
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect((await approvals.get(approved.approval.id))?.state).toBe("approved");
    expect(
      await approvals.consume({
        approvalId: approved.approval.id,
        runId: run.runId,
        providerRequestId: "n:9",
        actionHash: "e".repeat(64),
      }),
    ).toMatchObject({
      status: "rejected",
      reason: "run_not_active",
      state: "approved",
    });
  });

  it("starts turns in the order they were sent, whichever job is delivered first", async () => {
    const { branch } = await conversation();
    const first = await turn(branch.id, "first");
    const second = await turn(branch.id, "second");
    // The second turn's job starts the first turn.
    expect(
      await runs.claim(second.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toMatchObject({
      status: "claimed",
      run: { id: first.runId },
    });
    // While it runs, no job starts another turn on the branch.
    expect(
      await runs.claim(first.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toEqual({
      status: "busy",
    });
    await append(first.runId, event(first.runId, "run.completed", { usage }));
    // The first turn's job then starts the second.
    expect(
      await runs.claim(first.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toMatchObject({
      status: "claimed",
      run: { id: second.runId },
    });
    await append(second.runId, event(second.runId, "run.completed", { usage }));
    // With no queued turn left, a delivery starts nothing.
    expect(
      await runs.claim(second.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toEqual({
      status: "not_queued",
      state: "succeeded",
    });
    // A cancelled turn is skipped.
    const third = await turn(branch.id, "third");
    const fourth = await turn(branch.id, "fourth");
    await runs.requestTermination(third.runId, "owner_cancel");
    expect(
      await runs.claim(third.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toMatchObject({
      status: "claimed",
      run: { id: fourth.runId },
    });
    expect(
      await runs.claim(fourth.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toEqual({
      status: "not_queued",
      state: "running",
    });
  });

  it("starts a new native session after a turn the provider never confirmed ended", async () => {
    const { branch } = await conversation();
    const first = await claimed(branch.id);
    // The supervisor settles the run after its stop deadline; the provider sent nothing.
    expect(
      await runs.append(
        first.runId,
        owner,
        supervisorEvent(
          { runId: first.runId, providerSessionId: threadOf(first.runId) },
          {
            type: "run.interrupted",
            cause: "cancel_requested",
            sideEffects: "unknown",
          },
        ),
        "supervisor",
      ),
    ).toMatchObject({ status: "appended" });
    expect((await runs.get(first.runId))?.nativeTurnEnded).toBe(false);
    const second = await turn(branch.id, "next");
    const claim = await runs.claim(
      second.runId,
      owner,
      60_000,
      TEST_WORKSPACE_ID,
    );
    expect(claim).toMatchObject({
      status: "claimed",
      nativeSession: { status: "new_after_unconfirmed_stop" },
    });
    expect(
      claim.status === "claimed" ? claim.request.providerSessionId : null,
    ).toBeUndefined();
    // A turn the provider ended itself can be resumed.
    await append(second.runId, event(second.runId, "run.completed", { usage }));
    expect((await runs.get(second.runId))?.nativeTurnEnded).toBe(true);
    const third = await turn(branch.id, "again");
    expect(
      await runs.claim(third.runId, owner, 60_000, TEST_WORKSPACE_ID),
    ).toMatchObject({
      status: "claimed",
      nativeSession: {
        status: "resumed",
        providerSessionId: threadOf(second.runId),
      },
    });
  });

  it("reuses a native thread only when nothing that scopes it changed", async () => {
    const { branch } = await conversation();
    async function finished(spec: Partial<RunSpec>) {
      const started = await turn(branch.id, "next", spec);
      const claim = await runs.claim(
        started.runId,
        owner,
        60_000,
        TEST_WORKSPACE_ID,
      );
      if (claim.status !== "claimed") throw new Error(claim.status);
      await append(
        started.runId,
        event(started.runId, "run.completed", { usage }),
      );
      return { runId: started.runId, claim };
    }
    const base = fixtureRunSpec();
    const first = await finished({});
    expect(first.claim.nativeSession).toEqual({ status: "new" });
    const same = await finished({});
    expect(same.claim.nativeSession).toEqual({
      status: "resumed",
      providerSessionId: threadOf(first.runId),
    });
    expect(same.claim.request.providerSessionId).toBe(threadOf(first.runId));

    const changes: [Partial<RunSpec>, string[]][] = [
      [
        { execution: { ...base.execution, sandboxDir: "/tmp/other-sandbox" } },
        ["sandboxDir"],
      ],
      [{ billingMode: "api" }, ["billingMode"]],
      [{ modelId: "other-model" }, ["modelId"]],
      [{ policyVersionId: "policy-v2" }, ["policyVersionId"]],
      [{ agentVersionId: "agent-v2" }, ["agentVersionId"]],
      [
        {
          execution: {
            ...base.execution,
            tools: [
              {
                name: "notes.read",
                description: "Read notes",
                inputSchema: { type: "object" },
                requiresApproval: false,
              },
            ],
          },
        },
        ["tools"],
      ],
    ];
    for (const [change, changed] of changes) {
      // Each changed run follows a run with the base configuration.
      await finished({});
      const next = await finished(change);
      expect(next.claim.nativeSession).toEqual({
        status: "new_after_change",
        changed,
      });
      expect(next.claim.request.providerSessionId).toBeUndefined();
    }
    // A different limit or skill set keeps the thread.
    const before = await finished({});
    const kept = await finished({
      skillVersionIds: ["skill-v1"],
      execution: {
        ...base.execution,
        limits: { ...base.execution.limits, maxToolCalls: 3 },
      },
    });
    expect(before.claim.nativeSession.status).toBe("new_after_change");
    expect(kept.claim.nativeSession).toEqual({
      status: "resumed",
      providerSessionId: threadOf(before.runId),
    });
  });
});

describe("native session safety", () => {
  async function completedTurn(branchId: string) {
    const started = await turn(branchId, "turn");
    const claim = await runs.claim(
      started.runId,
      owner,
      60_000,
      TEST_WORKSPACE_ID,
    );
    if (claim.status !== "claimed") throw new Error(claim.status);
    const session = claim.request.providerSessionId ?? threadOf(started.runId);
    await append(started.runId, {
      ...event(started.runId, "run.completed", { usage }),
      providerSessionId: session,
    });
    return { runId: started.runId, session, claim };
  }

  it("records a resumed session at claim, so a turn stopped before any event still holds it", async () => {
    const { branch } = await conversation();
    const a = await completedTurn(branch.id);
    const b = await turn(branch.id, "b");
    const claim = await runs.claim(b.runId, owner, 60_000, TEST_WORKSPACE_ID);
    expect(claim).toMatchObject({
      status: "claimed",
      nativeSession: { status: "resumed", providerSessionId: a.session },
      run: { providerSessionId: a.session },
    });
    expect((await runs.get(b.runId))?.providerSessionId).toBe(a.session);
    // The provider may not switch to another session.
    expect(
      await runs.append(b.runId, owner, {
        ...event(b.runId, "message.delta", { messageId: "m", text: "x" }),
        providerSessionId: "thr_other",
      }),
    ).toMatchObject({ status: "rejected", reason: "stream_violation" });
    // B stops before any event; the supervisor settles it.
    await runs.append(
      b.runId,
      owner,
      supervisorEvent(
        { runId: b.runId, providerSessionId: a.session },
        {
          type: "run.interrupted",
          cause: "provider_disconnected",
          sideEffects: "unknown",
        },
      ),
      "supervisor",
    );
    expect(await runs.get(b.runId)).toMatchObject({
      state: "interrupted",
      lastEventSeq: 1,
      nativeTurnEnded: false,
    });
    const c = await turn(branch.id, "c");
    const next = await runs.claim(c.runId, owner, 60_000, TEST_WORKSPACE_ID);
    expect(next).toMatchObject({
      status: "claimed",
      nativeSession: { status: "new_after_unconfirmed_stop" },
    });
    expect(
      next.status === "claimed" ? next.request.providerSessionId : null,
    ).toBeUndefined();
  });

  it("passes over a turn cancelled while it was queued", async () => {
    const { branch } = await conversation();
    const a = await completedTurn(branch.id);
    const b = await turn(branch.id, "b");
    expect(await runs.requestTermination(b.runId, "owner_cancel")).toEqual({
      status: "cancelled",
    });
    const c = await completedTurn(branch.id);
    expect(c.claim.nativeSession).toEqual({
      status: "resumed",
      providerSessionId: a.session,
    });
  });

  it("refuses any event from another session, even after events that name none", async () => {
    const { branch } = await conversation();
    const a = await completedTurn(branch.id);
    const b = await turn(branch.id, "b");
    const claim = await runs.claim(b.runId, owner, 60_000, TEST_WORKSPACE_ID);
    expect(claim).toMatchObject({ nativeSession: { status: "resumed" } });
    // The first event names no session.
    expect(
      await runs.append(
        b.runId,
        owner,
        event(b.runId, "message.delta", { messageId: "m", text: "x" }, {}),
      ),
    ).toMatchObject({ status: "appended", seq: 1 });
    expect(
      await runs.append(b.runId, owner, {
        ...event(b.runId, "run.completed", { usage }),
        providerSessionId: "thr_other",
      }),
    ).toMatchObject({
      status: "rejected",
      reason: "stream_violation",
      problems: [
        "event 2 (run.completed): provider session ID differs from the run's session",
      ],
    });
    expect(await runs.get(b.runId)).toMatchObject({
      state: "running",
      lastEventSeq: 1,
      nativeTurnEnded: false,
      providerSessionId: a.session,
    });
    // The same session completes the turn.
    expect(
      await runs.append(b.runId, owner, {
        ...event(b.runId, "run.completed", { usage }),
        providerSessionId: a.session,
      }),
    ).toMatchObject({ status: "appended", seq: 2, state: "succeeded" });
  });

  it("treats only a completed, failed or provider-confirmed cancelled turn as ended", async () => {
    const cases: [string, AgentEvent["type"], unknown, boolean][] = [
      ["completed", "run.completed", { usage }, true],
      [
        "failed",
        "run.failed",
        {
          error: {
            code: "internal",
            message: "Broke",
            retryable: false,
            providerCode: null,
            retryAfter: null,
          },
          sideEffects: "possible",
          usage,
        },
        true,
      ],
      [
        "cancel confirmed",
        "run.interrupted",
        { cause: "cancel_requested", sideEffects: "unknown", usage },
        true,
      ],
      [
        "disconnected",
        "run.interrupted",
        { cause: "provider_disconnected", sideEffects: "unknown", usage },
        false,
      ],
      [
        "process exited",
        "run.interrupted",
        { cause: "process_exited", sideEffects: "unknown", usage },
        false,
      ],
      [
        "timeout",
        "run.interrupted",
        { cause: "timeout", sideEffects: "unknown", usage },
        false,
      ],
    ];
    for (const [name, type, payload, ended] of cases) {
      const { branch } = await conversation();
      const first = await claimed(branch.id);
      expect(
        await runs.append(
          first.runId,
          owner,
          event(first.runId, type, payload),
        ),
        name,
      ).toMatchObject({
        status: "appended",
      });
      expect((await runs.get(first.runId))?.nativeTurnEnded, name).toBe(ended);
      const next = await turn(branch.id, "next");
      const claim = await runs.claim(
        next.runId,
        owner,
        60_000,
        TEST_WORKSPACE_ID,
      );
      expect(
        claim.status === "claimed" ? claim.nativeSession.status : claim.status,
        name,
      ).toBe(ended ? "resumed" : "new_after_unconfirmed_stop");
    }
  });
});

describe("run event reader", () => {
  const delta = (runId: string, text: string) =>
    event(runId, "message.delta", { messageId: "m", text });

  it("pages through stored events after a cursor, then follows new ones to the end", async () => {
    const run = await claimed();
    await append(
      run.runId,
      ...["a", "b", "c", "d", "e", "f", "g"].map((text) =>
        delta(run.runId, text),
      ),
    );
    const reader = runs.eventReader(run.runId, 2);
    const seqs = (page: Awaited<ReturnType<typeof reader.next>>) =>
      page.status === "ok"
        ? page.events.map((stored) => stored.seq)
        : page.status;
    const first = await reader.next(3);
    expect(seqs(first)).toEqual([3]);
    expect(first).toMatchObject({
      caughtUp: false,
      lastSeq: 7,
      state: "running",
    });
    expect(seqs(await reader.next(3))).toEqual([4, 5, 6]);
    const third = await reader.next(3);
    expect(seqs(third)).toEqual([7]);
    expect(third).toMatchObject({ caughtUp: true });
    expect(await reader.next()).toMatchObject({
      status: "ok",
      events: [],
      caughtUp: true,
    });

    await append(run.runId, event(run.runId, "run.completed", { usage }));
    const last = await reader.next();
    expect(seqs(last)).toEqual([8]);
    expect(last).toMatchObject({
      caughtUp: true,
      state: "succeeded",
      lastSeq: 8,
    });
  });

  it("checks events before the cursor and keeps reporting a broken stream", async () => {
    const run = await claimed();
    await append(
      run.runId,
      ...["a", "b", "c"].map((text) => delta(run.runId, text)),
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "ALTER TABLE run_events DISABLE TRIGGER run_events_no_update_or_delete",
      );
      await client.query(
        `UPDATE run_events SET type = 'tool.started', event = jsonb_set(event, '{type}', '"tool.started"') WHERE run_id = $1 AND seq = 2`,
        [run.runId],
      );
      await client.query(
        "ALTER TABLE run_events ENABLE TRIGGER run_events_no_update_or_delete",
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
    const reader = runs.eventReader(run.runId, 3);
    const page = await reader.next();
    expect(page).toMatchObject({ status: "invalid" });
    expect(JSON.stringify(page)).not.toContain('"b"');
    expect(await reader.next()).toMatchObject({ status: "invalid" });
  });

  it("treats malformed run IDs and cursors as not found", async () => {
    expect(await runs.eventReader("not-a-uuid").next()).toEqual({
      status: "not_found",
    });
    expect(await runs.eventReader(randomUUID(), -1).next()).toEqual({
      status: "not_found",
    });
    expect(await runs.eventReader(randomUUID()).next()).toEqual({
      status: "not_found",
    });
  });
});
