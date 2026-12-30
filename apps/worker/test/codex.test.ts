import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  toApprovalRequestedEvent,
  type ApprovalRecord,
  type ApprovalStore,
  type ApprovalStoreRejection,
} from "@founderos/agents";
import {
  CONTRACT_VERSION,
  UNKNOWN_USAGE,
  billingStatusAfterError,
  checkRunEventStream,
  codexFailureSentences,
  type AgentEvent,
  type AgentRequest,
  type ApprovalDecision,
  codexReadIsolation,
} from "@founderos/providers";
import { afterEach, expect, it, vi } from "vitest";
import { createCodexAdapter } from "../src/codex/adapter.js";
import { processTreeDir } from "../src/codex/process-tree.js";

const fixtures = fileURLToPath(
  new URL("../../../tests/fixtures/providers/codex/", import.meta.url),
);
const lifecycle = join(fixtures, "lifecycle");
const dirs: string[] = [];
const account = { account: { type: "chatgpt" }, requiresOpenaiAuth: true };
const controller = new AbortController();

type TranscriptMessage = {
  /** The replay server waits this long before the next frame. */
  pauseMs?: number;
  id?: number | string;
  method?: string;
  params?: {
    threadId?: string;
    turn?: { id: string };
    item?: { type: string; status: string };
    willRetry?: boolean;
  };
  result?: Record<string, unknown>;
  error?: unknown;
};
type Entry = { dir: "in" | "out"; msg: TranscriptMessage };
type Frame = TranscriptMessage | "exit" | "approval" | "interrupt";

/** The commands that the fake servers of these folders started and that still run. */
async function runningChildren(homes: string[]) {
  const lists = await Promise.all(
    homes.map((home) =>
      readFile(join(home, "fake-children.pid"), "utf8").catch(
        (cause: NodeJS.ErrnoException) => {
          // Most fake servers start no command.
          if (cause.code === "ENOENT") return "";
          throw cause;
        },
      ),
    ),
  );
  return lists
    .flatMap((list) => list.split("\n").filter(Boolean).map(Number))
    .filter((pid) => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    });
}

afterEach(async () => {
  // The adapter ends a server's commands after the run's last event. A test
  // process that exits before that leaves them running.
  await vi.waitFor(
    async () => expect(await runningChildren(dirs)).toEqual([]),
    { timeout: 8_000 },
  );
  await Promise.all(
    // A closed server's record may still be written meanwhile.
    dirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })),
  );
});

