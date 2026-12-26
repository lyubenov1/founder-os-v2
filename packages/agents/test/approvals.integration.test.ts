import { buildApprovalPreview } from "@founderos/providers";
import { randomUUID } from "node:crypto";
import { createDatabase, createPool, runMigrations } from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import type { ApprovalDecision } from "@founderos/providers";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createApprovalStore,
  type ApprovalRecord,
  type ApprovalRejectionLog,
  type ApprovalRequestInput,
  type ApprovalStore,
} from "../src/approvals.js";
import { createRunStore } from "../src/runs.js";
import { createRunningRuns } from "./helpers.js";

const owner = { kind: "owner", id: "1" } as const;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let pool: pg.Pool;
let store: ApprovalStore;
let logs: ApprovalRejectionLog[];
let drop: () => Promise<void>;
// Approvals reference real runs (approval_requests_run_id_fk).
let runIds: string[];

function nextRunId() {
  const runId = runIds.pop();
  if (!runId) throw new Error("Create more test runs");
  return runId;
}

beforeAll(async () => {
  const database = await createTestDatabase();
  drop = database.drop;
  pool = createPool(database.config, {
    applicationName: "founderos-test-approvals",
    max: 12,
  });
  await runMigrations(pool);
  runIds = await createRunningRuns(createDatabase(pool), 80);
  store = createApprovalStore(createDatabase(pool), {
    onRejection: (entry) => logs.push(entry),
  });
});

afterAll(async () => {
  await pool?.end();
  await drop?.();
});

beforeEach(() => {
  logs = [];
});

function requestInput(
  overrides: Partial<ApprovalRequestInput> = {},
): ApprovalRequestInput {
  return {
    runId: nextRunId(),
    providerSessionId: "thr_live",
    providerTurnId: "turn_1",
    providerRequestId: `n:${Math.floor(Math.random() * 1e9)}`,
    kind: "command",
    summary: "Run `ls -la` in the run sandbox",
    actionHash: "c".repeat(64),
    policyVersionId: "policy-v1",
    riskTier: "R2",
    expiresInMs: 60_000,
    preview: { kind: "command", command: "ls -la", cwd: "/sandbox" },
    ...overrides,
  };
}

async function pending(overrides: Partial<ApprovalRequestInput> = {}) {
  const result = await store.request(requestInput(overrides));
  if (result.status !== "requested") throw new Error(result.reason);
  return result.approval;
}

function decisionFor(
  approval: ApprovalRecord,
  overrides: Partial<ApprovalDecision> = {},
): ApprovalDecision {
  return {
    contractVersion: 2,
    runId: approval.runId,
    ...(approval.providerSessionId === undefined
      ? {}
      : { providerSessionId: approval.providerSessionId }),
    ...(approval.providerTurnId === undefined
      ? {}
      : { providerTurnId: approval.providerTurnId }),
    approvalId: approval.id,
    providerRequestId: approval.providerRequestId,
    actionHash: approval.actionHash,
    decision: "approve_once",
    decidedAt: new Date().toISOString(),
    ...overrides,
  };
}

function bindingFor(approval: ApprovalRecord) {
  return {
    approvalId: approval.id,
    runId: approval.runId,
    ...(approval.providerSessionId === undefined
      ? {}
      : { providerSessionId: approval.providerSessionId }),
    ...(approval.providerTurnId === undefined
      ? {}
      : { providerTurnId: approval.providerTurnId }),
    providerRequestId: approval.providerRequestId,
    actionHash: approval.actionHash,
  };
}

async function approved(overrides: Partial<ApprovalRequestInput> = {}) {
  const approval = await pending(overrides);
  const result = await store.decide(decisionFor(approval), owner);
  if (result.status !== "recorded") throw new Error(result.reason);
  return result.approval;
}

/** Rejections must never log the action payload or its binding values. */
function expectSanitizedLogs(approval: ApprovalRecord) {
  const text = JSON.stringify(logs);
  expect(text).not.toContain(approval.summary);
  expect(text).not.toContain(approval.actionHash);
  expect(text).not.toContain(approval.providerRequestId);
  for (const entry of logs) {
    expect(Object.keys(entry).sort()).toEqual(
      [
        "actorKind",
        "approvalId",
        "at",
        "event",
        "operation",
        "reason",
        "runId",
        "state",
      ].sort(),
    );
  }
}

