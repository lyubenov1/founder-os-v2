import { describe, expect, it } from "vitest";
import {
  checkRunEventStream,
  parseAgentEvent,
  providerDeclarations,
  UNKNOWN_USAGE,
  type AgentEvent,
  type AgentRequest,
} from "../src/index.js";
import {
  createFixtureProvider,
  fixtureProviderDeclaration,
  type FixtureScript,
} from "../src/fixture.js";

const runId = "4b8e2a52-6c1f-4f4e-9d36-0a6f1d3c2b10";

function request(prompt: string, providerSessionId?: string): AgentRequest {
  return {
    contractVersion: 2,
    runId,
    workspaceId: "workspace",
    projectId: "00000000-0000-4000-8000-000000000002",
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    billingMode: "local",
    agentVersionId: "agent-v1",
    skillVersionIds: [],
    policyVersionId: "policy-v1",
    prompt,
    contextManifestId: "manifest-v1",
    sandboxDir: "/tmp/sandbox",
    tools: [],
    limits: { maxDurationMs: 1_000, maxOutputBytes: 1_000, maxToolCalls: 0 },
  };
}

const ids = { providerSessionId: "thr_f", providerTurnId: "turn_f" };
const scripts: Record<string, FixtureScript> = {
  reply: {
    steps: [
      {
        kind: "emit",
        event: {
          ...ids,
          type: "session.started",
          payload: { providerId: "fixture", resumed: false, modelId: null },
        },
      },
      {
        kind: "emit",
        event: {
          ...ids,
          type: "message.delta",
          payload: { messageId: "m", text: "Hi" },
        },
      },
      {
        kind: "emit",
        event: {
          ...ids,
          type: "message.completed",
          payload: { messageId: "m", text: "Hi" },
        },
      },
      {
        kind: "emit",
        event: {
          ...ids,
          type: "run.completed",
          payload: { usage: UNKNOWN_USAGE },
        },
      },
    ],
  },
  wait: {
    steps: [
      {
        kind: "emit",
        event: {
          ...ids,
          type: "message.delta",
          payload: { messageId: "m", text: "…" },
        },
      },
      { kind: "wait_for_cancel" },
    ],
    cancelSideEffects: "possible",
  },
  hang: { steps: [{ kind: "hang" }] },
};

async function collect(events: AsyncIterable<AgentEvent>) {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe("fixture provider", () => {
  it("is never presented as a real provider", () => {
    expect(fixtureProviderDeclaration.providerId).toBe("fixture");
    expect(fixtureProviderDeclaration.availability.status).toBe("blocked");
    expect(
      Object.values(fixtureProviderDeclaration.capabilities).every(
        (state) => state.status === "unsupported",
      ),
    ).toBe(true);
    expect(providerDeclarations.map((d) => d.providerId)).not.toContain(
      "fixture",
    );
  });

  it("replays a script deterministically as valid contract events", async () => {
    const now = () => new Date("2026-12-11T00:00:00.000Z");
    const runs = await Promise.all(
      [1, 2].map(async () => {
        const provider = createFixtureProvider({ scripts, now });
        const started = await provider.execute(
          request("reply"),
          new AbortController().signal,
        );
        if (started.status !== "started") throw new Error(started.status);
        return collect(started.events);
      }),
    );
    expect(runs[0]).toEqual(runs[1]);
    expect(runs[0]!.map((event) => event.type)).toEqual([
      "session.started",
      "message.delta",
      "message.completed",
      "run.completed",
    ]);
    expect(runs[0]!.every((event) => parseAgentEvent(event).ok)).toBe(true);
    expect(checkRunEventStream(runs[0]!)).toEqual({ ok: true });
  });

  it("ends a waiting run with run.interrupted when cancelled", async () => {
    const provider = createFixtureProvider({ scripts });
    const started = await provider.execute(
      request("wait"),
      new AbortController().signal,
    );
    if (started.status !== "started") throw new Error(started.status);
    const events = collect(started.events);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await provider.cancel({ runId })).toEqual({
      status: "requested",
      identity: { runId },
    });
    const stream = await events;
    expect(stream.at(-1)).toMatchObject({
      type: "run.interrupted",
      ...ids,
      payload: { cause: "cancel_requested", sideEffects: "possible" },
    });
    expect(checkRunEventStream(stream)).toEqual({ ok: true });
    expect(await provider.cancel({ runId })).toMatchObject({
      status: "already_terminal",
    });
    expect(provider.executions).toEqual([{ runId }]);
  });

  it("stops without a terminal event when aborted", async () => {
    const provider = createFixtureProvider({ scripts });
    const controller = new AbortController();
    const started = await provider.execute(request("hang"), controller.signal);
    if (started.status !== "started") throw new Error(started.status);
    const events = collect(started.events);
    controller.abort();
    expect(await events).toEqual([]);
  });

  it("rejects unknown scripts, invalid requests and resumes without a thread", async () => {
    const provider = createFixtureProvider({ scripts });
    const signal = new AbortController().signal;
    expect(await provider.execute(request("missing"), signal)).toMatchObject({
      status: "rejected",
      error: { code: "invalid_request" },
    });
    expect(
      await provider.execute(
        { ...request("reply"), sandboxDir: "relative" },
        signal,
      ),
    ).toMatchObject({ status: "rejected", error: { code: "invalid_payload" } });
    expect(await provider.resume(request("reply"), signal)).toMatchObject({
      status: "rejected",
      error: { code: "invalid_request" },
    });
    expect(
      await provider.resume(request("reply", "thr_f"), signal),
    ).toMatchObject({
      status: "started",
    });
    expect(await provider.cancel({ runId: "other" })).toMatchObject({
      status: "not_found",
    });
    expect(provider.executions).toHaveLength(1);
  });
});