async function setup(
  config: Record<string, unknown> | ((home: string) => Record<string, unknown>),
  adapterOptions?: {
    healthCacheMs?: number;
    /** The limit for one answer of a provider process, read as each starts. */
    timeoutMs?: number;
    /** Holds the answer to an approval request back. */
    recordDelayMs?: number;
    /** How long an approval stays valid, instead of what the adapter asks for. */
    expiresInMs?: number;
    /** A HOME for the provider process that is not its Codex home. */
    processHome?: string;
  },
) {
  const home = await mkdtemp(join(tmpdir(), "founderos-adapter-"));
  dirs.push(home);
  await writeFile(join(home, "auth.json"), "{}");
  await writeFile(
    join(home, "fake-mode.json"),
    JSON.stringify({
      mode: "replay",
      account,
      ...(typeof config === "function" ? config(home) : config),
    }),
  );
  const records = new Map<string, ApprovalRecord>();
  const approvals: Pick<
    ApprovalStore,
    "request" | "get" | "consume" | "revoke"
  > = {
    request(input) {
      const now = new Date();
      const approval: ApprovalRecord = {
        ...input,
        preview: input.preview ?? null,
        subjectKind: "provider_request",
        id: randomUUID(),
        state: "pending",
        storedState: "pending",
        consumedAt: null,
        expiresAt: new Date(
          now.getTime() + (adapterOptions?.expiresInMs ?? input.expiresInMs),
        ).toISOString(),
        requestedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      records.set(approval.id, approval);
      const answer = { status: "requested" as const, approval };
      return new Promise((done) =>
        setTimeout(() => done(answer), adapterOptions?.recordDelayMs ?? 0),
      );
    },
    get(id) {
      const approval = records.get(id);
      return Promise.resolve(approval ? { ...approval } : null);
    },
    consume(binding) {
      const approval = records.get(binding.approvalId);
      const refuse = (reason: ApprovalStoreRejection) =>
        Promise.resolve({ status: "rejected" as const, reason });
      if (!approval) return refuse("not_found");
      if (approval.state === "revoked" || approval.state === "consumed")
        return refuse(approval.state);
      if (approval.state !== "approved") return refuse("not_approved");
      if (approval.actionHash !== binding.actionHash)
        return refuse("action_hash_mismatch");
      approval.state = "consumed";
      return Promise.resolve({ status: "consumed", approval });
    },
    revoke(id) {
      const approval = records.get(id);
      if (!approval)
        return Promise.resolve({ status: "rejected", reason: "not_found" });
      approval.state = "revoked";
      return Promise.resolve({ status: "revoked", approval });
    },
  };
  const provider = createCodexAdapter({
    readIsolation: {
      ...codexReadIsolation,
      status: "verified",
      withoutPlanToken: "verified",
      runtimeVersion: "codex-cli 0.0.0-fake",
      platform: `${process.platform}-${process.arch}`,
    },
    billingMode: "plan",
    home: adapterOptions?.processHome ?? home,
    codexHome: home,
    approvals,
    executable: join(fixtures, "fake-app-server.mjs"),
    // Generous, for a busy machine: only a test of the limit itself sets it.
    get timeoutMs() {
      return adapterOptions?.timeoutMs ?? 10_000;
    },
    ...(adapterOptions?.healthCacheMs !== undefined
      ? { healthCacheMs: adapterOptions.healthCacheMs }
      : {}),
  });
  const request: AgentRequest = {
    contractVersion: CONTRACT_VERSION,
    runId: randomUUID(),
    workspaceId: "workspace",
    projectId: "00000000-0000-4000-8000-000000000002",
    agentVersionId: "agent",
    skillVersionIds: [],
    policyVersionId: "policy",
    contextManifestId: "manifest",
    billingMode: "plan",
    sandboxDir: home,
    prompt: "Say hello.",
    tools: [],
    limits: {
      maxDurationMs: 30_000,
      maxToolCalls: 10,
      maxOutputBytes: 64 * 1024,
    },
  };
  const log = () => readFile(join(home, "fake-methods.log"), "utf8");
  return { provider, request, records, approvals, log, home };
}

async function collect(stream: AsyncIterable<AgentEvent>) {
  const events: AgentEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function expectedTypes(frames: Frame[], terminal: string) {
  const expected = ["session.started"];
  for (const msg of frames) {
    if (typeof msg === "string") continue;
    const item = msg.params?.item;
    if (msg.id !== undefined) expected.push("approval.requested");
    else if (msg.method === "item/agentMessage/delta")
      expected.push("message.delta");
    else if (msg.method === "thread/tokenUsage/updated")
      expected.push("usage.updated");
    else if (
      msg.method === "item/started" &&
      (item?.type === "commandExecution" || item?.type === "fileChange")
    )
      expected.push("tool.requested");
    else if (msg.method === "item/completed" && item?.type === "agentMessage")
      expected.push("message.completed");
    else if (
      msg.method === "item/completed" &&
      (item?.type === "commandExecution" || item?.type === "fileChange")
    )
      expected.push(
        item.status === "completed" ? "tool.completed" : "tool.failed",
      );
    else if (msg.method === "error" && msg.params?.willRetry)
      expected.push("warning");
    else if (msg.method === "serverRequest/resolved")
      expected.push("approval.resolved");
  }
  return [...expected, terminal];
}

/** What single recordings must show beyond the order of their events. */
function expectOutcome(name: string, position: number, events: AgentEvent[]) {
  const types = events.map((event) => event.type);
  const last = events.at(-1)!;
  const resolved = events.find((event) => event.type === "approval.resolved");
  if (types.includes("approval.requested")) {
    expect(resolved?.payload).toMatchObject({
      outcome: name.includes("accept") ? "approved" : "denied",
      resolvedBy: "owner",
    });
  }
  switch (name) {
    case "stream-followup.json":
      if (position === 0)
        expect(
          types.filter((type) => type === "message.delta").length,
        ).toBeGreaterThan(1);
      break;
    case "harmless-tool.json":
      expect(types).toContain("tool.requested");
      expect(types).toContain("tool.completed");
      expect(types).not.toContain("approval.requested");
      break;
    case "interrupt.json":
      expect(last.payload).toMatchObject({
        cause: "cancel_requested",
        sideEffects: "none",
      });
      break;
    case "process-exit.json":
      expect(last.payload).toMatchObject({
        cause: "process_exited",
        sideEffects: "unknown",
      });
      break;
    case "auth-missing.json":
    case "auth-revoked.json": {
      const warnings = events.filter((event) => event.type === "warning");
      expect(warnings.length).toBeGreaterThan(0);
      // Only an HTTP 401 makes these native codes a sign-in problem.
      for (const { payload } of warnings)
        expect(payload.code).toBe("retry_auth_required");
      if (last.type !== "run.failed") throw new Error("Expected a failure.");
      expect(last.payload.error).toMatchObject({
        code: "auth_required",
        providerCode: "httpConnectionFailed",
        retryable: false,
      });
      expect(billingStatusAfterError(last.payload.error)).toBe(
        "sign_in_required",
      );
      break;
    }
    case "approval-accept.json":
      // Redacted usage stays unknown, never zero.
      expect(last.payload).toEqual({ usage: UNKNOWN_USAGE });
      break;
    case "file-approval-accept.json": {
      if (last.type !== "run.completed") throw new Error("Expected success.");
      const { tokens, cost } = last.payload.usage;
      expect(cost).toEqual({ status: "unknown" });
      if (tokens.status !== "reported") throw new Error("Expected usage.");
      expect(tokens.scope).toBe("turn");
      expect(tokens.totalTokens).toBe(tokens.inputTokens + tokens.outputTokens);
      expect(tokens.cachedInputTokens).toBeLessThanOrEqual(tokens.inputTokens);
      break;
    }
  }
}

for (const name of (await readdir(lifecycle)).filter((file) =>
  file.endsWith(".json"),
)) {
  it(`replays ${name} through stdio`, async () => {
    const { transcript } = JSON.parse(
      await readFile(join(lifecycle, name), "utf8"),
    ) as { transcript: Entry[] };
    const accountRead = transcript.find(
      (entry) => entry.dir === "out" && entry.msg.method === "account/read",
    );
    const accountResult =
      accountRead &&
      transcript.find(
        (entry) =>
          entry.dir === "in" &&
          entry.msg.id === accountRead.msg.id &&
          entry.msg.result,
      )?.msg.result;
    if (name === "account.json" || name === "token-refresh.json") {
      const { provider, log, home } = await setup({
        account: accountResult ?? account,
      });
      const health = await provider.health();
      expect(health.auth.status).toBe("signed_in");
      expect(JSON.stringify(health)).not.toContain(home);
      expect(await log()).toContain("account/read");
      return;
    }
    if (name === "abrupt-disconnect.json") {
      const { provider, request, log } = await setup({
        exit: "account/read",
      });
      expect(await provider.execute(request, controller.signal)).toMatchObject({
        status: "rejected",
        error: {
          code: "temporarily_unavailable",
          message: "The Codex App Server connection ended.",
        },
      });
      expect(await log()).not.toContain("turn/start");
      return;
    }
    if (name === "protocol-errors.json") {
      const resumeError = transcript.find(
        (entry) => entry.dir === "in" && entry.msg.id === 7,
      )?.msg.error;
      const { provider, request, log } = await setup({ resumeError });
      expect(
        await provider.resume(
          { ...request, providerSessionId: "missing" },
          controller.signal,
        ),
      ).toMatchObject({ status: "rejected" });
      expect(await log()).not.toContain("turn/start");
      return;
    }
    if (name === "auth-missing.json" || name === "auth-revoked.json") {
      const { provider, request, log } = await setup({
        account: accountResult,
      });
      expect(await provider.execute(request, controller.signal)).toMatchObject({
        status: "rejected",
        error: { code: "auth_required" },
      });
      expect(await log()).not.toContain("turn/start");
      // The recorded turn follows: a sign-in can also be lost after the check.
    }

    const starts = transcript.flatMap((entry, index) =>
      entry.dir === "in" && entry.msg.method === "turn/started" ? [index] : [],
    );
    expect(starts.length).toBeGreaterThanOrEqual(
      name === "stream-followup.json" ? 2 : 1,
    );
    expect(
      new Set(starts.map((start) => transcript[start]!.msg.params!.threadId))
        .size,
    ).toBe(1);
    for (const [position, start] of starts.entries()) {
      const { threadId, turn } = transcript[start]!.msg.params!;
      const end = transcript.findIndex(
        (entry, index) =>
          index > start &&
          entry.dir === "in" &&
          entry.msg.method === "turn/completed",
      );
      const approval = name.includes("accept") ? "approve_once" : "deny";
      const interrupt = name === "interrupt.json";
      const frames: Frame[] = [];
      for (const entry of transcript.slice(
        start + 1,
        end === -1 ? starts[position + 1] : end + 1,
      )) {
        if (entry.dir === "out") {
          if (entry.msg.method === "turn/interrupt") frames.push("interrupt");
          continue;
        }
        if (!entry.msg.method) continue;
        frames.push(entry.msg);
        if (entry.msg.id !== undefined) frames.push("approval");
      }
      expect(end === -1).toBe(name === "process-exit.json");
      if (end === -1) frames.push("exit");
      const asked = frames.flatMap((frame) =>
        typeof frame !== "string" && frame.id !== undefined ? [frame.id] : [],
      );
      expect(asked).toHaveLength(
        /approval-(accept|deny)/.test(name) && !name.startsWith("permission")
          ? 1
          : 0,
      );
      const { provider, records, request, home, log } = await setup({
        frames,
        threadId,
        turnId: turn?.id,
        fragment: position === 0,
        wideApprovalIds: name === "approval-deny.json",
      });
      const resume = position > 0 || name === "restart-resume.json";
      const result = resume
        ? await provider.resume(
            { ...request, providerSessionId: threadId },
            controller.signal,
          )
        : await provider.execute(request, controller.signal);
      expect(result.status).toBe("started");
      if (result.status !== "started") throw new Error("Replay did not start.");
      const events: AgentEvent[] = [];
      for await (const event of result.events) {
        events.push(event);
        if (event.type === "session.started" && interrupt) {
          expect(await provider.cancel(result.identity)).toMatchObject({
            status: "requested",
          });
        }
        if (event.type === "approval.requested") {
          const record = records.get(event.payload.approvalId)!;
          expect(record.providerRequestId).toBe(
            name === "approval-deny.json"
              ? "n:9223372036854775807"
              : `n:${asked[0]}`,
          );
          expect(record.kind).toBe(
            name.startsWith("file") ? "file_change" : "command",
          );
          const decision: ApprovalDecision = {
            contractVersion: CONTRACT_VERSION,
            runId: event.runId,
            providerSessionId: event.providerSessionId,
            providerTurnId: event.providerTurnId,
            actionHash: event.payload.actionHash,
            providerRequestId: event.payload.providerRequestId,
            approvalId: record.id,
            decision: approval,
            decidedAt: record.updatedAt,
          };
          expect(
            await provider.respondToApproval(event, decision),
          ).toMatchObject({ status: "rejected" });
          if (name === "approval-accept.json") {
            // The recording answers a wrong ID first, which Codex ignored.
            const stray = transcript.find(
              ({ dir, msg }) => dir === "out" && typeof msg.id === "string",
            )!.msg.id;
            expect(
              await provider.respondToApproval(event, {
                ...decision,
                providerRequestId: `s:${stray}`,
              }),
            ).toMatchObject({ status: "rejected", reason: "request_mismatch" });
          }
          record.state = approval === "approve_once" ? "approved" : "denied";
          expect(
            await provider.respondToApproval(event, decision),
          ).toMatchObject({ status: "delivered" });
          expect(
            await provider.respondToApproval(event, decision),
          ).toMatchObject({ status: "rejected" });
        }
      }
      expect(checkRunEventStream(events)).toEqual({ ok: true });
      expect(events.map((event) => event.type)).toEqual(
        expectedTypes(
          frames,
          interrupt || end === -1
            ? "run.interrupted"
            : name.startsWith("auth-")
              ? "run.failed"
              : "run.completed",
        ),
      );
      expect(events[0]).toMatchObject({ payload: { resumed: resume } });
      expectOutcome(name, position, events);
      expect(JSON.stringify(events)).not.toContain(home);
      if (events.some((event) => event.type === "approval.requested")) {
        const writes = (await log())
          .split("\n")
          .filter((line) => line.startsWith("{"));
        if (name === "approval-deny.json") {
          expect(writes[0]).toContain('"id":9223372036854775807');
        }
        // The same answer, to the same request, as in the recording.
        const recorded = transcript.find(
          ({ dir, msg }) => dir === "out" && msg.id === asked[0] && msg.result,
        )!.msg.result;
        expect(recorded).toEqual({
          decision: approval === "approve_once" ? "accept" : "decline",
        });
        expect(writes).toHaveLength(1);
        expect(JSON.parse(writes[0]!)).toMatchObject({
          ...(name === "approval-deny.json" ? {} : { id: asked[0] }),
          result: recorded,
        });
      }
      if (resume) expect(await log()).toContain(`thread/resume ${threadId}`);
    }
  }, 30_000);
}

it.each(["drop", "exit"] as const)(
  "reports uncertain side effects when turn/start ends with %s",
  async (mode) => {
    const { provider, request } = await setup(
      { threadId: "thread", [mode]: "turn/start" },
      mode === "drop" ? { timeoutMs: 2000 } : {},
    );
    const result = await provider.execute(request, controller.signal);
    if (result.status !== "started")
      throw new Error("Expected an uncertain start.");
    const events = await collect(result.events);
    expect(events).toMatchObject([
      {
        type: "run.interrupted",
        payload: {
          cause: mode === "drop" ? "timeout" : "process_exited",
          sideEffects: "unknown",
        },
      },
    ]);
  },
);

it.each([
  [
    "a permission request",
    { id: 1, method: "item/permissions/requestApproval" },
    "approval_kind_unsupported",
    "policy_blocked",
  ],
  [
    "an ID that cannot be encoded",
    {
      id: "request ".repeat(20),
      method: "item/commandExecution/requestApproval",
    },
    "request_id_unrepresentable",
    "invalid_payload",
  ],
])(
  "interrupts a turn that sends %s without answering it",
  async (_name, message, reason, code) => {
    const { events, records, log } = await run([
      {
        method: "item/started",
        params: { ...thread, item: { type: "commandExecution", id: "tool" } },
      },
      {
        ...message,
        params: { ...thread, itemId: "tool", command: "ls", cwd: "/sandbox" },
      },
      "interrupt",
      turnDone("interrupted"),
    ]);
    expect(await collect(events)).toMatchObject([
      { type: "session.started" },
      { type: "tool.requested" },
      { type: "warning", payload: { code: `approval_${reason}` } },
      {
        type: "run.failed",
        payload: { error: { code, retryable: false }, sideEffects: "possible" },
      },
    ]);
    expect(records.size).toBe(0);
    expect(await log()).toContain("turn/interrupt");
    expect(await log()).not.toContain('"decision"');
  },
);

it("refuses a launcher that reports a different Codex home", async () => {
  const { provider, request, log } = await setup({ reportedHome: tmpdir() });
  expect(await provider.execute(request, controller.signal)).toMatchObject({
    status: "rejected",
  });
  expect(await log()).not.toContain("account/read");
});

it("redacts the configured Codex home even across text deltas", async () => {
  const threadId = "thread";
  const turnId = "turn";
  const { provider, request, home } = await setup((home) => {
    const split = Math.floor(home.length / 2);
    return {
      threadId,
      turnId,
      frames: [
        ...[home.slice(0, split), home.slice(split)].map((delta) => ({
          method: "item/agentMessage/delta",
          params: { threadId, turnId, itemId: "message", delta },
        })),
        {
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: { type: "agentMessage", id: "message", text: home },
          },
        },
        {
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        },
      ],
    };
  });
  const result = await provider.execute(request, controller.signal);
  if (result.status !== "started") throw new Error("Expected a started run.");
  const events = await collect(result.events);
  expect(
    events.filter((event) => event.type === "message.delta"),
  ).toMatchObject([{ payload: { text: "[Codex home]" } }]);
  expect(
    events.find((event) => event.type === "message.completed"),
  ).toMatchObject({ payload: { text: "[Codex home]" } });
  expect(JSON.stringify(events)).not.toContain(home);
});

it.each([
  ["usageLimitExceeded", "usage_limit", "usage_limited"],
  ["modelNotFound", "model_not_found", "unknown"],
])(
  "reports an explicit turn refusal (%s) and keeps its billing state",
  async (codexErrorInfo, code, billingStatus) => {
    const { provider, request, home } = await setup({
      threadId: "thread",
      turnError: {
        code: -32000,
        message: "private runtime details",
        data: { codexErrorInfo },
      },
    });
    const result = await provider.execute(request, controller.signal);
    expect(result).toMatchObject({ status: "rejected", error: { code } });
    expect(JSON.stringify(result)).not.toContain("private runtime details");
    expect(JSON.stringify(result)).not.toContain(home);
    expect(await provider.health()).toMatchObject({
      billing: { status: billingStatus },
    });
  },
);

it("keeps a usage-limit result across overlapping runs and probes until a fresh turn completes", async () => {
  const planB = {
    mode: "replay",
    account,
    threadId: "thread-b",
    turnId: "turn-b",
    frames: [
      {
        method: "turn/completed",
        params: {
          threadId: "thread-b",
          turn: { id: "turn-b", status: "completed" },
        },
      },
    ],
  };
  const { provider, request, home } = await setup(
    {
      threadId: "thread-a",
      turnId: "turn-a",
      frames: [
        {
          method: "turn/completed",
          params: {
            threadId: "thread-a",
            turn: {
              id: "turn-a",
              status: "failed",
              error: { codexErrorInfo: "usageLimitExceeded" },
            },
          },
        },
      ],
    },
    { healthCacheMs: 10 },
  );
  const modeFile = join(home, "fake-mode.json");
  // The failing run's turn is sent first. Its frames sit in the adapter
  // queue until consumed, so nothing has recorded a billing status yet.
  const failing = await provider.execute(request, controller.signal);
  if (failing.status !== "started")
    throw new Error("Failing run did not start.");
  // A second run starts (and its turn is sent) before the first run's
  // usage-limit result is consumed. Each fake process reads the mode file
  // at spawn, so rewriting it gives the second run its own script.
  await writeFile(modeFile, JSON.stringify(planB));
  const overlapping = await provider.execute(
    { ...request, runId: randomUUID() },
    controller.signal,
  );
  if (overlapping.status !== "started")
    throw new Error("Overlapping run did not start.");

  expect((await collect(failing.events)).map((event) => event.type)).toEqual([
    "session.started",
    "run.failed",
  ]);
  // A successful account probe cannot overwrite the usage-limit result.
  expect(await provider.health()).toMatchObject({
    auth: { status: "signed_in" },
    billing: { status: "usage_limited" },
  });
  // The overlapping run completes, but its turn started before the limit
  // was recorded, so its completion is stale evidence.
  expect(
    (await collect(overlapping.events)).map((event) => event.type),
  ).toEqual(["session.started", "run.completed"]);
  expect(await provider.health()).toMatchObject({
    billing: { status: "usage_limited" },
  });
  // A failed probe says nothing about billing either.
  await writeFile(
    modeFile,
    JSON.stringify({ mode: "replay", account, exit: "account/read" }),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(await provider.health()).toMatchObject({
    status: "unavailable",
    billing: { status: "usage_limited" },
  });
  // A malformed account/read result is a failed probe, not sign-out
  // evidence: it must not replace usage_limited with sign_in_required,
  // which the next valid probe would then clear to unknown.
  await writeFile(modeFile, JSON.stringify({ mode: "replay", account: {} }));
  expect(await provider.health()).toMatchObject({
    status: "unavailable",
    auth: { status: "unknown" },
    billing: { status: "usage_limited" },
  });
  await writeFile(modeFile, JSON.stringify(planB));
  expect(await provider.health()).toMatchObject({
    auth: { status: "signed_in" },
    billing: { status: "usage_limited" },
  });
  // Recovery: a turn that starts after the limit was recorded and completes
  // successfully restores active.
  await writeFile(modeFile, JSON.stringify(planB));
  const recovery = await provider.execute(
    { ...request, runId: randomUUID() },
    controller.signal,
  );
  if (recovery.status !== "started")
    throw new Error("Recovery run did not start.");
  expect((await collect(recovery.events)).map((event) => event.type)).toEqual([
    "session.started",
    "run.completed",
  ]);
  expect(await provider.health()).toMatchObject({
    billing: { status: "active" },
  });
  // Each start waits until the tree of the one before is gone.
}, 20_000);

it.each(["missing", "symlink"])(
  "refuses account fallback when the dedicated auth file is %s",
  async (kind) => {
    const { provider, request, home, log } = await setup({
      threadId: "thread",
    });
    const authFile = join(home, "auth.json");
    await rm(authFile);
    if (kind === "symlink") {
      const otherHome = await mkdtemp(join(tmpdir(), "founderos-other-auth-"));
      dirs.push(otherHome);
      const otherAuth = join(otherHome, "auth.json");
      await writeFile(otherAuth, "{}");
      await symlink(otherAuth, authFile);
    }
    expect(await provider.execute(request, controller.signal)).toMatchObject({
      status: "rejected",
      error: { code: "auth_required" },
    });
    expect(await provider.health()).toMatchObject({
      auth: { status: "signed_out" },
      billing: { status: "sign_in_required" },
    });
    expect(await log()).not.toContain("account/read");
    expect(await log()).not.toContain("turn/start");
  },
);

it("revokes the stored approval when Codex withdraws it mid-run", async () => {
  const threadId = "thread";
  const turnId = "turn";
  const { provider, request, records } = await setup({
    threadId,
    turnId,
    frames: [
      {
        id: 1,
        method: "item/commandExecution/requestApproval",
        params: {
          threadId,
          turnId,
          itemId: "tool",
          command: "touch test.txt",
          cwd: "/sandbox",
        },
      },
      "interrupt",
      { method: "serverRequest/resolved", params: { threadId, requestId: 1 } },
      {
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "interrupted" } },
      },
    ],
  });
  const result = await provider.execute(request, controller.signal);
  if (result.status !== "started") throw new Error("Expected a started run.");
  for await (const event of result.events) {
    if (event.type === "approval.requested") {
      expect(records.get(event.payload.approvalId)?.state).toBe("pending");
      await provider.cancel(result.identity);
    }
    if (event.type === "approval.resolved") {
      expect(event.payload).toMatchObject({
        outcome: "revoked",
        resolvedBy: "provider",
      });
      expect(records.get(event.payload.approvalId)?.state).toBe("revoked");
      return;
    }
  }
  throw new Error("Expected an approval resolution.");
});

