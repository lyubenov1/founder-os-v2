import { setTimeout as delay } from "node:timers/promises";
import {
  createApprovalStore,
  createConversationStore,
  createProjectStore,
  createRunStore,
  type ApprovalStore,
  type ConversationStore,
  type RunStore,
} from "@founderos/agents";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import {
  CONTRACT_VERSION,
  type AgentProvider,
  type ApprovalDeliveryOutcome,
} from "@founderos/providers";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createWorkerFixtureProvider } from "../src/fixture-provider.js";
import { readEvents } from "../../../packages/agents/test/read-events.js";
import { createQueueClient } from "../src/queue.js";
import {
  ensureRunQueue,
  runEnqueuer,
  startRunSupervisor,
  type RunSupervisor,
} from "../src/runs.js";

let db: Database;
let pool: ReturnType<typeof createPool>;
let boss: PgBoss;
let conversations: ConversationStore;
let runs: RunStore;
let approvals: ApprovalStore;
let teardown: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const fixture = await createTestDatabase();
  pool = createPool(fixture.config, {
    applicationName: "founderos-test-approval-delivery",
    max: 10,
  });
  db = createDatabase(pool);
  boss = createQueueClient(fixture.config, "producer");
  teardown = async () => {
    try {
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
});

afterAll(async () => {
  await teardown?.();
});

async function waitFor<T>(check: () => Promise<T | undefined>, what: string) {
  const until = Date.now() + 20_000;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(50);
  } while (Date.now() < until);
  throw new Error(`Timed out waiting for ${what}`);
}

type Respond = AgentProvider["respondToApproval"];

/**
 * Makes recording any stop fail, like a transient database fault, until the
 * returned function drops the trigger.
 */
async function failStopWrites() {
  await pool.query(`
    CREATE FUNCTION test_fail_stop() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.termination_intent IS NOT NULL AND OLD.termination_intent IS NULL THEN
        RAISE EXCEPTION 'transient test failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_fail_stop BEFORE UPDATE ON runs
      FOR EACH ROW EXECUTE FUNCTION test_fail_stop();
  `);
  return async () => {
    await pool.query(
      "DROP TRIGGER IF EXISTS test_fail_stop ON runs; DROP FUNCTION IF EXISTS test_fail_stop();",
    );
  };
}

/** A supervisor whose fixture provider's delivery is replaced by `respond`, when given. */
async function supervise(
  respond?: (inner: Respond) => Respond,
  log: Parameters<typeof startRunSupervisor>[0]["log"] = () => {},
) {
  const inner = createWorkerFixtureProvider(db);
  const provider: AgentProvider = respond
    ? {
        ...inner,
        respondToApproval: respond((pending, decision) =>
          inner.respondToApproval(pending, decision),
        ),
      }
    : inner;
  return startRunSupervisor({
    workspaceId: "00000000-0000-4000-8000-000000000001",
    db,
    // These runs name placeholder paths; sandbox.test.ts covers the folder.
    prepareSandbox: () => Promise.resolve(),
    boss,
    providers: new Map([["fixture", provider]]),
    leaseMs: 3_000,
    renewMs: 200,
    reconcileMs: 1_000,
    stopGraceMs: 1_000,
    approvalPollMs: 50,
    log,
  });
}

async function approvalRun(script = "fixture:approval") {
  const registered = await createProjectStore(db).registerWorkspace(
    "00000000-0000-4000-8000-000000000001",
  );
  if (registered.status !== "registered") throw new Error(registered.reason);
  const created = await conversations.createConversation({
    projectId: registered.initialProject.id,
    title: "Approval delivery",
  });
  if (created.status !== "created") throw new Error(created.reason);
  const started = await conversations.startTurn(
    {
      branchId: created.branch.id,
      content: script,
      run: {
        providerId: "fixture",
        billingMode: "local",
        agentVersionId: "agent-v1",
        skillVersionIds: [],
        policyVersionId: "policy-v1",
        contextManifestId: "manifest-v1",
        execution: {
          workspaceId: "00000000-0000-4000-8000-000000000001",
          sandboxDir: "/tmp/founderos-test-sandbox",
          tools: [],
          limits: {
            maxDurationMs: 60_000,
            maxOutputBytes: 1_000_000,
            maxToolCalls: 0,
          },
        },
      },
    },
    runEnqueuer(boss),
  );
  if (started.status !== "started") throw new Error(started.reason);
  const approval = await waitFor(async () => {
    const [record] = await approvals.listForRun(started.runId);
    const run = await runs.get(started.runId);
    return record && run?.state === "awaiting_approval" ? record : undefined;
  }, "the approval request");
  return { runId: started.runId, approval };
}

