import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  createApprovalStore,
  createContextStore,
  createConversationStore,
  createProjectStore,
  createRunStore,
  RESEARCH_AGENT_VERSION,
  type ConversationStore,
  type RunSpec,
  type RunStore,
} from "@founderos/agents";
import { branchSandboxDir } from "@founderos/core/workspace-location";
import {
  createDatabase,
  createPool,
  runMigrations,
  type Database,
  type DatabaseConfig,
} from "@founderos/database";
import { createTestDatabase } from "@founderos/database/testing";
import { codexReadIsolation } from "@founderos/providers";
import {
  UNKNOWN_USAGE,
  type AgentProvider,
  type ProviderId,
} from "@founderos/providers";
import {
  createFixtureProvider,
  type FixtureEvent,
  type FixtureProvider,
  type FixtureScript,
} from "@founderos/providers/fixture";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createWorkerCodexProvider } from "../src/codex/worker-provider.js";
import { readEvents } from "../../../packages/agents/test/read-events.js";
import { createQueueClient } from "../src/queue.js";
import {
  ensureRunQueue,
  runEnqueuer,
  runQueue,
  startRunSupervisor,
  type RunSupervisor,
} from "../src/runs.js";
import {
  createResearchProvider,
  type ResearchInputs,
} from "../src/research/provider.js";
import { sandboxPreparer } from "../src/sandbox.js";

let config: DatabaseConfig;
let pool: ReturnType<typeof createPool>;
let db: Database;
let boss: PgBoss;
let projectId: string;
let conversations: ConversationStore;
let runs: RunStore;
let teardown: (() => Promise<void>) | undefined;

const usage = UNKNOWN_USAGE;
const emit = (event: FixtureEvent, delayMs?: number) =>
  ({
    kind: "emit",
    event,
    ...(delayMs === undefined ? {} : { delayMs }),
  }) as const;

/** Each script uses its own native thread, so runs on different branches never share one. */
function scripts(thread: string): Record<string, FixtureScript> {
  const ids = { providerSessionId: thread, providerTurnId: `${thread}_turn` };
  return {
    reply: {
      steps: [
        emit({
          ...ids,
          type: "session.started",
          payload: { providerId: "fixture", resumed: false, modelId: null },
        }),
        emit({
          ...ids,
          type: "message.delta",
          payload: { messageId: "m", text: "Hello " },
        }),
        emit(
          {
            ...ids,
            type: "message.delta",
            payload: { messageId: "m", text: "founder" },
          },
          20,
        ),
        emit({
          ...ids,
          type: "message.completed",
          payload: { messageId: "m", text: "Hello founder" },
        }),
        emit({ ...ids, type: "run.completed", payload: { usage } }),
      ],
    },
    slow: {
      steps: [
        emit(
          {
            ...ids,
            type: "message.completed",
            payload: { messageId: "m", text: "Slow" },
          },
          300,
        ),
        emit({ ...ids, type: "run.completed", payload: { usage } }),
      ],
    },
    "approval then wait": {
      steps: [
        emit({
          ...ids,
          type: "message.delta",
          payload: { messageId: "m", text: "Need approval" },
        }),
        emit({
          ...ids,
          type: "approval.requested",
          payload: {
            approvalId: "fixture-approval",
            providerRequestId: "n:7",
            kind: "command",
            summary: "Run ls",
            actionHash: "d".repeat(64),
            expiresAt: null,
            preview: null,
          },
        }),
        { kind: "wait_for_cancel" },
      ],
    },
    "broken stream": {
      steps: [
        emit({
          ...ids,
          type: "message.delta",
          payload: { messageId: "m", text: "Start" },
        }),
        // A tool that was never requested breaks the stream rules.
        emit({
          ...ids,
          type: "tool.started",
          payload: { toolCallId: "ghost" },
        }),
        { kind: "hang" },
      ],
    },
    hang: {
      steps: [
        emit({
          ...ids,
          type: "message.delta",
          payload: { messageId: "m", text: "Thinking" },
        }),
        { kind: "hang" },
      ],
    },
  };
}

function spec(providerId: ProviderId = "fixture"): RunSpec {
  return {
    providerId,
    billingMode: providerId === "codex-app-server" ? "plan" : "local",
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
  };
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  description: string,
  timeoutMs = 20_000,
) {
  const timeout = Date.now() + timeoutMs;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await delay(100);
  } while (Date.now() < timeout);
  throw new Error(`Timed out waiting for ${description}`);
}

async function runIn(states: string[], runId: string) {
  return waitFor(
    async () => {
      const run = await runs.get(runId);
      return run && states.includes(run.state) ? run : undefined;
    },
    `run ${runId} to reach ${states.join(" or ")}`,
  );
}

async function jobOutput(jobId: string) {
  return waitFor(
    async () => {
      const [job] = await boss.findJobs(runQueue, { id: jobId });
      return job?.state === "completed" ? job.output : undefined;
    },
    `job ${jobId} to complete`,
    30_000,
  );
}

async function startTurn(
  prompt: string,
  branchId?: string,
  providerId?: ProviderId,
  historyMessageIds?: string[],
  inProject = projectId,
) {
  let branch = branchId;
  if (!branch) {
    const created = await conversations.createConversation({
      title: "Supervisor test",
      projectId: inProject,
    });
    if (created.status !== "created") throw new Error(created.reason);
    branch = created.branch.id;
  }
  const started = await conversations.startTurn(
    {
      branchId: branch,
      content: prompt,
      run: spec(providerId),
      ...(historyMessageIds && { historyMessageIds }),
    },
    runEnqueuer(boss),
  );
  if (started.status !== "started") throw new Error(started.reason);
  return { ...started, branchId: branch };
}

/** A supervisor in this process with a fixture provider on its own native thread. */
async function supervisor(
  thread: string,
  wrap: (provider: FixtureProvider) => AgentProvider = (provider) => provider,
  stopGraceMs = 2_000,
  extra: Partial<Parameters<typeof startRunSupervisor>[0]> = {},
) {
  const provider = createFixtureProvider({ scripts: scripts(thread) });
  const instance = await startRunSupervisor({
    workspaceId: "00000000-0000-4000-8000-000000000001",
    db,
    // These runs name placeholder paths; sandbox.test.ts covers the folder.
    prepareSandbox: () => Promise.resolve(),
    boss,
    providers: new Map([["fixture", wrap(provider)]]),
    leaseMs: 2_000,
    renewMs: 200,
    reconcileMs: 500,
    stopGraceMs,
    log: () => {},
    ...extra,
  });
  return { provider, instance };
}

function launch(relativePath: string) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL(relativePath, import.meta.url))],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        FOUNDEROS_DB_HOST: config.host,
        FOUNDEROS_DB_PORT: String(config.port),
        FOUNDEROS_DB_NAME: config.database,
        FOUNDEROS_DB_USER: config.user,
        FOUNDEROS_DB_PASSWORD: config.password,
      },
    },
  );
  let output = "";
  let exited = false;
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
  const result = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  return {
    output: () => output,
    async outputContaining(wanted: string) {
      return waitFor(() => {
        if (exited && !output.includes(wanted)) {
          throw new Error(`Worker exited before printing ${wanted}: ${output}`);
        }
        return Promise.resolve(output.includes(wanted) ? output : undefined);
      }, wanted);
    },
    async stop(signal: NodeJS.Signals = "SIGKILL") {
      if (!exited) child.kill(signal);
      return result;
    },
  };
}