describe("fixture approvals", () => {
  const approvalScripts: Record<string, FixtureScript> = {
    ask: {
      steps: [
        {
          kind: "emit",
          event: {
            ...ids,
            type: "session.started",
            payload: { providerId: "fixture", resumed: false, modelId: null },
          },
        },
        {
          kind: "request_approval",
          providerRequestId: "req-1",
          approvalKind: "command",
          summary: "Run ls",
          actionHash: "a".repeat(64),
          expiresInMs: 60_000,
          approved: [
            {
              ...ids,
              type: "message.completed",
              payload: { messageId: "m", text: "Ran" },
            },
          ],
          denied: [
            {
              ...ids,
              type: "message.completed",
              payload: { messageId: "m", text: "Skipped" },
            },
          ],
        },
        {
          kind: "emit",
          event: {
            ...ids,
            type: "run.completed",
            payload: { usage: UNKNOWN_USAGE },
          },
        },
      ],
    },
  };

  function setup(consumed = true) {
    const recorded: unknown[] = [];
    const provider = createFixtureProvider({
      scripts: approvalScripts,
      perRunNativeIds: true,
      approvals: {
        record: (input) => {
          recorded.push(input);
          return Promise.resolve({
            approvalId: "approval-1",
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
        },
        consume: () => Promise.resolve(consumed),
      },
    });
    return { provider, recorded };
  }

  async function untilApproval(iterator: AsyncIterator<AgentEvent>) {
    const seen: AgentEvent[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done) throw new Error("ended before the approval");
      seen.push(next.value);
      if (next.value.type === "approval.requested") return seen;
    }
  }

  async function rest(iterator: AsyncIterator<AgentEvent>) {
    const seen: AgentEvent[] = [];
    for (
      let next = await iterator.next();
      !next.done;
      next = await iterator.next()
    )
      seen.push(next.value);
    return seen;
  }

  it("records the request with per-run native IDs and waits for a matching decision", async () => {
    const { provider, recorded } = setup();
    const started = await provider.execute(
      request("ask"),
      new AbortController().signal,
    );
    if (started.status !== "started") throw new Error(started.status);
    const iterator = started.events[Symbol.asyncIterator]();
    const before = await untilApproval(iterator);
    const pending = before.at(-1)!;
    if (pending.type !== "approval.requested") throw new Error(pending.type);
    expect(pending.providerSessionId).toBe(`fixture-session-${runId}`);
    expect(recorded).toEqual([
      expect.objectContaining({
        identity: {
          runId,
          providerSessionId: `fixture-session-${runId}`,
          providerTurnId: `fixture-turn-${runId}`,
        },
        providerRequestId: "req-1",
      }),
    ]);

    const decision = {
      contractVersion: 2,
      runId,
      providerSessionId: pending.providerSessionId,
      providerTurnId: pending.providerTurnId,
      approvalId: "approval-1",
      providerRequestId: "req-1",
      actionHash: "a".repeat(64),
      decision: "deny",
      decidedAt: new Date().toISOString(),
    } as const;
    expect(
      await provider.respondToApproval(pending, {
        ...decision,
        actionHash: "b".repeat(64),
      }),
    ).toMatchObject({ status: "rejected", reason: "action_hash_mismatch" });
    expect(await provider.respondToApproval(pending, decision)).toMatchObject({
      status: "delivered",
      decision: "deny",
    });
    expect(await provider.respondToApproval(pending, decision)).toMatchObject({
      status: "rejected",
      reason: "not_pending",
    });
    const after = await rest(iterator);
    expect(after.map((event) => event.type)).toEqual([
      "approval.resolved",
      "message.completed",
      "run.completed",
    ]);
    expect(after[0]).toMatchObject({
      payload: { outcome: "denied", resolvedBy: "owner" },
    });
    expect(checkRunEventStream([...before, ...after])).toEqual({ ok: true });
  });

  it("acts on an approval only once it is consumed", async () => {
    for (const consumed of [true, false]) {
      const { provider } = setup(consumed);
      const started = await provider.execute(
        request("ask"),
        new AbortController().signal,
      );
      if (started.status !== "started") throw new Error(started.status);
      const iterator = started.events[Symbol.asyncIterator]();
      const pending = (await untilApproval(iterator)).at(-1)!;
      if (pending.type !== "approval.requested") throw new Error(pending.type);
      await provider.respondToApproval(pending, {
        contractVersion: 2,
        runId,
        providerSessionId: pending.providerSessionId,
        providerTurnId: pending.providerTurnId,
        approvalId: "approval-1",
        providerRequestId: "req-1",
        actionHash: "a".repeat(64),
        decision: "approve_once",
        decidedAt: new Date().toISOString(),
      });
      const after = await rest(iterator);
      expect(after[0]).toMatchObject({
        payload: { outcome: consumed ? "approved" : "revoked" },
      });
      expect(after.some((event) => event.type === "message.completed")).toBe(
        consumed,
      );
    }
  });

  it("refuses an approval script without hooks and keeps approvals unsupported", async () => {
    const provider = createFixtureProvider({ scripts: approvalScripts });
    expect(
      await provider.execute(request("ask"), new AbortController().signal),
    ).toMatchObject({
      status: "rejected",
    });
  });
});

it("plays an embedded script for a message that contains its name, and no other", async () => {
  const provider = createFixtureProvider({
    scripts: {
      plain: { steps: [] },
      inside: { steps: [], embedded: true },
    },
  });
  const status = async (prompt: string) =>
    (await provider.execute(request(prompt), new AbortController().signal))
      .status;
  expect(await status("A text with inside in it")).toBe("started");
  expect(await status("A text with plain in it")).toBe("rejected");
});