async function decide(
  runId: string,
  approval: Awaited<ReturnType<typeof approvalRun>>["approval"],
  decision: "approve_once" | "deny",
) {
  const result = await approvals.decide(
    {
      contractVersion: CONTRACT_VERSION,
      runId,
      ...(approval.providerSessionId === undefined
        ? {}
        : { providerSessionId: approval.providerSessionId }),
      ...(approval.providerTurnId === undefined
        ? {}
        : { providerTurnId: approval.providerTurnId }),
      approvalId: approval.id,
      providerRequestId: approval.providerRequestId,
      actionHash: approval.actionHash,
      decision,
      decidedAt: new Date().toISOString(),
    },
    { kind: "owner", id: "1" },
  );
  expect(result.status).toBe("recorded");
}

const ended = (runId: string) =>
  waitFor(async () => {
    const run = await runs.get(runId);
    return run &&
      ["succeeded", "failed", "cancelled", "interrupted"].includes(run.state)
      ? run
      : undefined;
  }, "the run to end");

/** Sends a fixture turn in a project, in a new conversation unless given one. */
async function send(projectId: string, content: string, branchId?: string) {
  let branch = branchId;
  if (!branch) {
    const created = await conversations.createConversation({
      projectId,
      title: "Two projects",
    });
    if (created.status !== "created") throw new Error(created.reason);
    branch = created.branch.id;
  }
  const started = await conversations.startTurn(
    {
      branchId: branch,
      content,
      run: {
        providerId: "fixture",
        billingMode: "local",
        agentVersionId: "agent-v1",
        skillVersionIds: [],
        policyVersionId: "policy-v1",
        contextManifestId: "manifest-v1",
        execution: {
          workspaceId: "00000000-0000-4000-8000-000000000001",
          sandboxDir: "/tmp/founderos-test-sandbox",
          tools: [],
          limits: {
            maxDurationMs: 60_000,
            maxOutputBytes: 1_000_000,
            maxToolCalls: 1,
          },
        },
      },
    },
    runEnqueuer(boss),
  );
  if (started.status !== "started") throw new Error(started.reason);
  return { runId: started.runId, branchId: branch };
}

const pendingApproval = (runId: string) =>
  waitFor(async () => {
    const [record] = await approvals.listForRun(runId);
    const run = await runs.get(runId);
    return run?.state === "awaiting_approval" ? record : undefined;
  }, "the approval request");

describe("two projects under one workspace", () => {
  it("keeps approvals, cancellation, restart, replay and sessions apart", async () => {
    const store = createProjectStore(db);
    const workspaceId = "00000000-0000-4000-8000-000000000001";
    const registered = await store.registerWorkspace(workspaceId);
    if (registered.status !== "registered") throw new Error(registered.reason);
    const one = registered.initialProject.id;
    const two = "00000000-0000-4000-8000-0000000000b2";
    await store.createProject({ id: two, workspaceId, name: "Second" });

    let supervisor = await supervise();
    try {
      const a = await send(one, "fixture:approval");
      const b = await send(two, "fixture:approval");
      const approval = await pendingApproval(a.runId);
      await pendingApproval(b.runId);
      expect(await approvals.get(approval.id, two)).toBeNull();
      expect((await approvals.get(approval.id, one))?.runId).toBe(a.runId);

      expect(
        await runs.requestTermination(a.runId, "owner_cancel", two),
      ).toEqual({ status: "not_found" });
      await runs.requestTermination(a.runId, "owner_cancel", one);
      expect((await ended(a.runId)).state).toBe("cancelled");
      expect((await runs.get(b.runId))?.state).toBe("awaiting_approval");

      await supervisor.stop();
      expect((await ended(b.runId)).state).toBe("interrupted");
      supervisor = await supervise();

      for (const [turn, own, other] of [
        [a, one, two],
        [b, two, one],
      ] as const) {
        expect(await runs.get(turn.runId, other)).toBeNull();
        expect(await runs.get(turn.runId, own)).not.toBeNull();
        const replay = await readEvents(runs, turn.runId);
        if (replay.status !== "ok") throw new Error(replay.status);
        expect(
          replay.events.every(({ event }) => event.runId === turn.runId),
        ).toBe(true);
      }

      const sessions = [];
      for (const project of [one, two]) {
        const first = await send(project, "fixture:stream");
        const before = (await ended(first.runId)).providerSessionId;
        const next = await send(project, "fixture:stream", first.branchId);
        expect((await ended(next.runId)).providerSessionId).toBe(before);
        sessions.push(before);
      }
      expect(new Set(sessions).size).toBe(2);
    } finally {
      await supervisor.stop();
    }
  }, 60_000);
});

