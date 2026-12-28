import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import {
  codexReadProfileArgs,
  PLAN_CLIENT_NAME,
  PLAN_CLIENT_TITLE,
  planStoreDirFromEnv,
} from "@founderos/providers";
import { processTreeDir, trackProcessTree } from "./process-tree.js";
import { RpcClient, type RpcClientOptions } from "./rpc.js";

export type CodexProcessConfig = {
  executable: string;
  codexHome: string;
  home: string;
  timeoutMs?: number;
  /**
   * Plan OAuth access token for this spawn only.
   * Passed to the child as ACCESS_TOKEN; never logged or persisted here.
   */
  planAccessToken?: string;
  /** Name of the restricted-read permission profile for this spawn's threads. */
  readProfile?: string;
};

/**
 * App Server command for one spawn. With a plan token, inference goes to the
 * Responses API with that token under a dedicated provider that needs no
 * native Codex sign-in (requires_openai_auth=false, null account expected).
 */
export function buildAppServerCommand(config: CodexProcessConfig): {
  args: string[];
  env: Record<string, string>;
} {
  const args = [
    "app-server",
    "--listen",
    "stdio://",
    "--disable",
    "apps",
    // Otherwise Codex contacts github.com and chatgpt.com at start for plugins.
    "--disable",
    "plugins",
    "-c",
    'cli_auth_credentials_store="file"',
    "-c",
    'web_search="disabled"',
    // Skill files are instructions from outside the run directory.
    "-c",
    "skills.include_instructions=false",
    // Nothing of Codex's own may leave the machine: analytics, feedback,
    // OpenTelemetry export and update checks are off.
    ...[
      "analytics.enabled=false",
      "feedback.enabled=false",
      'otel.exporter="none"',
      'otel.metrics_exporter="none"',
      'otel.trace_exporter="none"',
      "check_for_update_on_startup=false",
    ].flatMap((setting) => ["-c", setting]),
  ];
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: config.home,
    CODEX_HOME: config.codexHome,
    LANG: "en_US.UTF-8",
  };
  if (config.planAccessToken) {
    args.push(
      // OpenAI's plan service refuses requests with sub-agent messages, so
      // the turn that starts one fails. Two switches, one per kind of model.
      "--disable",
      "multi_agent",
      "-c",
      "features.multi_agent_v2.disable_native_tools=true",
      "-c",
      'model_provider="openai_chatgpt_plan"',
      "-c",
      'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
      "-c",
      'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
      "-c",
      'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
      "-c",
      'model_providers.openai_chatgpt_plan.wire_api="responses"',
      "-c",
      "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
      "-c",
      "model_providers.openai_chatgpt_plan.supports_websockets=false",
      // Codex passes its environment on to the commands it runs.
      "-c",
      'shell_environment_policy.exclude=["ACCESS_TOKEN"]',
    );
    env.ACCESS_TOKEN = config.planAccessToken;
  }
  if (config.readProfile)
    args.push(...codexReadProfileArgs(config.readProfile));
  return { args, env };
}

/** What `thread/start` and `thread/resume` set so the thread runs under the read profile. */
export function codexThreadParams(sandboxDir: string, readProfile: string) {
  return {
    cwd: sandboxDir,
    permissions: readProfile,
    runtimeWorkspaceRoots: [sandboxDir],
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  };
}

