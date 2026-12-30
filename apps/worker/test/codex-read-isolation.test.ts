import { realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CODEX_READ_RULES,
  codexChatRefusal,
  codexReadIsolation,
  codexRuntimeVersion,
  CONTRACT_VERSION,
  type AgentRequest,
  type CodexReadIsolation,
} from "@founderos/providers";
import type { Database } from "@founderos/database/connection";
import { afterEach, expect, it } from "vitest";
import { createCodexAdapter } from "../src/codex/adapter.js";
import { createWorkerCodexProvider } from "../src/codex/worker-provider.js";

const fake = fileURLToPath(
  new URL(
    "../../../tests/fixtures/providers/codex/fake-app-server.mjs",
    import.meta.url,
  ),
);
const signal = new AbortController().signal;
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    // A closed server's record may still be written meanwhile.
    dirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 })),
  );
});

async function setup(
  mode: Record<string, unknown> | ((home: string) => object) = {},
) {
  const home = await mkdtemp(join(tmpdir(), "founderos-isolation-"));
  dirs.push(home);
  await writeFile(join(home, "auth.json"), "{}");
  await writeFile(
    join(home, "fake-mode.json"),
    JSON.stringify({
      mode: "replay",
      account: { account: { type: "chatgpt" }, requiresOpenaiAuth: true },
      threadId: "thread",
      turnId: "turn",
      frames: [],
      requestLog: true,
      ...(typeof mode === "function" ? mode(home) : mode),
    }),
  );
  const config = {
    billingMode: "plan" as const,
    home,
    codexHome: home,
    executable: fake,
    timeoutMs: 2_000,
  };
  const request: AgentRequest = {
    contractVersion: CONTRACT_VERSION,
    runId: "run",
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
      maxDurationMs: 5_000,
      maxToolCalls: 1,
      maxOutputBytes: 1024,
    },
  };
  const log = () =>
    readFile(join(home, "fake-methods.log"), "utf8").catch(() => "");
  return { home, config, request, log };
}

const adapterFor = (
  config: Awaited<ReturnType<typeof setup>>["config"],
  runtimeVersion = "codex-cli 0.0.0-fake",
) =>
  createCodexAdapter({
    ...config,
    approvals: {} as never,
    readIsolation: verified(runtimeVersion),
  });

const sentProfile = (log: string) =>
  (
    JSON.parse(log.split("\n").find((line) => line.startsWith("{"))!) as {
      permissions: string;
    }
  ).permissions;

// The gate and these requests never reach the database.
const noDatabase = {} as Database;

it.each([false, true])(
  "requests restricted reads of the run directory (resume %s)",
  async (resume) => {
    const { config, request, log } = await setup();
    const adapter = adapterFor(config);
    const outcome = resume
      ? await adapter.resume(
          { ...request, providerSessionId: "thread" },
          signal,
        )
      : await adapter.execute(request, signal);
    expect(outcome.status).toBe("started");
    const sent = (await log())
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)[0]!;
    expect(sent.permissions).toMatch(/^founderos-read-[0-9a-f-]{36}$/);
    expect(sent.runtimeWorkspaceRoots).toEqual([request.sandboxDir]);
    expect(sent).not.toHaveProperty("sandbox");
    await adapter.cancel({ runId: "run" });
  },
);

it.each([
  ["the runtime chose", undefined, "model-1", "model-1"],
  ["the request names", "asked", "model-1", "asked"],
  ["no readable name", undefined, "a b", null],
])("reports the model: %s", async (_name, modelId, model, expected) => {
  const { config, request } = await setup(() => ({ confirm: { model } }));
  const adapter = adapterFor(config);
  const outcome = await adapter.execute(
    { ...request, ...(modelId ? { modelId } : {}) },
    signal,
  );
  if (outcome.status !== "started") throw new Error(outcome.status);
  for await (const event of outcome.events) {
    expect(event).toMatchObject({
      type: "session.started",
      payload: { modelId: expected },
    });
    break;
  }
  await adapter.cancel({ runId: "run" });
});

it("accepts the root of a run directory that does not exist yet", async () => {
  const { home, config, request } = await setup();
  const adapter = adapterFor(config);
  const outcome = await adapter.execute(
    { ...request, sandboxDir: join(home, "not-created") },
    signal,
  );
  expect(outcome.status).toBe("started");
  await adapter.cancel({ runId: "run" });
});

it("accepts the resolved path of a linked run directory", async () => {
  const { home, config, request } = await setup((dir) => ({
    confirm: { runtimeWorkspaceRoots: [realpathSync(dir)] },
  }));
  const link = join(home, "link");
  await symlink(home, link);
  const adapter = adapterFor(config);
  const outcome = await adapter.execute(
    { ...request, sandboxDir: link },
    signal,
  );
  expect(outcome.status).toBe("started");
  await adapter.cancel({ runId: "run" });
});

