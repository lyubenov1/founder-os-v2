import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  agentEventSchema,
  agentRequestSchema,
  approvalDecisionSchema,
  billingStatusAfterError,
  capabilityNames,
  capabilityStateSchema,
  checkApprovalBinding,
  checkCapability,
  checkRunEventStream,
  claudeCodeDeclaration,
  classifyCodexError,
  codexAppServerDeclaration,
  checkCodexRequest,
  isTerminalEvent,
  parseAgentEvent,
  providerDeclarationSchema,
  providerDeclarations,
  providerErrorSchema,
  providerHealthSchema,
  unsupportedUnlessUsable,
  type AgentEvent,
  type ApprovalDecision,
  type ApprovalDeliveryOutcome,
  type CancellationOutcome,
  type ApprovalRequestedEvent,
  type BillingStatus,
} from "../src/index.js";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const fixtureDir = join(repoRoot, "tests/fixtures/providers/contracts");

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(fixtureDir, name), "utf8")) as T;
}

type StreamFixture = {
  expect: { valid: boolean; terminal: string; billingStatus?: BillingStatus };
  events: unknown[];
};

const streamFixtures = readdirSync(fixtureDir).filter(
  (name) =>
    name.endsWith(".json") &&
    ![
      "invalid-payloads.json",
      "invalid-streams.json",
      "codex-recovery-cases.json",
    ].includes(name),
);

function parseAll(raw: unknown[]): AgentEvent[] {
  return raw.map((item) => {
    const result = parseAgentEvent(item);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.event;
  });
}

describe("event stream fixtures", () => {
  it("covers streaming, terminal outcomes, auth, quota and cancellation", () => {
    expect(streamFixtures).toEqual(
      expect.arrayContaining([
        "streaming-completed.json",
        "unknown-usage.json",
        "approval-denied.json",
        "cancelled.json",
        "process-exited.json",
        "auth-unavailable.json",
        "quota-exhausted.json",
      ]),
    );
  });

  it.each(streamFixtures)("%s parses and follows the stream rules", (name) => {
    const { expect: expected, events: raw } = fixture<StreamFixture>(name);
    const events = parseAll(raw);
    expect(checkRunEventStream(events)).toEqual({ ok: true });
    const last = events.at(-1)!;
    expect(isTerminalEvent(last)).toBe(true);
    expect(last.type).toBe(expected.terminal);
    for (const event of events)
      expect(event.contractVersion).toBe(CONTRACT_VERSION);
    if (expected.billingStatus) {
      if (last.type !== "run.failed") throw new Error("expected run.failed");
      expect(billingStatusAfterError(last.payload.error)).toBe(
        expected.billingStatus,
      );
    }
  });

  it("keeps run and native identity on every event, including terminal failures", () => {
    for (const name of streamFixtures) {
      const events = parseAll(fixture<StreamFixture>(name).events);
      for (const event of events) expect(event.runId).toBe("run_fixture_01");
    }
    const cancelled = parseAll(
      fixture<StreamFixture>("cancelled.json").events,
    ).at(-1)!;
    expect(cancelled).toMatchObject({
      type: "run.interrupted",
      providerSessionId: "thr_redacted_01",
      providerTurnId: "turn_redacted_01",
      payload: { cause: "cancel_requested" },
    });
  });

  it("keeps unknown usage distinct from zero", () => {
    const events = parseAll(
      fixture<StreamFixture>("unknown-usage.json").events,
    );
    const last = events.at(-1)!;
    if (last.type !== "run.completed")
      throw new Error("expected run.completed");
    expect(last.payload.usage).toEqual({
      tokens: { status: "unknown" },
      cost: { status: "unknown" },
    });
    const zeroAsUnknown = agentEventSchema.safeParse({
      ...last,
      payload: {
        usage: {
          tokens: { status: "unknown", totalTokens: 0 },
          cost: { status: "unknown" },
        },
      },
    });
    expect(zeroAsUnknown.success).toBe(false);
  });
});

