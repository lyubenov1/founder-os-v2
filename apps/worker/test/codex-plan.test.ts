import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ApprovalRecord, ApprovalStore } from "@founderos/agents";
import {
  CONTRACT_VERSION,
  ensurePlanAccessToken,
  loadPlanHealthSnapshot,
  PLAN_CLIENT_NAME,
  PLAN_USAGE_SCOPE,
  savePlanProfile,
  type AgentRequest,
  type BillingStatus,
  type PlanAccessResult,
  codexReadIsolation,
} from "@founderos/providers";
import { afterEach, expect, it } from "vitest";
import { createCodexAdapter } from "../src/codex/adapter.js";
import {
  buildAppServerCommand,
  initializeAppServer,
} from "../src/codex/process.js";
import { publishPlanHealthSnapshot } from "../src/codex/worker-provider.js";

const fixtures = fileURLToPath(
  new URL("../../../tests/fixtures/providers/codex/", import.meta.url),
);
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    // A closed server's record may still be written meanwhile.
    dirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })),
  );
});

function readyToken(): PlanAccessResult {
  return {
    status: "ready",
    accessToken: "plan-access-token",
    credentialKey: "plan-key-1",
    classification: {
      state: "ready",
      billingStatus: "active",
      planEnabled: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };
}

function blocked(
  billingStatus: BillingStatus,
  state: "missing" | "consent_required",
): PlanAccessResult {
  return {
    status: "unavailable",
    credentialKey: "plan-key-blocked",
    classification: {
      state,
      billingStatus,
      planEnabled: false,
      expiresAt: null,
    },
  };
}

async function setup(
  resolvePlanAccessToken: () => Promise<PlanAccessResult>,
  fake: Record<string, unknown> = {},
) {
  const home = await mkdtemp(join(tmpdir(), "founderos-plan-adapter-"));
  dirs.push(home);
  // No auth.json on purpose: plan mode must not need native Codex sign-in.
  await writeFile(
    join(home, "fake-mode.json"),
    JSON.stringify({ mode: "no-openai-auth", ...fake }),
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
        expiresAt: new Date(now.getTime() + input.expiresInMs).toISOString(),
        requestedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      records.set(approval.id, approval);
      return Promise.resolve({ status: "requested", approval });
    },
    get(id) {
      return Promise.resolve(records.get(id) ?? null);
    },
    consume() {
      return Promise.resolve({ status: "rejected", reason: "not_found" });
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
    home,
    codexHome: home,
    approvals,
    executable: join(fixtures, "fake-app-server.mjs"),
    timeoutMs: 650,
    resolvePlanAccessToken,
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
      maxDurationMs: 3_000,
      maxToolCalls: 10,
      maxOutputBytes: 64 * 1024,
    },
  };
  return { provider, request, home };
}

it("spawns natively without a plan token and with the documented plan provider with one", () => {
  const base = {
    executable: "/bin/codex",
    codexHome: "/tmp/home",
    home: "/tmp/home",
  };
  const native = buildAppServerCommand(base);
  expect(native.args.join(" ")).not.toContain("openai_chatgpt_plan");
  // Codex 0.179.0 otherwise contacts github.com and chatgpt.com for plugins.
  expect(native.args.join(" ")).toContain("--disable apps --disable plugins");
  expect(native.args.join(" ")).not.toContain("multi_agent");
  // Skill files outside the run directory are not offered to the model.
  expect(native.args.join(" ")).toContain(
    "-c skills.include_instructions=false",
  );
  for (const setting of [
    "analytics.enabled=false",
    "feedback.enabled=false",
    'otel.exporter="none"',
    'otel.metrics_exporter="none"',
    'otel.trace_exporter="none"',
    "check_for_update_on_startup=false",
  ])
    expect(native.args.join(" ")).toContain(`-c ${setting}`);
  expect(native.env.ACCESS_TOKEN).toBeUndefined();

  const plan = buildAppServerCommand({ ...base, planAccessToken: "token-1" });
  const joined = plan.args.join("\n");
  expect(joined).toContain('model_provider="openai_chatgpt_plan"');
  // The plan service refuses the messages of sub-agents.
  expect(joined).toContain("--disable\nmulti_agent");
  expect(joined).toContain("features.multi_agent_v2.disable_native_tools=true");
  expect(joined).toContain(
    'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
  );
  expect(joined).toContain(
    "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
  );
  expect(joined).toContain(
    'model_providers.openai_chatgpt_plan.wire_api="responses"',
  );
  expect(plan.env.ACCESS_TOKEN).toBe("token-1");
  // Without this, Codex 0.179.0 gives the token to every command it runs.
  expect(joined).toContain(
    '-c\nshell_environment_policy.exclude=["ACCESS_TOKEN"]',
  );
});