describe("requesting", () => {
  it("records a pending approval and the first trace entry", async () => {
    const approval = await pending();
    expect(approval).toMatchObject({ state: "pending", consumedAt: null });
    expect(Date.parse(approval.expiresAt)).toBeGreaterThan(
      Date.parse(approval.requestedAt),
    );
    expect(await store.trace(approval.id)).toEqual([
      expect.objectContaining({
        seq: 0,
        fromState: null,
        toState: "pending",
        actor: { kind: "provider" },
      }),
    ]);
  });

  it("refuses a second request for the same native subject in a run", async () => {
    const first = await pending();
    const again = await store.request(
      requestInput({
        runId: first.runId,
        providerRequestId: first.providerRequestId,
      }),
    );
    expect(again).toEqual({ status: "rejected", reason: "duplicate_request" });
    expect(logs).toMatchObject([
      { operation: "request", reason: "duplicate_request", runId: first.runId },
    ]);
  });
});

describe("binding", () => {
  it.each([
    ["run_mismatch", { runId: randomUUID() }],
    ["native_identity_mismatch", { providerSessionId: "thr_other" }],
    ["native_identity_mismatch", { providerTurnId: undefined }],
    ["request_mismatch", { providerRequestId: "n:999999999999" }],
    ["action_hash_mismatch", { actionHash: "d".repeat(64) }],
  ] as const)(
    "refuses %s and leaves the approval pending",
    async (reason, change) => {
      const approval = await pending();
      // An ID present on one side only (undefined here) is a mismatch too.
      const decision = { ...decisionFor(approval), ...change };
      const result = await store.decide(decision, owner);
      expect(result).toEqual({ status: "rejected", reason, state: "pending" });
      expect((await store.get(approval.id))?.state).toBe("pending");
      expect(await store.trace(approval.id)).toHaveLength(1);
      expect(logs).toMatchObject([
        { operation: "decide", reason, approvalId: approval.id },
      ]);
      expectSanitizedLogs(approval);
    },
  );

  it("refuses an unknown approval", async () => {
    const approval = await pending();
    const result = await store.decide(
      decisionFor(approval, { approvalId: randomUUID() }),
      owner,
    );
    expect(result).toEqual({ status: "rejected", reason: "not_found" });
  });

  it("refuses consumption when the executed action differs from the approved one", async () => {
    const approval = await approved();
    const result = await store.consume({
      ...bindingFor(approval),
      actionHash: "e".repeat(64),
    });
    expect(result).toMatchObject({ reason: "action_hash_mismatch" });
    expect((await store.get(approval.id))?.state).toBe("approved");
    expectSanitizedLogs(approval);
  });
});

describe("decisions and consumption", () => {
  it("approves, consumes once and keeps an ordered trace with actors", async () => {
    const approval = await approved();
    expect(approval.state).toBe("approved");

    const consumed = await store.consume(bindingFor(approval));
    expect(consumed).toMatchObject({
      status: "consumed",
      approval: { state: "consumed" },
    });
    if (consumed.status === "consumed") {
      expect(consumed.approval.consumedAt).not.toBeNull();
    }

    const trace = await store.trace(approval.id);
    expect(
      trace.map((entry) => [entry.seq, entry.fromState, entry.toState]),
    ).toEqual([
      [0, null, "pending"],
      [1, "pending", "approved"],
      [2, "approved", "consumed"],
    ]);
    expect(trace.map((entry) => entry.actor)).toEqual([
      { kind: "provider" },
      owner,
      { kind: "provider" },
    ]);
    const times = trace.map((entry) => Date.parse(entry.recordedAt));
    expect(times).toEqual([...times].sort((a, b) => a - b));
  });

  it("rejects a replayed decision and a second consumption", async () => {
    const approval = await pending();
    const decision = decisionFor(approval);
    expect((await store.decide(decision, owner)).status).toBe("recorded");
    expect(await store.decide(decision, owner)).toEqual({
      status: "rejected",
      reason: "already_decided",
      state: "approved",
    });
    expect(
      await store.decide({ ...decision, decision: "deny" }, owner),
    ).toMatchObject({ reason: "already_decided" });

    expect((await store.consume(bindingFor(approval))).status).toBe("consumed");
    expect(await store.consume(bindingFor(approval))).toEqual({
      status: "rejected",
      reason: "consumed",
      state: "consumed",
    });
    expect(await store.decide(decision, owner)).toMatchObject({
      reason: "consumed",
    });
    expect(logs.map((entry) => entry.reason)).toEqual([
      "already_decided",
      "already_decided",
      "consumed",
      "consumed",
    ]);
    expectSanitizedLogs(approval);
  });

  it("never consumes a pending or denied approval", async () => {
    const waiting = await pending();
    expect(await store.consume(bindingFor(waiting))).toMatchObject({
      reason: "not_approved",
      state: "pending",
    });
    const denied = await pending();
    expect(
      await store.decide(decisionFor(denied, { decision: "deny" }), owner),
    ).toMatchObject({ status: "recorded", approval: { state: "denied" } });
    expect(await store.consume(bindingFor(denied))).toMatchObject({
      reason: "not_approved",
      state: "denied",
    });
  });

  it("lets only one of many concurrent consumers succeed", async () => {
    const approval = await approved();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => store.consume(bindingFor(approval))),
    );
    expect(results.filter((r) => r.status === "consumed")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toEqual(
      Array.from({ length: 9 }, () => ({
        status: "rejected",
        reason: "consumed",
        state: "consumed",
      })),
    );
    const trace = await store.trace(approval.id);
    expect(trace.filter((entry) => entry.toState === "consumed")).toHaveLength(
      1,
    );
  });

  it("records only one of concurrent conflicting decisions", async () => {
    const approval = await pending();
    const results = await Promise.all([
      store.decide(decisionFor(approval), owner),
      store.decide(decisionFor(approval, { decision: "deny" }), owner),
      store.decide(decisionFor(approval), owner),
      store.decide(decisionFor(approval, { decision: "deny" }), owner),
    ]);
    expect(results.filter((r) => r.status === "recorded")).toHaveLength(1);
    expect(await store.trace(approval.id)).toHaveLength(2);
  });
});