export function openAppServer(
  config: CodexProcessConfig,
  signal: AbortSignal,
  handlers: Omit<RpcClientOptions, "input" | "output"> = {},
) {
  signal.throwIfAborted();
  const command = buildAppServerCommand(config);
  const child = spawn(config.executable, command.args, {
    cwd: config.home,
    env: command.env,
    stdio: ["pipe", "pipe", "pipe"],
    // A group of its own: a signal to the worker's group does not kill it
    // abruptly, so it sees its input close and ends its commands itself.
    detached: true,
  });
  let tree: ReturnType<typeof trackProcessTree> | undefined;
  try {
    if (child.pid !== undefined)
      tree = trackProcessTree(processTreeDir(config.codexHome), child.pid);
  } catch (cause) {
    // Not recorded, so it must not run on: it has started nothing yet.
    child.kill("SIGKILL");
    throw cause;
  }
  let ended: Promise<boolean> | undefined;
  /**
   * Ends the App Server and every process below it. Resolves to whether all
   * of them are proven gone; until then the record keeps the next Codex
   * start waiting or refused.
   */
  function close() {
    if (ended) return ended;
    signal.removeEventListener("abort", stop);
    rpc.close();
    const release = () => child.stdin.destroy();
    // Without a process number nothing was started. Its input closes only
    // once the tree is read: a server that exits first can lose its commands.
    if (tree) ended = tree.end(release);
    else {
      release();
      ended = Promise.resolve(true);
    }
    return ended;
  }
  const stop = () => void close();
  const rpc = new RpcClient({
    ...handlers,
    input: child.stdout,
    output: child.stdin,
    defaultTimeoutMs: config.timeoutMs ?? 10_000,
    onClose() {
      handlers.onClose?.();
      stop();
    },
  });
  child.stderr.resume(); // Diagnostics can include local paths and credentials.
  child.on("error", stop);
  child.once("close", stop);
  signal.addEventListener("abort", stop, { once: true });
  return { rpc, close };
}

export async function initializeAppServer(
  rpc: RpcClient,
  codexHome: string,
  /** Permission profiles on threads are part of the experimental protocol. */
  experimentalApi = false,
) {
  const result = await rpc.request("initialize", {
    // Must match the OAuth registration name (agent_name_hint) exactly.
    clientInfo: {
      name: PLAN_CLIENT_NAME,
      title: PLAN_CLIENT_TITLE,
      version: "0.1.0",
    },
    ...(experimentalApi ? { capabilities: { experimentalApi } } : {}),
  });
  const hello = object(result);
  if (
    typeof hello.userAgent !== "string" ||
    typeof hello.codexHome !== "string" ||
    !isAbsolute(hello.codexHome) ||
    realpathSync(hello.codexHome) !== realpathSync(codexHome)
  ) {
    throw new Error("Codex did not initialize with the configured home.");
  }
  rpc.notify("initialized", {});
  return { userAgent: hello.userAgent };
}

export const UNREADABLE_CODEX_CONFIGURATION =
  "Codex did not report its configuration, so no run starts. Check the Codex installation and its configuration files, then try again.";
export const CODEX_HOOK_FILE =
  "Codex has a hook file, which would run a program outside the read rules, so no run starts. Remove hooks.json from the dedicated Codex home, then try again.";

/** Where a configuration layer comes from, for the owner. */
function layerName(source: Record<string, unknown>) {
  const place = source.file ?? source.dotCodexFolder ?? source.domain;
  return typeof place === "string"
    ? place
    : `the ${String(source.type)} configuration`;
}

/**
 * Why Codex's configuration, as seen from `cwd`, must not run, or null. Every
 * setting must come from the adapter's own arguments: any other layer that
 * sets anything (the dedicated Codex home, a system, managed or project file,
 * even one Codex has disabled) is refused, so no setting can start a program
 * outside the read rules or send a file to the model. Hook files are not
 * layers, so `hooks/list` is asked too. Codex starts MCP servers with a
 * thread, not before, so this must run before any thread starts or resumes.
 */