describe("invalid payloads", () => {
  type Cases = {
    secretMarker: string;
    cases: { name: string; expectCode: string; payload: unknown }[];
  };
  const { secretMarker, cases } = fixture<Cases>("invalid-payloads.json");

  it.each(cases.map((c) => [c.name, c] as const))(
    "rejects %s without echoing input",
    (_name, testCase) => {
      const result = parseAgentEvent(testCase.payload);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe(testCase.expectCode);
      expect(result.error.issues.length).toBeGreaterThan(0);
      expect(JSON.stringify(result)).not.toContain(secretMarker);
    },
  );

  it("rejects oversized deltas", () => {
    const base = fixture<StreamFixture>("streaming-completed.json")
      .events[1] as AgentEvent;
    const result = parseAgentEvent({
      ...base,
      payload: { messageId: "msg_01", text: "x".repeat(64 * 1024 + 1) },
    });
    expect(result.ok).toBe(false);
  });

  const delta = fixture<StreamFixture>("streaming-completed.json")
    .events[1] as AgentEvent;
  const completed = fixture<StreamFixture>("streaming-completed.json")
    .events[6] as AgentEvent;
  const withText = (event: AgentEvent, text: string) =>
    parseAgentEvent({ ...event, payload: { messageId: "msg_01", text } });

  it.each([
    ["ASCII at the delta cap", delta, "x".repeat(65_536), true],
    ["3-byte text at 65,535 bytes", delta, "界".repeat(21_845), true],
    ["3-byte text at 65,538 bytes", delta, "界".repeat(21_846), false],
    ["3-byte text at 196,608 bytes", delta, "界".repeat(65_536), false],
    ["4-byte text at the delta cap", delta, "😀".repeat(16_384), true],
    ["4-byte text over the delta cap", delta, "😀".repeat(16_385), false],
    ["3-byte message at 262,143 bytes", completed, "界".repeat(87_381), true],
    ["3-byte message at 262,146 bytes", completed, "界".repeat(87_382), false],
  ] as const)("measures %s in UTF-8 bytes", (_name, event, text, valid) => {
    expect(withText(event, text).ok).toBe(valid);
  });
});

describe("stream ordering rules", () => {
  type Cases = {
    cases: { name: string; expectProblem: string; events: unknown[] }[];
  };
  const { cases } = fixture<Cases>("invalid-streams.json");

  it.each(cases.map((c) => [c.name, c] as const))(
    "detects %s",
    (_name, testCase) => {
      const result = checkRunEventStream(parseAll(testCase.events));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.problems.join("\n")).toContain(testCase.expectProblem);
    },
  );

  it("rejects an empty stream", () => {
    expect(checkRunEventStream([])).toEqual({
      ok: false,
      problems: ["stream is empty"],
    });
  });
});

describe("Codex error classification (recovery table)", () => {
  type Cases = {
    cases: {
      signal: string;
      nativeCode: string | null;
      httpStatusCode?: number | null;
      code: string;
      billingStatus: BillingStatus | null;
      retryable?: boolean;
    }[];
  };
  const { cases } = fixture<Cases>("codex-recovery-cases.json");

  it.each(cases.map((c) => [c.signal, c] as const))(
    "%s",
    (_signal, testCase) => {
      const error = classifyCodexError({
        nativeCode: testCase.nativeCode,
        httpStatusCode: testCase.httpStatusCode,
        message: "Sanitized message",
      });
      expect(providerErrorSchema.parse(error)).toEqual(error);
      expect(error.code).toBe(testCase.code);
      expect(error.providerCode).toBe(testCase.nativeCode);
      expect(error.retryable).toBe(testCase.retryable ?? false);
      expect(billingStatusAfterError(error)).toBe(testCase.billingStatus);
    },
  );

  it("does not resolve prototype keys as native codes", () => {
    expect(
      classifyCodexError({ nativeCode: "constructor", message: "x" }).code,
    ).toBe("unknown");
    expect(
      classifyCodexError({ nativeCode: "__proto__", message: "x" }).code,
    ).toBe("unknown");
  });

  it("reports plan consent separately from sign-in", () => {
    expect(
      billingStatusAfterError({
        code: "plan_consent_required",
        message: "Plan usage is not enabled for FounderOS.",
        retryable: false,
        providerCode: null,
        retryAfter: null,
      }),
    ).toBe("consent_required");
  });
});