it("reports healthy in plan mode with a null native account", async () => {
  const { provider } = await setup(() => Promise.resolve(readyToken()));
  const health = await provider.health();
  expect(health.status).toBe("healthy");
  expect(health.auth.status).toBe("signed_in");
  expect(health.billing.mode).toBe("plan");
});

it("reports consent_required health and refuses a turn without spawning when blocked", async () => {
  const { provider, request, home } = await setup(() =>
    Promise.resolve(blocked("consent_required", "consent_required")),
  );
  const health = await provider.health();
  expect(health.billing.status).toBe("consent_required");
  expect(health.auth.status).toBe("signed_out");

  const outcome = await provider.execute(request, new AbortController().signal);
  expect(outcome).toMatchObject({
    status: "rejected",
    error: { code: "plan_consent_required" },
  });
  await expect(access(join(home, "fake.pid"))).rejects.toThrow();
});

it("starts a turn on the plan token without native credentials", async () => {
  const { provider, request } = await setup(() =>
    Promise.resolve(readyToken()),
  );
  const controller = new AbortController();
  const outcome = await provider.execute(request, controller.signal);
  expect(outcome.status).toBe("started");
  if (outcome.status === "started") {
    expect(outcome.identity.providerSessionId).toBe("fake-thread");
    const settled = Promise.race([
      (async () => {
        for await (const event of outcome.events) {
          void event;
        }
        return "ended";
      })(),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("timeout"), 2_000),
      ),
    ]);
    controller.abort();
    await settled;
  }
});

it("refuses a turn with sign_in_required billing and never spawns when signed out", async () => {
  const { provider, request, home } = await setup(() =>
    Promise.resolve(blocked("sign_in_required", "missing")),
  );
  const outcome = await provider.execute(request, new AbortController().signal);
  expect(outcome).toMatchObject({
    status: "rejected",
    error: { code: "auth_required" },
    noProcess: true,
  });
  await expect(access(join(home, "fake.pid"))).rejects.toThrow();
  const health = await provider.health();
  expect(health.billing.status).toBe("sign_in_required");
});

it("initializes App Server with the registered OAuth client name and title", async () => {
  const home = await mkdtemp(join(tmpdir(), "founderos-plan-init-"));
  dirs.push(home);
  let seenMethod = "";
  let seenParams: unknown;
  const rpc = {
    request: (method: string, params: unknown) => {
      seenMethod = method;
      seenParams = params;
      return Promise.resolve({
        userAgent: "test",
        codexHome: home,
        platformFamily: "unix",
        platformOs: "macos",
      });
    },
    notify: () => undefined,
  } as unknown as Parameters<typeof initializeAppServer>[0];
  await initializeAppServer(rpc, home);
  expect(seenMethod).toBe("initialize");
  expect(seenParams).toEqual({
    clientInfo: {
      name: PLAN_CLIENT_NAME,
      title: "FounderOS",
      version: "0.1.0",
    },
  });
});

it("does not spawn for a refresh that drops plan permission (real plan store)", async () => {
  const planDir = await mkdtemp(join(tmpdir(), "founderos-plan-reduced-"));
  dirs.push(planDir);
  await savePlanProfile(planDir, {
    clientId: "oaiapp_reduced",
    subject: "subject-reduced",
    issuer: "https://auth.openai.com",
    idToken: "id-token",
    accessToken: "access-old",
    refreshToken: "refresh-old",
    scopes: ["openid", "offline_access", PLAN_USAGE_SCOPE],
    expiresAt: new Date(Date.now() - 1000).toISOString(),
    savedAt: new Date().toISOString(),
  });
  const fetchImpl = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          access_token: "access-reduced",
          refresh_token: "refresh-new",
          expires_in: 3600,
          scope: "openid profile email",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  const { provider, request, home } = await setup(() =>
    ensurePlanAccessToken(planDir, { fetchImpl }),
  );

  const outcome = await provider.execute(request, new AbortController().signal);
  expect(outcome).toMatchObject({
    status: "rejected",
    error: { code: "plan_consent_required" },
  });
  await expect(access(join(home, "fake.pid"))).rejects.toThrow();
});

it("publishes a worker health snapshot into the plan store", async () => {
  const planDir = await mkdtemp(join(tmpdir(), "founderos-plan-snapshot-"));
  dirs.push(planDir);
  const health = await setup(() => Promise.resolve(readyToken())).then(
    ({ provider }) => provider.health(),
  );
  await publishPlanHealthSnapshot(
    { health: () => Promise.resolve(health) },
    planDir,
  );
  const snapshot = await loadPlanHealthSnapshot(planDir);
  expect(snapshot?.health.billing.status).toBe(health.billing.status);
  expect(snapshot?.health.contractVersion).toBe(CONTRACT_VERSION);
  expect(snapshot?.credentialKey).toBe("none");
});