export async function codexConfigurationRefusal(
  rpc: RpcClient,
  cwd: string,
): Promise<string | null> {
  let read: Record<string, unknown>;
  let listed: Record<string, unknown>;
  try {
    read = object(
      await rpc.request("config/read", { cwd, includeLayers: true }),
    );
    listed = object(await rpc.request("hooks/list", { cwds: [cwd] }));
  } catch {
    return UNREADABLE_CODEX_CONFIGURATION;
  }
  const { layers } = read;
  const entries = listed.data;
  if (!Array.isArray(layers) || !Array.isArray(entries))
    return UNREADABLE_CODEX_CONFIGURATION;
  let own = 0;
  for (const layer of layers) {
    const source = object(object(layer).name);
    const config = object(layer).config;
    const empty =
      config == null ||
      (typeof config === "object" &&
        !Array.isArray(config) &&
        Object.keys(config).length === 0);
    if (source.type === "sessionFlags") own++;
    else if (typeof source.type !== "string")
      return UNREADABLE_CODEX_CONFIGURATION;
    else if (!empty)
      return `Codex reads settings from ${layerName(source)}, which FounderOS does not control, so no run starts. Empty or remove it (a system or managed file may need an administrator), then try again.`;
  }
  if (own !== 1) return UNREADABLE_CODEX_CONFIGURATION;
  const hooks = entries.some((entry) => {
    const found = object(entry).hooks;
    return !Array.isArray(found) || found.length > 0;
  });
  return hooks ? CODEX_HOOK_FILE : null;
}

export function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function loadCodexProcessConfig(env: NodeJS.ProcessEnv):
  | (CodexProcessConfig & {
      billingMode: "plan" | "api";
      /** ChatGPT plan connection store. Null when not configured. */
      planDir: string | null;
    })
  | null {
  const executable = env.FOUNDEROS_CODEX_BIN;
  const codexHome = env.FOUNDEROS_CODEX_HOME;
  const home = env.FOUNDEROS_CODEX_ISOLATED_HOME;
  const billingMode = env.FOUNDEROS_CODEX_BILLING_MODE;
  if (
    !executable ||
    !codexHome ||
    !home ||
    (billingMode !== "plan" && billingMode !== "api")
  ) {
    return null;
  }
  if (![executable, codexHome, home].every(isAbsolute)) {
    throw new Error("Codex configuration requires absolute paths.");
  }
  // The native form also returns the name as the disk has it, so another
  // spelling of the same folder is recognized where case does not matter.
  const isolatedHome = realpathSync.native(home);
  const isolatedCodexHome = realpathSync.native(codexHome);
  const userHome = realpathSync.native(homedir());
  // The default home can configure other providers, credentials and MCP servers.
  const defaultCodexHome = join(userHome, ".codex");
  const defaultCanonical = existsSync(defaultCodexHome)
    ? realpathSync.native(defaultCodexHome)
    : null;
  if (
    isolatedHome === userHome ||
    isolatedCodexHome === userHome ||
    [defaultCodexHome, defaultCanonical].some((root) => {
      if (!root) return false;
      const path = relative(root, isolatedCodexHome);
      return (
        path === "" ||
        (!isAbsolute(path) && path !== ".." && !path.startsWith("../"))
      );
    })
  ) {
    throw new Error(
      "Codex requires a dedicated home outside the default Codex home.",
    );
  }
  return {
    // Codex's sandbox runs itself again by this path, and the read rules deny
    // a symbolic link to it, as Homebrew installs one.
    executable: existsSync(executable)
      ? realpathSync.native(executable)
      : executable,
    codexHome: isolatedCodexHome,
    home: isolatedHome,
    billingMode,
    planDir: planStoreDirFromEnv(env),
  };
}

// The worker uses Codex file auth. Verify the dedicated file without opening it.
// The key changes when the file is replaced, refreshed or removed, so callers
// can validate a cached result with one stat instead of spawning a probe.
export async function dedicatedCredentialKey(
  codexHome: string,
): Promise<string | null> {
  try {
    const file = await lstat(join(codexHome, "auth.json"));
    if (!file.isFile() || file.nlink !== 1 || file.size === 0) return null;
    return `${file.ino}:${file.size}:${file.mtimeMs}`;
  } catch {
    return null;
  }
}

export async function hasDedicatedCredentials(codexHome: string) {
  return (await dedicatedCredentialKey(codexHome)) !== null;
}