describe("approval delivery by the run supervisor", () => {
  let supervisor: RunSupervisor | undefined;
  const stop = async () => {
    await supervisor?.stop();
    supervisor = undefined;
  };

  it("delivers a recorded decision once, with the binding of the stored request", async () => {
    const delivered: Parameters<Respond>[] = [];
    let forward: Respond | undefined;
    // Report delivery without passing it on, so the run keeps waiting while the
    // supervisor polls; then pass the first decision on to finish the run.
    supervisor = await supervise((inner) => {
      forward = inner;
      return (pending, decision) => {
        delivered.push([pending, decision]);
        return Promise.resolve({
          status: "delivered",
          identity: { runId: pending.runId },
          approvalId: pending.payload.approvalId,
          decision: decision.decision,
        });
      };
    });
    try {
      const { runId, approval } = await approvalRun();
      await decide(runId, approval, "deny");
      await waitFor(
        () => Promise.resolve(delivered.length > 0 ? true : undefined),
        "the delivery",
      );
      // Twenty poll intervals while the run still waits on the approval.
      await delay(1_000);
      expect((await runs.get(runId))?.state).toBe("awaiting_approval");
      expect(delivered).toHaveLength(1);
      await forward!(...delivered[0]!);
      const run = await ended(runId);
      expect(run.state).toBe("succeeded");
      expect(delivered).toHaveLength(1);
      const [pending, decision] = delivered[0]!;
      expect(pending.payload).toMatchObject({
        approvalId: approval.id,
        providerRequestId: approval.providerRequestId,
        actionHash: approval.actionHash,
      });
      expect(decision).toMatchObject({
        runId,
        approvalId: approval.id,
        providerSessionId: approval.providerSessionId,
        providerTurnId: approval.providerTurnId,
        decision: "deny",
      });
      const trace = await approvals.trace(approval.id);
      expect(decision.decidedAt).toBe(trace[1]?.recordedAt);
    } finally {
      await stop();
    }
  });

  it("stops the run when the provider refuses or may have lost the decision", async () => {
    for (const outcome of [
      "unsupported",
      "rejected",
      "not_pending",
      "delivery_unknown",
    ] as const) {
      const logged: string[] = [];
      supervisor = await supervise(
        () => (pending) =>
          Promise.resolve({
            identity: { runId: pending.runId },
            approvalId: pending.payload.approvalId,
            ...(outcome === "unsupported"
              ? {
                  status: "unsupported",
                  capability: "approvals",
                  reason: "unsupported",
                  detail: "test",
                }
              : outcome === "rejected" || outcome === "not_pending"
                ? {
                    status: "rejected",
                    reason:
                      outcome === "rejected" ? "request_mismatch" : outcome,
                  }
                : {
                    status: "delivery_unknown",
                    error: {
                      code: "temporarily_unavailable",
                      message: "Lost",
                      retryable: true,
                      providerCode: null,
                      retryAfter: null,
                    },
                  }),
          } as ApprovalDeliveryOutcome),
        (entry) => logged.push(`${entry.event}:${entry.detail ?? ""}`),
      );
      try {
        const { runId, approval } = await approvalRun();
        await decide(runId, approval, "approve_once");
        const run = await ended(runId);
        expect(run.state, outcome).toBe("interrupted");
        expect(run.terminationIntent).toBe("contract_violation");
        // The run's end revoked the approval: it can never be used.
        expect((await approvals.get(approval.id))?.state).toBe("revoked");
        expect(
          logged.some((line) =>
            line.startsWith("founderos_approval_delivery_failed:"),
          ),
        ).toBe(true);
      } finally {
        await stop();
      }
    }
  });

  it("keeps a fail-closed stop pending until it is recorded, without resending the decision", async () => {
    const dropTrigger = await failStopWrites();
    let calls = 0;
    const logged: string[] = [];
    supervisor = await supervise(
      () => (pending) => {
        calls += 1;
        return Promise.resolve({
          status: "rejected",
          identity: { runId: pending.runId },
          approvalId: pending.payload.approvalId,
          reason: "request_mismatch",
        });
      },
      (entry) => logged.push(entry.event),
    );
    try {
      const { runId, approval } = await approvalRun();
      await decide(runId, approval, "approve_once");
      await waitFor(
        () =>
          Promise.resolve(
            logged.filter((event) => event === "founderos_approval_stop_failed")
              .length >= 2
              ? true
              : undefined,
          ),
        "the stop to fail twice",
      );
      expect((await runs.get(runId))?.terminationIntent).toBeNull();
      await dropTrigger();
      const run = await ended(runId);
      expect(run.state).toBe("interrupted");
      expect(run.terminationIntent).toBe("contract_violation");
      expect(calls).toBe(1);
    } finally {
      await dropTrigger();
      await stop();
    }
  });

  it("stops the provider at shutdown even when the reason cannot be recorded", async () => {
    const logged: string[] = [];
    supervisor = await supervise(undefined, (entry) =>
      logged.push(`${entry.event}:${entry.detail}`),
    );
    const { runId } = await approvalRun();
    const dropTrigger = await failStopWrites();
    try {
      await stop();
      expect((await runs.get(runId))?.state).toBe("interrupted");
      expect(logged).toContain("founderos_run_stop_not_recorded:P0001");
      expect(logged).toContain(
        "founderos_run_stop_requested:worker_shutdown:requested",
      );
    } finally {
      await dropTrigger();
      await stop();
    }
  });

  it("sends no further decision in the same poll once a stop is scheduled", async () => {
    const dropTrigger = await failStopWrites();
    let calls = 0;
    let releaseFirst!: () => void;
    const othersDecided = new Promise<void>(
      (resolve) => (releaseFirst = resolve),
    );
    supervisor = await supervise(
      () =>
        async (pending): Promise<ApprovalDeliveryOutcome> => {
          calls += 1;
          const identity = { runId: pending.runId };
          const approvalId = pending.payload.approvalId;
          if (calls === 1) {
            // Hold the first poll until the other two decisions are recorded.
            await othersDecided;
            return {
              status: "delivered",
              identity,
              approvalId,
              decision: "approve_once",
            };
          }
          return {
            status: "rejected",
            identity,
            approvalId,
            reason: "request_mismatch",
          };
        },
    );
    try {
      const { runId, approval } = await approvalRun();
      const others = [];
      for (const number of [2, 3]) {
        const other = await approvals.request({
          runId,
          ...(approval.providerSessionId === undefined
            ? {}
            : { providerSessionId: approval.providerSessionId }),
          ...(approval.providerTurnId === undefined
            ? {}
            : { providerTurnId: approval.providerTurnId }),
          providerRequestId: `fixture-approval-${number}`,
          kind: approval.kind,
          summary: approval.summary,
          actionHash: approval.actionHash,
          preview: approval.preview,
          policyVersionId: "fixture-policy",
          riskTier: "R1",
          expiresInMs: 600_000,
        });
        if (other.status !== "requested") throw new Error(other.reason);
        others.push(other.approval);
      }
      await decide(runId, approval, "approve_once");
      await waitFor(
        () => Promise.resolve(calls === 1 ? true : undefined),
        "the first delivery",
      );
      for (const other of others) await decide(runId, other, "approve_once");
      releaseFirst();
      // The next poll sees both decisions. The first rejection schedules a stop that cannot be recorded yet.
      await waitFor(
        () => Promise.resolve(calls >= 2 ? true : undefined),
        "the rejection",
      );
      await delay(500);
      expect(calls).toBe(2);
      await dropTrigger();
      const run = await ended(runId);
      expect(run.terminationIntent).toBe("contract_violation");
      expect(calls).toBe(2);
    } finally {
      releaseFirst();
      await dropTrigger();
      await stop();
    }
  });

  it("delivers a decision while another run's delivery does not settle", async () => {
    const stuck = new Set<string>();
    supervisor = await supervise((inner) => (pending, decision) => {
      if (stuck.size > 0) return inner(pending, decision);
      stuck.add(pending.runId);
      return new Promise(() => {});
    });
    try {
      const first = await approvalRun();
      const second = await approvalRun();
      await decide(first.runId, first.approval, "deny");
      await waitFor(
        () => Promise.resolve(stuck.has(first.runId) ? true : undefined),
        "the delivery that hangs",
      );
      await decide(second.runId, second.approval, "deny");
      expect((await ended(second.runId)).state).toBe("succeeded");
      expect((await runs.get(first.runId))?.state).toBe("awaiting_approval");
    } finally {
      await stop();
    }
  });

  /** A provider that changes the stored approval, then refuses the decision. */
  async function refusing(
    reason: "withdrawn" | "not_pending",
    change?: (pending: Parameters<Respond>[0]) => Promise<{ status: string }>,
  ) {
    const calls: string[] = [];
    supervisor = await supervise(() => async (pending) => {
      const { approvalId } = pending.payload;
      calls.push(approvalId);
      const changed = await change?.(pending);
      if (changed?.status === "rejected") throw new Error("Not changed");
      return {
        status: "rejected",
        identity: { runId: pending.runId },
        approvalId,
        reason,
      };
    });
    return calls;
  }
  const revokeStored = (pending: Parameters<Respond>[0]) =>
    approvals.revoke(
      pending.payload.approvalId,
      { kind: "system" },
      "Withdrawn",
    );
  const consumeStored = (pending: Parameters<Respond>[0]) =>
    approvals.consume({
      approvalId: pending.payload.approvalId,
      runId: pending.runId,
      ...(pending.providerSessionId === undefined
        ? {}
        : { providerSessionId: pending.providerSessionId }),
      ...(pending.providerTurnId === undefined
        ? {}
        : { providerTurnId: pending.providerTurnId }),
      providerRequestId: pending.payload.providerRequestId,
      actionHash: pending.payload.actionHash,
    });

  it.each([
    ["approved", "approve_once", undefined],
    ["revoked", "approve_once", revokeStored],
    ["consumed", "approve_once", consumeStored],
    ["denied", "deny", undefined],
  ] as const)(
    "keeps a run whose provider withdrew a request that is stored as %s",
    async (state, choice, change) => {
      const calls = await refusing("withdrawn", change);
      try {
        const { runId, approval } = await approvalRun();
        await decide(runId, approval, choice);
        await waitFor(
          () => Promise.resolve(calls.length > 0 ? true : undefined),
          "the refused delivery",
        );
        // Ten poll intervals: neither stopped nor sent again.
        await delay(500);
        expect(await runs.get(runId)).toMatchObject({
          state: "awaiting_approval",
          terminationIntent: null,
        });
        expect((await approvals.get(approval.id))?.storedState).toBe(state);
        expect(calls).toEqual([approval.id]);
      } finally {
        await stop();
      }
    },
  );

  it("stops a run whose decision is refused as not pending, even with a revoked approval", async () => {
    await refusing("not_pending", revokeStored);
    try {
      const { runId, approval } = await approvalRun();
      await decide(runId, approval, "approve_once");
      expect(await ended(runId)).toMatchObject({
        state: "interrupted",
        terminationIntent: "contract_violation",
      });
    } finally {
      await stop();
    }
  });

  it.each([["nobody decides"], ["a decision comes too late"]])(
    "ends a run whose approval expires when %s, without running the action",
    async (when) => {
      supervisor = await supervise();
      try {
        const { runId, approval } = await approvalRun(
          "fixture:approval-expiry",
        );
        const run = await ended(runId);
        expect(run.state).toBe("interrupted");
        expect(run.interruptCause).toBe("timeout");
        expect((await approvals.get(approval.id))?.storedState).toBe("expired");
        if (when === "a decision comes too late") {
          const late = await approvals.decide(
            {
              contractVersion: CONTRACT_VERSION,
              runId,
              providerSessionId: approval.providerSessionId,
              providerTurnId: approval.providerTurnId,
              approvalId: approval.id,
              providerRequestId: approval.providerRequestId,
              actionHash: approval.actionHash,
              decision: "approve_once",
              decidedAt: new Date().toISOString(),
            },
            { kind: "owner", id: "1" },
          );
          expect(late.status).toBe("rejected");
        }
        const stored = await readEvents(runs, runId);
        if (stored.status !== "ok") throw new Error(stored.status);
        const events = stored.events.map((row) => row.event);
        expect(events.map((event) => event.type).slice(-2)).toEqual([
          "approval.resolved",
          "run.interrupted",
        ]);
        expect(JSON.stringify(events)).not.toContain("The command ran.");
      } finally {
        await stop();
      }
    },
  );
});