describe("capability declarations", () => {
  it.each(providerDeclarations.map((d) => [d.providerId, d] as const))(
    "%s matches the schema",
    (_id, declaration) => {
      expect(providerDeclarationSchema.parse(declaration)).toEqual(declaration);
      expect(Object.keys(declaration.capabilities).sort()).toEqual(
        [...capabilityNames].sort(),
      );
    },
  );

  it("matches the reconciliation with the live evidence", () => {
    const statuses = Object.fromEntries(
      capabilityNames.map((name) => [
        name,
        codexAppServerDeclaration.capabilities[name].status,
      ]),
    );
    expect(statuses).toEqual({
      streaming: "supported",
      nativeThreads: "supported",
      resume: "supported",
      interrupt: "supported",
      approvals: "supported",
      tools: "supported",
      mcp: "unverified",
      structuredOutput: "unverified",
      attachments: "unverified",
      tokenUsage: "supported",
    });
    for (const name of capabilityNames) {
      expect(
        codexAppServerDeclaration.capabilities[name].evidence.length,
        name,
      ).toBeGreaterThan(0);
    }
    expect(codexAppServerDeclaration.lastVerifiedAt).not.toBeNull();
  });

  it("declares Codex available with the capabilities verified by the adapter smoke", () => {
    expect(codexAppServerDeclaration.availability.status).toBe("available");
    expect(checkCapability(codexAppServerDeclaration, "interrupt").status).toBe(
      "usable",
    );
    expect(checkCapability(codexAppServerDeclaration, "mcp")).toMatchObject({
      status: "unusable",
      reason: "unverified",
    });
  });

  it("keeps Claude deferred with no billing mode offered", () => {
    expect(claudeCodeDeclaration.availability.status).toBe("deferred");
    expect(claudeCodeDeclaration.billingModes).toEqual([]);
    for (const name of capabilityNames) {
      expect(claudeCodeDeclaration.capabilities[name].status).toBe("blocked");
    }
  });

  it("refuses a supported capability without live evidence", () => {
    const result = capabilityStateSchema.safeParse({
      status: "supported",
      evidence: [
        {
          kind: "schema",
          ref: "docs/PROVIDER_COMPATIBILITY.md",
        },
      ],
    });
    expect(result.success).toBe(false);
  });

  it("cites files that exist", () => {
    for (const declaration of providerDeclarations) {
      for (const state of Object.values(declaration.capabilities)) {
        for (const ref of state.evidence) {
          if (ref.ref.startsWith("http")) continue;
          expect(
            existsSync(join(repoRoot, ref.ref.split("#")[0]!)),
            ref.ref,
          ).toBe(true);
        }
      }
    }
  });
});

describe("unsupported outcomes", () => {
  it("returns a typed reason for unverified and unavailable capabilities", () => {
    expect(
      unsupportedUnlessUsable(codexAppServerDeclaration, "interrupt"),
    ).toBeNull();
    expect(
      unsupportedUnlessUsable(codexAppServerDeclaration, "structuredOutput"),
    ).toMatchObject({
      status: "unsupported",
      capability: "structuredOutput",
      reason: "unverified",
    });
    expect(
      unsupportedUnlessUsable(claudeCodeDeclaration, "streaming"),
    ).toMatchObject({
      reason: "provider_unavailable",
    });
  });

  it("allows a capability once it has live evidence on an available provider", () => {
    const verified = providerDeclarationSchema.parse({
      ...codexAppServerDeclaration,
      availability: { status: "available" },
      capabilities: {
        ...codexAppServerDeclaration.capabilities,
        streaming: {
          status: "supported",
          evidence: [{ kind: "live", ref: "docs/PROVIDER_COMPATIBILITY.md" }],
        },
      },
    });
    expect(unsupportedUnlessUsable(verified, "streaming")).toBeNull();
  });
});