describe("expiry", () => {
  it("reads as expired after its expiry and refuses a late decision", async () => {
    const approval = await pending({ expiresInMs: 300 });
    await sleep(450);
    const read = await store.get(approval.id);
    expect(read).toMatchObject({ state: "expired", storedState: "pending" });

    expect(await store.decide(decisionFor(approval), owner)).toEqual({
      status: "rejected",
      reason: "expired",
      state: "expired",
    });
    expect(await store.get(approval.id)).toMatchObject({
      state: "expired",
      storedState: "expired",
    });
    expect((await store.trace(approval.id)).at(-1)).toMatchObject({
      fromState: "pending",
      toState: "expired",
      actor: { kind: "system" },
    });
    expectSanitizedLogs(approval);
  });

  it("refuses to consume an approval that expired after it was approved", async () => {
    const approval = await approved({ expiresInMs: 300 });
    await sleep(450);
    expect(await store.consume(bindingFor(approval))).toEqual({
      status: "rejected",
      reason: "expired",
      state: "expired",
    });
    expect((await store.get(approval.id))?.storedState).toBe("expired");
  });
});

describe("stored preview", () => {
  it("accepts and returns a preview close to the largest the producer builds", async () => {
    const preview = buildApprovalPreview(
      {
        kind: "file_change",
        files: Array.from({ length: 12 }, (_, index) => ({
          path: `f${index}`,
          change: "add" as const,
          movePath: null,
          diff: "\u20AC\n".repeat(499),
        })),
      },
      { home: [], providerHome: [] },
    );
    expect(preview).not.toBeNull();
    const approval = await pending({ kind: "file_change", preview });
    expect((await store.get(approval.id))?.preview).toEqual(preview);
  });
});

describe("no preview", () => {
  it("can be denied, expired or revoked, never approved", async () => {
    const approval = await pending({ preview: null });
    expect(await store.decide(decisionFor(approval), owner)).toMatchObject({
      status: "rejected",
      reason: "no_preview",
    });
    expect((await store.get(approval.id))?.storedState).toBe("pending");
    expect(
      await store.decide(decisionFor(approval, { decision: "deny" }), owner),
    ).toMatchObject({ status: "recorded" });
    const other = await pending({ preview: null });
    expect(
      await store.revoke(other.id, { kind: "system" }, "Stop"),
    ).toMatchObject({ status: "revoked" });
  });

  it("is refused by the database even without the domain module", async () => {
    const approval = await pending({ preview: null });
    await expect(
      pool.query(
        "UPDATE approval_requests SET state = 'approved' WHERE id = $1",
        [approval.id],
      ),
    ).rejects.toMatchObject({ code: "FOE02" });
  });
});