function readyKeyed(
  credentialKey: string,
  accessToken: string,
): Extract<PlanAccessResult, { status: "ready" }> {
  return {
    status: "ready",
    accessToken,
    credentialKey,
    classification: {
      state: "ready",
      billingStatus: "active",
      planEnabled: true,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };
}

it("does not mark a replacement session active from a late completion", async () => {
  let current = readyKeyed("session-a", "token-a");
  const frames = [
    {
      method: "turn/completed",
      params: {
        threadId: "fake-thread",
        turn: { id: "turn-1", status: "completed", items: [] },
      },
    },
  ];
  const { provider, request } = await setup(() => Promise.resolve(current), {
    mode: "replay",
    threadId: "fake-thread",
    turnId: "turn-1",
    frames,
  });
  const controller = new AbortController();
  const outcome = await provider.execute(request, controller.signal);
  expect(outcome.status).toBe("started");
  if (outcome.status !== "started") throw new Error("Turn did not start.");
  current = readyKeyed("session-b", "token-b");
  expect((await provider.health()).billing.status).toBe("unknown");
  const events: unknown[] = [];
  for await (const event of outcome.events) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "run.completed" });
  expect((await provider.health()).billing.status).toBe("unknown");
  controller.abort();
});

it("does not attribute a late usage-limit failure to a replacement session", async () => {
  let current = readyKeyed("session-a", "token-a");
  const frames = [
    {
      method: "turn/completed",
      params: {
        threadId: "fake-thread",
        turn: {
          id: "turn-1",
          status: "failed",
          items: [],
          error: { codexErrorInfo: "usageLimitExceeded" },
        },
      },
    },
  ];
  const { provider, request } = await setup(() => Promise.resolve(current), {
    mode: "replay",
    threadId: "fake-thread",
    turnId: "turn-1",
    frames,
  });
  const controller = new AbortController();
  const outcome = await provider.execute(request, controller.signal);
  expect(outcome.status).toBe("started");
  if (outcome.status !== "started") throw new Error("Turn did not start.");
  current = readyKeyed("session-b", "token-b");
  expect((await provider.health()).billing.status).toBe("unknown");
  const events: unknown[] = [];
  for await (const event of outcome.events) events.push(event);
  expect(events.at(-1)).toMatchObject({ type: "run.failed" });
  expect((await provider.health()).billing.status).toBe("unknown");
  controller.abort();
});

it("resets billing when the plan credential session changes", async () => {
  let current: PlanAccessResult = blocked("usage_limited", "missing");
  const { provider } = await setup(() => Promise.resolve(current));
  const first = await provider.health();
  expect(first.billing.status).toBe("usage_limited");
  current = readyToken();
  const second = await provider.health();
  expect(second.billing.status).toBe("unknown");
  expect(second.auth.status).toBe("signed_in");
});

const turn = { threadId: "thread", turnId: "turn" };
async function planEvents(frames: unknown[]) {
  const { provider, request, home } = await setup(
    () => Promise.resolve(readyToken()),
    { mode: "replay", threadId: "thread", turnId: "turn", frames },
  );
  const started = await provider.execute(request, new AbortController().signal);
  if (started.status !== "started") throw new Error("Expected a started run.");
  const log = () => readFile(join(home, "fake-methods.log"), "utf8");
  return { provider, events: started.events, log };
}

it("denies a command approval at once in plan mode, and the turn goes on", async () => {
  const { events, log } = await planEvents([
    // An escalation with network access is a command request all the same.
    {
      id: 1,
      method: "item/commandExecution/requestApproval",
      params: {
        ...turn,
        itemId: "tool",
        command: "printenv ACCESS_TOKEN",
        cwd: "/sandbox",
        networkApprovalContext: { host: "example.com" },
      },
    },
    "approval",
    {
      method: "turn/completed",
      params: { threadId: "thread", turn: { id: "turn", status: "completed" } },
    },
  ]);
  const all = [];
  for await (const event of events) all.push(event);
  expect(all.map((event) => event.type)).not.toContain("approval.requested");
  expect(all).toContainEqual(
    expect.objectContaining({
      type: "warning",
      payload: expect.objectContaining({
        code: "plan_command_denied",
      }) as object,
    }),
  );
  expect(all.at(-1)?.type).toBe("run.completed");
  expect(await log()).toContain('"result":{"decision":"decline"}');
  expect(await log()).not.toContain('"accept"');
});

it("keeps a file change approvable in plan mode", async () => {
  const { provider, events } = await planEvents([
    {
      method: "item/started",
      params: {
        ...turn,
        item: {
          type: "fileChange",
          id: "edit",
          changes: [{ path: "a", kind: { type: "add" }, diff: "x" }],
        },
      },
    },
    {
      id: 2,
      method: "item/fileChange/requestApproval",
      params: { ...turn, itemId: "edit" },
    },
    "approval",
  ]);
  for await (const event of events) {
    if (event.type !== "approval.requested") continue;
    expect(event.payload.kind).toBe("file_change");
    await provider.cancel({ runId: event.runId });
    return;
  }
  throw new Error("No file change approval was requested.");
});