describe("request capabilities", () => {
  const available = {
    ...codexAppServerDeclaration,
    availability: { status: "available" as const },
  };
  const tool = {
    name: "workspace.search",
    description: "Search the workspace",
    inputSchema: { type: "object" },
    requiresApproval: false,
  };
  const liveMcp = {
    status: "supported" as const,
    evidence: [
      { kind: "live" as const, ref: "docs/PROVIDER_COMPATIBILITY.md" },
    ],
  };

  it("lets a plain or resumed Codex chat run once the provider is available", () => {
    expect(checkCodexRequest(available, { tools: [] })).toBeNull();
    expect(
      checkCodexRequest(available, { providerSessionId: "thr_01", tools: [] }),
    ).toBeNull();
  });

  it("refuses a request that carries tools", () => {
    expect(checkCodexRequest(available, { tools: [tool] })).toMatchObject({
      status: "unsupported",
      capability: "tools",
      reason: "unverified",
    });
  });

  it("keeps refusing carried tools when generic MCP is verified", () => {
    const withMcp = providerDeclarationSchema.parse({
      ...available,
      capabilities: { ...available.capabilities, mcp: liveMcp },
    });
    expect(checkCodexRequest(withMcp, { tools: [] })).toBeNull();
    expect(checkCodexRequest(withMcp, { tools: [tool] })).toMatchObject({
      status: "unsupported",
      capability: "tools",
      reason: "unverified",
    });
  });

  it("refuses everything while the provider is blocked", () => {
    expect(
      checkCodexRequest(
        {
          ...codexAppServerDeclaration,
          availability: { status: "blocked", reason: "Authorization missing." },
        },
        { tools: [] },
      ),
    ).toMatchObject({ reason: "provider_unavailable" });
  });
});

describe("approvals", () => {
  const events = parseAll(
    fixture<StreamFixture>("approval-denied.json").events,
  );
  const pending = events.find(
    (e): e is ApprovalRequestedEvent => e.type === "approval.requested",
  )!;
  const decision: ApprovalDecision = approvalDecisionSchema.parse({
    contractVersion: 2,
    runId: pending.runId,
    providerSessionId: pending.providerSessionId,
    providerTurnId: pending.providerTurnId,
    approvalId: pending.payload.approvalId,
    providerRequestId: pending.payload.providerRequestId,
    actionHash: pending.payload.actionHash,
    decision: "deny",
    decidedAt: "2026-12-10T12:00:05Z",
  });
  const now = new Date("2026-12-10T12:00:05Z");

  it("accepts a decision bound to the exact pending request", () => {
    expect(
      checkApprovalBinding(pending, decision, { now, stillPending: true }),
    ).toEqual({ ok: true });
  });

  it.each([
    ["not_pending", decision, { now, stillPending: false }],
    [
      "run_mismatch",
      { ...decision, runId: "run_other" },
      { now, stillPending: true },
    ],
    [
      "request_mismatch",
      { ...decision, providerRequestId: "req_other" },
      { now, stillPending: true },
    ],
    [
      "action_hash_mismatch",
      { ...decision, actionHash: "0".repeat(64) },
      { now, stillPending: true },
    ],
    [
      "native_identity_mismatch",
      { ...decision, providerSessionId: "thr_other" },
      { now, stillPending: true },
    ],
    [
      "native_identity_mismatch",
      { ...decision, providerTurnId: "turn_other" },
      { now, stillPending: true },
    ],
    [
      "native_identity_mismatch",
      { ...decision, providerSessionId: undefined },
      { now, stillPending: true },
    ],
    [
      "native_identity_mismatch",
      { ...decision, providerTurnId: undefined },
      { now, stillPending: true },
    ],
    [
      "expired",
      decision,
      { now: new Date("2026-12-10T12:10:00Z"), stillPending: true },
    ],
  ] as const)("rejects %s", (reason, candidate, options) => {
    expect(checkApprovalBinding(pending, candidate, options)).toEqual({
      ok: false,
      reason,
    });
  });

  it("rejects native IDs the pending request does not have", () => {
    const pendingWithoutTurn = { ...pending, providerTurnId: undefined };
    expect(
      checkApprovalBinding(pendingWithoutTurn, decision, {
        now,
        stillPending: true,
      }),
    ).toEqual({ ok: false, reason: "native_identity_mismatch" });
  });

  it("offers no session-wide or policy-amending approval", () => {
    expect(
      approvalDecisionSchema.safeParse({
        ...decision,
        decision: "acceptForSession",
      }).success,
    ).toBe(false);
  });
});