describe("incomplete preview", () => {
  const cut = () =>
    buildApprovalPreview(
      {
        kind: "file_change",
        files: [
          { path: "a", change: "add", movePath: null, diff: "a\n" },
          { path: "b", change: "add", movePath: null, diff: "b".repeat(2001) },
        ],
      },
      { home: [], providerHome: [] },
    );

  it("can be denied, and the run goes on, but never approved", async () => {
    const approval = await pending({ kind: "file_change", preview: cut() });
    expect(await store.decide(decisionFor(approval), owner)).toMatchObject({
      status: "rejected",
      reason: "incomplete_preview",
    });
    expect((await store.get(approval.id))?.storedState).toBe("pending");
    expect(
      await store.decide(decisionFor(approval, { decision: "deny" }), owner),
    ).toMatchObject({ status: "recorded" });
    const { rows } = await pool.query<{ state: string }>(
      "SELECT state FROM runs WHERE id = $1",
      [approval.runId],
    );
    expect(rows[0]?.state).toBe("running");
  });

  it.each([
    ["cut", () => cut()],
    [
      "stored without completeness",
      () => ({
        kind: "file_change" as const,
        files: [
          {
            path: "a",
            change: "add" as const,
            movePath: null,
            addedLines: 1,
            removedLines: 0,
            excerpt: "a",
          },
        ],
        truncated: false,
      }),
    ],
  ])("is refused by the database when %s", async (_name, preview) => {
    const approval = await pending({ kind: "file_change", preview: preview() });
    await expect(
      pool.query(
        "UPDATE approval_requests SET state = 'approved' WHERE id = $1",
        [approval.id],
      ),
    ).rejects.toMatchObject({ code: "FOE03" });
    await pool.query(
      "UPDATE approval_requests SET state = 'denied' WHERE id = $1",
      [approval.id],
    );
  });

  it("does not stop a complete file change from being approved", async () => {
    const preview = buildApprovalPreview(
      {
        kind: "file_change",
        files: [{ path: "a", change: "add", movePath: null, diff: "a\n" }],
      },
      { home: [], providerHome: [] },
    );
    const approval = await pending({ kind: "file_change", preview });
    expect(await store.decide(decisionFor(approval), owner)).toMatchObject({
      status: "recorded",
    });
  });
});

describe("settling expiry", () => {
  it("expires only what is past due, and leaves a consumed approval alone", async () => {
    const used = await approved({ expiresInMs: 300 });
    const runId = used.runId;
    await store.consume({
      approvalId: used.id,
      runId,
      providerSessionId: used.providerSessionId,
      providerTurnId: used.providerTurnId,
      providerRequestId: used.providerRequestId,
      actionHash: used.actionHash,
    });
    const late = await pending({ runId, expiresInMs: 300 });
    const open = await pending({ runId });
    await sleep(400);
    expect((await store.expireDue(runId)).map((record) => record.id)).toEqual([
      late.id,
    ]);
    expect((await store.get(late.id))?.storedState).toBe("expired");
    expect((await store.get(used.id))?.storedState).toBe("consumed");
    expect((await store.get(open.id))?.storedState).toBe("pending");
  });
});