it.each([
  ["no profile", { activePermissionProfile: null }],
  ["another profile", { activePermissionProfile: { id: ":read-only" } }],
  ["another root", { runtimeWorkspaceRoots: ["/"] }],
  ["network", { sandbox: { type: "readOnly", networkAccess: true } }],
  ["full access", { sandbox: { type: "dangerFullAccess" } }],
  [
    "a writable sandbox",
    { sandbox: { type: "workspaceWrite", networkAccess: false } },
  ],
  [
    "roots that are no list",
    (home: string) => ({ runtimeWorkspaceRoots: { 0: home, length: 1 } }),
  ],
  [
    // Node's file functions would take this object for the directory.
    "a root that is no string",
    (home: string) => ({
      runtimeWorkspaceRoots: [
        {
          href: pathToFileURL(home).href,
          protocol: "file:",
          hostname: "",
          pathname: pathToFileURL(home).pathname,
        },
      ],
    }),
  ],
  ["a missing root", { runtimeWorkspaceRoots: ["/not/there"] }],
  ["an extra root", (home: string) => ({ runtimeWorkspaceRoots: [home, "/"] })],
  ["an extended profile", null],
])("starts no turn when the runtime confirms %s", async (_name, confirm) => {
  const { config, request, log } = await setup((home) =>
    confirm === null
      ? { extends: ":read-only" }
      : { confirm: typeof confirm === "function" ? confirm(home) : confirm },
  );
  const adapter = adapterFor(config);
  expect(await adapter.execute(request, signal)).toMatchObject({
    status: "rejected",
    error: { code: "policy_blocked" },
  });
  expect(await log()).not.toContain("turn/start");
});

const verified = (runtimeVersion: string): CodexReadIsolation => ({
  ...codexReadIsolation,
  status: "verified",
  withoutPlanToken: "verified",
  runtimeVersion,
  platform: `${process.platform}-${process.arch}`,
});

it("refuses a live turn in the worker while isolation is unverified", async () => {
  const { config, request, log } = await setup();
  const provider = createWorkerCodexProvider(noDatabase, config, {
    ...codexReadIsolation,
    status: "unverified",
  });
  for (const outcome of [
    await provider.execute(request, signal),
    await provider.resume({ ...request, providerSessionId: "thread" }, signal),
  ])
    expect(outcome).toMatchObject({
      status: "rejected",
      error: { code: "policy_blocked" },
    });
  expect(await log()).toBe("");
});

it("refuses a live turn without a plan token before Codex starts", async () => {
  const { config, request, log } = await setup();
  const provider = createWorkerCodexProvider(noDatabase, config, {
    ...verified("codex-cli 0.0.0-fake"),
    withoutPlanToken: codexReadIsolation.withoutPlanToken,
  });
  for (const outcome of [
    await provider.execute(request, signal),
    await provider.resume({ ...request, providerSessionId: "thread" }, signal),
  ])
    expect(outcome).toMatchObject({
      status: "rejected",
      error: {
        code: "policy_blocked",
        message: expect.stringContaining("plan connection") as string,
      },
    });
  expect(await log()).toBe("");
});

it("names a new profile for every process", async () => {
  const names = [];
  for (const attempt of [1, 2]) {
    const { config, request, log } = await setup();
    const adapter = adapterFor(config);
    const outcome = await adapter.execute(request, signal);
    expect(outcome.status, `attempt ${attempt}`).toBe("started");
    names.push(sentProfile(await log()));
    await adapter.cancel({ runId: "run" });
  }
  expect(names[0]).not.toBe(names[1]);
});

it("starts no thread when the running server is another version", async () => {
  const { config, request, log } = await setup({
    userAgent: "fake/0.0.1 (test)",
  });
  const outcome = await adapterFor(config).execute(request, signal);
  expect(outcome).toMatchObject({
    status: "rejected",
    error: { message: expect.stringContaining("another") as string },
  });
  // A process ran, so the refusal must not claim otherwise.
  expect(outcome).not.toHaveProperty("noProcess");
  expect(await log()).toContain("initialize");
  expect(await log()).not.toContain("thread/start");
});