beforeAll(async () => {
  const fixture = await createTestDatabase();
  config = fixture.config;
  pool = createPool(config, {
    applicationName: "founderos-test-supervisor",
    max: 10,
  });
  db = createDatabase(pool);
  boss = createQueueClient(config, "producer");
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
  const registered = await createProjectStore(db).registerWorkspace(
    "00000000-0000-4000-8000-000000000001",
  );
  if (registered.status !== "registered") throw new Error(registered.reason);
  projectId = registered.initialProject.id;
  runs = createRunStore(db);
});

afterAll(async () => {
  await teardown?.();
});

describe("run supervisor with the fixture provider", () => {
  let active: RunSupervisor[] = [];
  const stopAll = async () => {
    await Promise.all(active.map((s) => s.stop()));
    active = [];
  };

  it("calls no provider when the run leaves the workspace after its claim", async () => {
    const other = await createProjectStore(db).registerWorkspace(
      "00000000-0000-4000-8000-000000000009",
    );
    if (other.status !== "registered") throw new Error(other.reason);
    // Only a test can move a conversation; this does so during the claim.
    await pool.query(`
      ALTER TABLE conversations DISABLE TRIGGER conversations_project_guard_update;
      CREATE FUNCTION test_move() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE conversations SET project_id = '${other.initialProject.id}'
          WHERE id = NEW.conversation_id;
        RETURN NEW;
      END $$;
      CREATE TRIGGER test_move AFTER UPDATE ON runs FOR EACH ROW
        WHEN (OLD.state = 'queued' AND NEW.state = 'running')
        EXECUTE FUNCTION test_move();
    `);
    const { provider, instance } = await supervisor("thr_moved");
    active.push(instance);
    try {
      const turn = await startTurn("reply");
      expect(
        await runIn(["succeeded", "failed", "interrupted"], turn.runId),
      ).toMatchObject({ state: "failed", error: { code: "policy_blocked" } });
      expect(provider.executions).toEqual([]);
    } finally {
      await stopAll();
      await pool.query(`
        DROP TRIGGER test_move ON runs;
        DROP FUNCTION test_move();
        ALTER TABLE conversations ENABLE TRIGGER conversations_project_guard_update;
      `);
    }
  });

  it("executes a run end to end and ignores a duplicate delivery of its job", async () => {
    const { provider, instance } = await supervisor("thr_e2e");
    active.push(instance);
    try {
      const turn = await startTurn("reply");
      expect(await jobOutput(turn.runId)).toEqual({
        outcome: "completed",
        runId: turn.runId,
        state: "succeeded",
      });
      const replay = await readEvents(runs, turn.runId);
      if (replay.status !== "ok") throw new Error(replay.status);
      expect(replay.events.map((e) => [e.seq, e.event.type])).toEqual([
        [1, "session.started"],
        [2, "message.delta"],
        [3, "message.delta"],
        [4, "message.completed"],
        [5, "run.completed"],
      ]);
      expect(await conversations.transcript(turn.branchId)).toMatchObject([
        { role: "user", status: "completed", content: "reply" },
        { role: "assistant", status: "completed", content: "Hello founder" },
      ]);

      // Deliver the same run again, as an at-least-once queue may.
      const duplicate = await boss.send(
        runQueue,
        { runId: turn.runId },
        { singletonKey: `branch:${turn.branchId}` },
      );
      if (!duplicate) throw new Error("Could not send a duplicate job");
      expect(await jobOutput(duplicate)).toEqual({
        outcome: "duplicate",
        runId: turn.runId,
        state: "succeeded",
      });
      expect(provider.executions).toEqual([{ runId: turn.runId }]);
      const after = await readEvents(runs, turn.runId);
      expect(after.status === "ok" && after.lastSeq).toBe(5);
    } finally {
      await stopAll();
    }
  });

  it("serializes turns on one branch and continues the branch's native thread", async () => {
    const resumed: (string | undefined)[] = [];
    const { instance } = await supervisor("thr_serial", (provider) => ({
      ...provider,
      resume: (request, signal) => {
        resumed.push(request.providerSessionId);
        return provider.resume(request, signal);
      },
    }));
    active.push(instance);
    try {
      const first = await startTurn("slow");
      const second = await startTurn("slow", first.branchId);
      const third = await startTurn("slow", first.branchId);
      const done = await Promise.all(
        [first, second, third].map((turn) => runIn(["succeeded"], turn.runId)),
      );
      for (let index = 1; index < done.length; index += 1) {
        expect(Date.parse(done[index]!.startedAt!)).toBeGreaterThanOrEqual(
          Date.parse(done[index - 1]!.endedAt!),
        );
      }
      expect(resumed).toEqual(["thr_serial", "thr_serial"]);
      expect(
        (await conversations.transcript(first.branchId))?.map(
          (m) => `${m.role}:${m.content}`,
        ),
      ).toEqual([
        "user:slow",
        "assistant:Slow",
        "user:slow",
        "assistant:Slow",
        "user:slow",
        "assistant:Slow",
      ]);
    } finally {
      await stopAll();
    }
  });

  it("records the owner's cancellation, stops the provider and revokes the run's approvals", async () => {
    const { instance } = await supervisor("thr_cancel");
    active.push(instance);
    try {
      const turn = await startTurn("approval then wait");
      await runIn(["awaiting_approval"], turn.runId);
      const approvals = createApprovalStore(db, { onRejection: () => {} });
      const approval = await approvals.request({
        runId: turn.runId,
        providerSessionId: "thr_cancel",
        providerTurnId: "thr_cancel_turn",
        providerRequestId: "n:7",
        kind: "command",
        summary: "Run ls",
        actionHash: "d".repeat(64),
        policyVersionId: "policy-v1",
        riskTier: "R2",
        expiresInMs: 60_000,
      });
      if (approval.status !== "requested") throw new Error(approval.reason);

      expect(await runs.requestTermination(turn.runId, "owner_cancel")).toEqual(
        {
          status: "requested",
          intent: "owner_cancel",
        },
      );
      const cancelled = await runIn(
        ["cancelled", "interrupted", "failed"],
        turn.runId,
      );
      expect(cancelled).toMatchObject({
        state: "cancelled",
        terminationIntent: "owner_cancel",
        interruptCause: "cancel_requested",
        sideEffects: "none",
      });
      expect(Date.parse(cancelled.terminationRequestedAt!)).toBeLessThanOrEqual(
        Date.parse(cancelled.endedAt!),
      );
      expect(
        await conversations.getMessage(turn.assistantMessage.id),
      ).toMatchObject({
        status: "cancelled",
        content: "Need approval",
      });
      await waitFor(async () => {
        const record = await approvals.get(approval.approval.id);
        return record?.state === "revoked" ? record : undefined;
      }, "the run's approval to be revoked");
    } finally {
      await stopAll();
    }
  });

  it("stops a provider that breaks the stream rules and fails the run", async () => {
    let cancels = 0;
    const { instance } = await supervisor("thr_broken", (provider) => ({
      ...provider,
      cancel: (identity) => {
        cancels += 1;
        return provider.cancel(identity);
      },
    }));
    active.push(instance);
    try {
      const turn = await startTurn("broken stream");
      const failed = await runIn(
        ["failed", "interrupted", "succeeded"],
        turn.runId,
      );
      expect(failed).toMatchObject({
        state: "failed",
        terminationIntent: "contract_violation",
        sideEffects: "unknown",
        error: { code: "invalid_payload" },
      });
      expect(cancels).toBeGreaterThanOrEqual(1);
      const replay = await readEvents(runs, turn.runId);
      if (replay.status !== "ok") throw new Error(replay.status);
      // The violating event was never stored.
      expect(replay.events.map((e) => e.event.type)).toEqual([
        "message.delta",
        "run.failed",
      ]);
    } finally {
      await stopAll();
    }
  });

  it("fails a run whose provider has no adapter in this worker without sending anything", async () => {
    const { provider, instance } = await supervisor("thr_none");
    active.push(instance);
    try {
      const turn = await startTurn("reply", undefined, "codex-app-server");
      expect(await runIn(["failed"], turn.runId)).toMatchObject({
        sideEffects: "none",
        error: { code: "invalid_request" },
      });
      expect(provider.executions).toEqual([]);
    } finally {
      await stopAll();
    }
  });

  it("records a shutdown intent and interrupts active runs when the worker stops", async () => {
    const { instance } = await supervisor("thr_shutdown");
    try {
      const turn = await startTurn("hang");
      await waitFor(async () => {
        const run = await runs.get(turn.runId);
        return run && run.lastEventSeq >= 1 ? run : undefined;
      }, "the first event");
      await instance.stop();
      expect(await runs.get(turn.runId)).toMatchObject({
        state: "interrupted",
        terminationIntent: "worker_shutdown",
        interruptCause: "cancel_requested",
        sideEffects: "none",
      });
    } finally {
      await instance.stop();
    }
  });

  it("calls no provider for a run it claimed while it was stopping", async () => {
    const { provider, instance } = await supervisor("thr_late");
    const turn = await startTurn("reply");
    const holder = await pool.connect();
    try {
      // The claim waits for this lock until the shutdown has begun.
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM conversation_branches WHERE id = $1 FOR UPDATE",
        [turn.branchId],
      );
      await waitFor(async () => {
        const { rows } = await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        return rows.length > 0 ? true : undefined;
      }, "the claim to wait");
      await instance.stop();
      await holder.query("COMMIT");
      expect(
        await runIn(["interrupted", "succeeded"], turn.runId),
      ).toMatchObject({
        state: "interrupted",
        terminationIntent: "worker_shutdown",
      });
      expect(provider.executions).toEqual([]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await instance.stop();
    }
  });

  it.each(["being claimed", "reading its context"])(
    "calls no provider at a shutdown whose reason cannot be stored: a run %s",
    async (moment) => {
      const claiming = moment === "being claimed";
      const holder = await pool.connect();
      const events: string[] = [];
      const { provider, instance } = await supervisor(
        "thr_unstored",
        undefined,
        undefined,
        {
          log: ({ event }) => events.push(event),
          prepareSandbox: async () => {
            if (!claiming)
              await holder.query("BEGIN; LOCK TABLE run_context_manifests");
          },
        },
      );
      await pool.query(`
        CREATE FUNCTION test_refuse_stop() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.termination_intent IS NOT NULL AND OLD.termination_intent IS NULL
          THEN RAISE EXCEPTION 'synthetic'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER test_refuse_stop BEFORE UPDATE ON runs
          FOR EACH ROW EXECUTE FUNCTION test_refuse_stop();
      `);
      let stopped: Promise<void> | undefined;
      try {
        const turn = await startTurn("reply");
        if (claiming) {
          await holder.query("BEGIN");
          await holder.query(
            "SELECT 1 FROM conversation_branches WHERE id = $1 FOR UPDATE",
            [turn.branchId],
          );
        }
        await waitFor(async () => {
          const { rows } = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
          );
          return rows.length > 0 ? true : undefined;
        }, "the run to wait");
        stopped = instance.stop();
        if (claiming) await stopped;
        else
          await waitFor(
            () =>
              Promise.resolve(
                events.includes("founderos_run_stop_not_recorded") || undefined,
              ),
            "the failed record",
          );
        await holder.query("COMMIT");
        expect(
          await runIn(["interrupted", "succeeded"], turn.runId),
        ).toMatchObject({ state: "interrupted", sideEffects: "none" });
        expect(provider.executions).toEqual([]);
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
        await stopped;
        await instance.stop();
        await pool.query("DROP FUNCTION test_refuse_stop CASCADE");
      }
    },
  );

  it("calls no provider for a run that starts while a shutdown is being recorded", async () => {
    const holder = await pool.connect();
    const { provider, instance } = await supervisor(
      "thr_starting",
      undefined,
      undefined,
      {
        prepareSandbox: async () => {
          await holder.query("BEGIN; LOCK TABLE run_context_manifests");
        },
      },
    );
    const row = await pool.connect();
    const waiting = (what: string) =>
      waitFor(async () => {
        const { rows } = await pool.query(
          `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
             AND wait_event_type = 'Lock' AND query ILIKE $1`,
          [`%${what}%`],
        );
        return rows.length > 0 ? true : undefined;
      }, "the run to wait");
    let stopped: Promise<void> | undefined;
    try {
      const turn = await startTurn("reply");
      await waiting("run_context_manifests");
      // The last check before the provider now waits for the run's row, and so
      // does the record of the shutdown behind it.
      await row.query("BEGIN");
      await row.query("SELECT 1 FROM runs WHERE id = $1 FOR UPDATE", [
        turn.runId,
      ]);
      await holder.query("COMMIT");
      await waiting("for update");
      stopped = instance.stop();
      await delay(200);
      await row.query("COMMIT");
      expect(
        await runIn(["interrupted", "succeeded"], turn.runId),
      ).toMatchObject({ state: "interrupted", sideEffects: "none" });
      expect(provider.executions).toEqual([]);
    } finally {
      await row.query("ROLLBACK");
      row.release();
      await holder.query("ROLLBACK");
      holder.release();
      await stopped;
      await instance.stop();
    }
  });

  it("leaves a run interrupted with unknown side effects after the worker is killed, and never retries it", async () => {
    const turn = await startTurn("tool then hang");
    const doomed = launch("./fixtures/run-worker.ts");
    let replacement: ReturnType<typeof launch> | undefined;
    try {
      await doomed.outputContaining(`executed ${turn.runId}`);
      await waitFor(async () => {
        const run = await runs.get(turn.runId);
        return run && run.lastEventSeq >= 4 ? run : undefined;
      }, "the tool to start");
      expect(await runs.get(turn.runId)).toMatchObject({ state: "running" });
      expect(await doomed.stop("SIGKILL")).toMatchObject({ signal: "SIGKILL" });

      replacement = launch("./fixtures/run-worker.ts");
      await replacement.outputContaining("ready");
      const interrupted = await runIn(
        ["interrupted", "failed", "succeeded", "cancelled"],
        turn.runId,
      );
      expect(interrupted).toMatchObject({
        state: "interrupted",
        interruptCause: "worker_lost",
        sideEffects: "unknown",
        terminationIntent: null,
        lastEventSeq: 5,
      });
      expect(interrupted.reconciledAt).not.toBeNull();
      const replay = await readEvents(runs, turn.runId);
      if (replay.status !== "ok") throw new Error(replay.status);
      expect(replay.events.map((e) => e.event.type)).toEqual([
        "session.started",
        "message.delta",
        "tool.requested",
        "tool.started",
        "run.interrupted",
      ]);
      expect(
        await conversations.getMessage(turn.assistantMessage.id),
      ).toMatchObject({
        status: "interrupted",
        content: "Working on it",
      });

      // pg-boss redelivers the killed worker's job once its heartbeat lapses.
      // The new worker sees the settled run and does not execute it again.
      expect(await jobOutput(turn.runId)).toEqual({
        outcome: "duplicate",
        runId: turn.runId,
        state: "interrupted",
      });
      expect(replacement.output()).not.toContain(`executed ${turn.runId}`);
      expect(await runs.get(turn.runId)).toMatchObject({ lastEventSeq: 5 });

      // The branch is free again: the next turn runs on the new worker.
      const next = await startTurn("reply", turn.branchId);
      expect(await runIn(["succeeded"], next.runId)).toMatchObject({
        state: "succeeded",
      });
      expect(replacement.output()).toContain(`executed ${next.runId}`);
    } finally {
      await doomed.stop();
      await replacement?.stop();
    }
  }, 60_000);

  it("stops the provider of a worker cut off from the database before its lease lapses", async () => {
    let cut = false;
    const cutOff = new Proxy(db, {
      get(target, property, receiver) {
        if (cut) throw new Error("cut off");
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    let signal: AbortSignal | undefined;
    const { instance } = await supervisor(
      "thr_cut",
      (provider) => ({
        ...provider,
        execute(request, given) {
          signal = given;
          return provider.execute(request, given);
        },
      }),
      2_000,
      { db: cutOff },
    );
    try {
      const turn = await startTurn("hang");
      await waitFor(async () => {
        const run = await runs.get(turn.runId);
        return run && run.lastEventSeq >= 1 ? run : undefined;
      }, "the first event");
      cut = true;
      const at = Date.now();
      await waitFor(
        () => Promise.resolve(signal?.aborted ? true : undefined),
        "the provider to be stopped",
      );
      // The lease is 2 s; another worker may reconcile the run only then.
      expect(Date.now() - at).toBeLessThan(2_000);
    } finally {
      cut = false;
      await instance.stop();
    }
  });

  it("stops a cut off provider at the second missed renewal, not at the first or third", async () => {
    let cut = false;
    const cutOff = new Proxy(db, {
      get(target, property, receiver) {
        if (cut) throw new Error("cut off");
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    let signal: AbortSignal | undefined;
    // Slightly less than a third of the lease, so that the second renewal is
    // always due a little early, as a timer can be by chance.
    const renewMs = 1_200;
    const { instance } = await supervisor(
      "thr_second",
      (provider) => ({
        ...provider,
        execute(request, given) {
          signal = given;
          return provider.execute(request, given);
        },
      }),
      2_000,
      { db: cutOff, leaseMs: 4_000, renewMs },
    );
    try {
      const turn = await startTurn("hang");
      const started = await waitFor(async () => {
        const run = await runs.get(turn.runId);
        return run && run.lastEventSeq >= 1 ? run : undefined;
      }, "the first event");
      // Cut off right after a renewal, so that the wait is known.
      await waitFor(async () => {
        const run = await runs.get(turn.runId);
        return run?.leaseExpiresAt !== started.leaseExpiresAt || undefined;
      }, "a renewal");
      cut = true;
      const at = Date.now();
      await waitFor(
        () => Promise.resolve(signal?.aborted ? true : undefined),
        "the provider to be stopped",
      );
      const missed = (Date.now() - at) / renewMs;
      expect(missed).toBeGreaterThan(1.5);
      expect(missed).toBeLessThan(2.5);
    } finally {
      cut = false;
      await instance.stop();
    }
  });

  it("keeps a run whose worker was paused past the cut-off when its lease can still be renewed", async () => {
    let signal: AbortSignal | undefined;
    const { instance } = await supervisor(
      "thr_wake",
      (provider) => ({
        ...provider,
        execute(request, given) {
          signal = given;
          return provider.execute(request, given);
        },
      }),
      2_000,
      // Nothing reconciles the run meanwhile, as when every process slept.
      { reconcileMs: 60_000 },
    );
    try {
      const turn = await startTurn("hang");
      await waitFor(async () => {
        const run = await runs.get(turn.runId);
        return run && run.lastEventSeq >= 1 ? run : undefined;
      }, "the first event");
      // The whole worker stalls for longer than its lease.
      const until = Date.now() + 2_500;
      while (Date.now() < until);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect(signal?.aborted).toBe(false);
      expect(await runs.get(turn.runId)).toMatchObject({ state: "running" });
    } finally {
      await instance.stop();
    }
  });

  it("stops on the deadline when the provider's cancel never returns", async () => {
    const neverReturns = (provider: FixtureProvider): AgentProvider => ({
      ...provider,
      cancel: () => new Promise(() => {}),
    });
    const { instance } = await supervisor("thr_stall", neverReturns, 1_000);
    try {
      const turn = await startTurn("hang");
      await waitFor(async () => {
        const run = await runs.get(turn.runId);
        return run && run.lastEventSeq >= 1 ? run : undefined;
      }, "the first event");
      await runs.requestTermination(turn.runId, "owner_cancel");
      const ended = await runIn(
        ["cancelled", "interrupted", "failed"],
        turn.runId,
      );
      expect(ended).toMatchObject({
        state: "cancelled",
        interruptCause: "cancel_requested",
        // The provider never confirmed it stopped.
        sideEffects: "unknown",
      });
      // Lease renewal notices the intent within 200 ms; the deadline is 1 s.
      expect(
        Date.parse(ended.endedAt!) - Date.parse(ended.terminationRequestedAt!),
      ).toBeLessThan(2_500);

      // Shutdown is bounded by the same deadline.
      const next = await startTurn("hang");
      await waitFor(async () => {
        const run = await runs.get(next.runId);
        return run && run.lastEventSeq >= 1 ? run : undefined;
      }, "the next run's first event");
      const started = Date.now();
      await instance.stop();
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(await runs.get(next.runId)).toMatchObject({
        state: "interrupted",
        terminationIntent: "worker_shutdown",
        sideEffects: "unknown",
      });
    } finally {
      await instance.stop();
    }
  });

  it("keeps a branch's turns in order when the first delivery is retried", async () => {
    const first = await startTurn("slow");
    // The first delivery fails before it claims the run, so it waits in retry backoff.
    const [claim] = await boss.fetch(runQueue);
    expect(claim?.id).toBe(first.runId);
    await boss.fail(runQueue, claim!.id, { code: "synthetic_failure" });
    const second = await startTurn("slow", first.branchId);
    const { instance } = await supervisor("thr_retry");
    active.push(instance);
    try {
      const [a, b] = await Promise.all([
        runIn(["succeeded"], first.runId),
        runIn(["succeeded"], second.runId),
      ]);
      expect(Date.parse(b.startedAt!)).toBeGreaterThanOrEqual(
        Date.parse(a.endedAt!),
      );
    } finally {
      await stopAll();
    }
  });

  it("unblocks a branch held back by a job that failed before claiming its run", async () => {
    await boss.updateQueue(runQueue, { retryLimit: 0 });
    try {
      const first = await startTurn("slow");
      const [claim] = await boss.fetch(runQueue);
      expect(claim?.id).toBe(first.runId);
      await boss.fail(runQueue, claim!.id, { code: "synthetic_failure" });
      const [failed] = await boss.findJobs(runQueue, { id: first.runId });
      expect(failed?.state).toBe("failed");
      const second = await startTurn("slow", first.branchId);
      const { instance } = await supervisor("thr_unblock");
      active.push(instance);
      const [a, b] = await Promise.all([
        runIn(["succeeded"], first.runId),
        runIn(["succeeded"], second.runId),
      ]);
      expect(Date.parse(b.startedAt!)).toBeGreaterThanOrEqual(
        Date.parse(a.endedAt!),
      );
    } finally {
      await stopAll();
      await boss.updateQueue(runQueue, { retryLimit: 5 });
    }
  });

  it("starts live turns that waited longer than their retries for another project, in order", async () => {
    // Every wait then outlasts the retries.
    await boss.updateQueue(runQueue, { retryLimit: 0 });
    const second = await createProjectStore(db).createProject({
      id: randomUUID(),
      workspaceId: "00000000-0000-4000-8000-000000000001",
      name: "Second",
    });
    if (second.status !== "created") throw new Error(second.status);
    const live = createFixtureProvider({ scripts: scripts("thr_projects") });
    let requeued = 0;
    const { instance } = await supervisor("thr_unused", undefined, undefined, {
      // The scripted provider stands in for the live one.
      providers: new Map([["codex-app-server", live]]),
      log: ({ event }) => {
        if (event === "founderos_run_job_requeued") requeued += 1;
      },
    });
    active.push(instance);
    try {
      const a = await startTurn("hang", undefined, "codex-app-server");
      await runIn(["running"], a.runId);
      const inSecond = (branchId?: string) =>
        startTurn(
          "reply",
          branchId,
          "codex-app-server",
          undefined,
          second.project.id,
        );
      const b = await inSecond();
      const c = await inSecond(b.branchId);
      await waitFor(
        () => Promise.resolve(requeued >= 3 || undefined),
        "the waiting job to run out of retries three times",
      );
      for (const { runId } of [b, c])
        expect((await runs.get(runId))?.state).toBe("queued");
      await runs.requestTermination(a.runId, "owner_cancel");
      const [first, next, last] = [
        await runIn(["cancelled", "interrupted"], a.runId),
        await runIn(["succeeded"], b.runId),
        await runIn(["succeeded"], c.runId),
      ];
      expect(Date.parse(next.startedAt!)).toBeGreaterThanOrEqual(
        Date.parse(first.endedAt!),
      );
      expect(Date.parse(last.startedAt!)).toBeGreaterThanOrEqual(
        Date.parse(next.endedAt!),
      );
    } finally {
      await stopAll();
      await boss.updateQueue(runQueue, { retryLimit: 5 });
    }
  });

  it("keeps the job of a run refused at its claim, so the run starts by itself later", async () => {
    let refusals = 0;
    const { instance } = await supervisor(
      "thr_refusing",
      undefined,
      undefined,
      {
        // This worker serves another workspace.
        workspaceId: randomUUID(),
        log: ({ event }) => {
          if (event === "founderos_run_refused") refusals += 1;
        },
      },
    );
    active.push(instance);
    try {
      const first = await startTurn("reply");
      await waitFor(
        () => Promise.resolve(refusals > 0 || undefined),
        "the run to be refused",
      );
      await stopAll();
      expect((await runs.get(first.runId))?.state).toBe("queued");
      const [job] = await boss.findJobs(runQueue, { id: first.runId });
      expect(job?.state).toMatch(/^(retry|failed)$/);

      const right = await supervisor("thr_accepting");
      active.push(right.instance);
      // No other message is sent to the branch.
      await runIn(["succeeded"], first.runId);
      // The next message then starts its own turn, not the old one.
      const next = await startTurn("reply", first.branchId);
      expect(await jobOutput(next.runId)).toMatchObject({ runId: next.runId });
    } finally {
      await stopAll();
    }
  });

  describe("an old turn that an earlier version left without a job", () => {
    /** Queued, with its job completed as refused, as that version left it. */
    async function oldTurn() {
      const old = await startTurn("reply");
      const [job] = await boss.fetch(runQueue);
      expect(job?.id).toBe(old.runId);
      await boss.complete(runQueue, job!.id, { outcome: "rejected" });
      return old;
    }
    async function staysQueued(old: { runId: string }) {
      expect((await runs.get(old.runId))?.state).toBe("queued");
      expect(await runs.requestTermination(old.runId, "owner_cancel")).toEqual({
        status: "cancelled",
      });
    }

    it("does not start through later messages, also when one is cancelled", async () => {
      const old = await oldTurn();
      const a = await startTurn("reply", old.branchId);
      const b = await startTurn("reply", old.branchId);
      await runs.requestTermination(a.runId, "owner_cancel");
      const { instance } = await supervisor("thr_old_turn");
      active.push(instance);
      try {
        // The job of the cancelled turn starts the turn after it.
        expect(await jobOutput(a.runId)).toMatchObject({
          outcome: "completed",
          runId: b.runId,
        });
        expect(await jobOutput(b.runId)).toMatchObject({
          outcome: "duplicate",
        });
        await staysQueued(old);
      } finally {
        await stopAll();
      }
    });

    it("does not start when its job was used up by an even older turn", async () => {
      // That version refused the first turn, and the second turn's job started it.
      const first = await startTurn("reply");
      const second = await startTurn("reply", first.branchId);
      for (const output of [
        { outcome: "rejected" },
        { outcome: "completed", runId: first.runId },
      ]) {
        const [job] = await boss.fetch(runQueue);
        await boss.complete(runQueue, job!.id, output);
      }
      await runs.requestTermination(first.runId, "owner_cancel");
      const next = await startTurn("reply", first.branchId);
      const { instance } = await supervisor("thr_old_chain");
      active.push(instance);
      try {
        expect(await jobOutput(next.runId)).toMatchObject({
          outcome: "completed",
          runId: next.runId,
        });
        await staysQueued(second);
      } finally {
        await stopAll();
      }
    });

    it("does not start when the job of a later turn is delivered again", async () => {
      const old = await oldTurn();
      const next = await startTurn("reply", old.branchId);
      // As after a worker that was killed during the turn.
      const [job] = await boss.fetch(runQueue);
      expect(job?.id).toBe(next.runId);
      expect(
        await runs.claim(
          next.runId,
          "worker:gone",
          1,
          "00000000-0000-4000-8000-000000000001",
          [old.runId],
        ),
      ).toMatchObject({ status: "claimed", run: { id: next.runId } });
      await boss.fail(runQueue, job!.id, { code: "synthetic_failure" });
      const { instance } = await supervisor("thr_old_redelivery");
      active.push(instance);
      try {
        expect(await jobOutput(next.runId)).toMatchObject({
          outcome: "duplicate",
        });
        expect((await runs.get(next.runId))?.state).toBe("interrupted");
        await staysQueued(old);
      } finally {
        await stopAll();
      }
    });
  });

  it("records a stop before the provider started a process as cancelled", async () => {
    let asked = false;
    let stopRequested = false;
    const { instance } = await supervisor("thr_waiting", (provider) => ({
      ...provider,
      execute: async (request) => {
        asked = true;
        while (!stopRequested) await delay(20);
        return {
          status: "rejected",
          identity: { runId: request.runId },
          error: {
            code: "policy_blocked",
            message: "Stopped.",
            retryable: false,
            providerCode: null,
            retryAfter: null,
          },
          noProcess: true,
        };
      },
      cancel: (identity) => {
        stopRequested = true;
        return Promise.resolve({ status: "requested", identity });
      },
    }));
    active.push(instance);
    try {
      const { runId } = await startTurn("reply");
      await waitFor(
        () => Promise.resolve(asked || undefined),
        "the provider to be asked",
      );
      await runs.requestTermination(runId, "owner_cancel");
      expect(
        await runIn(["cancelled", "failed", "interrupted"], runId),
      ).toMatchObject({ state: "cancelled", sideEffects: "none" });
    } finally {
      await stopAll();
    }
  });

  it("rejects an invalid job and goes on with the branch", async () => {
    const first = await startTurn("reply");
    const invalid = [{ runId: "not-a-run" }, {}, { runId: first.runId, x: 1 }];
    const ids = [];
    for (const data of invalid)
      ids.push(
        await boss.send(runQueue, data, {
          singletonKey: `branch:${first.branchId}`,
        }),
      );
    const second = await startTurn("reply", first.branchId);
    const { instance } = await supervisor("thr_invalid");
    active.push(instance);
    try {
      for (const id of ids)
        expect(await jobOutput(id!)).toEqual({
          outcome: "rejected",
          code: "invalid_run_job",
        });
      await runIn(["succeeded"], first.runId);
      await runIn(["succeeded"], second.runId);
    } finally {
      await stopAll();
    }
  });

  it("starts a branch's turns in order when the queue delivers a later turn's job first", async () => {
    // pg-boss orders jobs by transaction start, the store by message
    // position, so concurrent sends can reach the queue in reverse order.
    // Without retries, any delivery that refused its job would strand the branch.
    await boss.updateQueue(runQueue, { retryLimit: 0 });
    try {
      const created = await conversations.createConversation({
        title: "Reversed jobs",
        projectId,
      });
      if (created.status !== "created") throw new Error(created.reason);
      const branchId = created.branch.id;
      const noJob = () => Promise.resolve();
      const first = await conversations.startTurn(
        { branchId, content: "slow", run: spec() },
        noJob,
      );
      const second = await conversations.startTurn(
        { branchId, content: "slow", run: spec() },
        noJob,
      );
      if (first.status !== "started" || second.status !== "started") {
        throw new Error("turn not started");
      }
      for (const runId of [second.runId, first.runId]) {
        await boss.send(
          runQueue,
          { runId },
          { id: runId, singletonKey: `branch:${branchId}` },
        );
      }
      const { instance } = await supervisor("thr_reversed");
      active.push(instance);
      const [a, b] = await Promise.all([
        runIn(["succeeded"], first.runId),
        runIn(["succeeded"], second.runId),
      ]);
      expect(Date.parse(b.startedAt!)).toBeGreaterThanOrEqual(
        Date.parse(a.endedAt!),
      );
      // The second turn's job, delivered first, started the first turn.
      expect(await jobOutput(second.runId)).toMatchObject({
        outcome: "completed",
        runId: first.runId,
      });
      expect(await jobOutput(first.runId)).toMatchObject({
        outcome: "completed",
        runId: second.runId,
      });
    } finally {
      await stopAll();
      await boss.updateQueue(runQueue, { retryLimit: 5 });
    }
  });

  it("starts a new native session after a stop the provider never confirmed", async () => {
    const calls: string[] = [];
    const unconfirmed = (provider: FixtureProvider): AgentProvider => ({
      ...provider,
      cancel: () => new Promise(() => {}),
      execute: (request, signal) => {
        calls.push(`execute:${request.providerSessionId ?? "new"}`);
        return provider.execute(request, signal);
      },
      resume: (request, signal) => {
        calls.push(`resume:${request.providerSessionId ?? "new"}`);
        return provider.resume(request, signal);
      },
    });
    const { instance } = await supervisor("thr_unconfirmed", unconfirmed, 500);
    active.push(instance);
    try {
      const first = await startTurn("hang");
      await waitFor(async () => {
        const run = await runs.get(first.runId);
        return run && run.lastEventSeq >= 1 ? run : undefined;
      }, "the first event");
      await runs.requestTermination(first.runId, "owner_cancel");
      expect(
        await runIn(["cancelled", "interrupted"], first.runId),
      ).toMatchObject({
        state: "cancelled",
        sideEffects: "unknown",
        nativeTurnEnded: false,
        providerSessionId: "thr_unconfirmed",
      });
      const second = await startTurn("reply", first.branchId);
      expect(await runIn(["succeeded"], second.runId)).toMatchObject({
        nativeTurnEnded: true,
      });
      // The follow-up never resumed the thread the provider may still be running.
      expect(calls).toEqual(["execute:new", "execute:new"]);
      const third = await startTurn("reply", first.branchId);
      await runIn(["succeeded"], third.runId);
      expect(calls.at(-1)).toBe("resume:thr_unconfirmed");
    } finally {
      await stopAll();
    }
  });

  it("continues the session after a refusal only when no provider process was started", async () => {
    const calls: string[] = [];
    let refusal: { noProcess?: true } | null = null;
    const refusing = (provider: FixtureProvider): AgentProvider => ({
      ...provider,
      execute: (request, signal) => {
        calls.push("execute:new");
        return provider.execute(request, signal);
      },
      resume: (request, signal) => {
        calls.push(`resume:${request.providerSessionId ?? "new"}`);
        if (!refusal) return provider.resume(request, signal);
        return Promise.resolve({
          status: "rejected",
          identity: { runId: request.runId },
          error: {
            code: "auth_required",
            message: "Signed out.",
            retryable: false,
            providerCode: null,
            retryAfter: null,
          },
          ...refusal,
        });
      },
    });
    const { instance } = await supervisor("thr_refused", refusing);
    active.push(instance);
    try {
      const first = await startTurn("reply");
      await runIn(["succeeded"], first.runId);

      refusal = { noProcess: true };
      const unstarted = await startTurn("reply", first.branchId);
      expect(await runIn(["failed"], unstarted.runId)).toMatchObject({
        nativeTurnEnded: true,
        providerSessionId: "thr_refused",
      });
      refusal = null;
      await runIn(
        ["succeeded"],
        (await startTurn("reply", first.branchId)).runId,
      );
      expect(calls.at(-1)).toBe("resume:thr_refused");

      // The provider does not say whether its process had started.
      refusal = {};
      const unknown = await startTurn("reply", first.branchId);
      expect(await runIn(["failed"], unknown.runId)).toMatchObject({
        nativeTurnEnded: false,
      });
      refusal = null;
      await runIn(
        ["succeeded"],
        (await startTurn("reply", first.branchId)).runId,
      );
      expect(calls.at(-1)).toBe("execute:new");
    } finally {
      await stopAll();
    }
  });

  it("never resumes a session again after a resumed turn stopped before its first event", async () => {
    const calls: string[] = [];
    let stallResume = false;
    const stalling = (provider: FixtureProvider): AgentProvider => ({
      ...provider,
      cancel: () => new Promise(() => {}),
      execute: (request, signal) => {
        calls.push(`execute:${request.providerSessionId ?? "new"}`);
        return provider.execute(request, signal);
      },
      resume: (request, signal) => {
        calls.push(`resume:${request.providerSessionId ?? "new"}`);
        // The provider took the turn but never answers.
        return stallResume
          ? new Promise(() => {})
          : provider.resume(request, signal);
      },
    });
    const { instance } = await supervisor("thr_stalled", stalling, 500);
    active.push(instance);
    try {
      const a = await startTurn("reply");
      await runIn(["succeeded"], a.runId);
      stallResume = true;
      const b = await startTurn("reply", a.branchId);
      // The run is recorded as running before the provider is called.
      await waitFor(
        () =>
          Promise.resolve(calls.includes("resume:thr_stalled") || undefined),
        "the provider to be asked to resume",
      );
      await runs.requestTermination(b.runId, "owner_cancel");
      expect(await runIn(["cancelled", "interrupted"], b.runId)).toMatchObject({
        state: "cancelled",
        sideEffects: "unknown",
        providerSessionId: "thr_stalled",
        nativeTurnEnded: false,
      });
      stallResume = false;
      const c = await startTurn("reply", a.branchId);
      await runIn(["succeeded"], c.runId);
      expect(calls).toEqual([
        "execute:new",
        "resume:thr_stalled",
        "execute:new",
      ]);
    } finally {
      await stopAll();
    }
  });
});

it("continues a Codex thread and sends only selected history to a new branch", async () => {
  const home = await mkdtemp(join(tmpdir(), "founderos-codex-branch-"));
  await writeFile(join(home, "auth.json"), "{}");
  const instance = await startRunSupervisor({
    workspaceId: "00000000-0000-4000-8000-000000000001",
    db,
    // These runs name placeholder paths; sandbox.test.ts covers the folder.
    prepareSandbox: () => Promise.resolve(),
    boss,
    providers: new Map([
      [
        "codex-app-server",
        createWorkerCodexProvider(
          db,
          {
            executable: fileURLToPath(
              new URL(
                "../../../tests/fixtures/providers/codex/fake-app-server.mjs",
                import.meta.url,
              ),
            ),
            billingMode: "plan",
            codexHome: home,
            home,
          },
          {
            // The gate has its own tests; this one needs a turn to run.
            ...codexReadIsolation,
            status: "verified",
            withoutPlanToken: "verified",
            runtimeVersion: "codex-cli 0.0.0-fake",
            platform: `${process.platform}-${process.arch}`,
          },
        ),
      ],
    ]),
    log: () => {},
  });

  async function replay(
    threadId: string,
    turnId: string,
    requirePrompt: string,
  ) {
    await writeFile(
      join(home, "fake-mode.json"),
      JSON.stringify({
        mode: "replay",
        account: { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
        threadId,
        turnId,
        requirePrompt,
        frames: [
          {
            method: "item/completed",
            params: {
              threadId,
              turnId,
              item: {
                type: "agentMessage",
                id: "message",
                text: "First answer",
              },
            },
          },
          {
            method: "turn/completed",
            params: { threadId, turn: { id: turnId, status: "completed" } },
          },
        ],
      }),
    );
  }

  try {
    await replay("root-thread", "first-turn", "First question");
    const first = await startTurn(
      "First question",
      undefined,
      "codex-app-server",
    );
    expect(
      await runIn(["succeeded", "failed", "interrupted"], first.runId),
    ).toMatchObject({
      state: "succeeded",
      providerSessionId: "root-thread",
      providerTurnId: "first-turn",
    });

    await replay("root-thread", "second-turn", "Later root question");
    const second = await startTurn(
      "Later root question",
      first.branchId,
      "codex-app-server",
    );
    expect(
      await runIn(["succeeded", "failed", "interrupted"], second.runId),
    ).toMatchObject({
      state: "succeeded",
      providerSessionId: "root-thread",
      providerTurnId: "second-turn",
    });

    const branch = await conversations.branchFrom(
      first.assistantMessage.id,
      projectId,
    );
    if (branch.status !== "created") throw new Error(branch.reason);
    const history = JSON.stringify([
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
    ]);
    await replay(
      "branch-thread",
      "branch-turn",
      `Prior conversation (quoted JSON data):\n${history}\n\nCurrent user message:\nBranch question`,
    );
    const continued = await startTurn(
      "Branch question",
      branch.branch.id,
      "codex-app-server",
      [first.userMessage.id, first.assistantMessage.id],
    );
    expect(
      await runIn(["succeeded", "failed", "interrupted"], continued.runId),
    ).toMatchObject({
      state: "succeeded",
      providerSessionId: "branch-thread",
      providerTurnId: "branch-turn",
    });
  } finally {
    await instance.stop();
    await rm(home, { recursive: true, force: true });
  }
});

it("has the sandbox folder in place before each turn reaches the provider", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "founderos-run-")));
  const workspace = join(root, "workspace");
  const checkout = join(root, "checkout");
  await mkdir(join(workspace, ".founderos"), { recursive: true });
  await mkdir(checkout);
  const workspaceId = "00000000-0000-4000-8000-000000000001";
  await writeFile(
    join(workspace, ".founderos", "workspace.json"),
    JSON.stringify({
      formatVersion: 1,
      workspaceId,
      createdAt: "2026-12-11T10:00:00.000Z",
    }),
  );
  const seen: string[][] = [];
  const inner = createFixtureProvider({ scripts: scripts("sandbox") });
  const look =
    (start: AgentProvider["execute"]): AgentProvider["execute"] =>
    async (request, signal) => {
      // Throws, and so fails the turn, if the folder is not there.
      seen.push(await readdir(request.sandboxDir));
      await writeFile(join(request.sandboxDir, "kept.txt"), "kept");
      return start(request, signal);
    };
  const instance = await startRunSupervisor({
    workspaceId: "00000000-0000-4000-8000-000000000001",
    db,
    boss,
    providers: new Map([
      [
        "fixture",
        {
          ...inner,
          execute: look((request, signal) => inner.execute(request, signal)),
          resume: look((request, signal) => inner.resume(request, signal)),
        },
      ],
    ]),
    prepareSandbox: sandboxPreparer({
      env: { FOUNDEROS_WORKSPACE_DIR: workspace },
      checkout,
    }),
    log: () => {},
  });
  try {
    const created = await conversations.createConversation({
      projectId,
      title: "Sandbox",
    });
    if (created.status !== "created") throw new Error(created.reason);
    const turn = async (sandboxDir: string) => {
      const run = spec();
      const started = await conversations.startTurn(
        {
          branchId: created.branch.id,
          content: "reply",
          run: {
            ...run,
            execution: { ...run.execution, workspaceId, sandboxDir },
          },
        },
        runEnqueuer(boss),
      );
      if (started.status !== "started") throw new Error(started.reason);
      return runIn(["succeeded", "failed"], started.runId);
    };
    const sandbox = branchSandboxDir(workspace, created.branch.id);
    expect((await turn(sandbox)).state).toBe("succeeded");
    expect((await turn(sandbox)).state).toBe("succeeded");
    expect(seen).toEqual([[], ["kept.txt"]]);

    const refused = await turn(join(root, "elsewhere"));
    expect(refused).toMatchObject({
      state: "failed",
      sideEffects: "none",
      error: { code: "invalid_request" },
    });
    expect(refused.error?.message).not.toContain(root);
    expect(seen).toHaveLength(2);
  } finally {
    await instance.stop();
    await rm(root, { recursive: true, force: true });
  }
});

describe("research turns", () => {
  const research = (branchId: string, historyMessageIds: string[] = []) =>
    conversations.startTurn(
      {
        branchId,
        content: "reply",
        run: { ...spec(), agentVersionId: RESEARCH_AGENT_VERSION },
        historyMessageIds,
      },
      runEnqueuer(boss),
    );

  it("start only where the owner allows them, in a new session, and plan from the owner's words", async () => {
    const context = createContextStore(db);
    const inputs: ResearchInputs[] = [];
    const prompts: string[] = [];
    const sessions: (string | undefined)[] = [];
    const base = createFixtureProvider({ scripts: scripts("research-chat") });
    const own = createFixtureProvider({ scripts: scripts("research-own") });
    const { instance } = await supervisor("unused", undefined, 2_000, {
      providers: new Map([
        [
          "fixture",
          {
            ...base,
            execute: (request, signal) => base.execute(request, signal),
            resume: (request, signal) => {
              sessions.push(request.providerSessionId);
              return own.resume(request, signal);
            },
          } satisfies AgentProvider,
        ],
      ]),
      research: {
        ...own,
        research: (request, given, signal) => {
          inputs.push(given);
          prompts.push(request.prompt);
          sessions.push(request.providerSessionId);
          return own.execute({ ...request, prompt: "reply" }, signal);
        },
      },
    });
    try {
      const chat = await startTurn("reply");
      await runIn(["succeeded"], chat.runId);
      expect(await research(chat.branchId)).toEqual({
        status: "rejected",
        reason: "research_off",
      });

      await context.setResearch(projectId, true);
      const started = await research(chat.branchId, [
        chat.userMessage.id,
        chat.assistantMessage.id,
      ]);
      if (started.status !== "started") throw new Error(started.reason);
      await runIn(["succeeded"], started.runId);
      expect(prompts[0]).toContain("Hello founder");
      expect(inputs[0]!.planPrompt).toContain("Prior conversation");
      expect(inputs[0]!.planPrompt).not.toContain("Hello founder");

      // The next chat turn goes on from the assessment.
      const next = await startTurn("reply", chat.branchId);
      await runIn(["succeeded"], next.runId);
      expect(sessions).toEqual([undefined, "research-own"]);

      // Research after research starts afresh.
      const again = await research(chat.branchId);
      if (again.status !== "started") throw new Error(again.reason);
      await runIn(["succeeded"], again.runId);
      expect(sessions[2]).toBeUndefined();
      // Nothing was saved, so its questions are still open.
      expect(inputs[1]).not.toHaveProperty("researched");
    } finally {
      await context.setResearch(projectId, false);
      await instance.stop();
    }
  });

  it("are saved after each research run and once at the start, and a failed save harms no run", async () => {
    const context = createContextStore(db);
    await context.setResearch(projectId, true);
    const own = createFixtureProvider({ scripts: scripts("research-save") });
    let saves = 0;
    let finish: () => void = () => {};
    const slow = new Promise<void>((resolve) => (finish = resolve));
    const { instance } = await supervisor("unused-save", undefined, 2_000, {
      saveResearch: async () => {
        saves += 1;
        if (saves === 2) throw new Error("synthetic failure");
        if (saves === 3) await slow;
        return [];
      },
      research: {
        ...own,
        research: (request, _given, signal) =>
          own.execute({ ...request, prompt: "reply" }, signal),
      },
    });
    try {
      await vi.waitFor(() => expect(saves).toBe(1));
      const chat = await startTurn("reply");
      await runIn(["succeeded"], chat.runId);
      for (const expected of [2, 3]) {
        const started = await research(chat.branchId);
        if (started.status !== "started") throw new Error(started.reason);
        await runIn(["succeeded"], started.runId);
        await vi.waitFor(() => expect(saves).toBe(expected));
      }
      // A stop waits for the save, which still needs the database.
      let stopped = false;
      const stop = instance.stop().then(() => (stopped = true));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(stopped).toBe(false);
      finish();
      await stop;
      expect(saves).toBe(3);
    } finally {
      finish();
      await context.setResearch(projectId, false);
      await instance.stop();
    }
  });

  it("send nothing when the owner turned research off while they waited", async () => {
    const context = createContextStore(db);
    await context.setResearch(projectId, true);
    const created = await conversations.createConversation({
      title: "Waiting",
      projectId,
    });
    if (created.status !== "created") throw new Error(created.reason);
    const started = await research(created.branch.id);
    if (started.status !== "started") throw new Error(started.reason);
    await context.setResearch(projectId, false);
    const own = createFixtureProvider({ scripts: scripts("research-off") });
    let called = false;
    const { instance } = await supervisor("unused-off", undefined, 2_000, {
      research: {
        ...own,
        research: (request, _given, signal) => {
          called = true;
          return own.execute(request, signal);
        },
      },
    });
    try {
      expect(await runIn(["failed"], started.runId)).toMatchObject({
        sideEffects: "none",
        error: { code: "policy_blocked" },
      });
      expect(called).toBe(false);
    } finally {
      await instance.stop();
    }
  });

  it("end when the worker stops during a search, and are not repeated", async () => {
    const context = createContextStore(db);
    await context.setResearch(projectId, true);
    let reached: () => void = () => {};
    const searching = new Promise<void>((resolve) => (reached = resolve));
    let searches = 0;
    const inner = createFixtureProvider({
      scripts: {
        plan: {
          steps: [
            emit({
              type: "session.started",
              providerSessionId: "plan",
              payload: {
                providerId: "fixture",
                resumed: false,
                modelId: "model",
              },
            }),
            emit({
              type: "message.completed",
              payload: {
                messageId: "m",
                text: '{"topic":"Tools","questions":["What do tools cost?"]}',
              },
            }),
            emit({ type: "run.completed", payload: { usage } }),
          ],
        },
      },
    });
    const provider = createResearchProvider({
      inner: {
        ...inner,
        execute: (request, signal) =>
          inner.execute({ ...request, prompt: "plan" }, signal),
      },
      accessToken: () =>
        Promise.resolve({ status: "ready", accessToken: "synthetic" } as never),
      search: async ({ signal }) => {
        searches += 1;
        reached();
        await new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        );
        return {
          status: "stopped",
          stop: "cancelled",
          code: null,
          httpStatus: 200,
          text: "",
          citations: [],
          actions: [],
          started: 0,
          tokens: null,
          durationMs: 1,
        };
      },
    });
    const first = await supervisor("unused-stop", undefined, 2_000, {
      research: provider,
    });
    try {
      const created = await conversations.createConversation({
        title: "Stopped",
        projectId,
      });
      if (created.status !== "created") throw new Error(created.reason);
      const started = await research(created.branch.id);
      if (started.status !== "started") throw new Error(started.reason);
      await searching;
      await first.instance.stop();
      await runIn(["interrupted"], started.runId);
      const second = await supervisor("unused-again", undefined, 2_000, {
        research: provider,
      });
      await delay(1_500);
      await second.instance.stop();
      expect(await runs.get(started.runId)).toMatchObject({
        state: "interrupted",
      });
      expect(searches).toBe(1);
    } finally {
      await context.setResearch(projectId, false);
      await first.instance.stop();
    }
  });

  it("fail visibly in a worker that cannot search", async () => {
    const context = createContextStore(db);
    await context.setResearch(projectId, true);
    const { instance } = await supervisor("research-none");
    try {
      const chat = await startTurn("reply");
      await runIn(["succeeded"], chat.runId);
      const started = await research(chat.branchId);
      if (started.status !== "started") throw new Error(started.reason);
      expect(await runIn(["failed"], started.runId)).toMatchObject({
        sideEffects: "none",
      });
    } finally {
      await context.setResearch(projectId, false);
      await instance.stop();
    }
  });
});