describe("revocation", () => {
  it("revokes an approved approval so it can no longer be used", async () => {
    const approval = await approved();
    const revoked = await store.revoke(approval.id, owner, "Changed my mind");
    expect(revoked).toMatchObject({ approval: { state: "revoked" } });
    expect(await store.consume(bindingFor(approval))).toMatchObject({
      reason: "revoked",
    });
    expect(await store.decide(decisionFor(approval), owner)).toMatchObject({
      reason: "revoked",
    });
    expect(await store.revoke(approval.id, owner, "again")).toMatchObject({
      reason: "revoked",
    });
    expect((await store.trace(approval.id)).at(-1)).toMatchObject({
      toState: "revoked",
      actor: owner,
      reason: "Changed my mind",
    });
  });

  it("revokes every open approval of one run in an emergency stop", async () => {
    const runId = nextRunId();
    const open = await pending({ runId });
    const ready = await approved({ runId });
    const used = await approved({ runId });
    await store.consume(bindingFor(used));
    const late = await pending({ runId, expiresInMs: 200 });
    const otherRun = await approved();
    await sleep(300);

    const result = await createDatabase(pool).transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM runs WHERE id = ${runId} FOR UPDATE`);
      return store.revokeAllForRunInTransaction(
        tx,
        runId,
        { kind: "system" },
        "Emergency stop",
      );
    });
    expect(result).toMatchObject({ status: "revoked", expired: [late.id] });
    expect(result.revoked.sort()).toEqual([open.id, ready.id].sort());
    const states = Object.fromEntries(
      (await store.listForRun(runId)).map((a) => [a.id, a.storedState]),
    );
    expect(states).toEqual({
      [open.id]: "revoked",
      [ready.id]: "revoked",
      [used.id]: "consumed",
      [late.id]: "expired",
    });
    expect((await store.get(otherRun.id))?.state).toBe("approved");
  });
});

describe("database guarantees", () => {
  async function sqlState(text: string, values: unknown[] = []) {
    try {
      await pool.query(text, values);
      return "ok";
    } catch (error) {
      return (error as { code?: string }).code;
    }
  }

  it("makes the decision trace append-only", async () => {
    const approval = await approved();
    expect(
      await sqlState(
        "UPDATE approval_decisions SET actor_id = 'someone' WHERE approval_id = $1",
        [approval.id],
      ),
    ).toBe("23001");
    expect(
      await sqlState("DELETE FROM approval_decisions WHERE approval_id = $1", [
        approval.id,
      ]),
    ).toBe("23001");
    expect(await sqlState("TRUNCATE approval_decisions CASCADE")).toBe("23001");
    expect(await store.trace(approval.id)).toHaveLength(2);
  });

  it("keeps the bound action immutable and requests undeletable", async () => {
    const approval = await approved();
    for (const column of [
      "action_hash = repeat('f', 64)",
      "run_id = gen_random_uuid()",
      "provider_request_id = 'n:1'",
      "provider_turn_id = NULL",
      "expires_at = expires_at + interval '1 day'",
      "summary = 'something else'",
    ]) {
      expect(
        await sqlState(`UPDATE approval_requests SET ${column} WHERE id = $1`, [
          approval.id,
        ]),
        column,
      ).toBe("23001");
    }
    expect(
      await sqlState("DELETE FROM approval_requests WHERE id = $1", [
        approval.id,
      ]),
    ).toBe("23001");
    expect(await sqlState("TRUNCATE approval_requests CASCADE")).toBe("23001");
  });

  it("refuses transitions outside the state machine", async () => {
    const approval = await pending();
    const set = (state: string) =>
      sqlState(
        `UPDATE approval_requests SET state = $2::approval_state, consumed_at = CASE WHEN $2::text = 'consumed' THEN now() END WHERE id = $1`,
        [approval.id, state],
      );
    expect(await set("consumed")).toBe("23514");
    expect(await set("pending")).toBe("23514");
    expect(await set("denied")).toBe("ok");
    expect(await set("approved")).toBe("23514");
  });

  it("refuses approval and consumption after expiry even without the domain module", async () => {
    const approval = await pending({ expiresInMs: 200 });
    await sleep(300);
    expect(
      await sqlState(
        "UPDATE approval_requests SET state = 'approved' WHERE id = $1",
        [approval.id],
      ),
    ).toBe("FOE01");
  });
});

describe("stopping runs", () => {
  const stopRun = (runId: string) =>
    createRunStore(createDatabase(pool)).requestTermination(
      runId,
      "owner_cancel",
    );

  it("refuses an approval decided after a stop was recorded, but records a denial", async () => {
    const first = await pending();
    expect(await stopRun(first.runId)).toEqual({
      status: "requested",
      intent: "owner_cancel",
    });
    expect(await store.decide(decisionFor(first), owner)).toMatchObject({
      status: "rejected",
      reason: "run_stopping",
      state: "pending",
    });
    expect(logs.at(-1)).toMatchObject({
      operation: "decide",
      reason: "run_stopping",
    });
    expect(
      await store.decide(decisionFor(first, { decision: "deny" }), owner),
    ).toMatchObject({
      status: "recorded",
      approval: { state: "denied" },
    });
  });

  it("refuses to consume an approval recorded before the stop", async () => {
    const approval = await approved();
    await stopRun(approval.runId);
    expect(await store.consume(bindingFor(approval))).toMatchObject({
      status: "rejected",
      reason: "run_stopping",
      state: "approved",
    });
    expect((await store.get(approval.id))?.state).toBe("approved");
  });

  it("refuses new requests once a stop was recorded", async () => {
    const runId = nextRunId();
    await stopRun(runId);
    expect(await store.request(requestInput({ runId }))).toMatchObject({
      status: "rejected",
      reason: "run_stopping",
    });
  });
});