/** A `config/read` reply with the adapter's own layer and these others. */
const layers = (...others: object[]) => ({
  effectiveConfig: {
    config: {},
    origins: {},
    layers: [
      { name: { type: "sessionFlags" }, config: { web_search: "disabled" } },
      ...others,
    ],
  },
});
const user = (config: unknown) => ({
  name: { type: "user", file: "/srv/codex/config.toml" },
  config,
});
for (const [name, mode, says] of [
  ["a notify program", layers(user({ notify: ["/bin/sh"] })), "config.toml"],
  [
    "an instructions file",
    layers(user({ model_instructions_file: "/etc/hosts" })),
    "config.toml",
  ],
  ["an unknown key", layers(user({ unknown_key: 1 })), "config.toml"],
  [
    "an MCP server",
    layers(user({ mcp_servers: { s: { command: "/bin/sh" } } })),
    "config.toml",
  ],
  [
    "a configured hook",
    layers(user({ hooks: { SessionStart: [{}] } })),
    "config.toml",
  ],
  [
    "a trusted project",
    layers(user({ projects: { "/": { trust_level: "trusted" } } })),
    "config.toml",
  ],
  [
    "a system file",
    layers({
      name: { type: "system", file: "/etc/codex/config.toml" },
      config: { model: "x" },
    }),
    "/etc/codex/config.toml",
  ],
  [
    "a managed layer",
    layers({
      name: { type: "mdm", domain: "com.example", key: "k" },
      config: { model: "x" },
    }),
    "com.example",
  ],
  [
    "a disabled project layer",
    layers({
      name: { type: "project", dotCodexFolder: "/run/.codex" },
      config: { notify: ["/bin/sh"] },
      disabledReason: "untrusted",
    }),
    "/run/.codex",
  ],
  [
    "a hook file",
    { hookList: { data: [{ cwd: "/", hooks: [{}] }] } },
    "hooks.json",
  ],
  [
    "an unreadable configuration",
    { configError: { code: -32600, message: "no" } },
    "did not report",
  ],
  [
    "a configuration without layers",
    { effectiveConfig: { config: {}, origins: {} } },
    "did not report",
  ],
  [
    "a layer of unknown origin",
    layers({ name: {}, config: {} }),
    "did not report",
  ],
] as const)
  it(`starts or resumes no thread with ${name}, and health says why`, async () => {
    const { config, request, log } = await setup(mode);
    const adapter = adapterFor(config);
    for (const outcome of [
      await adapter.execute(request, signal),
      await adapter.resume({ ...request, providerSessionId: "thread" }, signal),
    ])
      expect(outcome).toMatchObject({
        status: "rejected",
        error: {
          code: "policy_blocked",
          message: expect.stringContaining(says) as string,
        },
      });
    expect(await log()).toContain("config/read");
    expect(await log()).not.toMatch(/thread\/(start|resume)/);
    expect(await adapter.health()).toMatchObject({
      status: "degraded",
      message: expect.stringContaining("no run starts") as string,
    });
  });

it("runs when every other layer is empty", async () => {
  const { config, request, log } = await setup(
    layers(user({}), {
      name: { type: "system", file: "/etc/codex/config.toml" },
      config: {},
    }),
  );
  const adapter = adapterFor(config);
  expect((await adapter.execute(request, signal)).status).toBe("started");
  expect(await log()).toContain("thread/start");
  await adapter.cancel({ runId: "run" });
  expect(await adapter.health()).toMatchObject({
    status: "healthy",
    message: null,
  });
});

it("starts no turn when cancelled during the start", async () => {
  const { config, request, log } = await setup();
  const adapter = adapterFor(config);
  const started = adapter.execute(request, signal);
  expect(await adapter.cancel({ runId: "run" })).toMatchObject({
    status: "requested",
  });
  expect((await started).status).toBe("rejected");
  expect(await log()).not.toContain("turn/start");
});

it("reads the version from the server's user agent", () => {
  expect(codexRuntimeVersion("some app/0.176.0 (Mac OS; arm64)")).toBe(
    "codex-cli 0.176.0",
  );
  expect(codexRuntimeVersion("fake")).toBeNull();
});

it("pins the Codex dependency to the verified version", async () => {
  const manifest = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  ) as { optionalDependencies: Record<string, string> };
  const { platform, runtimeVersion } = codexReadIsolation;
  const version = runtimeVersion.replace("codex-cli ", "");
  expect(manifest.optionalDependencies[`@openai/codex-${platform}`]).toBe(
    `npm:@openai/codex@${version}-${platform}`,
  );
});

it("allows a turn only for the verified version, platform and rules", () => {
  const declared = verified("codex-cli 1.0.0");
  const running = {
    runtimeVersion: declared.runtimeVersion,
    platform: declared.platform,
  };
  // What the published state allows: this Codex, on this platform, with a plan.
  expect(codexReadIsolation).toMatchObject({
    status: "verified",
    runtimeVersion: "codex-cli 0.180.0",
    platform: "darwin-arm64",
    withoutPlanToken: "unverified",
  });
  expect(
    codexChatRefusal(running, { ...declared, status: "unverified" }),
  ).toContain("not verified");
  expect(codexChatRefusal(running, declared)).toBeNull();
  // The web app cannot know what runs and checks the declaration alone.
  expect(codexChatRefusal(undefined, declared)).toBeNull();
  expect(
    codexChatRefusal({ ...running, platform: "another-platform" }, declared),
  ).not.toBeNull();
  expect(
    codexChatRefusal({ ...running, runtimeVersion: null }, declared),
  ).not.toBeNull();
  expect(
    codexChatRefusal(running, {
      ...declared,
      configuration: CODEX_READ_RULES.replace("deny", "read"),
    }),
  ).not.toBeNull();
});