describe("delivery failures", () => {
  const identity = {
    runId: "run_fixture_01",
    providerSessionId: "thr_redacted_01",
    providerTurnId: "turn_redacted_01",
  };
  const lost = classifyCodexError({
    nativeCode: "responseStreamDisconnected",
    message: "Connection lost after the write.",
  });

  // Exhaustive over outcome statuses: adding a status without deciding how to
  // reconcile it fails type checking here.
  function needsReconciliation(
    outcome: CancellationOutcome | ApprovalDeliveryOutcome,
  ): boolean {
    switch (outcome.status) {
      case "delivery_unknown":
        return true;
      case "requested":
      case "already_terminal":
      case "not_found":
      case "delivered":
      case "rejected":
      case "unsupported":
      case "failed":
        return false;
    }
  }

  it("keeps run and approval identity on failed and uncertain writes", () => {
    const cancel: CancellationOutcome = {
      status: "failed",
      identity,
      error: lost,
    };
    const approval: ApprovalDeliveryOutcome = {
      status: "delivery_unknown",
      identity,
      approvalId: "apr_01",
      error: lost,
    };
    expect(cancel.identity).toEqual(identity);
    expect(approval).toMatchObject({ identity, approvalId: "apr_01" });
    expect(needsReconciliation(cancel)).toBe(false);
    expect(needsReconciliation(approval)).toBe(true);
  });
});

describe("requests and health", () => {
  const request = {
    contractVersion: 2,
    runId: "run_fixture_01",
    workspaceId: "ws_01",
    projectId: "00000000-0000-4000-8000-000000000002",
    modelId: "model_redacted",
    billingMode: "plan",
    agentVersionId: "agv_01",
    skillVersionIds: [],
    policyVersionId: "pol_01",
    prompt: "Summarize the brief.",
    contextManifestId: "ctx_01",
    sandboxDir: "/tmp/founderos-sandbox",
    tools: [],
    limits: {
      maxDurationMs: 600_000,
      maxOutputBytes: 1_048_576,
      maxToolCalls: 10,
    },
  };

  it("does not treat a version 1 request as executable", () => {
    const { projectId, ...older } = request;
    expect(projectId).toBeDefined();
    expect(
      agentRequestSchema.safeParse({ ...older, contractVersion: 1 }).success,
    ).toBe(false);
  });

  it("refuses an event of another contract version", () => {
    const [stored] = fixture<StreamFixture>("approval-denied.json").events;
    expect(parseAgentEvent(stored).ok).toBe(true);
    expect(
      parseAgentEvent({ ...(stored as object), contractVersion: 1 }).ok,
    ).toBe(false);
  });

  it("accepts a request carrying references only", () => {
    expect(agentRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([
    ["an unknown billing mode", { billingMode: "subscription_proxy" }],
    ["a credential field", { apiKey: "x" }],
    ["a relative sandbox path", { sandboxDir: "sandbox" }],
  ])("rejects %s", (_name, change) => {
    expect(
      agentRequestSchema.safeParse({ ...request, ...change }).success,
    ).toBe(false);
  });

  it("represents a not-configured provider with unknown billing details", () => {
    const health = {
      contractVersion: 2,
      providerId: "codex-app-server",
      status: "not_configured",
      checkedAt: "2026-12-10T12:00:00Z",
      runtimeVersion: null,
      auth: { status: "unknown", method: null },
      billing: {
        mode: null,
        status: "not_configured",
        resetsAt: null,
        usageSettingsUrl: null,
      },
      message: null,
    };
    expect(providerHealthSchema.safeParse(health).success).toBe(true);
    expect(
      providerHealthSchema.safeParse({
        ...health,
        auth: { ...health.auth, token: "x" },
      }).success,
    ).toBe(false);
  });
});

describe("approval previews", () => {
  const stored = fixture<StreamFixture>("approval-denied.json").events.find(
    (e) => (e as { type?: string }).type === "approval.requested",
  ) as { payload: Record<string, unknown> };
  const parse = (preview?: unknown) =>
    parseAgentEvent({
      ...stored,
      payload: {
        ...stored.payload,
        ...(preview === undefined ? {} : { preview }),
      },
    });

  it("decodes an event stored without a preview", () => {
    expect(parse()).toMatchObject({
      ok: true,
      event: { payload: { preview: null } },
    });
  });

  it("accepts a command preview and refuses one that does not fit", () => {
    const preview = { kind: "command", command: "ls", cwd: "/tmp" };
    expect(parse(preview).ok).toBe(true);
    // The producer limits a command to 8,192 characters before look-alike marks.
    expect(parse({ ...preview, command: "x".repeat(32_001) }).ok).toBe(false);
    expect(parse({ ...preview, extra: true }).ok).toBe(false);
  });
});