async function probePids(home: string) {
  const pids = await readFile(join(home, "fake.pid"), "utf8");
  return pids.trim().split("\n").filter(Boolean);
}

it("reuses one health probe for concurrent and repeated checks", async () => {
  const { provider, home, log } = await setup({}, { healthCacheMs: 60_000 });
  const [first, second, third] = await Promise.all([
    provider.health(),
    provider.health(),
    provider.health(),
  ]);
  const repeated = await provider.health();
  for (const result of [first, second, third, repeated]) {
    expect(result).toMatchObject({
      status: "healthy",
      auth: { status: "signed_in" },
    });
  }
  expect(
    new Set([
      first.checkedAt,
      second.checkedAt,
      third.checkedAt,
      repeated.checkedAt,
    ]).size,
  ).toBe(1);
  expect(await probePids(home)).toHaveLength(1);
  expect(
    (await log()).split("\n").filter((line) => line.startsWith("account/read")),
  ).toHaveLength(1);
});

it("refreshes health after the cache bound and then sees sign-out", async () => {
  const { provider, home } = await setup({}, { healthCacheMs: 150 });
  expect(await provider.health()).toMatchObject({
    auth: { status: "signed_in" },
  });
  await writeFile(
    join(home, "fake-mode.json"),
    JSON.stringify({
      mode: "replay",
      account: { account: null, requiresOpenaiAuth: false },
    }),
  );
  // The cached result is still within its bound.
  expect(await provider.health()).toMatchObject({
    auth: { status: "signed_in" },
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  expect(await provider.health()).toMatchObject({
    status: "degraded",
    auth: { status: "signed_out" },
    billing: { status: "sign_in_required" },
  });
  expect(await probePids(home)).toHaveLength(2);
});

it("re-probes immediately when credentials are removed or replaced", async () => {
  const { provider, home } = await setup({}, { healthCacheMs: 60_000 });
  expect(await provider.health()).toMatchObject({
    auth: { status: "signed_in" },
  });
  await rm(join(home, "auth.json"));
  expect(await provider.health()).toMatchObject({
    status: "degraded",
    auth: { status: "signed_out" },
    billing: { status: "sign_in_required" },
  });
  await writeFile(join(home, "auth.json"), '{"replacement":true}\n');
  expect(await provider.health()).toMatchObject({
    status: "healthy",
    auth: { status: "signed_in" },
  });
  expect(await probePids(home)).toHaveLength(3);
});

it("shares a failed health probe but retries the next check", async () => {
  // Long enough for the process to start on a busy machine.
  const options = { healthCacheMs: 60_000, timeoutMs: 3000 };
  const { provider, home } = await setup({ mode: "hang" }, options);
  const results = await Promise.all([
    provider.health(),
    provider.health(),
    provider.health(),
  ]);
  for (const result of results) {
    expect(result).toMatchObject({
      status: "unavailable",
      auth: { status: "unknown" },
    });
  }
  expect(await probePids(home)).toHaveLength(1);
  // Only the hanging probe needs a short limit.
  options.timeoutMs = 10_000;
  await writeFile(
    join(home, "fake-mode.json"),
    JSON.stringify({ mode: "replay", account }),
  );
  expect(await provider.health()).toMatchObject({
    status: "healthy",
    auth: { status: "signed_in" },
  });
  expect(await probePids(home)).toHaveLength(2);
});

it("does not let a check after sign-out join a probe from the previous credentials", async () => {
  // Long enough for the first probe to reach the request it hangs on.
  const options = { healthCacheMs: 60_000, timeoutMs: 3000 };
  const { provider, home, log } = await setup({ mode: "hang" }, options);
  const first = provider.health();
  // Wait until the probe has passed its credential check and is hanging on
  // account/read. The fake logs that method before hanging; its PID line is
  // written earlier, before the probe checks credentials at all, so removing
  // credentials then would race the probe's own credential check.
  let probing = false;
  for (let attempt = 0; attempt < 200; attempt++) {
    if ((await log().catch(() => "")).includes("account/read")) {
      probing = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(probing).toBe(true);
  options.timeoutMs = 10_000;
  await rm(join(home, "auth.json"));
  // This check observes the sign-out, so it must not join the hanging probe:
  // it waits for that probe to time out, then probes with no credentials.
  await expect(provider.health()).resolves.toMatchObject({
    status: "degraded",
    auth: { status: "signed_out" },
    billing: { status: "sign_in_required" },
  });
  await expect(first).resolves.toMatchObject({
    status: "unavailable",
    auth: { status: "unknown" },
  });
  expect(await probePids(home)).toHaveLength(2);
});

const thread = { threadId: "thread", turnId: "turn" };
const turnDone = (status: string) => ({
  method: "turn/completed",
  params: { threadId: "thread", turn: { id: "turn", status } },
});

async function run(frames: unknown[]) {
  const context = await setup({ ...thread, frames });
  const result = await context.provider.execute(
    context.request,
    controller.signal,
  );
  if (result.status !== "started") throw new Error("Expected a started run.");
  return { ...context, events: result.events };
}

it("replaces native tool IDs and retry codes with its own", async () => {
  const itemId = `native/${"long ".repeat(60)}`;
  const item = { type: "commandExecution", id: itemId, status: "completed" };
  const frames = [
    { method: "item/started", params: { ...thread, item } },
    { method: "item/completed", params: { ...thread, item } },
    ...["rateLimitExceeded", "secretNativeText"].map((codexErrorInfo) => ({
      method: "error",
      params: { ...thread, willRetry: true, error: { codexErrorInfo } },
    })),
    turnDone("completed"),
  ];
  const seen = [];
  for (const attempt of [1, 2]) {
    const { events } = await run(frames);
    const all = await collect(events);
    const ids = all.flatMap((event) =>
      event.type === "tool.requested" || event.type === "tool.completed"
        ? [event.payload.toolCallId]
        : [],
    );
    expect(ids, `run ${attempt}`).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).toMatch(/^tool_[a-f0-9]{64}$/);
    expect(
      all.flatMap((event) =>
        event.type === "warning" ? [event.payload.code] : [],
      ),
    ).toEqual(["retry_rate_limited", "retry_unknown"]);
    expect(JSON.stringify(all)).not.toMatch(/long long|secretNativeText/);
    seen.push(ids[0]);
  }
  expect(seen[0]).not.toBe(seen[1]);
});

// One native code per normalized code, the 401 case included.
const nativeFailures = [
  ["unauthorized", "auth_required"],
  [{ httpConnectionFailed: { httpStatusCode: 401 } }, "auth_required"],
  ["subscription_sharing_user_not_eligible", "not_eligible"],
  ["subscription_sharing_usage_limit_exceeded", "usage_limit"],
  ["rateLimitExceeded", "rate_limited"],
  ["responseTooManyFailedAttempts", "temporarily_unavailable"],
  ["contextWindowExceeded", "context_window_exceeded"],
  ["modelNotFound", "model_not_found"],
  ["badRequest", "invalid_request"],
  ["cyberPolicy", "policy_blocked"],
  ["sandboxError", "internal"],
] as const;

it("covers every code a native failure can be classified as", () => {
  expect(new Set(nativeFailures.map(([, code]) => code))).toEqual(
    new Set(Object.keys(codexFailureSentences)),
  );
});

it.each(nativeFailures)(
  "fails a turn Codex reported as %j with the sentence of %s",
  async (codexErrorInfo, code) => {
    const { events } = await run([
      {
        method: "turn/completed",
        params: {
          ...thread,
          turn: {
            id: "turn",
            status: "failed",
            error: { message: "native detail", codexErrorInfo },
          },
        },
      },
    ]);
    const last = (await collect(events)).at(-1);
    expect(last).toMatchObject({
      type: "run.failed",
      payload: { error: { code, message: codexFailureSentences[code] } },
    });
    expect(JSON.stringify(last)).not.toContain("native detail");
  },
);

it("keeps the generic text for a native code it does not know", async () => {
  const { events } = await run([
    {
      method: "turn/completed",
      params: {
        ...thread,
        turn: {
          id: "turn",
          status: "failed",
          error: { codexErrorInfo: "brandNewCode" },
        },
      },
    },
  ]);
  expect((await collect(events)).at(-1)).toMatchObject({
    type: "run.failed",
    payload: {
      error: {
        code: "unknown",
        message: "Codex turn failed.",
        providerCode: null,
      },
    },
  });
});

it("keeps its own text for a request Codex refused without a native code", async () => {
  const { provider, request } = await setup({
    threadId: "thread",
    turnError: { code: -32600, message: "private runtime details" },
  });
  expect(await provider.execute(request, controller.signal)).toMatchObject({
    status: "rejected",
    error: { code: "invalid_request", message: "Codex refused the request." },
  });
});

const commandRequest = (command: string) => ({
  id: 1,
  method: "item/commandExecution/requestApproval",
  params: { ...thread, itemId: "tool", command, cwd: "/sandbox" },
});

it("binds a command approval to the command and folder, and rejects another hash", async () => {
  const hashes = [];
  for (const command of ["touch a", "touch b"]) {
    const { events, provider, records } = await run([
      commandRequest(command),
      "approval",
      turnDone("completed"),
    ]);
    for await (const event of events) {
      if (event.type !== "approval.requested") continue;
      hashes.push(event.payload.actionHash);
      records.get(event.payload.approvalId)!.state = "approved";
      expect(
        await provider.respondToApproval(event, {
          contractVersion: CONTRACT_VERSION,
          runId: event.runId,
          providerSessionId: event.providerSessionId,
          providerTurnId: event.providerTurnId,
          approvalId: event.payload.approvalId,
          providerRequestId: event.payload.providerRequestId,
          actionHash: "0".repeat(64),
          decision: "approve_once",
          decidedAt: new Date().toISOString(),
        }),
      ).toMatchObject({ status: "rejected" });
      break;
    }
  }
  expect(hashes[0]).not.toBe(hashes[1]);
});

it.each(["turnId", "threadId"])(
  "refuses an approval request with another %s",
  async (field) => {
    const request = commandRequest("touch a");
    const { events, records, log } = await run([
      { ...request, params: { ...request.params, [field]: "other" } },
      "interrupt",
      turnDone("interrupted"),
    ]);
    expect((await collect(events)).at(-1)).toMatchObject({
      type: "run.failed",
      payload: { error: { code: "invalid_payload" } },
    });
    expect(records.size).toBe(0);
    expect(await log()).not.toContain('"decision"');
  },
);

const fileItem = (diff: string) => ({
  method: "item/started",
  params: {
    ...thread,
    item: {
      type: "fileChange",
      id: "edit",
      changes: [{ path: "a", kind: { type: "add" }, diff }],
    },
  },
});
const fileRequest = {
  id: 2,
  method: "item/fileChange/requestApproval",
  params: { ...thread, itemId: "edit" },
};

it.each([
  ["missing", [fileRequest]],
  ["changed after capture", [fileItem("one"), fileItem("two"), fileRequest]],
])("asks for no approval when file changes are %s", async (_name, frames) => {
  const { events, records, log } = await run([
    ...frames,
    "interrupt",
    turnDone("interrupted"),
  ]);
  expect((await collect(events)).at(-1)?.type).toBe("run.failed");
  expect(records.size).toBe(0);
  expect(await log()).not.toContain('"decision"');
});

it("stops the turn when a file change is altered after its approval request", async () => {
  const { events, log } = await run([
    fileItem("one"),
    fileRequest,
    {
      method: "item/fileChange/patchUpdated",
      params: {
        ...thread,
        itemId: "edit",
        changes: [{ path: "a", kind: { type: "add" }, diff: "two" }],
      },
    },
    "interrupt",
    turnDone("interrupted"),
  ]);
  expect((await collect(events)).at(-1)?.type).toBe("run.failed");
  expect(await log()).not.toContain('"decision"');
});

it("stops the turn when a file change with a pending approval is altered", async () => {
  const { events, log } = await run([
    fileItem("one"),
    fileRequest,
    { pauseMs: 200 },
    {
      method: "item/fileChange/patchUpdated",
      params: {
        ...thread,
        itemId: "edit",
        changes: [{ path: "a", kind: { type: "add" }, diff: "two" }],
      },
    },
    "interrupt",
    turnDone("interrupted"),
  ]);
  const all = await collect(events);
  expect(all.map((event) => event.type)).toContain("approval.requested");
  expect(all.at(-1)).toMatchObject({
    type: "run.failed",
    payload: { error: { code: "policy_blocked" } },
  });
  expect(await log()).not.toContain('"decision"');
});

it("leaves nothing to approve when a file change is altered while it is recorded", async () => {
  const context = await setup(
    {
      ...thread,
      frames: [
        fileItem("one"),
        fileRequest,
        { pauseMs: 100 },
        {
          method: "item/fileChange/patchUpdated",
          params: {
            ...thread,
            itemId: "edit",
            changes: [{ path: "a", kind: { type: "add" }, diff: "two" }],
          },
        },
        "interrupt",
        turnDone("interrupted"),
      ],
    },
    { recordDelayMs: 300 },
  );
  const result = await context.provider.execute(
    context.request,
    controller.signal,
  );
  if (result.status !== "started") throw new Error("Expected a started run.");
  const events = await collect(result.events);
  expect(events.map((event) => event.type)).not.toContain("approval.requested");
  expect(events.at(-1)?.type).toBe("run.failed");
  expect([...context.records.values()].map((record) => record.state)).toEqual([
    "revoked",
  ]);
});

it("marks the process home and an environment Codex home in previews", async () => {
  const processHome = await mkdtemp(join(tmpdir(), "founderos-process-"));
  dirs.push(processHome);
  vi.stubEnv("CODEX_HOME", "/srv/ambient-codex");
  try {
    const { provider, request, records } = await setup(
      {
        ...thread,
        frames: [
          commandRequest(`cat ${processHome}/a /srv/ambient-codex/b`),
          "approval",
          turnDone("completed"),
        ],
      },
      { processHome },
    );
    const result = await provider.execute(request, controller.signal);
    if (result.status !== "started") throw new Error("Expected a started run.");
    for await (const event of result.events)
      if (event.type === "approval.requested") break;
    expect([...records.values()][0]?.preview).toMatchObject({
      command: "cat [process home]/a [environment Codex home]/b",
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("records a preview of the hashed action, or none when it cannot be shown", async () => {
  for (const [command, preview] of [
    ["touch a", { kind: "command", command: "touch a", cwd: "/sandbox" }],
    ["x".repeat(8193), null],
  ] as const) {
    const { events, records } = await run([
      commandRequest(command),
      "approval",
      turnDone("completed"),
    ]);
    for await (const event of events) {
      if (event.type !== "approval.requested") continue;
      expect(event.payload.preview).toEqual(preview);
      expect(records.get(event.payload.approvalId)?.preview).toEqual(preview);
      break;
    }
    expect(records.size).toBe(1);
  }
});

it("gives another hash when only the folder or only a diff differs", async () => {
  const hashOf = async (frames: unknown[]) => {
    const { events, records } = await run([
      ...frames,
      "approval",
      turnDone("completed"),
    ]);
    for await (const event of events)
      if (event.type === "approval.requested") break;
    return [...records.values()][0]!.actionHash;
  };
  const inFolder = (cwd: string) => {
    const request = commandRequest("ls");
    return { ...request, params: { ...request.params, cwd } };
  };
  expect(await hashOf([inFolder("/a")])).not.toBe(
    await hashOf([inFolder("/b")]),
  );
  expect(await hashOf([fileItem("one"), fileRequest])).not.toBe(
    await hashOf([fileItem("two"), fileRequest]),
  );
});

const settled = [
  { method: "serverRequest/resolved", params: { ...thread, requestId: 1 } },
  turnDone("completed"),
];
const interrupted = ["interrupt", turnDone("interrupted")];
/** Longer than two checks of the adapter's own watch on open approvals. */
const watched = () => new Promise((resolve) => setTimeout(resolve, 600));

/** A run stopped at its approval request, with the stored record. */
async function askingRun(
  frames: unknown[],
  options?: Parameters<typeof setup>[1],
) {
  const context = await setup({ ...thread, frames }, options);
  const result = await context.provider.execute(
    context.request,
    controller.signal,
  );
  if (result.status !== "started") throw new Error("Expected a started run.");
  const events = result.events[Symbol.asyncIterator]();
  let type: string | undefined;
  while (type !== "approval.requested") {
    const next = await events.next();
    if (next.done) throw new Error("Expected an approval request.");
    type = next.value.type;
  }
  const record = [...context.records.values()][0]!;
  return {
    ...context,
    record,
    identity: result.identity,
    /** Reads on. Until then the adapter has received messages, but not handled them. */
    rest: () => collect({ [Symbol.asyncIterator]: () => events }),
    /** The decision as the owner records it, and a copy as a list returns it. */
    decide(state: "approved" | "denied") {
      record.state = record.storedState = state;
      return { ...record };
    },
    /** Delivers as the run supervisor does: from the record it listed. */
    deliver: (listed: ApprovalRecord) =>
      context.provider.respondToApproval(toApprovalRequestedEvent(listed), {
        contractVersion: CONTRACT_VERSION,
        runId: listed.runId,
        providerSessionId: listed.providerSessionId,
        providerTurnId: listed.providerTurnId,
        approvalId: listed.id,
        providerRequestId: listed.providerRequestId,
        actionHash: listed.actionHash,
        decision: listed.storedState === "approved" ? "approve_once" : "deny",
        decidedAt: listed.updatedAt,
      }),
    replies: async () =>
      (await context.log()).split("\n").filter((line) => line.startsWith("{")),
  };
}

it.each([
  ["denied", "decline"],
  ["approved", "accept"],
] as const)(
  "leaves a decision (%s) to the supervisor, however late it delivers",
  async (state, reply) => {
    const run = await askingRun([
      commandRequest("touch a"),
      "approval",
      ...settled,
    ]);
    const listed = run.decide(state);
    await watched();
    expect(await run.replies()).toEqual([]);
    expect(run.record.state).toBe(state);
    expect(await run.deliver(listed)).toMatchObject({ status: "delivered" });
    expect(await run.rest()).toMatchObject([
      {
        type: "approval.resolved",
        payload: { outcome: state, resolvedBy: "owner" },
      },
      { type: "run.completed" },
    ]);
    expect(await run.replies()).toEqual([
      expect.stringContaining(`"decision":"${reply}"`),
    ]);
  },
);

it.each(["revoked", "missing"])(
  "stops the turn when its open approval is %s",
  async (kind) => {
    const run = await askingRun([commandRequest("touch a"), ...interrupted]);
    const listed = run.decide("approved");
    if (kind === "missing") run.records.clear();
    else run.record.state = "revoked";
    expect(await run.deliver(listed)).toMatchObject({ status: "rejected" });
    expect(await run.rest()).toMatchObject([
      { type: "run.failed", payload: { error: { code: "policy_blocked" } } },
    ]);
    expect(await run.replies()).toEqual([]);
  },
);

it("ends the run when an open approval cannot be checked", async () => {
  const run = await askingRun([commandRequest("touch a"), ...interrupted]);
  run.approvals.get = () => Promise.reject(new Error("store unavailable"));
  expect(await run.rest()).toMatchObject([
    {
      type: "run.interrupted",
      payload: { cause: "process_exited", sideEffects: "unknown" },
    },
  ]);
  expect(await run.replies()).toEqual([]);
});

it("refuses an approval that expired before it was delivered", async () => {
  const run = await askingRun([commandRequest("touch a"), ...interrupted], {
    expiresInMs: 50,
  });
  const listed = run.decide("approved");
  await watched();
  expect(await run.deliver(listed)).toMatchObject({
    status: "rejected",
    reason: "expired",
  });
  await run.provider.cancel(run.identity);
  await run.rest();
  expect(await run.replies()).toEqual([]);
});

it("refuses an approved file change that was altered before delivery", async () => {
  const run = await askingRun([
    fileItem("one"),
    fileRequest,
    { pauseMs: 100 },
    {
      method: "item/fileChange/patchUpdated",
      params: {
        ...thread,
        itemId: "edit",
        changes: [{ path: "a", kind: { type: "add" }, diff: "two" }],
      },
    },
    "interrupt",
    { pauseMs: 400 },
    turnDone("interrupted"),
  ]);
  const listed = run.decide("approved");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await run.deliver(listed)).toMatchObject({ status: "rejected" });
  expect(run.record.state).toBe("approved");
  expect(await run.rest()).toMatchObject([{ type: "run.failed" }]);
  expect(await run.replies()).toEqual([]);
});

it.each([
  ["cut", "x".repeat(2001)],
  ["empty", ""],
  ["binary", "Binary files a/a and b/a differ\n"],
])(
  "never accepts a file change that is %s, and denies it",
  async (reason, diff) => {
    const run = await askingRun([
      fileItem(diff),
      fileRequest,
      "approval",
      { method: "serverRequest/resolved", params: { ...thread, requestId: 2 } },
      turnDone("completed"),
    ]);
    expect(run.record.preview).toMatchObject({
      files: [{ incomplete: reason }],
    });
    // Even a record that says approved is not answered with "accept".
    expect(await run.deliver(run.decide("approved"))).toMatchObject({
      status: "rejected",
    });
    expect(run.record.state).toBe("approved");
    expect(await run.replies()).toEqual([]);
    expect(await run.deliver(run.decide("denied"))).toMatchObject({
      status: "delivered",
    });
    expect(await run.rest()).toMatchObject([
      { type: "approval.resolved", payload: { outcome: "denied" } },
      { type: "run.completed" },
    ]);
    expect(await run.replies()).toEqual([
      expect.stringContaining('"decision":"decline"'),
    ]);
  },
);

it.each(["before", "after"])(
  "sends no approval when the run is cancelled %s it is used up",
  async (moment) => {
    const run = await askingRun([
      commandRequest("touch a"),
      "interrupt",
      { pauseMs: 200 },
      turnDone("interrupted"),
    ]);
    const listed = run.decide("approved");
    const { consume } = run.approvals;
    if (moment === "before") await run.provider.cancel(run.identity);
    else
      run.approvals.consume = async (binding) => {
        const used = await consume(binding);
        await run.provider.cancel(run.identity);
        return used;
      };
    expect(await run.deliver(listed)).toMatchObject({ status: "rejected" });
    expect(run.record.state).toBe(
      moment === "before" ? "approved" : "consumed",
    );
    expect(await run.rest()).toMatchObject([
      { type: "run.interrupted", payload: { cause: "cancel_requested" } },
    ]);
    expect(await run.replies()).toEqual([]);
  },
);

it.each([
  ["before delivery", "approved", []],
  ["during get", "approved", ["get"]],
  ["during get", "denied", ["get"]],
  ["during consume", "approved", ["get", "consume"]],
] as const)(
  "goes on without a reply when Codex withdraws the request %s (%s)",
  async (moment, decision, calls) => {
    const run = await askingRun([
      commandRequest("touch a"),
      { pauseMs: 200 },
      settled[0],
      { pauseMs: 100 },
      turnDone("completed"),
    ]);
    const listed = run.decide(decision);
    if (moment === "before delivery") await watched();
    const { get, consume } = run.approvals;
    const called: string[] = [];
    // The store answers as of its call; the withdrawal arrives meanwhile.
    run.approvals.get = async (id) => {
      called.push("get");
      const found = await get(id);
      if (moment === "during get") await watched();
      return found;
    };
    run.approvals.consume = async (binding) => {
      called.push("consume");
      const used = await consume(binding);
      if (moment === "during consume") await watched();
      return used;
    };
    expect(await run.deliver(listed)).toMatchObject({
      status: "rejected",
      reason: "withdrawn",
    });
    // A request known to be withdrawn does not use up its approval.
    expect(called).toEqual(calls);
    // A slow reader of the events: the adapter checks open approvals meanwhile.
    await watched();
    expect(await run.rest()).toMatchObject([
      { type: "approval.resolved", payload: { outcome: "revoked" } },
      { type: "run.completed" },
    ]);
    expect(await run.replies()).toEqual([]);
  },
);

it("goes on when a withdrawal is stored while its approval is checked", async () => {
  const run = await askingRun([
    commandRequest("touch a"),
    { pauseMs: 800 },
    settled[0],
    { pauseMs: 300 },
    turnDone("completed"),
  ]);
  const listed = run.decide("approved");
  const { get, revoke } = run.approvals;
  const signal = () => {
    let fire!: () => void;
    const fired = new Promise<void>((resolve) => (fire = resolve));
    return { fire, fired };
  };
  const [checking, revoking, release, revoked] = [
    signal(),
    signal(),
    signal(),
    signal(),
  ];
  // The adapter's own check starts first and reads the state after the revocation.
  run.approvals.get = async (id) => {
    checking.fire();
    await revoked.fired;
    return get(id);
  };
  run.approvals.revoke = async (...input) => {
    revoking.fire();
    await release.fired;
    const result = await revoke(...input);
    revoked.fire();
    return result;
  };
  const rest = run.rest();
  await checking.fired;
  await revoking.fired;
  // The request is gone and its revocation is not stored yet.
  expect(await run.deliver(listed)).toMatchObject({
    status: "rejected",
    reason: "withdrawn",
  });
  expect(run.record.state).toBe("approved");
  release.fire();
  expect(await rest).toMatchObject([
    { type: "approval.resolved", payload: { outcome: "revoked" } },
    { type: "run.completed" },
  ]);
  expect(await run.replies()).toEqual([]);
});

it("sends no approval that the store refuses to use up", async () => {
  const run = await askingRun([commandRequest("touch a"), ...interrupted]);
  const listed = run.decide("approved");
  // As when a stop was recorded after the approval was read.
  run.approvals.consume = () =>
    Promise.resolve({ status: "rejected", reason: "run_stopping" });
  expect(await run.deliver(listed)).toMatchObject({ status: "rejected" });
  await run.provider.cancel(run.identity);
  await run.rest();
  expect(await run.replies()).toEqual([]);
});

it("starts no Codex process, for a run or a health check, while an earlier tree is not proven gone", async () => {
  const { provider, request, home } = await setup({ mode: "hang" });
  const dir = processTreeDir(home);
  await mkdir(dir, { recursive: true });
  // A worker that stopped before it read its server's start time.
  const record = join(dir, `${randomUUID()}.json`);
  await writeFile(
    record,
    JSON.stringify({ ended: false, processes: [], pending: 1 }),
  );
  const old = new Date(Date.now() - 16_000);
  await utimes(record, old, old);
  const result = await provider.execute(request, new AbortController().signal);
  expect(result).toMatchObject({
    status: "rejected",
    error: { code: "policy_blocked" },
  });
  expect(result.status === "rejected" && result.error.message).toMatch(
    /no Codex process was started/,
  );
  expect((await provider.health()).status).toBe("unavailable");
  await expect(readFile(join(home, "fake.pid"), "utf8")).rejects.toThrow();
});

it.each([
  ["a run", false],
  ["a health check, then a run", true],
])(
  "starts no App Server before the tree of an ended run is gone, when %s follows at once",
  async (_name, probe) => {
    // Each server starts a command in its own session that ignores SIGTERM.
    const { provider, request, home } = await setup({
      ...thread,
      frames: [turnDone("completed")],
      children: [{ ownSession: true }],
    });
    const runOnce = async () => {
      const result = await provider.execute(
        { ...request, runId: randomUUID() },
        controller.signal,
      );
      if (result.status !== "started") throw new Error("Not started.");
      return collect(result.events);
    };
    await runOnce();
    if (probe) await provider.health();
    await runOnce();
    const started = await readFile(join(home, "fake-started.log"), "utf8");
    expect(started.split("\n").filter(Boolean)).toEqual(
      probe ? ["running ", "running "] : ["running "],
    );
    // Every server recorded its command, so the check after each test sees it.
    const children = await readFile(join(home, "fake-children.pid"), "utf8");
    expect(children.trim().split("\n")).toHaveLength(probe ? 3 : 2);
  },
  15_000,
);

/** A live run of one project, and the start of a run of another beside it. */
async function runsOfTwoProjects() {
  const context = await setup({
    ...thread,
    // The first turn does not end by itself.
    frames: [],
    children: [{ ownSession: true }],
  });
  const { provider, request, home } = context;
  const first = await provider.execute(request, controller.signal);
  if (first.status !== "started") throw new Error("Not started.");
  const events = first.events[Symbol.asyncIterator]();
  await events.next();
  const other = {
    ...request,
    runId: randomUUID(),
    projectId: "00000000-0000-4000-8000-000000000003",
  };
  const settled = vi.fn();
  const second = provider.execute(other, controller.signal);
  void second.then(settled);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(settled).not.toHaveBeenCalled();
  const servers = async () =>
    (await readFile(join(home, "fake.pid"), "utf8")).trim().split("\n").length;
  expect(await servers()).toBe(1);
  return {
    provider,
    other,
    home,
    second,
    servers,
    end: () => events.return!(),
  };
}

it("starts no run of another project before the live run and its processes are gone", async () => {
  const { second, servers, home, end } = await runsOfTwoProjects();
  await end();
  const result = await second;
  if (result.status !== "started") throw new Error("Not started.");
  expect(await servers()).toBe(2);
  // Nothing of the first run still ran as the second one started.
  expect(await readFile(join(home, "fake-started.log"), "utf8")).toBe(
    "running \n",
  );
  const events = result.events[Symbol.asyncIterator]();
  await events.next();
  await events.return!();
});

it.each(["is cancelled", "waited for a whole lease"])(
  "starts no process for a run that waits for another project's and %s",
  async (reason) => {
    const { provider, other, second, servers, end } = await runsOfTwoProjects();
    const now = Date.now();
    const clock =
      reason === "is cancelled"
        ? undefined
        : vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
    try {
      if (!clock) await provider.cancel({ runId: other.runId });
      expect(await second).toMatchObject({
        status: "rejected",
        noProcess: true,
        error: {
          message: expect.stringContaining(
            clock ? "of another project" : "stopped before launch",
          ) as string,
        },
      });
    } finally {
      clock?.mockRestore();
    }
    expect(await servers()).toBe(1);
    await end();
  },
);

it("is not held back by a run of another project that was given up while it started", async () => {
  const mode = { ...thread, children: [{ ownSession: true }] };
  const { provider, request, home, log } = await setup({
    ...mode,
    drop: "turn/start",
  });
  const lost = new AbortController();
  const first = provider.execute(request, lost.signal);
  await vi.waitFor(async () => expect(await log()).toContain("turn/start"), {
    timeout: 10_000,
  });
  lost.abort();
  // As the supervisor does, nobody reads the events of a start it gave up.
  await first;
  await writeFile(
    join(home, "fake-mode.json"),
    JSON.stringify({
      mode: "replay",
      account,
      ...mode,
      threadId: "other",
      frames: [
        {
          method: "turn/completed",
          params: {
            threadId: "other",
            turn: { id: "turn", status: "completed" },
          },
        },
      ],
    }),
  );
  const second = await provider.execute(
    {
      ...request,
      runId: randomUUID(),
      projectId: "00000000-0000-4000-8000-000000000003",
    },
    controller.signal,
  );
  if (second.status !== "started") throw new Error("Not started.");
  expect((await collect(second.events)).at(-1)?.type).toBe("run.completed");
  // The processes of the first run were gone before the second one started.
  expect(await readFile(join(home, "fake-started.log"), "utf8")).toBe(
    "running \n",
  );
});
